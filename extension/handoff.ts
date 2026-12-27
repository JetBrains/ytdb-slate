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
 * brief for the user. Threshold auto-compactions are intercepted the same way
 * (session_before_compact → pause + cancel). Outside a hard handoff reset,
 * later requests pass through while the pause stays active. A configuration
 * with only pauseThresholdPercent leaves threshold compaction to Pi.
 * The contextBudget setting selects the token budget rule.
 *
 * With workflow.inSessionHandoff on, /slate handoff [focus] requests a reset
 * in the current session. With it off, the command opens a replacement
 * session and uses the last assistant message as the brief.
 *
 * Adoption: session replacement tears down this extension instance. The new
 * instance reads the successor-bound entry only when no `slate-state` entry
 * exists on its current branch. A fork or clone has a different session ID.
 * Then it restores the captured model/thinking level — the fresh session does
 * not inherit them: startup CLI flags (-m/--thinking) are re-applied to the
 * replacement runtime, enabledModels scoping picks its first entry, and a
 * parent resumed with a non-default session-file model falls back to the
 * settings default. A model restore that SUCCEEDS also re-seeds slate's
 * base-model tracker (base-model.ts): a handoff adoption is a deliberate move of
 * the orchestrator's base model, unlike a failover fallback.
 */

import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as piAi from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	SettingsManager,
	SessionManager,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { currentModelSpec, readLiveEffort, type BaseModelTracker } from "./base-model.ts";
import { SAVED_DEFAULT_RESOURCE_KEY } from "./failover.ts";
import type { LogicalRuntime } from "./logical-model-runtime.ts";
import { withGlobalModelDefaultRestored } from "./model-default.ts";
import { sanitizeForNotify } from "./notify.ts";
import {
	isThinkingLevel,
	orchestratorCostUsd,
	SLATE_STATE_FORMAT,
	type ContextBudgetObject,
	type ContextBudgetOverride,
	type SlateConfig,
	type SlateSnapshot,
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
const resetThreadLookup = "Call `threads({parentSession: true})` to list the newest earlier threads. To list threads further back, call `threads` with `before` set to the oldest thread identifier shown. To read a report, pass its episode identifier from the list to `episode`.";

// pi-coding-agent does not re-export ThinkingLevel (it lives in the transitive
// pi-agent-core package, which is not one of our peer deps) — derive it.
type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;

/** Stable custom session entry: `slate-handoff`. Copied entries retain this successor ID. */
export type HandoffPurpose = "track-boundary" | "post-check" | "context-budget" | "user-request";

interface SessionHandoff {
	purpose?: HandoffPurpose;
	kickoff?: string;
	sessionId: string;
	// No model fields when the parent session had no model.
	model?: { provider: string; id: string };
	thinkingLevel?: ThinkingLevel;
	logicalModel?: string;
	summaryVisible?: boolean;
	snapshot: SlateSnapshot;
}

export interface SlateHandoffHooks {
	startHandoff(ctx: ExtensionCommandContext, focus?: string, summaryVisible?: boolean, purpose?: HandoffPurpose): Promise<void>;
	startHardHandoff?(ctx: ExtensionCommandContext, focus?: string, purpose?: HandoffPurpose): Promise<void>;
	requestHandoff?(ctx: ExtensionCommandContext, focus?: string, purpose?: HandoffPurpose): void;
	clearHandoffRequest?(): void;
	refuseDuringReset?(ctx: ExtensionCommandContext): boolean;
	resume?(ctx: ExtensionCommandContext): Promise<boolean>;
	takeSummaryVisibility?(): boolean | undefined;
	effectiveContextBudget(contextWindow: number, ctx: ExtensionContext): number | undefined;
}

// Console-first reporting for the model-adoption block below, and for FAILURES
// ONLY: the console line is unconditional, so the failure surfaces in headless
// runs and at teardown too — the has-UI branch is exactly the one that vanishes
// there — and the UI notification is the extra. Informational notices (the
// "handoff state restored" line, the pause notices) keep their plain has-UI
// gate, since an unconditional stderr write scribbles pi-tui's differentially
// rendered frame. ctx.hasUI is a getter that THROWS on a stale context, so it
// is guarded: an unguarded check would be a crash, not a test.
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
 * Runs against the LIVE model on EVERY check — failover, /model, and handoff
 * restore can all swap models mid-session, so the result is never cached.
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

// Trust gate: the project-supplied kickoff template is a project-derived
// read injected into the fresh session's first prompt, so it is honored
// only for trusted projects; untrusted → built-in kickoff text.
function buildKickoff(cwd: string, trusted: boolean, brief: string, focus?: string): string {
	const template = join(cwd, CONFIG_DIR_NAME, "slate-handoff.md");
	let base: string | undefined;
	if (trusted) {
		// existsSync alone is not enough: the path may be a directory or
		// unreadable. Fall back to the default kickoff text.
		try {
			if (existsSync(template)) base = readFileSync(template, "utf8").trim();
		} catch {
			/* unreadable template → default kickoff */
		}
	}
	// Only the project-supplied template is trust-gated. The session entry
	// follows the same validation as saved state, including in untrusted projects.
	if (!base) {
		base = [
			"Slate orchestrator handoff.",
			"Orchestrator mode and all worker threads and episodes from the previous session are restored.",
			"Continue the work.",
		].join("\n");
	}
	const parts = [base];
	if (brief) parts.push("", "## Handoff brief from the previous orchestrator", "", brief);
	if (focus) parts.push("", `Immediate focus: ${focus}`);
	return parts.join("\n");
}

const SESSION_CLOCK_LIMIT_MS = 3_000;
const SESSION_CLOCK_POLL_MS = 10;

async function waitForSessionClock(ctx: ExtensionContext, parentFile: string | undefined): Promise<void> {
	if (!parentFile) return;
	try {
		const parent = statSync(parentFile, { throwIfNoEntry: false });
		if (!parent) return;

		// Pi sorts sessions by modification time. A tie can select the parent.
		// Measure a write in the session directory before the successor writes.
		const probe = join(dirname(parentFile), `.slate-handoff-clock-${randomUUID()}.tmp`);
		const fd = openSync(probe, "wx", 0o600);
		try {
			const deadline = performance.now() + SESSION_CLOCK_LIMIT_MS;
			while (performance.now() < deadline) {
				writeFileSync(fd, ".");
				if (fstatSync(fd).mtimeMs > parent.mtimeMs) return;
				await delay(SESSION_CLOCK_POLL_MS);
			}
		} finally {
			try {
				closeSync(fd);
			} catch (error) {
				reportFailure(ctx, `slate: could not close the handoff clock probe: ${sanitizeForNotify(String(error))}`);
			}
			try {
				unlinkSync(probe);
			} catch (error) {
				reportFailure(ctx, `slate: could not delete the handoff clock probe: ${sanitizeForNotify(String(error))}`);
			}
		}
		reportFailure(ctx, `slate: the handoff session file clock did not advance within the ${SESSION_CLOCK_LIMIT_MS / 1_000}-second polling limit.`);
	} catch (error) {
		reportFailure(ctx, `slate: could not check the handoff session file clock: ${sanitizeForNotify(String(error))}`);
	}
}

type KickoffSender = (message: { customType: string; content: string; display: boolean; details?: { sessionId: string } }, options?: { triggerTurn?: boolean }) => void | Promise<void>;

/** Claim delivery before starting a turn. A claimed kickoff is never replayed on reload. */
async function deliverKickoff(ctx: ExtensionContext, send: KickoffSender): Promise<void> {
	try {
		const branch = ctx.sessionManager.getBranch();
		const sessionId = ctx.sessionManager.getSessionId();
		const entry = [...branch].reverse().find((item) => item.type === "custom" && item.customType === "slate-handoff" && (item.data as SessionHandoff)?.sessionId === sessionId);
		if (!entry || entry.type !== "custom" || typeof (entry.data as SessionHandoff).kickoff !== "string") return;
		if (branch.some((item) => item.type === "custom_message" && item.customType === "slate-kickoff-claimed" && (item.details as { sessionId?: unknown })?.sessionId === sessionId)) return;
		const state = [...branch].reverse().find((item) => item.type === "custom" && item.customType === "slate-state");
		if (!state || state.type !== "custom" || (state.data as SlateSnapshot).paused !== false) {
			reportFailure(ctx, "slate: handoff adoption is paused. Choose a permitted model, then run /slate resume. The kickoff is pending.");
			return;
		}
		await send({ customType: "slate-kickoff-claimed", content: "", display: false, details: { sessionId } });
		await send({ customType: "slate-kickoff", content: (entry.data as SessionHandoff).kickoff!, display: false }, { triggerTurn: true });
	} catch (error) {
		reportFailure(ctx, `slate: handoff kickoff failed: ${sanitizeForNotify(String(error))}. Run /slate resume, then enter a continuation request if needed.`);
	}
}

export function registerSlateHandoff(
	pi: ExtensionAPI,
	store: SlateStore,
	getConfig: () => SlateConfig,
	getBaseModel: () => BaseModelTracker,
	getRuntime: () => Readonly<LogicalRuntime> | undefined = () => undefined,
	replacement: <T>(ctx: ExtensionCommandContext, request: () => Promise<T>) => Promise<T> = (_ctx, request) => request(),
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
	let adoptedSummaryVisibility: boolean | undefined;
	const takeSummaryVisibility = () => {
		const visibility = adoptedSummaryVisibility;
		adoptedSummaryVisibility = undefined;
		return visibility;
	};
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
	const replacementNotice = "Run /slate handoff --context-budget [focus] to continue in a fresh session.";
	const disregardPause = "(If slate has since been resumed or unpaused, disregard this message.)";
	const pauseInstructions = (headline: string, inSession: boolean, intercept = false) =>
		[headline, ...handoffSaveRules, ...(inSession ? [
			...(intercept ? [disregardPause] : []),
			handoffInstruction("context-budget"),
		] : [
			"Then instruct the user to run /slate handoff --context-budget [optional focus] to continue in a fresh session where all threads and episodes are restored automatically.",
			`Alternatively, start a new pi session manually, run /slate on, and have the new orchestrator read the episode files under ${CONFIG_DIR_NAME}/slate/<runtime folder>/episodes/ (or the legacy ${CONFIG_DIR_NAME}/slate/episodes/).`,
			...(intercept ? [disregardPause] : []),
		])].join("\n");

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
		const inSession = config.workflow?.inSessionHandoff === true;
		if (ctx.hasUI) ctx.ui.notify(`${notifyText} ${inSession ? budgetNotice : replacementNotice}`, "warning");
		pi.sendMessage(
			{ customType: "slate-pause", content: pauseInstructions(headline, inSession), display: false },
			{ deliverAs: "steer", triggerTurn: true },
		);
	};

	const selectedPurpose = (ctx: ExtensionCommandContext, sessionId: string, explicit?: HandoffPurpose): HandoffPurpose => {
		if (explicit) return explicit;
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
	const plainHandoffs = new Set<symbol>();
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
	const requestHandoff = (ctx: ExtensionCommandContext, focus?: string, purpose?: HandoffPurpose) => {
		if (refuseDuringReset(ctx)) return;
		if (plainHandoffs.size > 0) {
			reportReset(ctx, "slate: a handoff to a replacement session is in progress.");
			return;
		}
		if (store.pauseReason === "adoption") {
			reportReset(ctx, "slate: handoff is not available during a model adoption pause. Choose a permitted model, then run /slate resume.");
			return;
		}
		if (purpose && purpose !== "user-request") {
			reportReset(ctx, "slate: no request was sent. The orchestrator passes this purpose to the handoff tool. To request a handoff now, run /slate handoff [focus].");
			return;
		}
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
	const endReset = (reloadContext?: ExtensionContext) => {
		sessionLoad++;
		clearHandoffRequest();
		if (reset?.kind === "normal" && reloadContext) {
			reportNormal(reloadContext, reset.request.result === "verified"
				? "slate: the reset is in effect, but the session reload stopped the request for the next run."
				: "slate: Slate cancelled the normal handoff because the session reloaded.");
		}
		reset?.stop();
		reset = undefined;
		plainHandoffs.clear();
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
		if (plainHandoffs.size > 0) throw new Error("A handoff to a replacement session is in progress.");
		if (store.paused && store.pauseReason === "adoption") throw new Error("The handoff tool is unavailable during a model adoption pause.");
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
			cancelNormal(ctx, owner, `Slate could not queue its reset: ${sanitizeForNotify(String(error))}`);
		}
	};
	const watchMarker = (ctx: ExtensionContext, owner: NormalReset) => {
		clearInterval(owner.timer);
		let idleSeconds = 0;
		owner.timer = setInterval(() => {
			if (!checkNormalContext(ctx, owner, true) || owner.phase === "compacting") return;
			if (owner.continuationRequested || ++idleSeconds === 30) {
				reportNormal(ctx, owner.phase === "continuing"
					? "slate: the reset is in effect, but Slate could not start the next run."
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
				if (checkNormalContext(ctx, owner)) reportNormal(ctx, withResetChoices(`slate: Pi reported a normal handoff compaction error: ${sanitizeForNotify(String(outcome.error))}`));
			} else if (!request.result) {
				reportNormal(ctx, withResetChoices("slate: Pi completed compaction, but Slate could not verify a stored reset."));
			} else if (request.result === "verified" && !request.finishFailed) {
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
	pi.on("input", async (event, ctx) => {
		if (event.source !== "extension" || !event.text.includes(markerPrefix)) return;
		const owner = reset;
		if (owner?.kind === "normal" && event.text.includes(markerFor(owner)) && checkNormalContext(ctx, owner, true)) {
			if (owner.phase === "waiting") await startNormalReset(ctx, owner);
			else if (owner.phase === "continuing") {
				// Let Pi process any prompts queued behind the marker before starting a run.
				setImmediate(() => {
					if (!checkNormalContext(ctx, owner, true) || owner.continuationRequested) return;
					if (!resetStillCurrent(ctx, owner.request)) {
						reportNormal(ctx, resetNoLongerCurrent);
						releaseNormal(owner);
						return;
					}
					owner.continuationRequested = true;
					watchMarker(ctx, owner);
					try {
						pi.sendMessage({ customType: "slate-normal-handoff", content: "Continue from the normal handoff message above.", display: false }, { triggerTurn: true });
					} catch (error) {
						reportNormal(ctx, `slate: the reset is in effect, but Slate could not request the next run: ${sanitizeForNotify(String(error))}`);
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

	const startHardHandoff = async (ctx: ExtensionCommandContext, focus?: string, purpose?: HandoffPurpose): Promise<void> => {
		if (refuseDuringReset(ctx)) return;
		if (plainHandoffs.size > 0) {
			reportFailure(ctx, "slate: a handoff is in progress.");
			return;
		}
		if (store.paused && store.pauseReason === "adoption") {
			reportFailure(ctx, "slate: hard handoff is not available during a model adoption pause. Run /slate resume.");
			return;
		}
		let stop!: () => void;
		const stopped = new Promise<void>(resolve => { stop = resolve; });
		const owner: HardReset = { kind: "hard", sessionId: ctx.sessionManager.getSessionId(), stop };
		reset = owner;
		try {
			await Promise.race([ctx.waitForIdle(), stopped]);
			if (reset !== owner) return;
			const selected = selectedPurpose(ctx, owner.sessionId, purpose);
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
		const inSession = config.workflow?.inSessionHandoff === true;
		store.paused = true;
		store.pauseReason = "context-budget";
		store.save();
		if (ctx.hasUI) {
			ctx.ui.notify(
				`slate: auto-compaction intercepted — paused instead. ${inSession ? budgetNotice : replacementNotice}`,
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
					inSession, true,
				),
				display: false,
			},
			{ deliverAs: "steer" },
		);
		return { cancel: true };
	});

	// Registered AFTER restore and BEFORE mode. Any saved state, even a malformed
	// entry, wins over the handoff on every later restore.
	pi.on("session_start", async (_event, ctx) => {
		adoptedSummaryVisibility = undefined;
		let persistedHandoff: SessionHandoff | undefined;
		try {
			const branch = ctx.sessionManager.getBranch();
			if (branch.some((entry) => entry.type === "custom" && entry.customType === "slate-state")) return;
			const handoffs = branch.filter((item) => item.type === "custom" && item.customType === "slate-handoff");
			if (handoffs.length === 0) return;
			const sessionId = ctx.sessionManager.getSessionId();
			const entry = [...handoffs].reverse().find((item) =>
				item.type === "custom" && (item.data as { sessionId?: unknown } | null)?.sessionId === sessionId,
			);
			if (!entry || entry.type !== "custom") return;
			const pending = entry.data as SessionHandoff;
			if (!pending.snapshot || typeof pending.snapshot !== "object" || pending.snapshot.format !== SLATE_STATE_FORMAT) {
				reportFailure(ctx, "slate: invalid successor handoff state — no state adopted. Reload can retry after repair.");
				return;
			}
			store.adoptSnapshot(pending.snapshot, ctx);
			// The successor owns the adopted change. A later restore in this same
			// Pi session continues it instead of allocating another folder.
			if (store.currentChange) store.changeOwnerSessionId = sessionId;
			store.writingReminder.forceNext = true;
			store.writingReminder.adoptedThisSessionStart = true;
			// Save the state before model adoption. Keep the replacement paused
			// until adoption confirms a permitted model and the required thinking level.
			store.paused = true;
			store.pauseReason = "adoption";
			try {
				store.save();
			} catch (error) {
				reportFailure(
					ctx,
					`slate: could not persist restored handoff state — ${sanitizeForNotify(
						error instanceof Error ? error.message : String(error),
					)}. Handoff remains paused. Reload can retry the session entry.`,
				);
				return;
			}
			persistedHandoff = pending;
			if (typeof pending.summaryVisible === "boolean") adoptedSummaryVisibility = pending.summaryVisible;
			getRuntime()?.resetPreferences();
			if (ctx.hasUI) {
				const t = store.threads.size;
				const e = store.episodes.size;
				ctx.ui.notify(
					`slate: handoff state restored (${t} thread${t === 1 ? "" : "s"}, ${e} episode${e === 1 ? "" : "s"}).`,
					"info",
				);
			}
			// Restore the parent's live model + thinking level. The fresh session
			// does not inherit them: startup CLI flags (-m/--thinking) are
			// re-applied to the replacement runtime, enabledModels scoping picks
			// its first entry, and a parent resumed with a non-default
			// session-file model falls back to the settings default. This sits
			// AFTER the adoption commit above, in its own try/catch, because
			// pi.setModel can THROW on a failed live auth check despite its
			// Promise<boolean> contract — a restore failure must never unwind a
			// committed adoption.
			// The session entry can contain edited JSON: honor the captured model only as an
			// object with non-empty string provider/id — a malformed {"model":{}}
			// must not count as "already live" via undefined === undefined.
			const spec = pending.model;
			if (
				typeof spec === "object" &&
				spec !== null &&
				typeof spec.provider === "string" &&
				spec.provider !== "" &&
				typeof spec.id === "string" &&
				spec.id !== ""
			) {
				const { provider, id } = spec;
				const label = sanitizeForNotify(`${provider}/${id}`);
				const runtime = getRuntime();
				const mapping = runtime?.reverseMap({ provider, model: id }, pending.logicalModel);
				if (!runtime || !mapping || mapping.kind !== "one") {
					reportFailure(ctx, `slate: handoff state is restored but model ${label} is not one unambiguous allowed logical choice. Handoff remains paused; choose a logical model.`);
					return;
				}
				const savedLevel = pending.thinkingLevel;
				const validSavedLevel = isThinkingLevel(savedLevel);
				if (!validSavedLevel && savedLevel !== undefined) {
					reportFailure(ctx, "slate: the saved handoff thinking level is invalid. Slate will use the fixed level from the model routing policy if available.");
				}
				const requiredEffort = validSavedLevel ? savedLevel : runtime.effortFor(mapping.logicalModel);
				if (!requiredEffort) {
					reportFailure(ctx, `slate: handoff state is restored but ${label} has no allowed fixed effort. Handoff remains paused; choose a logical model.`);
					return;
				}
				const owner = runtime.ownership.acquire(`slate:handoff:${sessionId}`, SAVED_DEFAULT_RESOURCE_KEY);
				if (owner.kind === "busy") {
					reportFailure(ctx, `slate: handoff model adoption is busy on ${owner.resource}. No second model switch was started. Handoff remains paused; retry later.`);
					return;
				}
				let adopted = false;
				try {
				// Keep the whole adoption block inside the compatibility restore guard.
				// Pi 1.10.0 extension setters are session-only, so this is normally a
				// zero-write no-op. The guard covers hosts that persist switches,
				// including a thinking-level-only write.
				await withGlobalModelDefaultRestored(
					pi,
					ctx,
					getConfig(),
					{ provider, id },
					async () => {
						// True once a Pi setter has been called. Pi 1.10.0 does not persist
						// this call. The compatibility guard also covers hosts where the call
						// can write a default.
						let calledSetter = false;
						try {
							// Equality guard: avoid a recorded session switch when the fresh
							// session already resolved to the captured physical model.
							let restored = ctx.model?.provider === provider && ctx.model?.id === id;
							if (!restored) {
								const model = ctx.modelRegistry.find(provider, id);
								if (model) {
									calledSetter = true;
									// Run the switch THROUGH the tracker: ownSwitch declares the (from, to)
									// pair immediately before the setter and retires the declaration when
									// the setter SETTLES, so the model_select event pi emits from inside it
									// is recognised as slate's own for exactly the switch's own duration and
									// no longer (base-model.ts). It returns the setter's value and re-throws
									// its error unchanged. The deliberate move of the base is the adopt()
									// below, which happens only once the restore is confirmed.
									restored = await getBaseModel().ownSwitch(currentModelSpec(ctx), `${provider}/${id}`, () =>
										pi.setModel(model),
									);
								}
							}
							if (restored) {
								try {
									// Read the thinking level after the model switch because Pi can change it.
									// Skip both setters when the model and level already match.
									// The guard skips its final read when neither setter ran.
									let actualEffort = readLiveEffort(pi);
									if (actualEffort !== requiredEffort) {
										calledSetter = true;
										pi.setThinkingLevel(requiredEffort);
										actualEffort = readLiveEffort(pi);
									}
									if (actualEffort !== requiredEffort) {
										reportFailure(ctx, `slate: restored model ${label}, but Pi kept thinking level ${sanitizeForNotify(String(actualEffort))}. The handoff requires ${requiredEffort} and remains paused.`);
									} else if (runtime.ownership.isCurrentLifecycle()) {
										getBaseModel().adopt(`${provider}/${id}`, actualEffort);
										getBaseModel().adoptLogicalIdentity(mapping.logicalModel);
										adopted = true;
									}
								} catch (error) {
									reportFailure(ctx, `slate: restored model ${label}, but could not apply the required handoff thinking level ${requiredEffort} — ${sanitizeForNotify(error instanceof Error ? error.message : String(error))}. Handoff remains paused.`);
								}
							} else {
								reportFailure(
									ctx,
									`slate: could not restore model ${label} (unknown or no auth) — keeping the session default.`,
								);
							}
						} catch (error) {
							// A compatibility host can throw after a persistent write. Treat the
							// attempted setter as potentially written in the safe direction.
							calledSetter = true;
							reportFailure(
								ctx,
								`slate: could not restore model ${label} — ${sanitizeForNotify(
									error instanceof Error ? error.message : String(error),
								)}. Keeping the session default.`,
							);
						}
						return calledSetter;
					},
					// No setter was called ⇒ pi cannot have written anything ⇒ skip the
					// wrapper's post-switch reads, retries and reporting entirely.
					(calledSetter) => calledSetter,
				);
				} finally {
					owner.lease.release();
				}
				if (adopted && runtime.ownership.isCurrentLifecycle()) {
					store.paused = false;
					store.pauseReason = undefined;
					try {
						store.save();
					} catch (error) {
						store.paused = true;
						store.pauseReason = "adoption";
						reportFailure(
							ctx,
							`slate: could not persist the unpaused handoff state — ${sanitizeForNotify(
								error instanceof Error ? error.message : String(error),
							)}. Handoff remains paused.`,
						);
					}
				}
			} else {
				reportFailure(ctx, "slate: handoff state is restored without a usable model identity. Handoff remains paused; choose a logical model.");
			}
		} catch (error) {
			reportFailure(ctx, `slate: could not adopt successor handoff — ${sanitizeForNotify(error instanceof Error ? error.message : String(error))}`);
		} finally {
			if (store.paused === true && store.pauseReason === "adoption" && typeof persistedHandoff?.kickoff === "string") {
				pi.sendMessage({ customType: "slate-pause", content: "Handoff model adoption is pending. While paused, do not start a turn. Choose a permitted model, then run /slate resume. Disregard this pause after adoption or resume succeeds.", display: false });
			}
		}
	});

	const performHandoff = async (
		ctx: ExtensionCommandContext,
		focus: string | undefined,
		summaryVisible: boolean | undefined,
		purpose: HandoffPurpose,
		onTransfer: (fresh: ExtensionContext) => void,
	): Promise<void> => {
		const brief = lastAssistantText(ctx);
		const parentSession = ctx.sessionManager.getSessionFile();
		// ctx.model can be undefined (no-model session): capture neither field
		// then — a thinking level is meaningless without a model to clamp it
		// against, and adoption skips the whole restore when model is absent.
		const model = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
		const handoff = {
			purpose,
			model,
			...(typeof summaryVisible === "boolean" ? { summaryVisible } : {}),
			thinkingLevel: model ? pi.getThinkingLevel() : undefined,
			logicalModel: model ? getBaseModel().currentLogicalIdentity() : undefined,
			// The successor starts paused until adoption confirms its model and thinking level.
			snapshot: {
				...store.snapshot(),
				paused: true,
				orchestratorMode: true,
				// The successor's own branch sum starts at zero, so bank the parent's
				// billed orchestrator spend (plus anything already carried) — the
				// displayed total must survive repeated handoffs.
				carriedCostUsd: store.carriedCostUsd + orchestratorCostUsd(ctx),
			},
		};
		const causes = [purpose ? `Handoff purpose: ${purpose}.` : "", store.paused && store.pauseReason === "context-budget" ? "The previous session reached its context budget." : ""].filter(Boolean);
		const kickoff = [buildKickoff(ctx.cwd, ctx.isProjectTrusted(), brief, focus), ...causes].join("\n");
		try {
			const { cancelled } = await ctx.newSession({
				...(parentSession ? { parentSession } : {}),
				setup: async (successor) => {
					const entry: SessionHandoff = { ...handoff, kickoff, sessionId: successor.getSessionId() };
					successor.appendCustomEntry("slate-handoff", entry as unknown as Record<string, unknown>);
				},
				withSession: async (fresh) => {
					// Finish the parent write after setup and before kickoff.
					onTransfer(fresh);
					await waitForSessionClock(fresh, parentSession);
					await deliverKickoff(fresh, (message, options) => fresh.sendMessage(message, options));
				},
			});
			if (cancelled) {
				store.paused = false;
				store.pauseReason = undefined;
				store.save();
				if (ctx.hasUI) ctx.ui.notify("slate: handoff cancelled — pause cleared.", "warning");
			}
		} catch (error) {
			// Best-effort: if the replacement partially happened, the old pi/ctx
			// are stale and these calls themselves throw.
			try {
				store.paused = false;
				store.pauseReason = undefined;
				store.save();
				if (ctx.hasUI) {
					ctx.ui.notify(
						`slate: handoff failed — ${error instanceof Error ? error.message : String(error)}. Pause cleared.`,
						"error",
					);
				}
			} catch {
				/* stale pi/ctx after partial replacement */
			}
			throw error;
		}
	};

	const startHandoff = async (ctx: ExtensionCommandContext, focus?: string, summaryVisible?: boolean, purpose?: HandoffPurpose): Promise<void> => {
		if (refuseDuringReset(ctx)) return;
		const owner = Symbol();
		plainHandoffs.add(owner);
		try {
			await replacement(ctx, async () => {
				const parentManager = ctx.sessionManager;
				const sessionId = parentManager.getSessionId();
				const selected = selectedPurpose(ctx, sessionId, purpose);
				pi.appendEntry("slate-handoff-purpose", { sessionId, purpose: selected });
				await ctx.waitForIdle();
				if (!plainHandoffs.has(owner)) return;
				const finishTransfer = store.recordAdmission.beginTransfer();
				try {
					await performHandoff(ctx, focus, summaryVisible, selected, (fresh) => {
						if (!(parentManager instanceof SessionManager)) return;
						try {
							parentManager.appendCustomEntry("slate-handoff-purpose", { sessionId, purpose: selected, consumed: true });
						} catch (error) {
							reportFailure(fresh, `slate: could not record the handoff purpose as consumed: ${sanitizeForNotify(String(error))}`);
						}
					});
				} finally { finishTransfer(); }
			});
		} finally {
			plainHandoffs.delete(owner);
		}
	};

	const resume = async (ctx: ExtensionCommandContext): Promise<boolean> => {
		if (refuseDuringReset(ctx)) return false;
		if (store.paused && store.pauseReason === "adoption") {
			const runtime = getRuntime();
			const route = ctx.model && { provider: ctx.model.provider, model: ctx.model.id };
			const mapped = route && runtime?.reverseMap(route, getBaseModel().currentLogicalIdentity());
			if (!runtime || !mapped || mapped.kind !== "one") {
				reportFailure(ctx, "slate: pause remains active. Choose a permitted model, then run /slate resume.");
				return false;
			}
		}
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
		await deliverKickoff(ctx, (message, options) => { pi.sendMessage(message, options); });
		return true;
	};
	return { startHandoff, startHardHandoff, endReset, acceptNormalHandoff, ownsNormalReset,
		requestHandoff, clearHandoffRequest, refuseDuringReset, resume, takeSummaryVisibility, effectiveContextBudget };
}
