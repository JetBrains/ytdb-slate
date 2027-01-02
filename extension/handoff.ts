/**
 * Auto-pause + handoff: context-budget discipline for the orchestrator.
 *
 * Monitoring: after every turn, when orchestrator mode is on and context
 * usage reaches the absolute token budget, Slate pauses the orchestrator.
 * The built-in budget is 400,000 tokens for every model. The clamp subtracts
 * the compaction reserve and a margin from the window. A large reserve can
 * make the half-window floor put the pause threshold above Pi's compaction threshold.
 * Orchestrator worker dispatches remain available, but the input hook
 * refuses new user prompts. Slate asks the orchestrator to prepare a handoff
 * brief and reset the conversation. Threshold auto-compactions are intercepted the same way
 * (session_before_compact → pause + cancel). Outside a hard handoff reset,
 * later requests pass through while the pause stays active. A configuration
 * with only pauseThresholdPercent leaves threshold compaction to Pi.
 * The contextBudget setting selects the token budget rule.
 *
 * The handoff tool requests a reset in the current session.
 * /slate handoff [focus] asks the orchestrator to call the tool.
 * /slate handoff --hard [focus] can reset without a new model reply.
 */

import { randomUUID } from "node:crypto";
import * as piAi from "@earendil-works/pi-ai";
import {
	getAgentDir,
	SettingsManager,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { sanitizeForNotify } from "./notify.ts";
import {
	type ContextBudgetObject,
	type ContextBudgetOverride,
	type SlateConfig,
	type SlateStore,
} from "./state.ts";

/** Legacy percent mode only (DEPRECATED pauseThresholdPercent without contextBudget). */
const DEFAULT_PAUSE_THRESHOLD_PERCENT = 40;
const DEFAULT_CONTEXT_BUDGET_TOKENS = 400_000;
/**
 * This margin is meant to leave room to write the handoff brief before Pi's
 * compaction point. The half-window floor can shrink that room or put the
 * pause threshold above Pi's compaction point. The clamp does not guarantee
 * room for the brief.
 */
const BRIEF_HEADROOM_TOKENS = 32_768;
/** Used when the merged settings cannot be read (mirrors pi's own default). */
const FALLBACK_RESERVE_TOKENS = 16_384;
const BRIEF_MAX_CHARS = 6000;
// Pi 1.11.0 uses this error message. Other error messages do not start a run.
const SHORT_HISTORY_ERROR = "Nothing to compact (session too small)";
const resetThreadLookup = "Call `threads({parentSession: true})` to list the newest earlier threads. To list threads further back, call `threads` with `before` set to the oldest thread identifier shown. To read a report, pass its episode identifier from the list to `episode`.";

export type HandoffPurpose = "track-boundary" | "post-check" | "context-budget" | "user-request";

export interface SlateHandoffHooks {
	startHardHandoff?(ctx: ExtensionCommandContext, focus?: string): Promise<void>;
	requestHandoff?(ctx: ExtensionCommandContext, focus?: string): void;
	clearHandoffRequest?(): void;
	refuseDuringReset?(ctx: ExtensionCommandContext): boolean;
	resume?(ctx: ExtensionCommandContext): Promise<boolean>;
	effectiveContextBudget(contextWindow: number, ctx: ExtensionContext): number | undefined;
}

// Report failures even when the session has no user interface.
function reportFailure(ctx: ExtensionContext, message: string): void {
	console.warn(message);
	try {
		if (ctx.hasUI) ctx.ui.notify(message, "warning");
	} catch {
		/* stale ctx — the console line above stands */
	}
}

/**
 * Validate the raw `contextBudget` config value — eagerly, at session_start,
 * for the same reason modelFailover is (failover.ts): a malformed budget
 * would otherwise fail silently exactly when the auto-pause was supposed to
 * save the orchestrator's context. Normalizes a bare number to { tokens }.
 * Returns undefined for anything unusable — an INVALID contextBudget never
 * disables a configured pauseThresholdPercent. `{}` is valid: an explicit
 * opt-in to the built-in budget defaults.
 */
export function sanitizeContextBudget(raw: unknown, warn: (msg: string) => void): ContextBudgetObject | undefined {
	if (raw === undefined) return undefined;
	const isBudgetTokens = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
	if (typeof raw === "number") {
		if (isBudgetTokens(raw)) return { tokens: raw };
		warn(`slate: ignoring contextBudget — expected a positive integer token count, got ${raw}`);
		return undefined;
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		warn('slate: ignoring contextBudget — expected a token count or { "tokens": N, "overrides": [...] }');
		return undefined;
	}
	const obj = raw as { tokens?: unknown; overrides?: unknown };
	const result: ContextBudgetObject = {};
	// CQ1: a typo like {"token": 50000} would otherwise silently fall back to
	// the built-in defaults — surface unknown keys (they are user-edited
	// slate.json content headed for ctx.ui.notify, so sanitize for display).
	const unknownKeys = Object.keys(obj).filter((k) => k !== "tokens" && k !== "overrides");
	if (unknownKeys.length > 0) {
		warn(
			`slate: ignoring unknown contextBudget key(s): ${sanitizeForNotify(unknownKeys.join(", "))} (known: "tokens", "overrides")`,
		);
	}
	if (obj.tokens !== undefined) {
		if (isBudgetTokens(obj.tokens)) result.tokens = obj.tokens;
		// Dropping just the scalar keeps the object valid — the user still opted
		// into budget mode, so built-in defaults apply rather than legacy percent.
		// BG1: the value reaches ctx.ui.notify — sanitize like the sibling
		// overrides path (a crafted string could inject ANSI/CSI codes).
		else {
			warn(
				`slate: dropping contextBudget.tokens — expected a positive integer, got ${sanitizeForNotify(
					JSON.stringify(obj.tokens),
				)}`,
			);
		}
	}
	if (obj.overrides !== undefined) {
		if (!Array.isArray(obj.overrides)) {
			warn("slate: dropping contextBudget.overrides — expected an array");
		} else {
			const kept: ContextBudgetOverride[] = [];
			const dropped: string[] = [];
			for (const entry of obj.overrides as unknown[]) {
				const o = entry as { match?: unknown; tokens?: unknown } | null;
				let ok = typeof o?.match === "string" && o.match !== "" && isBudgetTokens(o.tokens);
				if (ok) {
					// Compile the exact ANCHORED form resolution uses at match time —
					// validating the bare pattern would not prove the wrapped one compiles.
					try {
						new RegExp(`^(?:${o?.match as string})$`);
					} catch {
						ok = false;
					}
				}
				if (ok) kept.push({ match: o?.match as string, tokens: o?.tokens as number });
				// Entries come from user-edited slate.json and reach ctx.ui.notify —
				// strip control/ANSI codes before display (same rationale as
				// failover.ts's CQ1 comment; this round's BG1 fixed the sibling
				// tokens path above to match).
				else dropped.push(sanitizeForNotify(JSON.stringify(entry)));
			}
			if (dropped.length > 0) {
				warn(
					`slate: dropped invalid contextBudget.overrides entries (need a regex string "match" + positive integer "tokens"):\n` +
						dropped.join("\n"),
				);
			}
			if (kept.length > 0) result.overrides = kept;
		}
	}
	return result;
}

/**
 * BUDGET mode is active unless the config is percent-only: LEGACY iff
 * pauseThresholdPercent is set AND no valid contextBudget survived
 * sanitization (both fields pass through session_start's eager sanitize
 * before any config reaches this module via getConfig()).
 */
function budgetModeActive(config: SlateConfig): boolean {
	return config.contextBudget !== undefined || config.pauseThresholdPercent === undefined;
}

/**
 * Resolve the budget for one "provider/id" spec. Use the first matching
 * override, then the configured token count, then the built-in default.
 * Read the current model on each check because failover and /model can change it.
 */
function resolveBudgetTokens(budget: ContextBudgetObject | undefined, modelSpec: string): number {
	for (const o of budget?.overrides ?? []) {
		// The sanitizer verified this exact anchored form compiles.
		if (new RegExp(`^(?:${o.match})$`).test(modelSpec)) return o.tokens;
	}
	if (budget?.tokens !== undefined) return budget.tokens;
	return DEFAULT_CONTEXT_BUDGET_TOKENS;
}

/** Apply Slate's context-window clamp to one configured budget. */
export function effectiveContextBudgetTokens(configured: number, contextWindow: number, reserveTokens: number): number {
	return Math.min(
		configured,
		Math.max(contextWindow - reserveTokens - BRIEF_HEADROOM_TOKENS, Math.ceil(contextWindow / 2)),
	);
}

/** Resolve one model's configured budget and apply the shared window clamp. */
export function effectiveContextBudgetForModel(
	budget: ContextBudgetObject | undefined,
	modelSpec: string,
	contextWindow: number,
	reserveTokens: number,
): number {
	return effectiveContextBudgetTokens(resolveBudgetTokens(budget, modelSpec), contextWindow, reserveTokens);
}

/** Last assistant message text on the current branch (the handoff brief). */
function lastAssistantText(ctx: ExtensionCommandContext): string {
	let text = "";
	for (const entry of ctx.sessionManager.getBranch()) {
		const e = entry as {
			type: string;
			message?: { role?: string; content?: string | Array<{ type: string; text?: string }> };
		};
		if (e.type !== "message" || e.message?.role !== "assistant") continue;
		const content = e.message.content;
		// Entries come from JSON on disk; content may not match the declared
		// shape. Skip anything that is neither string nor block array.
		if (typeof content !== "string" && !Array.isArray(content)) continue;
		const t = (typeof content === "string"
			? content
			: content
					.filter((c) => c.type === "text")
					.map((c) => c.text ?? "")
					.join("\n")
		).trim();
		if (t) text = t;
	}
	return text.length > BRIEF_MAX_CHARS ? `${text.slice(0, BRIEF_MAX_CHARS)}\n[... brief truncated]` : text;
}

export function registerSlateHandoff(
	pi: ExtensionAPI,
	store: SlateStore,
	getConfig: () => SlateConfig,
	getOccupancy?: () => { running: readonly unknown[]; waiting: number },
): SlateHandoffHooks & {
	endReset(reloadContext?: ExtensionContext): void;
	acceptNormalHandoff(ctx: ExtensionContext, callId: string, brief: string, purpose?: HandoffPurpose): void;
	ownsNormalReset(): boolean;
} {
	// Snapshot settings once: creation takes a disk lock on this per-turn path.
	// Resolve the reserve against the LIVE model on every calculation instead
	// of caching one model's value. Mid-session file edits remain unobserved.
	// READ-ONLY: never call a setter on this file-backed settings reader.
	let cachedSettings: SettingsManager | null | undefined;
	const reserveTokens = (ctx: ExtensionContext): number => {
		if (cachedSettings === undefined) {
			try {
				cachedSettings = SettingsManager.create(ctx.cwd, getAgentDir(), {
					projectTrusted: ctx.isProjectTrusted(),
				});
			} catch {
				cachedSettings = null;
			}
		}
		try {
			return cachedSettings?.getCompactionReserveTokens(ctx.model) ?? FALLBACK_RESERVE_TOKENS;
		} catch {
			return FALLBACK_RESERVE_TOKENS;
		}
	};

	const effectiveContextBudget = (contextWindow: number, ctx: ExtensionContext): number | undefined => {
		if (!ctx.model) return undefined;
		const budget = getConfig().contextBudget;
		return effectiveContextBudgetForModel(
			typeof budget === "number" ? { tokens: budget } : budget,
			`${ctx.model.provider}/${ctx.model.id}`,
			contextWindow,
			reserveTokens(ctx),
		);
	};

	const handoffSaveRules = [
		"Start no other user work. The owning orchestrator can use slate_log.",
		"Save and verify typed handoff entries in order: active subtree log if present, then root log. Name any required subtree entry in the root entry.",
		"Brief after verified saves. On failed or unverified save, give a failure brief and write no further handoff entry.",
		"Report failed or incomplete preparation. Say 'not written' only for proved no-write. If unknown, say the write could not be verified.",
		"Put the recovery stop and pending repair steps first in the brief. Keep the brief concise. Give the goal, thread states with episode ids, and next actions.",
	];
	const handoffInstruction = (purpose: "user-request" | "context-budget") =>
		purpose === "user-request"
			? "Do not wait for workers. Call handoff now with the brief and purpose user-request."
			: "Call handoff promptly with the brief and purpose context-budget. Waiting for workers can add input beyond the budget.";
	const budgetNotice = "The orchestrator should now hand off in this session. If it does not, run /slate handoff [focus]. If that does not help, run /slate handoff --hard [focus].";
	const disregardPause = "(If slate has since been resumed or unpaused, disregard this message.)";
	const pauseInstructions = (headline: string, intercept = false) =>
		[headline, ...handoffSaveRules, ...(intercept ? [disregardPause] : []), handoffInstruction("context-budget")].join("\n");

	const checkBudget = (ctx: ExtensionContext) => {
		if (!store.orchestratorMode || store.paused || ownsNormalReset()) return;
		const config = getConfig();
		let notifyText: string;
		let headline: string;
		if (!budgetModeActive(config)) {
			// LEGACY percent mode (DEPRECATED pauseThresholdPercent, no contextBudget).
			const percent = ctx.getContextUsage()?.percent;
			if (percent == null) return;
			// slate.json is user-edited: accept only finite (0, 100] thresholds.
			const configured = config.pauseThresholdPercent;
			const threshold =
				typeof configured === "number" && Number.isFinite(configured) && configured > 0 && configured <= 100
					? configured
					: DEFAULT_PAUSE_THRESHOLD_PERCENT;
			if (percent < threshold) return;
			const pct = Math.round(percent);
			notifyText = `slate: context at ${pct}% (budget ${threshold}%) — paused.`;
			headline = `[slate] Context is at ${pct}% — over the ${threshold}% budget. Slate auto-paused: Slate refuses user prompts. Worker dispatch and the owner's slate_log remain available.`;
		} else {
			// BUDGET mode: absolute token budget resolved against the LIVE model.
			const usage = ctx.getContextUsage();
			// tokens is null right after compaction, before the next LLM response.
			if (usage?.tokens == null) return;
			if (!ctx.model) return;
			// sanitizeContextBudget (session_start) normalized any bare number to
			// { tokens }; the inline conversion is belt-and-braces for the type.
			const budget = config.contextBudget;
			const configured = resolveBudgetTokens(
				typeof budget === "number" ? { tokens: budget } : budget,
				`${ctx.model.provider}/${ctx.model.id}`,
			);
			// Use the same effective budget exposed to context-cadenced features.
			const effective = effectiveContextBudgetForModel(
				typeof budget === "number" ? { tokens: budget } : budget,
				`${ctx.model.provider}/${ctx.model.id}`,
				usage.contextWindow,
				reserveTokens(ctx),
			);
			if (usage.tokens < effective) return;
			const used = usage.tokens.toLocaleString("en-US");
			const cap = effective.toLocaleString("en-US");
			// CQ2: when the clamp engaged, the effective number alone is
			// untraceable to the configured budget — name both, so "budget
			// 150,848" against a configured 500,000 explains itself. Phrasing is
			// unchanged when no clamping occurred.
			const clampNote =
				effective < configured
					? ` (configured ${configured.toLocaleString("en-US")}, clamped for this model's context window)`
					: "";
			notifyText = `slate: context at ${used} tokens (budget ${cap}${clampNote}) — paused.`;
			headline = `[slate] Context is at ${used} tokens — over the ${cap}-token budget${clampNote}. Slate auto-paused: Slate refuses user prompts. Worker dispatch and the owner's slate_log remain available.`;
		}

		store.paused = true;
		store.pauseReason = "context-budget";
		store.save();
		if (ctx.hasUI) ctx.ui.notify(`${notifyText} ${budgetNotice}`, "warning");
		pi.sendMessage(
			{ customType: "slate-pause", content: pauseInstructions(headline), display: false },
			{ deliverAs: "steer", triggerTurn: true },
		);
	};

	const selectedPurpose = (ctx: ExtensionCommandContext, sessionId: string): HandoffPurpose => {
		const intent = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "custom" && entry.customType === "slate-handoff-purpose" && (entry.data as { sessionId?: unknown })?.sessionId === sessionId);
		const saved = intent?.type === "custom" ? (intent.data as { purpose?: unknown; consumed?: boolean }) : undefined;
		const value = saved?.consumed ? undefined : saved?.purpose;
		return value === "track-boundary" || value === "post-check" || value === "context-budget" ? value : "user-request";
	};

	type ResetRequest = {
		marker: string;
		text: string;
		purpose: HandoffPurpose;
		hasBrief: boolean;
		firstNewEntry?: number;
		preparationFailed?: boolean;
		verifiedId?: string;
		result?: "verified" | "replaced";
		finishFailed?: boolean;
		compacted?: Promise<{ error?: unknown }>;
	};
	type HardReset = { kind: "hard"; sessionId: string; stop(): void; request?: ResetRequest };
	type NormalReset = {
		kind: "normal";
		sessionId: string;
		phase: "accepting" | "waiting" | "compacting" | "continuing";
		callEntryId: string;
		acceptingRun: number;
		failure?: string;
		userInput?: boolean;
		agentEndCount?: number;
		retryStopped?: boolean;
		overlapped?: boolean;
		refused?: boolean;
		continuationRequested?: boolean;
		timer?: ReturnType<typeof setInterval>;
		retired: Promise<void>;
		stop(): void;
		request: ResetRequest;
	};
	let reset: HardReset | NormalReset | undefined;
	let run = 0;
	let sessionLoad = 0;
	const ownsNormalReset = () => reset?.kind === "normal";
	let pendingRequest: { sessionId: string; focus?: string } | undefined;
	const clearHandoffRequest = () => { pendingRequest = undefined; };
	const withResetChoices = (message: string) => store.paused
		? `${message}${/[.!?]$/.test(message) ? "" : "."} Run /slate handoff to try again or /slate resume to continue without a handoff.`
		: message;
	const reportReset = (ctx: ExtensionContext, message: string, show?: (message: string) => void) => {
		try {
			console.warn(message);
		} catch {
			// A failed console warning must not change the result or skip the notice.
		}
		try {
			if (show) show(message);
			else if (ctx.hasUI) ctx.ui.notify(message, "warning");
		} catch {
			// A failed notice must not change the result. The console warns separately.
		}
	};
	const reportNormal = (ctx: ExtensionContext, message: string, show?: (message: string) => void) => {
		reportReset(ctx, message, show);
		try {
			pi.sendMessage({ customType: "slate-handoff-failure", content: message, display: false }, { triggerTurn: false });
		} catch (error) {
			reportReset(ctx, `slate: could not send the hidden handoff report: ${sanitizeForNotify(String(error))}`, show);
		}
	};
	const refuseDuringReset = (ctx: ExtensionCommandContext): boolean => {
		if (!reset) return false;
		reportFailure(ctx, `slate: a ${reset.kind} handoff reset is in progress.`);
		return true;
	};
	const requestHandoff = (ctx: ExtensionCommandContext, focus?: string) => {
		if (refuseDuringReset(ctx)) return;
		const sessionId = ctx.sessionManager.getSessionId();
		const content = ["[slate] The user requested a handoff in this session. Purpose: user-request.",
			...(focus ? [`Handoff focus: ${focus}`] : []), ...handoffSaveRules, handoffInstruction("user-request")].join("\n");
		try {
			pi.sendMessage({ customType: "slate-handoff-request", content, display: false }, { deliverAs: "steer", triggerTurn: true });
		} catch (error) {
			reportReset(ctx, `slate: could not send the handoff request: ${sanitizeForNotify(String(error))}`);
			return;
		}
		pendingRequest = { sessionId, focus };
		const notice = "slate: Slate asked the orchestrator to hand off in this session.";
		try {
			if (ctx.hasUI) ctx.ui.notify(notice, "info");
			else console.log(notice);
		} catch { /* A notice failure does not change the request. */ }
	};
	const continuationNotice = (owner: NormalReset) => owner.refused
		? "slate: Pi refused the reset."
		: "slate: the reset is in effect, but";
	const endReset = (reloadContext?: ExtensionContext) => {
		sessionLoad++;
		clearHandoffRequest();
		if (reset?.kind === "normal" && reloadContext) {
			reportNormal(reloadContext, reset.refused || reset.request.result === "verified"
				? `${continuationNotice(reset)} ${reset.refused ? "The" : "the"} session reload stopped the request for the next run.`
				: "slate: Slate cancelled the normal handoff because the session reloaded.");
		}
		reset?.stop();
		reset = undefined;
	};

	const firstStoredCompaction = (ctx: ExtensionContext, request: ResetRequest) => request.firstNewEntry === undefined ? undefined :
		ctx.sessionManager.getEntries().slice(request.firstNewEntry).find(entry => entry.type === "compaction");

	// Verification can run inside the hook that Pi awaits before redrawing.
	const showResetResult = (ctx: ExtensionContext, sessionId: string, request: ResetRequest, message: string, level: "info" | "warning") => {
		if (!ctx.hasUI) {
			if (level === "info") console.log(message);
			return;
		}
		const load = sessionLoad;
		void request.compacted?.then(() => {
			try {
				if (load !== sessionLoad || ctx.sessionManager.getSessionId() !== sessionId) return;
			} catch {
				// Pi invalidates the old context when the session changes.
				return;
			}
			try {
				ctx.ui.notify(message, level);
			} catch {
				if (level === "info") {
					try { console.warn("slate: the reset is in effect, but Slate could not show the notice."); }
					catch { /* Console output is optional here. */ }
				}
			}
		});
	};

	const verifyStoredReset = (ctx: ExtensionContext, owner: HardReset | NormalReset, request: ResetRequest) => {
		if (request.result) return;
		const sm = ctx.sessionManager;
		const stored = firstStoredCompaction(ctx, request);
		if (!stored) return;
		const showWarning = (message: string) => showResetResult(ctx, owner.sessionId, request, message, "warning");
		if (stored.summary !== request.text || stored.firstKeptEntryId !== stored.id ||
			!sm.getBranch().some(entry => entry.id === stored.id)) {
			request.result = "replaced";
			if (owner.kind === "normal") reportNormal(ctx, withResetChoices("slate: Slate could not verify the stored compaction. Slate kept the pause and saved purpose. Slate did not request a run."), showWarning);
			else reportReset(ctx, withResetChoices("slate: pi stored a replacement compaction. Slate did not change the pause or saved purpose. Slate did not request a run."), showWarning);
			return;
		}
		request.verifiedId = stored.id;
		request.result = "verified";
		clearHandoffRequest();
		const reportFinishFailure = (message: string) => {
			if (owner.kind === "hard") reportReset(ctx, message, showWarning);
			else {
				request.finishFailed = true;
				reportNormal(ctx, message, showWarning);
			}
		};
		store.paused = false;
		store.pauseReason = undefined;
		store.recordResetBoundary(owner.sessionId);
		try {
			store.appendSnapshot();
		} catch (error) {
			reportFinishFailure(`slate: the reset is in effect, but Slate could not save its state: ${sanitizeForNotify(String(error))}`);
		}
		try {
			store.onDidChange?.();
		} catch (error) {
			reportFinishFailure(`slate: the reset is in effect, but Slate could not refresh its status: ${sanitizeForNotify(String(error))}`);
		}
		try {
			pi.appendEntry("slate-handoff-purpose", { sessionId: owner.sessionId, purpose: request.purpose, consumed: true });
		} catch (error) {
			reportFinishFailure(`slate: the reset is in effect, but Slate could not mark the purpose as used: ${sanitizeForNotify(String(error))}`);
		}
		const notice = `slate: ${owner.kind} handoff reset complete. Purpose: ${request.purpose}.${request.hasBrief ? "" : " No brief exists."}`;
		try {
			showResetResult(ctx, owner.sessionId, request, notice, "info");
		} catch (error) {
			reportFinishFailure(`slate: the reset is in effect, but Slate could not show the notice: ${sanitizeForNotify(String(error))}`);
		}
		if (owner.kind === "normal" && owner.overlapped) {
			reportNormal(ctx, "slate: a run started before Pi stored the reset. Messages saved after the reset stay in model input after the brief. Earlier messages remain only in session history.", showWarning);
		}
	};

	// Pi stores the entry before this hook and forwards queued input before the callback.
	// Read the new entry because Pi can report an older entry with the same summary.
	pi.on("session_compact", (event, ctx) => {
		const owner = reset;
		if (event.reason !== "manual" || !owner?.request || owner.sessionId !== ctx.sessionManager.getSessionId()) return;
		verifyStoredReset(ctx, owner, owner.request);
	});

	const compactReset = (ctx: ExtensionContext, request: ResetRequest) => {
		let resolve!: (outcome: { error?: unknown }) => void;
		const promise = new Promise<{ error?: unknown }>(settle => { resolve = settle; });
		request.compacted = promise;
		try {
			ctx.compact({ customInstructions: request.marker, onComplete: () => resolve({}), onError: error => resolve({ error }) });
		} catch (error) {
			resolve({ error });
		}
		return promise;
	};
	const resetStillCurrent = (ctx: ExtensionContext, request: ResetRequest) => {
		try {
			const latest = ctx.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
			return latest !== undefined && latest.id === request.verifiedId &&
				latest.summary === request.text && latest.firstKeptEntryId === latest.id;
		} catch {
			return false;
		}
	};
	const resetNoLongerCurrent = "slate: the reset is no longer in effect on the current branch. Slate did not request a run.";

	const acceptNormalHandoff = (ctx: ExtensionContext, callId: string, brief: string, explicit?: HandoffPurpose): void => {
		if (reset && (reset.kind !== "normal" || reset.phase !== "accepting" || reset.acceptingRun !== run)) {
			throw new Error(`A ${reset.kind} handoff reset is in progress.`);
		}
		if (!brief.trim()) throw new Error("Provide a brief with nonblank text.");
		let count = 0;
		for (const _point of brief) count++;
		if (count > BRIEF_MAX_CHARS) throw new Error(`The brief has ${count} Unicode code points. The limit is ${BRIEF_MAX_CHARS}.`);
		const sessionId = ctx.sessionManager.getSessionId();
		const callEntry = ctx.sessionManager.getBranch().findLast(entry => entry.type === "message" &&
			entry.message.role === "assistant" && entry.message.content.some(block =>
				block.type === "toolCall" && block.id === callId && block.name === "handoff"));
		if (!callEntry) throw new Error("Slate could not find the accepting handoff call on this branch.");
		const pending = pendingRequest?.sessionId === sessionId ? pendingRequest : undefined;
		const purpose = explicit ?? (!pending && store.paused && store.pauseReason === "context-budget" ? "context-budget" : "user-request");
		const focus = pending?.focus ? `\n\nHandoff focus: ${pending.focus}` : "";
		try {
			pi.appendEntry("slate-handoff-purpose", { sessionId, purpose });
		} catch (error) {
			throw new Error(`Slate could not save the handoff purpose: ${sanitizeForNotify(String(error))}`);
		}
		let stop!: () => void;
		const retired = new Promise<void>(resolve => { stop = resolve; });
		reset = {
			kind: "normal", sessionId, phase: "accepting", callEntryId: callEntry.id, acceptingRun: run, retired,
			stop() {
				clearInterval(this.timer);
				stop();
			},
			request: {
				marker: `slate-normal-handoff:${randomUUID()}`,
				text: `A normal handoff reset the conversation in this same session.\n\nHandoff purpose: ${purpose}.${focus}\n\n${resetThreadLookup}\n\nHandoff brief:\n${brief}`,
				purpose, hasBrief: true,
			},
		};
	};

	const releaseNormal = (owner: NormalReset) => {
		if (reset !== owner) return;
		reset = undefined;
		owner.stop();
	};
	const cancelNormal = (ctx: ExtensionContext, owner: NormalReset, reason: string) => {
		reportNormal(ctx, withResetChoices(`slate: Slate cancelled the normal handoff because ${owner.failure ?? reason}.`));
		releaseNormal(owner);
	};
	const markerPrefix = "slate-normal-handoff:";
	const markerFor = (owner: NormalReset) => `${markerPrefix}${owner.callEntryId}:${owner.phase}:`;
	const checkNormalContext = (ctx: ExtensionContext, owner: NormalReset, requireIdle = false) => {
		if (reset !== owner) return false;
		try {
			if (ctx.sessionManager.getSessionId() === owner.sessionId) return !requireIdle || ctx.isIdle();
		} catch {
			// Direct disposal invalidates the context without a shutdown event.
		}
		releaseNormal(owner);
		return false;
	};
	const sendMarker = (ctx: ExtensionContext, owner: NormalReset) => {
		if (!checkNormalContext(ctx, owner, true) || owner.phase === "compacting" || owner.continuationRequested) return;
		try {
			pi.sendUserMessage(markerFor(owner));
		} catch (error) {
			if (owner.refused) {
				reportNormal(ctx, `${continuationNotice(owner)} Slate could not queue the next run: ${sanitizeForNotify(String(error))}`);
				releaseNormal(owner);
			} else cancelNormal(ctx, owner, `Slate could not queue its reset: ${sanitizeForNotify(String(error))}`);
		}
	};
	const watchMarker = (ctx: ExtensionContext, owner: NormalReset) => {
		clearInterval(owner.timer);
		let idleSeconds = 0;
		owner.timer = setInterval(() => {
			if (!checkNormalContext(ctx, owner, true) || owner.phase === "compacting") return;
			if (owner.continuationRequested || ++idleSeconds === 30) {
				reportNormal(ctx, owner.phase === "continuing"
					? `${continuationNotice(owner)} Slate could not start the next run.`
					: withResetChoices("slate: Slate could not start the normal handoff before the idle limit."));
				releaseNormal(owner);
			} else sendMarker(ctx, owner);
		}, 1000).unref();
	};
	const startNormalReset = async (ctx: ExtensionContext, owner: NormalReset) => {
		const { request } = owner;
		try {
			if (run !== owner.acceptingRun) {
				reportNormal(ctx, withResetChoices("slate: Slate could not start the normal handoff because the session is busy or another run started."));
				return;
			}
			if (!ctx.sessionManager.getBranch().some(entry => entry.id === owner.callEntryId)) {
				cancelNormal(ctx, owner, "the accepting call is not on the current branch");
				return;
			}
			owner.phase = "compacting";
			const outcome = await Promise.race([compactReset(ctx, request), owner.retired]);
			if (reset !== owner || !outcome || request.preparationFailed) return;
			if (outcome.error !== undefined) {
				// Shutdown handlers can retire the owner after Pi cancels compaction.
				await new Promise<void>(resolve => setImmediate(resolve));
				if (!checkNormalContext(ctx, owner)) return;
				if (store.paused || !(outcome.error instanceof Error) || outcome.error.message !== SHORT_HISTORY_ERROR) {
					reportNormal(ctx, withResetChoices(`slate: Pi reported a normal handoff compaction error: ${sanitizeForNotify(String(outcome.error))}`));
					return;
				}
				owner.refused = true;
				reportNormal(ctx, "slate: Pi refused the handoff reset because the history is short. This session keeps its full history. Tell the user and continue with the next step without another handoff.");
				if (owner.overlapped || !checkNormalContext(ctx, owner)) return;
			} else if (!request.result) {
				reportNormal(ctx, withResetChoices("slate: Pi completed compaction, but Slate could not verify a stored reset."));
			}
			if (owner.refused || (outcome.error === undefined && request.result === "verified" && !request.finishFailed)) {
				owner.phase = "continuing";
				watchMarker(ctx, owner);
				// Give prompts queued behind the reset a chance to start first.
				setImmediate(() => sendMarker(ctx, owner));
			}
		} catch (error) {
			if (reset === owner) reportNormal(ctx, withResetChoices(`slate: Slate could not finish the normal handoff: ${sanitizeForNotify(String(error))}`));
		} finally {
			if (owner.phase !== "continuing") releaseNormal(owner);
		}
	};
	const acceptingCallOnBranch = (ctx: ExtensionContext, owner: NormalReset) => {
		try {
			return ctx.sessionManager.getBranch().some(entry => entry.id === owner.callEntryId);
		} catch {
			return false;
		}
	};
	pi.on("input", async (event, ctx) => {
		if (event.source !== "extension" || !event.text.includes(markerPrefix)) return;
		const owner = reset;
		if (owner?.kind === "normal" && event.text.includes(markerFor(owner)) && checkNormalContext(ctx, owner, true)) {
			if (owner.phase === "waiting") await startNormalReset(ctx, owner);
			else if (owner.phase === "continuing") {
				// Let Pi process any prompts queued behind the marker before starting a run.
				setImmediate(() => {
					if (!checkNormalContext(ctx, owner, true) || owner.continuationRequested) return;
					if (owner.refused ? !acceptingCallOnBranch(ctx, owner) : !resetStillCurrent(ctx, owner.request)) {
						reportNormal(ctx, owner.refused
							? "slate: Pi refused the reset. The accepting handoff call is not on the current branch. Slate did not request a run."
							: resetNoLongerCurrent);
						releaseNormal(owner);
						return;
					}
					owner.continuationRequested = true;
					watchMarker(ctx, owner);
					try {
						const content = owner.refused
							? "Pi refused the handoff reset because the history is short. Tell the user and continue with the full history without another handoff."
							: "Continue from the normal handoff message above.";
						pi.sendMessage({ customType: "slate-normal-handoff", content, display: false }, { triggerTurn: true });
					} catch (error) {
						reportNormal(ctx, `${continuationNotice(owner)} Slate could not request the next run: ${sanitizeForNotify(String(error))}`);
						releaseNormal(owner);
					}
				});
			}
		}
		return { action: "handled" };
	});
	pi.on("before_agent_start", () => { run++; });
	pi.on("agent_start", (_event, ctx) => {
		const owner = reset;
		if (owner?.kind !== "normal") return;
		if (owner.phase === "waiting" || (owner.phase === "accepting" && run !== owner.acceptingRun)) {
			cancelNormal(ctx, owner, "another run started before the reset");
		} else if (owner.phase === "continuing" && owner.refused) {
			releaseNormal(owner);
		} else if (owner.phase === "compacting" || owner.phase === "continuing") {
			verifyStoredReset(ctx, owner, owner.request);
			if (resetStillCurrent(ctx, owner.request)) releaseNormal(owner);
			else if (!owner.request.result) owner.overlapped = true;
		}
	});
	pi.on("message_start", event => {
		if (reset?.kind === "normal" && reset.phase === "accepting" && event.message.role === "user") reset.userInput = true;
	});
	pi.on("agent_before_settle", (_event, ctx) => {
		const owner = reset;
		if (owner?.kind !== "normal" || owner.phase !== "accepting" || owner.agentEndCount === undefined || owner.retryStopped) return;
		// Pi can continue after a stopped retry when an extension message waits.
		// In that case Pi does not expose the stop to this hook.
		try {
			const branch = ctx.sessionManager.getBranch();
			const call = branch.findIndex(entry => entry.id === owner.callEntryId);
			const last = branch.findLastIndex(entry => entry.type === "message" && entry.message.role === "assistant");
			const entry = branch[last];
			owner.retryStopped = call >= 0 && last > call && entry?.type === "message" && entry.message.role === "assistant" &&
				entry.message.stopReason === "error" && !piAi.isContextOverflow(entry.message, ctx.model?.contextWindow) &&
				ctx.sessionManager.getEntries().slice(owner.agentEndCount).some(edit => edit.type === "context_edit" && edit.targetId === entry.id && edit.replacement === null);
		} catch { owner.failure = "Slate could not read the session branch"; }
	});
	pi.on("agent_settled", (event, ctx) => {
		const owner = reset;
		if (owner?.kind !== "normal") return;
		if (owner.phase === "continuing") {
			sendMarker(ctx, owner);
			return;
		}
		if (owner.phase !== "accepting") return;
		if (event.aborted || owner.retryStopped) owner.failure = "the accepting run stopped";
		else if (owner.userInput) owner.failure = "the accepting run received new user input";
		owner.phase = "waiting";
		const failure = owner.failure;
		if (failure) {
			// Failover must still see this owner during the same settlement.
			setImmediate(() => {
				if (checkNormalContext(ctx, owner)) cancelNormal(ctx, owner, failure);
			});
			return;
		}
		watchMarker(ctx, owner);
		sendMarker(ctx, owner);
	});

	const startHardHandoff = async (ctx: ExtensionCommandContext, focus?: string): Promise<void> => {
		if (refuseDuringReset(ctx)) return;
		let stop!: () => void;
		const stopped = new Promise<void>(resolve => { stop = resolve; });
		const owner: HardReset = { kind: "hard", sessionId: ctx.sessionManager.getSessionId(), stop };
		reset = owner;
		try {
			await Promise.race([ctx.waitForIdle(), stopped]);
			if (reset !== owner) return;
			const selected = selectedPurpose(ctx, owner.sessionId);
			const brief = lastAssistantText(ctx);
			const request: ResetRequest = {
				marker: `slate-hard-handoff:${randomUUID()}`,
				text: [
					"A hard handoff reset the conversation in this session. This is an abnormal situation.",
					`Handoff purpose: ${selected}.`,
					...(focus ? [`Focus: ${focus}`] : []),
					"Check your Slate records before continuing. The records may be incomplete.",
					resetThreadLookup,
					brief ? `Handoff brief:\n${brief}` : "No brief exists.",
				].join("\n\n"),
				purpose: selected,
				hasBrief: Boolean(brief),
			};
			owner.request = request;
			const outcome = await Promise.race([compactReset(ctx, request), stopped]);
			if (reset !== owner || request.preparationFailed) return;
			if (outcome?.error !== undefined) {
				reportFailure(ctx, withResetChoices(`slate: pi reported a hard handoff compaction error: ${sanitizeForNotify(String(outcome.error))}`));
			} else if (!request.result) {
				reportFailure(ctx, withResetChoices("slate: pi completed compaction, but Slate could not verify a stored reset."));
			}
			if (request.result === "verified") {
				if (!resetStillCurrent(ctx, request)) {
					reportReset(ctx, resetNoLongerCurrent);
					return;
				}
				try {
					pi.sendMessage({ customType: "slate-hard-handoff", content: "Continue from the hard handoff message above.", display: false }, { triggerTurn: true });
				} catch (error) {
					reportFailure(ctx, `slate: the reset is in effect, but Slate could not request the next run: ${sanitizeForNotify(String(error))}`);
				}
			}
		} catch (error) {
			reportFailure(ctx, withResetChoices(`slate: hard handoff could not finish: ${sanitizeForNotify(String(error))}`));
		} finally {
			if (reset === owner) reset = undefined;
		}
	};

	pi.on("turn_end", async (_event, ctx) => checkBudget(ctx));
	pi.on("agent_end", async (_event, ctx) => {
		if (reset?.kind === "normal" && reset.phase === "accepting") reset.agentEndCount = ctx.sessionManager.getEntries().length;
		await checkBudget(ctx);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const owner = reset;
		if (owner) {
			const cancel = { cancel: true };
			let ownRequest: ResetRequest | undefined;
			try {
				const request = owner.request;
				if (request && (owner.kind === "hard" || owner.phase === "compacting") &&
					event.reason === "manual" && event.customInstructions === request.marker && request.firstNewEntry === undefined && !request.preparationFailed) {
					ownRequest = request;
				}
				if (owner.sessionId === ctx.sessionManager.getSessionId()) {
					if (ownRequest) {
						if (owner.kind === "normal" && run !== owner.acceptingRun) {
							cancelNormal(ctx, owner, "another run started before the reset");
							return cancel;
						}
						const firstNewEntry = ctx.sessionManager.getEntries().length;
						if (getConfig().workflow?.asyncThreadScheduling === true) {
							const occupancy = getOccupancy?.();
							if (!occupancy) throw new Error("Slate could not read live thread counts.");
							const { running, waiting } = occupancy;
							const boundary = ownRequest.text.indexOf("\n\n");
							ownRequest.text = ownRequest.text.slice(0, boundary) + `\n\nThreads still in progress: ${running.length + waiting}.` + ownRequest.text.slice(boundary);
						}
						// Pi uses the new entry as the boundary when the identifier is null.
						const compaction = { summary: ownRequest.text, firstKeptEntryId: null as unknown as string, tokensBefore: event.preparation.tokensBefore };
						ownRequest.firstNewEntry = firstNewEntry;
						return { compaction };
					}
					reportReset(ctx, `slate: a ${owner.kind} handoff reset is in progress. Retry compaction after it ends.`);
					return cancel;
				}
			} catch (error) {
				if (ownRequest) ownRequest.preparationFailed = true;
				let reason = "the reason is unavailable";
				try {
					reason = sanitizeForNotify(String(error));
				} catch {
					// If the error cannot be read, report the failure without its details.
				}
				const notice = withResetChoices(`slate: could not prepare the ${owner.kind} handoff: ${reason}`);
				if (owner.kind === "normal") reportNormal(ctx, notice);
				else reportReset(ctx, notice);
				return cancel;
			}
		}
		if (event.reason !== "threshold" || !store.orchestratorMode || store.paused) return;
		const config = getConfig();
		if (!budgetModeActive(config)) return;
		store.paused = true;
		store.pauseReason = "context-budget";
		store.save();
		if (ctx.hasUI) {
			ctx.ui.notify(
				`slate: auto-compaction intercepted — paused instead. ${budgetNotice}`,
				"warning",
			);
		}
		// deliverAs "steer" WITHOUT triggerTurn (CN1/CN2/CN3) — traced against
		// BOTH pi call sites of session_before_compact (agent-session.js):
		//  - post-run site (_handlePostAgentRun → _checkCompaction), streaming:
		//    the steer queues on the agent; _handlePostAgentRun then sees
		//    hasQueuedMessages() and continues the run, so the model writes the
		//    handoff brief THIS settle — before the escape-valve compaction can
		//    fire (CN2) and before a user steer slips in uninstructed (CN3).
		//  - idle pre-prompt site (prompt() preflight), not streaming: the
		//    message is appended directly to state/session and rides into the
		//    imminent turn — no turn starts. triggerTurn stays OFF: a
		//    triggering send at this site is what would start a nested agent
		//    run (the original hazard was triggerTurn specifically).
		// Unlike "nextTurn" (an unretractable _pendingNextTurnMessages queue
		// that survives /slate resume — CN1), a steer lands in the transcript
		// at pause time; the disregard clause below is defense in depth.
		pi.sendMessage(
			{
				customType: "slate-pause",
				content: pauseInstructions(
					"[slate] Pi reached its auto-compaction threshold. Slate cancelled compaction and paused. Slate refuses user prompts. Worker dispatch and the owner's slate_log remain available. (While paused, a repeat compaction passes through as the escape valve.)",
					true,
				),
				display: false,
			},
			{ deliverAs: "steer" },
		);
		return { cancel: true };
	});

	const resume = async (ctx: ExtensionCommandContext): Promise<boolean> => {
		if (refuseDuringReset(ctx)) return false;
		const previouslyPaused = store.paused;
		const previousReason = store.pauseReason;
		store.paused = false;
		store.pauseReason = undefined;
		try { store.save(); } catch (error) {
			store.paused = previouslyPaused;
			store.pauseReason = previousReason;
			reportFailure(ctx, `slate: could not save the resumed session: ${String(error)}. Run /slate resume to retry.`);
			return false;
		}
		return true;
	};
	return { startHardHandoff, endReset, acceptNormalHandoff, ownsNormalReset,
		requestHandoff, clearHandoffRequest, refuseDuringReset, resume, effectiveContextBudget };
}
