import { randomUUID } from "node:crypto";
import { isContextOverflow, isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { currentModelSpec, readLiveEffort, type BaseModelTracker } from "./base-model.ts";
import { MainRetryEvidence, type CompressorRetryPolicy } from "./logical-model-adapters.ts";
import { describeRoute, type LogicalRuntime } from "./logical-model-runtime.ts";
import type { ModelCategory } from "./logical-model-categories.ts";
import { type RecoveryAdmission, type RecoveryCandidate, type RecoveryLease } from "./logical-model-recovery.ts";
import { withGlobalModelDefaultRestored } from "./model-default.ts";
import { sanitizeForNotify } from "./notify.ts";
import type { SlateConfig } from "./state.ts";

export const MAIN_RECOVERY_SESSION_KEY = "slate:main-session";
export const SAVED_DEFAULT_RESOURCE_KEY = "slate:global-model-default";
const CONTINUATION = "[slate] The previous main-session response exhausted Pi retries on an eligible transient provider failure. Continue from the retained conversation state. Inspect existing tool results before any new call. Do not replay a completed call.";

type MainOperation = {
	runtime: Readonly<LogicalRuntime>;
	sessionEpoch: number;
	admission: RecoveryAdmission;
	lease: RecoveryLease;
	category: ModelCategory;
	excluded: Set<string>;
	failed: string[];
	skipped: string[];
	transitioning: boolean;
	active?: RecoveryCandidate;
};

function report(ctx: ExtensionContext, message: string): void {
	try {
		if (ctx.mode !== "tui") {
			console.warn(message);
			notice(ctx, message);
			return;
		}
		if (ctx.hasUI) {
			ctx.ui.notify(message, "warning");
			return;
		}
	} catch { /* Use the console if the context or notice fails. */ }
	console.warn(message);
}

function notice(ctx: ExtensionContext, message: string): void {
	try { if (ctx.hasUI) ctx.ui.notify(message, "warning"); } catch { /* cosmetic */ }
}

function routeOf(ctx: ExtensionContext): { provider: string; model: string } | undefined {
	try {
		const model = ctx.model;
		return model ? { provider: model.provider, model: model.id } : undefined;
	} catch { return undefined; }
}

/** Main-session logical recovery using only extension-visible retry evidence. */
export function registerOrchestratorFailover(
	pi: ExtensionAPI,
	getConfig: () => SlateConfig,
	getBaseModel: () => BaseModelTracker,
	getRuntime: () => Readonly<LogicalRuntime> | undefined,
	getRetryPolicy: () => CompressorRetryPolicy | undefined,
	getSessionEpoch: () => number = () => 0,
	observer?: { cancelled: () => boolean; finished: () => void },
	isPaused: () => boolean = () => false,
	ownsNormalReset: () => boolean = () => false,
): { recovering: () => boolean } {
	const evidence = new MainRetryEvidence();
	let operation: MainOperation | undefined;
	let pendingStart: { id: string; operation: MainOperation; label: string } | undefined;
	pi.on("message_start", (event, ctx) => {
		const pending = pendingStart;
		const message = event.message;
		if (!pending || message.role !== "custom" || message.customType !== "slate-failover" || (message.details as { attemptId?: unknown } | undefined)?.attemptId !== pending.id) return;
		pendingStart = undefined;
		if (!ctx.signal?.aborted && !observer?.cancelled() && !isPaused() && isCurrent(pending.operation)) notice(ctx, pending.label);
	});

	const finish = (held: MainOperation): void => {
		if (operation !== held) return;
		operation = undefined;
		pendingStart = undefined;
		try { held.lease.release(); } catch { /* idempotent lease contract */ }
		// Notify only the session that owned this recovery, after releasing ownership.
		if (held.runtime.ownership.isCurrentLifecycle() && held.sessionEpoch === getSessionEpoch() && getRuntime() === held.runtime) observer?.finished();
	};

	const stop = (held: MainOperation, ctx: ExtensionContext, message: string): void => {
		report(ctx, message);
		finish(held);
	};

	const isCurrent = (held: MainOperation): boolean =>
		operation === held && held.runtime.ownership.isCurrentLifecycle() &&
		held.sessionEpoch === getSessionEpoch() && getRuntime() === held.runtime;

	const advance = async (ctx: ExtensionContext): Promise<void> => {
		const current = operation;
		if (!current) return;
		for (;;) {
			const candidate = current.runtime.selectCategory(ctx, current.category, current.excluded);
			if (!candidate) {
				stop(current, ctx, `slate: main recovery stopped. No usable variant of category ${current.category} remains at another provider for this recovery. Failed after retries: ${current.failed.join(", ")}. Skipped by Slate: ${current.skipped.join(", ") || "none"}. Run /model to choose a model, then ask to continue.`);
				return;
			}
			current.excluded.add(candidate.provider);
			const validation = await current.runtime.validateVariant(ctx, candidate);
			if (!isCurrent(current)) {
				stop(current, ctx, "slate: main recovery stopped because its session was replaced during route validation. Retry in the current session.");
				return;
			}
			if (!validation.ok && validation.kind === "unavailable") { current.skipped.push(describeRoute(candidate)); continue; }
			if (!validation.ok) {
				stop(current, ctx, `slate: main recovery stopped — ${sanitizeForNotify(validation.reason)} Choose an allowed model.`);
				return;
			}
			const model = ctx.modelRegistry.find(candidate.provider, candidate.model);
			if (!model || model.provider !== candidate.provider || model.id !== candidate.model) {
				current.skipped.push(describeRoute(candidate));
				continue;
			}
			const from = currentModelSpec(ctx);
			const to = `${candidate.provider}/${candidate.model}`;
			let calledSetter = false;
			try {
				const switched = await withGlobalModelDefaultRestored(
					pi, ctx, getConfig(), { provider: candidate.provider, id: candidate.model },
					async () => {
						calledSetter = true;
						const ok = await getBaseModel().ownSwitch(from, to, () => pi.setModel(model));
						if (!ok) return false;
						pi.setThinkingLevel(candidate.effort);
						return true;
					},
					(ok) => ok || calledSetter,
				);
				if (!switched) { current.skipped.push(describeRoute(candidate)); continue; }
			} catch (error) {
				stop(current, ctx, `slate: main recovery switch to ${sanitizeForNotify(to)} failed — ${sanitizeForNotify(error instanceof Error ? error.message : String(error))}.`);
				return;
			}
			if (!isCurrent(current)) {
				stop(current, ctx, "slate: main recovery stopped because its session was replaced during model switching. The replacement session kept no stale logical identity.");
				return;
			}
			const actual = readLiveEffort(pi);
			if (actual !== candidate.effort) {
				stop(current, ctx, `slate: main recovery stopped after ${sanitizeForNotify(to)} clamped effort to ${sanitizeForNotify(String(actual))}; policy requires ${candidate.effort}. Choose an allowed model.`);
				return;
			}
			current.active = candidate;
			evidence.reset();
			try {
				if (isPaused()) {
					stop(current, ctx, "slate: recovery stopped because Slate is paused. Run /slate handoff to hand off, or run /slate resume and then ask to continue.");
					return;
				}
				const attemptId = randomUUID();
				pendingStart = { id: attemptId, operation: current, label: `slate: recovery continuation started on ${to} at ${actual}.` };
				pi.sendMessage({ customType: "slate-failover", content: CONTINUATION, details: { attemptId }, display: false }, { deliverAs: "steer", triggerTurn: true });
			} catch (error) {
				stop(current, ctx, `slate: main recovery could not continue after switching to ${sanitizeForNotify(to)} — ${sanitizeForNotify(error instanceof Error ? error.message : String(error))}.`);
			}
			return;
		}
	};

	const transition = async (current: MainOperation, ctx: ExtensionContext): Promise<void> => {
		if (operation !== current || current.transitioning) return;
		current.transitioning = true;
		try {
			await advance(ctx);
		} catch (error) {
			stop(current, ctx, `slate: main recovery failed — ${sanitizeForNotify(error instanceof Error ? error.message : String(error))}.`);
		} finally {
			current.transitioning = false;
		}
	};

	pi.on("turn_end", async (event, ctx) => {
		const message = event.message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown };
		if (message?.role !== "assistant") return;
		const route = routeOf(ctx);
		evidence.observe(message, route ? `${route.provider}/${route.model}` : undefined, readLiveEffort(pi));
	});

	pi.on("input", async () => {
		// A new request cannot reuse stale evidence. It does not release an owner
		// whose continuation is still in flight.
		evidence.reset();
	});

	pi.on("agent_settled", async (_event, ctx) => {
		const existing = operation;
		if (ownsNormalReset()) {
			evidence.reset();
			if (existing) finish(existing);
			return;
		}
		// Pi may overlap awaited extension callbacks. The operation that owns an
		// asynchronous transition is the only callback allowed to consume evidence,
		// advance, terminate, or release its lease.
		if (existing?.transitioning) return;
		if (existing && !isCurrent(existing)) {
			stop(existing, ctx, "slate: main recovery stopped because its session was replaced. Retry in the current session.");
			return;
		}
		const route = routeOf(ctx);
		const effort = readLiveEffort(pi);
		const outcome = evidence.settle({
			route: route ? `${route.provider}/${route.model}` : undefined,
			effort,
			policy: getRetryPolicy(),
			cancelled: observer?.cancelled(),
			isRetryable: (message) => isRetryableAssistantError(message as AssistantMessage),
			isContextOverflow: (message) => isContextOverflow(message as AssistantMessage, ctx.model?.contextWindow),
		});

		if (operation) {
			const current = operation;
			if (outcome.kind === "success") {
				const active = current.active;
				const settledRoute = route ? `${route.provider}/${route.model}` : undefined;
				const activeRoute = active ? `${active.provider}/${active.model}` : undefined;
				if (!active || !isCurrent(current) || settledRoute !== activeRoute || effort !== active.effort) {
					stop(current, ctx, "slate: main recovery stopped because the settled route or effort changed before success publication. The external choice was preserved.");
					return;
				}
				current.runtime.publishCategory(current.admission, current.category, active);
				getBaseModel().adoptLogicalIdentity(active.logicalModel);
				finish(current);
				return;
			}
			if (outcome.kind === "retry-exhausted") {
				if (current.active) current.failed.push(describeRoute(current.active));
				await transition(current, ctx);
				return;
			}
			const reason = outcome.kind === "cancelled" ? "cancelled" : outcome.kind === "terminal-fault" ? outcome.reason : outcome.reason;
			stop(current, ctx, `slate: main recovery stopped — ${sanitizeForNotify(reason)} Choose an allowed model or retry later.`);
			return;
		}

		if (outcome.kind !== "retry-exhausted") {
			if (outcome.kind === "cancelled") report(ctx, "slate: main recovery did not start because the run was cancelled.");
			else if (outcome.kind === "terminal-fault") report(ctx, `slate: main recovery did not start — ${sanitizeForNotify(outcome.reason)}`);
			else if (outcome.kind === "unknown" && route) report(ctx, `slate: main recovery did not start — ${sanitizeForNotify(outcome.reason)}`);
			return;
		}
		if (!route) { report(ctx, "slate: main recovery stopped because the active physical route is unavailable. Choose a model."); return; }
		const runtime = getRuntime();
		const admission = runtime?.admit();
		if (!runtime || !admission) { report(ctx, "slate: main recovery is blocked by the logical model policy."); return; }
		const mapping = runtime.recoveryCategory(route, effort, getBaseModel().currentLogicalIdentity());
		const live = sanitizeForNotify(`${route.provider}/${route.model} at thinking level ${effort ?? "unknown"}`);
		if (mapping.kind === "unmatched") {
			report(ctx, `slate: main recovery stopped because ${live} ${mapping.reason}. Choose a model.`);
			return;
		}
		const acquired = runtime.ownership.acquire(MAIN_RECOVERY_SESSION_KEY, SAVED_DEFAULT_RESOURCE_KEY);
		if (acquired.kind === "busy") {
			report(ctx, `slate: main recovery is busy on ${acquired.resource}. No second model switch was started. Retry as a new operation later.`);
			return;
		}
		operation = {
			runtime, sessionEpoch: getSessionEpoch(), admission, lease: acquired.lease,
			category: mapping.category, excluded: new Set([route.provider]),
			failed: [live], skipped: [], transitioning: false,
		};
		await transition(operation, ctx);
	});
	return { recovering: () => operation !== undefined };
}
