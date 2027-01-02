/**
 * Worker sessions: in-process pi SDK AgentSessions with the recursion guard.
 *
 * A worker loads NO skills, prompt templates, or themes (DefaultResourceLoader
 * no* options), and by default no project or discovered extensions. Slate
 * supplies internal reminder, step, nested-call lifecycle, and codemode components. The structural excludeTools guard
 * keeps orchestrator tools out (depth-1 guard). It inherits the HOST session's
 * project-trust state via an explicit SettingsManager, so untrusted projects get
 * neither project-local settings nor the project SYSTEM.md override in workers.
 *
 * When the host resolved a `workerExtensions` whitelist (worker-extensions.ts),
 * the loader runs in ALLOWLIST mode: noExtensions STAYS true — so auto-discovery
 * (slate itself included) never runs — while additionalExtensionPaths adds back
 * EXACTLY the resolved units and nothing else. The depth-1 guard is STRUCTURAL
 * (SE20): createAgentSession is given an excludeTools denylist of slate's
 * dispatch tools (thread/threads/episode), and the SDK re-applies that denylist
 * on every tool-registry refresh, so no worker can call them no matter when or
 * by whom they are registered — even a deferred before_agent_start registration.
 * The resolver's load-scoped barriers plus a best-effort post-load scan (RG2
 * below) additionally reject a unit that shadows a pi BUILT-IN at load time; a
 * deferred built-in shadow cannot be prevented from slate's side, exactly as it
 * cannot be for any extension in the host session.
 * Load units are ABSOLUTE paths (package directories or entry files), NEVER npm/
 * git specs (AD20): a spec resolves at temporary scope against a separate install
 * root, which would not reuse the host's installed copy and would attempt a
 * network install.
 *
 * Worker conversations persist under
 * <config dir>/slate/<runtime folder>/threads/*.jsonl (CONFIG_DIR_NAME, ".pi" by default)
 * and are reopened via SessionManager.open.
 */

import { statSync, truncateSync } from "node:fs";
import { resolve } from "node:path";
import {
	CONFIG_DIR_NAME,
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	SessionManager,
	SettingsManager,
	type ExtensionContext,
	type ExtensionFactory,
	type ModelRegistry,
	type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { defaultArtifactFolder, ensureRuntimeDirectory } from "./slate-files.ts";
import { sanitizeForNotify } from "./notify.ts";
import { permitsSlateConfig } from "./config.ts";
import { REVIEW_WRITE_SCOPE_DOC } from "./paths.ts";
import { loadPromptDocs } from "./prompt-docs.ts";
import type { LogicalModelEffort } from "./logical-model-definitions.ts";
import type { RecoveryCandidate } from "./logical-model-recovery.ts";
import { createWorkerReminderRuntime } from "./worker-reminder.ts";
import { createWorkerStep, WORKER_STEP_COMPONENT, WORKER_STEP_SOURCE, WORKER_STEP_TOOL } from "./worker-step.ts";
import { WORKER_WRITING_GUIDANCE, WRITING_REMINDER_HEADER } from "./writing-reminder.ts";
import { createWorkerNestedLifecycle } from "./worker-nested-lifecycle.ts";
import { describeSpecDefect, splitModelSpec, type SlateConfig, type ThreadType } from "./state.ts";
import { OWNED_SCRIPT_TOOLS, PI_BUILTIN_TOOL_NAMES, SLATE_TOOL_NAMES } from "./worker-extensions.ts";
import { createWorkerScripts, SCRIPT_TRANSCRIPT_TYPE, type ScriptFact, type WorkerScripts } from "./worker-scripts.ts";
import { bindWorkerScripts, type WorkerActionTiming } from "./worker-script-host.ts";
import { isTranscriptPiTool } from "./transcript-rows.ts";

export type WorkerSession = Awaited<ReturnType<typeof createAgentSession>>["session"] & {
	workerReminderHandledToolResult(): boolean;
	workerScripts?: WorkerScripts;
	workerHasQueuedWork?(): boolean;
	/** Close extension-managed Pi operation admission before terminal settlement. */
	closeManagedOperations(cause?: "limit" | "stop"): void;
	/** Abort and join startup, admitted operations, and Pi idle state. */
	settleManagedOperations(): Promise<void>;
	/** Test and diagnostics view. Settled operations are removed immediately. */
	activeManagedOperationCount(): number;
	/** First failed admitted operation or Pi command after the startup boundary. */
	includedOperationFailure(): string | undefined;
	/** Start a new action without attributing completed startup work to it. */
	resetIncludedOperationFailure(): void;
	/** Emit worker session_shutdown once, then dispose even when a handler fails. */
	shutdownWorker(): Promise<void>;
};

type OpenedWorkerSession = WorkerSession & {
	isWorkerStepCall(name: unknown, parent?: unknown): boolean;
	workerReminderCompletedTurn: ReturnType<typeof createWorkerReminderRuntime>["completedTurn"];
};

export const DEFAULT_WORKER_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

/** Thread types that receive the reviewer charter and require findings structure. */
export const JUDGEMENT_THREAD_TYPES = ["reviewer", "adversarial"] as const satisfies readonly ThreadType[];

export function isJudgementThreadType(type: unknown): type is (typeof JUDGEMENT_THREAD_TYPES)[number] {
	return (JUDGEMENT_THREAD_TYPES as readonly unknown[]).includes(type);
}

// pi-ai 1.10.0 declares this value in
// @earendil-works/pi-ai/dist/api/openai-prompt-cache.js. pi's extension loader
// aliases the package root to dist/core/extensions/pi-ai-extension-view.js,
// which re-exports compat. This file alias prevents safe deep-subpath imports.
// The node test pins this copy to pi-ai's declaration.
export const OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH = 64;

// Configuration permission controls whether workers receive writing guidance.
// Reviewer and adversarial workers receive the reviewer evidence charter.
export const WORKER_PREAMBLE = [
	"You are a worker thread executing ONE bounded action for an orchestrator.",
	"Do the action fully, then stop.",
	"Issue all independent tool calls simultaneously in one worker turn.",
	"Use separate turns only when results depend on each other or conflict.",
	"The harness runs calls issued in one turn at the same time. Cumulative token cost grows with the square of the number of turns because each turn resends the conversation history.",
	"Your final message must state: what you did, what you found, files you touched,",
	"and anything the orchestrator must know.",
	"When codemode is available, use one script to run independent tool calls together, chain dependent calls, or filter large output.",
	"Keep large intermediate data, such as copied text, in script variables instead of the context.",
	"Pi waits for script capacity. A script that did not start caused no tool effects. You may submit it again. A script that started may already have caused tool effects. Check the available execution evidence before you act. Do not blindly repeat calls that already ran.",
	"Codemode waits up to 10 seconds. Longer scripts return a number and send the result in a hidden message. Four scripts can hold slots. Call codemode_cancel directly with a returned number for a running script.",
	"Set heartbeatMinutes to 1–15 whole minutes. Choose a heartbeat interval that fits the script and the action limit. If the last line stays the same, check that the event you await can still occur. A heartbeat can show output the script filters.",
	"At 80 percent of the action limit, a warning asks you to finish or report. At the limit, a notice asks you to check and clean up the work. Report what is done, what remains and how much more time you need.",
	"Report in a text response without tool calls after scripts stop running and results arrive.",
	"A script run by Slate's codemode tool can itself call only active tools. Another tool it calls, such as an MCP gateway, may forward to a deferred tool.",
].join(" ");

export { WORKER_DESIGN_SCOPE_EXCEPTION, WORKER_WRITING_GUIDANCE } from "./writing-reminder.ts";

export const REVIEWER_CHARTER = `- Trace, don't guess: cite evidence from code actually read (file:line
  or diff hunk) for every claim about behavior. Read third-party /
  library code instead of assuming its semantics.
- Enumerate the cases along the changed execution paths that are in
  scope (branches, error paths, boundary values). Mark each case as
  checked or explicitly out of scope, and state the coverage gaps. For
  prose, enumerate the affected audiences, reader tasks, claims,
  definitions, cross-references, examples, exceptions, and boundary
  conditions instead of execution paths.
- Back every defect claim (blocker or major) with a concrete
  counterexample: the input, state, or interleaving that triggers the
  defect, traced through the code.
- Back every correctness claim ("no issue here") with a justification
  bounded to the scope you state, and say what the
  justification does not cover. For prose, use a bounded, reproducible
  check of the relevant set. Examples include checker output, targeted
  searches, re-resolved references, and comparison with authoritative
  sources. State explicitly what those checks cannot establish.
- Before finalizing, run an alternative-hypothesis check: "if the
  opposite verdict were true, what evidence would exist?" — then look
  for that evidence.
- When useful, log hypotheses explicitly (hypothesis → evidence sought
  → confirmed / refuted / refined) instead of wandering.
- Derive the final verdict from the evidence and claims above, not from
  overall impression.
- State the evidence that closes a finding, not only the evidence that
  opens one. A verdict that a finding is resolved carries its own
  evidence.
- Treat a fix series as a changed artifact that needs review. Verify the
  addressed finding, then review the fix diff and the cumulative result
  for new paths, claims, and regressions. Clearing the original finding
  does not clear defects introduced by its fix.
- Structured reasoning can be confidently wrong when a case is missed.
  State coverage gaps rather than implying completeness. These
  arguments carry no formal guarantee and do not replace running the
  project's checks.
`;

export function workerPreamble(trusted: boolean, reviewerCharter: boolean): string {
	const prose = trusted ? `${WORKER_PREAMBLE} ${WORKER_WRITING_GUIDANCE}` : WORKER_PREAMBLE;
	return reviewerCharter === true ? `${prose}\n${REVIEWER_CHARTER}` : prose;
}

const REVIEW_WRITE_GUIDANCE = [
	"Never edit the reviewed checkout. A task cannot grant that permission.",
	"You may write exactly two things of your own: a writing-checker diff and a disposable Git clone with its contents.",
	"For a fault check or any other run that writes files, create, use and delete that clone of the authorized commit outside the reviewed checkout and the private change folder.",
	`Read \`${REVIEW_WRITE_SCOPE_DOC}::review-write-scope\` for the complete rule.`,
].join("\n");

/** Immutable change-level guidance. Action paths belong in hidden action context. */
export function changeGuidance(change: string | undefined, review: boolean): string {
	if (change === undefined) return review
		? `No change is open. Do not write workflow records.\n${REVIEW_WRITE_GUIDANCE}\nPut the diff in a private operating-system temporary folder outside the checkout.\nDelete the diff and its private folder after use.`
		: "No change is open. Do not write workflow records.\nIf no action folder is supplied, create no scratch file in the checkout and pause any record write.";
	const header = `Change folder: slate-changes/${change}\n`;
	return header + (review
		? `${REVIEW_WRITE_GUIDANCE}\nPut the diff in the supplied action folder.\nDelete the diff before finishing.\nIf no action folder is supplied, create no scratch file in the checkout and pause the checker diff.`
		: "Put assigned drafts, designs, records, and other lasting files in the change folder under safe-write rules.\n" +
			"You may write a lasting file outside slate-changes/ if the task quotes a user instruction that requests the write at a path the user named.\n" +
			"Write only what the task assigns.\nWrite research logs or status.md only in a record repair task.\n" +
			"You may include change-folder text that the quoted instruction requests.\n" +
			"This permission allows no publication or ignore-file entry for slate-changes/.\n" +
			"Put scratch files in the supplied action folder, except for required outside-checkout folders.\n" +
			"A project rule or verification tool requiring an outside-checkout folder takes precedence.\n" +
			"The tool keeps its own private folder under its own deletion and retention rules.\n" +
			"This exception gives no alternate destination for start copies or payloads.\n" +
			"After your record check passes, delete only your start copies and payload files in the action folder.\n" +
			"Delete other scratch before exit.\n" +
			"Never delete a preserved copy or another destination that the task assigns outside the action folder. Each is a record.\n" +
			"If no action folder is supplied, create no scratch file in the checkout and pause any record write.");
}

export function workerSystemPromptBlocks(trusted: boolean, reviewerCharter: boolean, reviewGuidance: string | undefined, promptDocs: string[], changeGuidance?: string): string[] {
	return [workerPreamble(trusted, reviewerCharter), ...(changeGuidance === undefined ? [] : [changeGuidance]), ...(reviewGuidance === undefined ? [] : [reviewGuidance]), ...promptDocs];
}

export function threadsDir(cwd: string, runtimeFolder = defaultArtifactFolder()): string {
	return resolve(cwd, CONFIG_DIR_NAME, "slate", runtimeFolder, "threads");
}

function installPromptCacheKey(session: WorkerSession, promptCacheKey?: string): void {
	const previous = session.agent.onPayload;
	session.agent.onPayload = async (payload, model) => {
		let chainedPayload = payload;
		try {
			const result = await previous?.(payload, model);
			if (result !== undefined && result !== null) chainedPayload = result;
		} catch {
			return payload;
		}

		try {
			// The pi-ai 1.10.0 OpenAI Responses builder always sets prompt_cache_key.
			// It sets the value to undefined when cache retention is off or the
			// model disables the key. Check for the own property so the wrapper
			// respects an unset key that the builder supplied.
			const platformDisabledCache =
				typeof payload === "object" &&
				payload !== null &&
				Object.prototype.hasOwnProperty.call(payload, "prompt_cache_key") &&
				(payload as Record<string, unknown>).prompt_cache_key === undefined;
			const chainedDisabledCache =
				typeof chainedPayload === "object" &&
				chainedPayload !== null &&
				Object.prototype.hasOwnProperty.call(chainedPayload, "prompt_cache_key") &&
				(chainedPayload as Record<string, unknown>).prompt_cache_key === undefined;
			if (
				promptCacheKey === undefined ||
				model.api !== "openai-responses" ||
				platformDisabledCache ||
				chainedDisabledCache ||
				Array.from(promptCacheKey).length > OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH ||
				typeof chainedPayload !== "object" ||
				chainedPayload === null
			) {
				return chainedPayload;
			}
			(chainedPayload as Record<string, unknown>).prompt_cache_key = promptCacheKey;
			return chainedPayload;
		} catch {
			return chainedPayload;
		}
	};
}

/** The SDK's own stream-function type, read off the session so slate cannot drift from it. */
type WorkerStreamFunction = WorkerSession["agent"]["streamFunction"];

export const WORKER_REQUEST_CONTRACT_ERROR = "Slate route contract violation.";
export const WORKER_REQUEST_STOP_ERROR = "Slate did not send the request because it was cancelled or its action had ended.";
const WORKER_LIFECYCLE_CLOSED_ERROR = "Slate worker lifecycle is closed.";

export interface WorkerRequestContract {
	/** Aborted exactly once when lifecycle ownership ends. */
	readonly invalidationSignal: AbortSignal;
	readonly ownerSignal?: AbortSignal;
	expect(candidate: Pick<RecoveryCandidate, "provider" | "model" | "effort">): void;
	invalidate(): void;
	requestStarted(): boolean;
	latestAccepted(): { model: { provider: string; id: string }; effort: LogicalModelEffort } | undefined;
	/**
	 * The refusal message of this action, when one attempted request was refused.
	 *
	 * The owner of the action reads this at one place instead of watching each
	 * event position. A caller cancellation is not a refusal, because the caller
	 * asked for the stop. A lifecycle invalidation that no request reached is not
	 * a refusal either, because no request was attempted.
	 *
	 * The first refused request is TERMINAL for its action: `accept` blocks every
	 * later request of the same owner, including a request that carries the pair
	 * the owner now expects.
	 */
	refusal(): string | undefined;
	timing?: WorkerActionTiming;
	accept<T>(
		model: { provider?: unknown; id?: unknown },
		reasoning: unknown,
		signal: AbortSignal | undefined,
		handoff: () => T,
	): T;
}

/** One action-local request owner. It stores request start and the latest accepted pair. */
export function createWorkerRequestContract(ownerSignal?: AbortSignal, onRefusal?: (reason: string) => void, timing?: WorkerRequestContract["timing"]): WorkerRequestContract {
	let active = true;
	let expected: { provider: string; model: string; effort: LogicalModelEffort } | undefined;
	let latest: { model: { provider: string; id: string }; effort: LogicalModelEffort } | undefined;
	let refused: string | undefined;
	let requestStarted = false;
	const invalidation = new AbortController();
	const fail = (): never => { throw new Error(WORKER_REQUEST_CONTRACT_ERROR); };
	// One attempted request was blocked here. The message is constant, so a later
	// refusal cannot replace the first one with different text.
	const refuse = (): never => {
		refused = WORKER_REQUEST_CONTRACT_ERROR;
		onRefusal?.(refused);
		return fail();
	};
	return {
		invalidationSignal: invalidation.signal,
		ownerSignal,
		timing,
		expect(candidate) {
			if (!active) fail();
			expected = { provider: candidate.provider, model: candidate.model, effort: candidate.effort };
		},
		invalidate() {
			if (!active) return;
			active = false;
			expected = undefined;
			invalidation.abort();
		},
		requestStarted() {
			return requestStarted;
		},
		latestAccepted() {
			return latest === undefined ? undefined : { model: { ...latest.model }, effort: latest.effort };
		},
		refusal() {
			return refused;
		},
		accept(model, reasoning, signal, handoff) {
			const actualEffort = reasoning === undefined ? "off" : reasoning;
			const current = expected;
			// Caller cancellation keeps its own identity and records no refusal.
			if (ownerSignal?.aborted === true || signal?.aborted === true) return fail();
			// TERMINAL LATCH: one refused request ends this action. A later request may
			// not continue it, not even with the pair this owner now expects, and
			// whichever position or continuation sends it. The recorded refusal and the
			// latest accepted pair both stay unchanged.
			if (refused !== undefined) return fail();
			if (!active || current === undefined) return refuse();
			if (model.provider !== current.provider || model.id !== current.model || actualEffort !== current.effort) return refuse();
			requestStarted = true;
			const value = handoff();
			latest = {
				model: { provider: current.provider, id: current.model },
				effort: current.effort,
			};
			return value;
		},
	};
}

function workerRequestOptions(
	options: Parameters<WorkerStreamFunction>[2],
	ownerSignal: AbortSignal | undefined,
): Parameters<WorkerStreamFunction>[2] {
	if (ownerSignal === undefined) return options;
	return { ...options, signal: options?.signal ? AbortSignal.any([options.signal, ownerSignal]) : ownerSignal };
}

/**
 * Check every worker request at Pi's stream function. The stream options carry
 * the request signal. The onPayload callback does not receive that signal, and
 * history compaction and branch summaries call the stream function without that callback.
 *
 * Pi marks its runtime stream function so summaries can skip credential
 * resolution. This wrapper does not carry the mark. Pi resolves the summary
 * credential and passes it as apiKey. Issue #591 tracks this behavior.
 */
export function installWorkerRequestContract(session: WorkerSession, contract: WorkerRequestContract): void {
	const previous: WorkerStreamFunction = session.agent.streamFunction;
	session.agent.streamFunction = (model, context, options) => {
		contract.timing?.checkDeadline();
		const signal = options?.signal;
		if (signal?.aborted === true || contract.ownerSignal?.aborted === true || contract.invalidationSignal.aborted) {
			throw new Error(WORKER_REQUEST_STOP_ERROR);
		}
		return contract.accept(model, options?.reasoning, signal, () => previous(model, context, workerRequestOptions(options, contract.ownerSignal)));
	};
}

/**
 * Resolve a "provider/id" model string against the registry; throws a clear error
 * if unknown. Validation and splitting are the shared helpers (CQ2), so the
 * message now names WHY a spec is malformed — including invisible characters,
 * which an "unknown model" error could never have explained.
 */
export function resolveModel(ctx: ExtensionContext, spec: string) {
	const parts = splitModelSpec(spec);
	if (!parts) throw new Error(`Invalid model spec "${spec}" — ${describeSpecDefect(spec)}`);
	const model = ctx.modelRegistry.find(parts.provider, parts.id);
	if (!model) throw new Error(`Unknown model "${spec}" — not found in the model registry`);
	return model;
}

function providerInheritanceError(providerId?: string): Error {
	const suffix = providerId === undefined ? "" : ` for provider "${sanitizeForNotify(providerId, 80)}"`;
	return new Error(`slate: worker provider inheritance failed${suffix}. No provider configuration details were reported.`);
}

/**
 * Copy host extension provider registrations that the constructed worker did
 * not realize itself. The registered-provider roster is the public union of
 * native and config registrations. Built-in providers are outside that roster,
 * so a host extension override of a built-in still crosses this boundary.
 *
 * @internal
 * Internal helper. Direct imports are not a supported interface.
 */
export function inheritHostProviderRegistrations(
	host: Pick<
		ModelRegistry,
		"getRegisteredProviderIds" | "getRegisteredProviderConfig" | "getRegisteredNativeProvider"
	>,
	worker: ModelRuntime,
): void {
	let hostIds: readonly string[];
	try {
		hostIds = host.getRegisteredProviderIds();
	} catch {
		throw providerInheritanceError();
	}

	let workerIds: Set<string>;
	let providerIds: string[];
	try {
		workerIds = new Set(worker.getRegisteredProviderIds());
		providerIds = [...new Set(hostIds)];
		if (providerIds.some((providerId) => typeof providerId !== "string" || providerId.trim() === "")) {
			throw providerInheritanceError();
		}
		providerIds.sort();
	} catch {
		throw providerInheritanceError();
	}

	for (const providerId of providerIds) {
		if (workerIds.has(providerId)) continue;

		try {
			const native = host.getRegisteredNativeProvider(providerId);
			const config = native === undefined ? host.getRegisteredProviderConfig(providerId) : undefined;
			if (native !== undefined) worker.registerNativeProvider(native);
			else if (config !== undefined) worker.registerProvider(providerId, config);
			else throw providerInheritanceError(providerId);

			const registered = new Set(worker.getRegisteredProviderIds());
			const copiedFormIsPresent = native !== undefined
				? worker.getRegisteredNativeProvider(providerId) === native
				: worker.getRegisteredProviderConfig(providerId) !== undefined;
			const compositionError = worker.getError()?.includes(`Provider "${providerId}":`) === true;
			if (!registered.has(providerId) || !copiedFormIsPresent || worker.getProvider(providerId) === undefined || compositionError) {
				throw providerInheritanceError(providerId);
			}
			workerIds.add(providerId);
		} catch {
			throw providerInheritanceError(providerId);
		}
	}
}

// One load result belongs to this opener module, including a rejected import.
let workerCodemodeLoad: Promise<typeof import("./worker-codemode.ts")> | undefined;

export type WorkerCleanupReport = (operation: "worker extension shutdown" | "worker session disposal", error: unknown) => void;

export async function openWorkerSession(opts: {
	ctx: ExtensionContext;
	sessionFile?: string; // resume when provided, else create new under this runtime folder
	runtimeFolder?: string;
	// Episode and observation paths do not belong here. Their shared artifact writer owns persistence.
	model?: string; // "provider/id"
	tools?: string[];
	promptDocs?: string[]; // role-guideline doc paths, cwd-relative (default none)
	config?: SlateConfig; // loader identity permits home-only settings without project trust
	extensionPaths?: string[]; // absolute worker-extension load units (package dirs or entry files); default none
	extensionToolNames?: string[]; // host-selected names, including tools registered during host session_start
	reviewerCharter?: boolean; // thread-role decision from ThreadManager; only literal true enables the charter
	reviewGuidance?: string; // complete selected implementation instructions, loaded before thread creation
	changeGuidance?: string; // immutable captured change-level rules, without an action path
	promptCacheKey?: string; // the main session's shared OpenAI Responses cache-routing key
	requestContract?: WorkerRequestContract; // action-local expected pair and accepted attribution
	/** Internal test seam for the fixed nested-settlement diagnostic interval. */
	testOnlyNestedWarningMs?: number;
	testOnlyScriptSchedule?: Parameters<typeof createWorkerScripts>[1];
	testOnlyHeartbeatClock?: Parameters<typeof createWorkerScripts>[5];
	recordScript?: (fact: ScriptFact) => void;
	recordScriptToolFailure?: (name: string, script?: number) => void;
	recordScriptNested?: (name: string, failed: boolean) => void;
	onStep?: (label: string, longDescription: string) => void;
	report?: (message: string) => void; // lifecycle failures visible to the dispatch and host
	reportCleanup?: WorkerCleanupReport;
	onCreated?: (session: OpenedWorkerSession) => void; // publish ownership and install capture before session_start begins
	deferShutdownOnOpenFailure?: boolean; // ThreadManager persists captured startup facts before shutdown
}): Promise<OpenedWorkerSession> {
	const { ctx } = opts;
	const agentDir = getAgentDir();

	// Trust propagation (mirrors vanilla pi's runtime SettingsManager): when no
	// settingsManager is passed, the SDK default-constructs one with
	// projectTrusted=true, which would make workers honor project-local
	// settings and the <config dir>/SYSTEM.md override even in projects the
	// user has NOT trusted. Carry the host session's actual trust decision into
	// both the resource loader and the session.
	//
	// READ-ONLY view (AF8/AF9): pi 1.10.0 keeps ordinary session.setModel and
	// setThinkingLevel calls inside the session. Slate requests no persistence.
	// This storage protects global settings from calls with persist:true and
	// from hosts that persist switches. A file-backed manager would save those
	// explicit writes as global defaults, including a worker's failover choice.
	// Snapshot the settings once and serve them through a custom SettingsStorage.
	// Its withLock discards the callback's return value, which drops writes.
	// persistScopedSettings returns the new JSON through that callback.
	// Reads, merge semantics and trust gating match a file-backed manager.
	//
	// CN4: a throwaway file-backed SettingsManager takes the snapshot under pi's
	// settings lock. Pi holds that lock during its non-atomic settings writes.
	// A call with persist:true or a direct SettingsManager setter can write
	// global defaults. An unlocked read could capture an incomplete write.
	// The throwaway manager reads under the lock and handles read errors.
	// Its per-scope snapshots become JSON for the storage below.
	// fromStorage parses and migrates that JSON again without changing it.
	// The throwaway manager never writes because no caller invokes its setters.
	const trusted = ctx.isProjectTrusted();
	const snapshot = SettingsManager.create(ctx.cwd, agentDir, { projectTrusted: trusted });
	// Pi's background warmer bypasses agent.streamFunction and therefore Slate's
	// request admission. Disable it before session creation in this worker-only
	// global view. Project overrides cannot enable this global-only setting.
	const globalJson = JSON.stringify({ ...snapshot.getGlobalSettings(), cacheWarming: "off" });
	const projectJson = JSON.stringify(snapshot.getProjectSettings());
	const settingsManager = SettingsManager.fromStorage(
		{
			withLock(scope, fn) {
				fn(scope === "global" ? globalJson : projectJson); // return discarded → writes dropped
			},
		},
		{ projectTrusted: trusted },
	);

	// Role-guideline doc content is captured when this session object is
	// created: a live session keeps its system prompt until disposed; a
	// thread reopened later (e.g. after a pi restart) re-reads the docs at
	// their then-current content. Blocks go in separator-free — pi core
	// joins appendSystemPrompt entries with "\n\n". A standalone caller still
	// needs project trust. Only the loader can authorize a home-only view.
	const configPermitted = permitsSlateConfig(opts.config, trusted);
	const docPaths = trusted ? opts.promptDocs : opts.config?.workerPromptDocs;
	const promptDocs = configPermitted ? loadPromptDocs(ctx.cwd, docPaths ?? []) : [];
	// Absolute units come from the host resolver, never from JSON path fields.
	// Pi still controls which extensions are present in the host registry.
	const extensionPaths = configPermitted ? (opts.extensionPaths ?? []) : [];
	const step = createWorkerStep(opts.onStep);
	let stepAvailable = () => false;
	const workerReminder = createWorkerReminderRuntime(configPermitted ? {
		interval: opts.config?.writing?.remindTurns,
		standalone: `${WRITING_REMINDER_HEADER}\n\n${WORKER_WRITING_GUIDANCE}`,
	} : undefined, { isCall: step.isCall, available: () => stepAvailable() });
	const warn = (msg: string, notifyHost = false) => {
		let retained = false;
		try {
			if (opts.report) { opts.report(msg); retained = true; }
		} catch { /* fall back when the report sink rejects the warning */ }
		if ((!opts.report || notifyHost) && ctx.hasUI) {
			try { ctx.ui.notify(msg, "warning"); return; } catch { /* a replaced host context can reject notification */ }
		}
		if (!retained) {
			try { console.warn(msg); } catch { /* no remaining reporting channel */ }
		}
	};
	const reportCleanup: WorkerCleanupReport = (operation, error) => {
		if (!opts.reportCleanup) return;
		try {
			void Promise.resolve(opts.reportCleanup(operation, error)).catch(() => {});
		} catch { /* A report failure must not interrupt cleanup. */ }
	};
	let scriptHost: ReturnType<typeof bindWorkerScripts> | undefined;
	const scripts = createWorkerScripts(fact => opts.recordScript?.(fact), opts.testOnlyScriptSchedule,
		owner => scriptHost?.releaseOwner(owner), warn, opts.recordScriptToolFailure, opts.testOnlyHeartbeatClock, opts.requestContract?.timing?.checkDeadline,
		entry => {
			const leaf = sessionManager.getLeafId();
			if (leaf === null) throw new Error("A script record requires an active conversation.");
			const file = sessionManager.getSessionFile();
			const size = file === undefined ? undefined : statSync(file).size;
			try { sessionManager.appendCustomEntry(SCRIPT_TRANSCRIPT_TYPE, entry); }
			catch (error) {
				if (file !== undefined && size !== undefined) {
					try { truncateSync(file, size); }
					catch { /* Report the original write error even if the file cannot be restored. */ }
				}
				throw error;
			}
			// Keep display records out of the active conversation and compaction input.
			sessionManager.branch(leaf);
		});
	const nestedLifecycle = createWorkerNestedLifecycle(message => warn(message, true), opts.testOnlyNestedWarningMs,
		scripts.owns, scripts.pendingNested);
	let codemodePath: string | undefined;
	let codemodeName: string | undefined;
	let codemodeFactory: ExtensionFactory | undefined;
	let codemodeFailure: unknown;
	try {
		if (!workerCodemodeLoad) workerCodemodeLoad = import("./worker-codemode.ts");
		const codemode = await workerCodemodeLoad;
		if (codemode.WORKER_CODEMODE_COMPONENT_NAME !== "slate-worker-codemode"
			|| typeof codemode.createWorkerCodemodeComponent !== "function") {
			throw new Error("Invalid worker codemode component exports");
		}
		const factory = codemode.createWorkerCodemodeComponent(warn, {
			scripts,
			context: (owner, signal) => {
				if (!scriptHost) throw new Error("Pi worker script host is unavailable");
				return scriptHost.context(owner, signal);
			},
			attachEvidence: (owner, id) => scriptHost?.attachEvidence(owner, id),
		});
		if (typeof factory !== "function") throw new Error("Invalid worker codemode component factory");
		codemodeName = codemode.WORKER_CODEMODE_COMPONENT_NAME;
		codemodePath = `<inline:${codemodeName}>`;
		codemodeFactory = factory;
	} catch (error) {
		codemodeFailure = error;
	}
	const loader = new DefaultResourceLoader({
		cwd: ctx.cwd,
		agentDir,
		settingsManager,
		// Recursion guard (D7): auto-discovery stays OFF. additionalExtensionPaths
		// runs the loader in allowlist mode — noExtensions keeps every
		// auto-discovered extension out (slate included) while these absolute units
		// are the only ones added back (AD20 — see the module header on why paths,
		// never specs). undefined when empty so the default worker is untouched.
		noExtensions: true,
		additionalExtensionPaths: extensionPaths.length > 0 ? extensionPaths : undefined,
		extensionFactories: [
			{ name: WORKER_STEP_COMPONENT, factory: step.extension, hidden: true },
			{
				name: "slate-worker-reminder",
				factory: workerReminder.extension,
				hidden: true,
			},
			...(codemodeFactory === undefined ? [] : [{
				name: codemodeName!,
				factory: codemodeFactory,
				hidden: true,
			}]),
			{
				name: "slate-worker-nested-lifecycle",
				factory: nestedLifecycle.extension,
				hidden: true,
			},
		],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		// Writing guidance follows permitted Slate settings. The reviewer
		// charter is not trust-gated because it is slate's own constant.
		appendSystemPrompt: workerSystemPromptBlocks(configPermitted, opts.reviewerCharter === true, opts.reviewGuidance, promptDocs, opts.changeGuidance),
	});
	await loader.reload();
	const loaded = loader.getExtensions();
	const stepOwner = loaded.extensions?.find(ext => ext.tools?.has(WORKER_STEP_TOOL))?.path;
	// The required component check reports its own loader error.
	for (const err of loaded.errors ?? []) {
		if (err.path === codemodePath) { codemodeFailure = err.error; continue; }
		if (err.path === WORKER_STEP_SOURCE && stepOwner !== undefined && stepOwner !== WORKER_STEP_SOURCE &&
			err.error === `Tool "${WORKER_STEP_TOOL}" conflicts with ${stepOwner}`) continue;
		warn(`slate: worker extension failed to load — ${sanitizeForNotify(String(err.path))}: ${sanitizeForNotify(String(err.error))}`);
	}
	const ownedCodemode = codemodeFailure === undefined && (loaded.extensions ?? []).some(ext =>
		ext.path === codemodePath && ext.tools instanceof Map && OWNED_SCRIPT_TOOLS.every(name => ext.tools.has(name)));

	// Extension tool names actually registered by the whitelisted units — needed
	// both for the collision re-check and for the tools allowlist below. Stays
	// empty (and this whole block is skipped) unless a whitelist was resolved.
	const extensionToolNames: string[] = [];
	if (extensionPaths.length > 0) {
		// Collect the tool names each loaded extension actually registered. Loose
		// cast + Map guard: tolerate a malformed extensions/tools shape (state.ts
		// pattern).
		const collisions: string[] = [];
		for (const ext of loaded.extensions ?? []) {
			const e = ext as unknown as { path?: unknown; tools?: unknown };
			if (!(e.tools instanceof Map)) continue;
			for (const name of e.tools.keys()) {
				if (typeof name !== "string" || name === "") continue;
				extensionToolNames.push(name);
				// LOAD-TIME collision scan (RG2), BEST-EFFORT: it sees only what the
				// extensions registered DURING loader.reload(). A deferred registration
				// (e.g. from a before_agent_start handler on the worker's first prompt)
				// is invisible here — and is equally available to any extension the host
				// session runs, so it is outside slate's control. slate's OWN invariant
				// does NOT rely on this scan: thread/threads/episode are denied
				// structurally by the excludeTools denylist on createAgentSession below
				// (re-applied on every tool-registry refresh), so no worker can call them
				// whenever they are registered. For a pi BUILT-IN there is no such
				// gap-closer (the worker needs the real built-in), so this scan catches a
				// LOAD-TIME shadow and fails the dispatch closed; a deferred shadow cannot
				// be prevented.
				if (SLATE_TOOL_NAMES.includes(name) || PI_BUILTIN_TOOL_NAMES.includes(name) || (OWNED_SCRIPT_TOOLS.includes(name) && e.path !== codemodePath)) {
					const path = typeof e.path === "string" ? e.path : "extension";
					collisions.push(`${sanitizeForNotify(path)} → "${sanitizeForNotify(name)}"`);
				}
			}
		}
		if (collisions.length > 0) {
			// Thrown BEFORE createAgentSession below, so no worker session is leaked.
			throw new Error(
				`slate: refusing to open worker — whitelisted extension(s) register tool(s) that would overwrite a slate or pi built-in tool: ${collisions.join(", ")}`,
			);
		}
	}

	const model = opts.model ? resolveModel(ctx, opts.model) : ctx.model;

	// Pi writes the transcript itself. Check its entire parent chain immediately
	// before passing the folder to Pi, including existing symlinks above threads.
	const sessionManager = opts.sessionFile
		? SessionManager.open(opts.sessionFile)
		: SessionManager.create(ctx.cwd, ensureRuntimeDirectory(ctx.cwd, opts.runtimeFolder ?? defaultArtifactFolder(), "threads"));
	if (opts.sessionFile) {
		// Pi opens the file at its last record. Resume at the saved conversation leaf.
		let leaf = sessionManager.getLeafEntry();
		while (leaf?.type === "custom" && leaf.customType === SCRIPT_TRANSCRIPT_TYPE) {
			if (leaf.parentId === null) {
				sessionManager.resetLeaf();
				break;
			}
			sessionManager.branch(leaf.parentId);
			leaf = sessionManager.getLeafEntry();
		}
	}

	// In pi 1.10.0, createAgentSession creates a ModelRuntime when none is passed.
	// It uses auth.json, models.json and models-store.json under agentDir.
	// SDK creation enables network catalog refresh only with allowModelNetwork.
	// This call supplies no runtime option, so creation uses no network catalog
	// refresh. PI_OFFLINE also disables model-network access.
	const baseTools = opts.tools && opts.tools.length > 0 ? opts.tools : DEFAULT_WORKER_TOOLS;
	const modifierTools = baseTools.every(name => name.startsWith("+") || name.startsWith("-"));
	const isCodemode = (name: string) => OWNED_SCRIPT_TOOLS.includes(name.replace(/^[+-]/, ""));
	const appendedTools = [
		...extensionToolNames,
		...(extensionPaths.length > 0 ? (opts.extensionToolNames ?? []) : []),
	].filter(name => !isCodemode(name));
	if (ownedCodemode) appendedTools.push(...OWNED_SCRIPT_TOOLS);
	appendedTools.push(WORKER_STEP_TOOL);
	const workerTools = [...new Set([
		...baseTools.filter(name => !isCodemode(name) && name !== WORKER_STEP_TOOL &&
			!(modifierTools && /^(?:[+-])slate_step$/.test(name))),
		...appendedTools.map(name => modifierTools ? `+${name}` : name),
	])];
	const { session } = await createAgentSession({
		cwd: ctx.cwd,
		agentDir,
		model: model ?? undefined,
		// Explicit thinkingLevel (AF9): a live failover to a weaker model
		// re-clamps the thinking level and appends thinking_level_change to the
		// worker's session file; on reopen the SDK restores that clamped value
		// (resolution: explicit option > session file > settings default), which
		// would permanently downgrade the thread after the mapped model is
		// abandoned. Passing the settings default explicitly on every open makes
		// the SDK re-clamp against the CURRENT model instead. "medium" mirrors
		// the SDK's DEFAULT_THINKING_LEVEL (not exported).
		thinkingLevel: settingsManager.getDefaultThinkingLevel() ?? "medium",
		// workerTools / the per-dispatch `tools` argument govern the BUILT-IN tools
		// only; pi's allowlist gates extension tools too, so the whitelisted
		// extensions' registered tool names are unioned in (de-duplicated) — without
		// this the extensions would load but stay inert (present in the registry,
		// absent from the active set). Only the owned component can add codemode.
		tools: workerTools,
		// STRUCTURAL depth-1 guard (SE20): slate's dispatch tools are denied to EVERY
		// worker session. excludeTools applies AFTER the allowlist and the SDK
		// re-applies it on every tool-registry refresh, so a tool named
		// thread/threads/episode is filtered out no matter when it is registered
		// (including a deferred before_agent_start registration) — a worker can never
		// re-enter the orchestrator's dispatch surface (D7).
		excludeTools: ownedCodemode ? SLATE_TOOL_NAMES : [...SLATE_TOOL_NAMES, ...OWNED_SCRIPT_TOOLS],
		resourceLoader: loader,
		sessionManager,
		settingsManager,
	});
	let warnedStepCollision = false;
	stepAvailable = () => {
		const owner = session.getAllTools?.().find(tool => tool.name === WORKER_STEP_TOOL)?.sourceInfo.path;
		if (owner !== undefined && owner !== WORKER_STEP_SOURCE && !warnedStepCollision) {
			warnedStepCollision = true;
			warn(`slate: ${WORKER_STEP_TOOL} belongs to worker extension ${sanitizeForNotify(owner)}. Slate's step tool is unavailable.`);
		}
		return owner === WORKER_STEP_SOURCE && session.getActiveToolNames().includes(WORKER_STEP_TOOL);
	};
	const ownsScriptTool = (name: string) => session.getAllTools().some(tool => tool.name === name && tool.sourceInfo.path === codemodePath);
	const scriptToolsReady = () => ownedCodemode && OWNED_SCRIPT_TOOLS.every(name =>
		session.getActiveToolNames().includes(name) && ownsScriptTool(name));
	const missingScriptTools = () => {
		const reason = codemodeFailure instanceof Error ? codemodeFailure.message : String(codemodeFailure ?? "Slate must own active codemode and codemode_cancel tools");
		return new Error(`slate: required worker script tools are unavailable — ${sanitizeForNotify(reason)}`);
	};
	let lifecyclePhase: "startup" | "running" | "shutdown" = "startup";
	let firstTaskPrepared = false;
	let scriptToolRefusal: Error | undefined;
	let warnedScriptLoss = false;
	// Hidden declarations leave the tools active. This hook remains installed when both script tools leave the loadout.
	const loadout = session as unknown as {
		_applyToolLoadout?(names: string[]): { name: string }[];
		_hiddenDeclarations: Set<string>;
	};
	const bindLoadout = () => {
		if (typeof loadout._applyToolLoadout !== "function" || !(loadout._hiddenDeclarations instanceof Set)) {
			throw new Error("Pi worker tool loadout is missing _applyToolLoadout or _hiddenDeclarations");
		}
		const applyLoadout = loadout._applyToolLoadout.bind(session);
		loadout._applyToolLoadout = names => {
			const active = applyLoadout(names);
			loadout._hiddenDeclarations.add("bash");
			if (firstTaskPrepared && !warnedScriptLoss && (!active.some(tool => tool.name === "codemode") || !ownsScriptTool("codemode"))) {
				warnedScriptLoss = true;
				warn("slate: codemode became unavailable during the worker action.");
			}
			return active;
		};
	};
	const checkRequestTools = () => {
		if (firstTaskPrepared) return;
		if (!scriptToolsReady()) scriptToolRefusal ??= missingScriptTools();
		if (scriptToolRefusal) throw scriptToolRefusal;
	};
	const prepareRequest = session.agent.prepareRequest?.bind(session.agent);
	session.agent.prepareRequest = async (request, signal) => {
		checkRequestTools();
		const prepared = await prepareRequest?.(request, signal);
		const executable = stepAvailable() ? session.agent.state.tools.find(tool => tool.name === WORKER_STEP_TOOL) : undefined;
		step.capture(executable !== undefined && (prepared?.context ?? request.context).tools?.includes(executable) === true);
		checkRequestTools();
		if (lifecyclePhase === "running") firstTaskPrepared = true;
		return prepared ?? undefined;
	};
	const startupErrors: string[] = [];
	let startupPromise: Promise<void> | undefined;
	let settlementPromise: Promise<void> | undefined;
	let shutdownPromise: Promise<void> | undefined;
	let managedAdmissionOpen = true;
	const activeManagedOperations = new Set<Promise<unknown>>();
	const startupManagedOperations = new Set<Promise<unknown>>();
	let includedFailure: string | undefined;
	const recordIncludedFailure = (reason: string) => {
		includedFailure ??= reason;
	};
	const extensionError = (error: { extensionPath: string; event: string; error: string }) => {
		if (
			!managedAdmissionOpen &&
			(error.event === "send_message" || error.event === "send_user_message") &&
			error.error === WORKER_LIFECYCLE_CLOSED_ERROR
		) return;
		const detail = `${sanitizeForNotify(error.extensionPath)} (${sanitizeForNotify(error.event)}): ${sanitizeForNotify(error.error)}`;
		// Attribute an error to the event that produced it. Host teardown can change
		// lifecyclePhase while an async session_start handler is still running.
		const phase = error.event === "session_start" ? "startup" : lifecyclePhase;
		if (phase === "startup") startupErrors.push(detail);
		if (phase === "running" && error.event === "command") {
			recordIncludedFailure(`slate: worker extension running failed — ${detail}`);
		}
		warn(`slate: worker extension ${phase} failed — ${detail}`);
		if (error.event === "session_shutdown") reportCleanup("worker extension shutdown", error.error);
	};
	const reportSettlementError = (operation: string, error: unknown) =>
		warn(`slate: worker settlement ${operation} failed — ${sanitizeForNotify(error instanceof Error ? error.message : String(error))}`);
	// Record the tool source with the call. A tool name alone does not identify its owner.
	session.subscribe((event) => {
		if (event.type !== "tool_execution_start") return;
		try {
			const { toolName, toolCallId } = event;
			const owner = session.getAllTools().find(tool => tool.name === toolName)?.sourceInfo.path;
			if (isTranscriptPiTool(toolName, owner, ownedCodemode ? codemodePath : undefined) || (toolName === WORKER_STEP_TOOL && owner === WORKER_STEP_SOURCE)) {
				sessionManager.appendCustomEntry("slate-transcript-tool", { toolName, toolCallId });
			}
		} catch (error) {
			try { warn(`Slate could not record a transcript tool source: ${sanitizeForNotify(String(error))}.`); }
			catch { /* Pi must still save the message. */ }
		}
	});
	const workerSession = Object.assign(session, {
		isWorkerStepCall: step.isCall,
		workerReminderHandledToolResult: workerReminder.handledToolResult,
		workerScripts: ownedCodemode ? scripts : undefined,
		workerHasQueuedWork: () => scriptHost?.hasQueue() ?? false,
		workerReminderCompletedTurn: workerReminder.completedTurn,
		closeManagedOperations(cause: "limit" | "stop" = "stop"): void {
			managedAdmissionOpen = false;
			scripts.stop(cause);
			nestedLifecycle.close();
		},
		activeManagedOperationCount(): number {
			return activeManagedOperations.size;
		},
		includedOperationFailure(): string | undefined {
			return includedFailure;
		},
		resetIncludedOperationFailure(): void {
			includedFailure = undefined;
		},
		settleManagedOperations(): Promise<void> {
			if (settlementPromise !== undefined) return settlementPromise;
			settlementPromise = Promise.resolve().then(async () => {
				try { await session.abort(); } catch (error) { reportSettlementError("abort", error); }
				try { await startupPromise; } catch { /* startup failure remains independently visible */ }
				while (activeManagedOperations.size > 0) {
					await Promise.allSettled([...activeManagedOperations]);
				}
				try { await session.waitForIdle(); } catch (error) { reportSettlementError("idle wait", error); }
				try {
					await Promise.all([nestedLifecycle.join(), scripts.join()]);
				} finally { nestedLifecycle.clearWarning(); }
			});
			workerSession.closeManagedOperations();
			nestedLifecycle.startWarning();
			return settlementPromise;
		},
		shutdownWorker(): Promise<void> {
			if (shutdownPromise !== undefined) return shutdownPromise;
			lifecyclePhase = "shutdown";
			shutdownPromise = (async () => {
				await workerSession.settleManagedOperations();
				try {
					await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				} catch (error) {
					warn(`slate: worker extension shutdown failed — ${sanitizeForNotify(error instanceof Error ? error.message : String(error))}`);
					reportCleanup("worker extension shutdown", error);
				} finally {
					try {
						session.dispose();
					} catch (error) {
						warn(`slate: worker session disposal failed — ${sanitizeForNotify(error instanceof Error ? error.message : String(error))}`);
						reportCleanup("worker session disposal", error);
					}
				}
			})();
			return shutdownPromise;
		},
	});
	const managedClosedError = () => new Error(WORKER_LIFECYCLE_CLOSED_ERROR);
	const managedMethods = session as WorkerSession & {
		sendUserMessage?: WorkerSession["sendUserMessage"];
		sendCustomMessage?: WorkerSession["sendCustomMessage"];
	};
	const originalSendUserMessage = managedMethods.sendUserMessage?.bind(session);
	const originalSendCustomMessage = managedMethods.sendCustomMessage?.bind(session);
	const trackManaged = <T>(start: () => Promise<T>): Promise<T> => {
		if (!managedAdmissionOpen) return Promise.reject(managedClosedError());
		let operation: Promise<T>;
		try { operation = start(); } catch (error) { operation = Promise.reject(error); }
		activeManagedOperations.add(operation);
		if (lifecyclePhase === "startup") startupManagedOperations.add(operation);
		void operation.then(
			() => { activeManagedOperations.delete(operation); startupManagedOperations.delete(operation); },
			(error: unknown) => {
				activeManagedOperations.delete(operation);
				startupManagedOperations.delete(operation);
				if (lifecyclePhase === "running") {
					recordIncludedFailure(`included message call failed: ${sanitizeForNotify(error instanceof Error ? error.message : String(error))}`);
				}
			},
		);
		return operation;
	};
	if (originalSendUserMessage !== undefined) {
		session.sendUserMessage = ((...args: Parameters<typeof session.sendUserMessage>) =>
			trackManaged(() => originalSendUserMessage(...args))) as typeof session.sendUserMessage;
	}
	if (originalSendCustomMessage !== undefined) {
		session.sendCustomMessage = ((...args: Parameters<typeof session.sendCustomMessage>) =>
			trackManaged(() => originalSendCustomMessage(...args))) as typeof session.sendCustomMessage;
	}
	if (opts.promptCacheKey !== undefined) installPromptCacheKey(workerSession, opts.promptCacheKey);
	if (opts.requestContract !== undefined) installWorkerRequestContract(workerSession, opts.requestContract);

	// bindExtensions has not installed its listener yet. Keep cleanup errors
	// visible if provider inheritance fails in this partial-startup window.
	const stopEarlyExtensionErrors = typeof session.extensionRunner.onError === "function"
		? session.extensionRunner.onError(extensionError)
		: () => {};
	try {
		// Worker extension registrations flush during AgentSession construction.
		// Compare the realized union only after createAgentSession returns and
		// before extension startup can select a route or issue the first request.
		bindLoadout();
		if (ownedCodemode) scriptHost = bindWorkerScripts(session, scripts, (name, failed) => opts.recordScriptNested?.(name, failed), warn, opts.requestContract?.timing);
		inheritHostProviderRegistrations(ctx.modelRegistry, session.modelRuntime);
	} catch (error) {
		await workerSession.shutdownWorker();
		throw error;
	}
	stopEarlyExtensionErrors();

	let beginStartup!: () => void;
	const startupGate = new Promise<void>((resolve) => { beginStartup = resolve; });
	startupPromise = startupGate.then(async () => {
		// createAgentSession loads extension factories but does not emit session_start.
		// Binding completes startup and refreshes tools registered by those handlers.
		await session.bindExtensions({ mode: "print", onError: extensionError });
		stepAvailable();
		// A startup handler may start a message call without awaiting it. Its
		// follow-up handlers may admit more calls while the startup phase is open.
		// Keep the phase open through Pi idle and drain the whole admitted chain.
		while (true) {
			while (startupManagedOperations.size > 0) {
				await Promise.allSettled([...startupManagedOperations]);
			}
			await session.waitForIdle?.();
			if (startupManagedOperations.size === 0) break;
		}
		if (startupErrors.length > 0) {
			throw new Error(`slate: worker extension startup did not complete: ${startupErrors.join("; ")}`);
		}

		// The selected unit maps are live. Re-scan after session_start so a deferred
		// registration cannot replace a Slate or pi built-in before the first prompt.
		const startupCollisions: string[] = [];
		for (const ext of loaded.extensions ?? []) {
			const candidate = ext as unknown as { path?: unknown; tools?: unknown };
			if (!(candidate.tools instanceof Map)) continue;
			for (const name of candidate.tools.keys()) {
				if (typeof name !== "string" || (!SLATE_TOOL_NAMES.includes(name) && !PI_BUILTIN_TOOL_NAMES.includes(name) && !(OWNED_SCRIPT_TOOLS.includes(name) && candidate.path !== codemodePath))) continue;
				const path = typeof candidate.path === "string" ? candidate.path : "extension";
				startupCollisions.push(`${sanitizeForNotify(path)} → "${sanitizeForNotify(name)}"`);
			}
		}
		if (startupCollisions.length > 0) {
			throw new Error(
				`slate: refusing to start worker — selected extension(s) registered tool(s) during startup that overwrite a slate or pi built-in tool: ${startupCollisions.join(", ")}`,
			);
		}
		checkRequestTools();
		if (shutdownPromise === undefined) lifecyclePhase = "running";
	});
	// The action installs its event capture before session_start can submit work.
	opts.onCreated?.(workerSession);
	beginStartup();
	try {
		await startupPromise;
		return workerSession;
	} catch (error) {
		workerSession.closeManagedOperations();
		await workerSession.settleManagedOperations();
		if (opts.deferShutdownOnOpenFailure !== true) await workerSession.shutdownWorker();
		throw error;
	}
}
