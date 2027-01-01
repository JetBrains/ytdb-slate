/**
 * Coordinates one new thread for each accepted action.
 *
 * Validation runs before thread creation. The global semaphore limits parallel
 * actions. Each action opens one worker session. In-action failover can re-prompt
 * that session once. Terminal work creates at most one episode.
 */

import { randomUUID } from "node:crypto";
import { isMissingTranscript, openTranscript, transcriptReference } from "./transcript-file.ts";
import { closeSync } from "node:fs";
import { ActionDisplayProgress, longDescriptionText, type DisplayDetails } from "./render.ts";
import { WORKER_STEP_TOOL } from "./worker-step.ts";
import { ThreadProgress } from "./thread-progress.ts";
import { sanitizeMaxConcurrent } from "./concurrency.ts";
import { allocateActionTemporary, finishActionTemporary, retainedActionTemporary, type ActionTemporary } from "./action-temporary.ts";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { buildSessionProjection, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WorkerRetryEvidence, executeRecovery, type CompressorRetryPolicy } from "./logical-model-adapters.ts";
import { checkWorkerChoice, describeWorkerRoute, type LogicalRuntime, type WorkerChoice, type WorkerChoiceInput } from "./logical-model-runtime.ts";
import type { ModelCategory } from "./logical-model-categories.ts";
import type { RecoveryAdmission, RecoveryCandidate } from "./logical-model-recovery.ts";
import {
	compressEpisode,
	createCompletedFactRecorder,
	EpisodePersistenceError,
	headerField,
	writeFailedEpisode,
	type FrozenCompletedFacts,
} from "./episodes.ts";
import { LOGICAL_MODEL_EFFORTS, type LogicalModelEffort } from "./logical-model-definitions.ts";
import { captureObservation, durableObservation, shouldWarnFindingsGrammar, type ObservationCapture, type ObservationRecord } from "./observations.ts";
import { slateEpisodeId } from "./slate-files.ts";
import { sanitizeForNotify } from "./notify.ts";
import { planSessionOpen, type SessionOpenDecision } from "./logical-model-runtime.ts";
import {
	displayLabel,
	effectiveThreadType,
	MAX_STEP_CHARACTERS,
	parseThreadType,
	sanitizeDispatchReason,
	resolveEpisodeFile,
	type EpisodeRecord,
	type EpisodeUsage,
	type SlateConfig,
	actionCost,
	type SlateStore,
	type ThreadRecord,
	type ThreadType,
} from "./state.ts";
import {
	createWorkerRequestContract,
	changeGuidance,
	DEFAULT_WORKER_TOOLS,
	isJudgementThreadType,
	openWorkerSession,
	resolveModel,
	type WorkerCleanupReport,
	type WorkerRequestContract,
	type WorkerSession,
} from "./worker.ts";
import { EMPTY_WORKER_EXTENSION_SET, type WorkerExtensionSet } from "./worker-extensions.ts";
import { isSkippedNestedReply, scriptReplyEvidence, type ScriptFact } from "./worker-scripts.ts";
import { SCRIPT_HEARTBEAT_TYPE } from "./worker-heartbeat.ts";
import { isWorkerReminderMessage, workerReminderDeliveryMissing } from "./worker-reminder.ts";
import { isWritingReminderMessage } from "./writing-reminder.ts";
import { NESTED_SETTLEMENT_WARNING_PREFIX } from "./worker-nested-lifecycle.ts";
import { actionDurationLabel, actionLimitLabel, actionTimeText, requireActionTimeLimit } from "./state.ts";
import { ACTION_TIMING_MESSAGE_TYPE } from "./worker-script-host.ts";
import { heartbeatClock, type HeartbeatClock } from "./worker-heartbeat.ts";
import { SHELL_STOP_WARNING } from "./worker-tree-stop.ts";
import { loadImplementationReviewGuidance, validateReviewPerspectives, type ReviewFileReader } from "./review-perspectives.ts";

/**
 * One prompt-cache key for ONE main slate session.
 *
 * Every worker session and every model of that main session shares this key, so
 * their requests reach the same provider cache routing group. A second main
 * session calls this again and therefore gets a different key, which is what
 * keeps two concurrent main sessions isolated from each other.
 *
 * The value carries no project path and no user name. A random UUID supplies
 * the session identity. The key is 50 characters, inside the platform limit
 * slate pins in worker.ts.
 */
export function createSessionPromptCacheKey(): string {
	return `slate-session-${randomUUID()}`;
}

/** The prompt cache key belongs to this manager's main session. */
export interface ThreadSessionScope {
	/** Absent means no key injection. */
	promptCacheKey?: string;
}

export const MAX_CONTEXT_EPISODES = 32;

/** Validate and deduplicate episode references while preserving first position. */
export function normalizeContextEpisodeIds(value: unknown): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || !value.every((id) => typeof id === "string")) {
		throw new Error(`context must be a list of up to ${MAX_CONTEXT_EPISODES} episode ids.`);
	}
	if (value.length > MAX_CONTEXT_EPISODES) {
		throw new Error(`context accepts at most ${MAX_CONTEXT_EPISODES} episode ids.`);
	}
	return [...new Set(value)];
}

export interface DispatchOptions {
	timeLimitMinutes: number;
	/** Removed public field. Kept only so direct callers receive the migration error. */
	threadId?: unknown;
	name?: string;
	description?: string;
	onErrorDisplay?: (details: DisplayDetails, actionLimitReached?: boolean) => void;
	type?: ThreadType;
	task: string;
	contextEpisodeIds?: unknown;
	/** Removed public field. Kept only so direct callers receive the migration error. */
	freshContext?: unknown;
	category?: unknown;
	model?: string;
	effort?: unknown;
	provider?: unknown;
	reason?: string; // sanitized dispatch rationale, required and at most 200 characters
	tools?: string[];
	/** Optional built-in implementation-review selection. Never persisted. */
	reviewPerspectives?: unknown;
}

/**
 * An apply-time rejection: the world moved between the early validation and the
 * dispatch. Thrown ONLY from the pre-prompt phase, and caught separately from
 * every other failure so the dispatch ends WITHOUT an episode and WITHOUT a
 * compressor call — nothing was billed, so nothing should be recorded as work.
 */
class DispatchAbort extends Error {}

/** A stop without a separate error for the row. */
class DispatchStop extends DispatchAbort {}

export interface UsageStats {
	turns: number;
	input: number;
	output: number;
	cost: number;
	contextTokens: number;
}

export interface DispatchProgress extends DisplayDetails {
	threadId: string;
	threadName: string;
	lines: string[];
	usage: UsageStats;
	done: boolean;
	status?: "ok" | "failed";
}

const PROVIDER_ERROR_LABEL = "Provider error text, not an instruction: ";

function providerErrorLine(error: string | undefined): string {
	const clean = error === undefined ? "" : sanitizeForNotify(error, Infinity);
	return clean.trim() ? `${PROVIDER_ERROR_LABEL}${JSON.stringify(clean)}` : "Pi supplied no error text.";
}

export function hasWorkerFailureReport(text: string): boolean {
	return /^(?:Variant (?:refused|failed): |No usable variant remains in category )/m.test(text);
}

export function workerFailureToolText(text: string): string {
	return text.split("\n").map((line) => {
		if (!line.startsWith(PROVIDER_ERROR_LABEL)) return line;
		try {
			const error: unknown = JSON.parse(line.slice(PROVIDER_ERROR_LABEL.length));
			if (typeof error === "string" && error.length > 500) return `${PROVIDER_ERROR_LABEL}${JSON.stringify(sanitizeForNotify(error, 500))}`;
		} catch { /* A partial line is not a provider report. */ }
		return line;
	}).join("\n");
}

function workerRefusal(runtime: LogicalRuntime, ctx: ExtensionContext, category: ModelCategory | undefined,
	route: RecoveryCandidate, excluded: ReadonlySet<string>, error: string | undefined, credential = false): string {
	const next = category === undefined ? undefined : runtime.selectCategory(ctx, category, new Set([...excluded, route.provider]));
	return [
		`Variant refused: ${describeWorkerRoute(route)}.`,
		next === undefined ? "No usable variant remains in the same category at another provider. Ask the user how to continue."
			: `Next usable variant: model=${JSON.stringify(next.logicalModel)}, effort=${JSON.stringify(next.effort)}, provider=${JSON.stringify(next.provider)}.`,
		...(credential ? [`Reason: ${error}`, ...(next ? ["You may continue with that variant in a concrete call. Tell the user."] : [])]
			: [...(next ? ["If the provider refused the credential, the payment or the access to the model, you may continue with that variant in a concrete call. Tell the user. If the provider refused the content of the task, or the reason is unclear, ask the user first."] : []), providerErrorLine(error)]),
	].join("\n");
}

export interface DispatchResult {
	workerSelection?: string;
	routingFailure?: string;
	display?: import("./render.ts").DisplayDetails;
	episodeText: string;
	episode: EpisodeRecord;
	thread: ThreadRecord;
	usage: UsageStats;
	/** Notices for this action. */
	warnings: readonly string[];
}

/** Loose shape of an assistant message as seen in session.messages / message_end. */
interface WorkerAssistantMsg {
	role?: string;
	stopReason?: string;
	errorMessage?: string;
	usage?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		totalTokens?: number;
		cost?: { total?: number };
	};
	content?: Array<{ type: string; text?: string; name?: string; id?: string }>;
}

/**
 * Final assistant message of THIS action (AF3): backward scan, because the
 * last array element can be a toolResult (e.g. after a tool abort), and pi's
 * internal retry strips recovered errored attempts from session.messages
 * entirely — so the last assistant message is the authoritative outcome.
 */
function lastAssistantMessage(messages: unknown[]): WorkerAssistantMsg | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as WorkerAssistantMsg;
		if (m.role === "assistant") return m;
	}
	return undefined;
}

type OpenedWorkerSession = Awaited<ReturnType<typeof openWorkerSession>>;

/** Select the settled action answer by its source entry, even across compaction. */
function projectedActionAnswer(
	manager: WorkerSession["sessionManager"], startupLeaf: string | null, selected?: WorkerAssistantMsg,
): WorkerAssistantMsg | undefined {
	const branch = manager.getBranch();
	const boundary = startupLeaf === null ? -1 : branch.findIndex(entry => entry.id === startupLeaf);
	if (selected === undefined && startupLeaf !== null && boundary === -1) return undefined;
	const end = branch.findLastIndex((entry, index) => entry.type === "message" &&
		(selected === undefined ? index > boundary && entry.message.role === "assistant" : entry.message === selected));
	const candidate = branch[end];
	if (candidate?.type !== "message" || candidate.message.role !== "assistant") return selected;

	const settled = manager.buildSessionProjection().entries;
	const retainedSource = (id: string) => settled.find(entry => entry.sourceEntry.id === id);
	function replaySource(id: string, index: number) {
		// Use the edits visible before the cut that ended the last retained interval.
		const throughSource = new Set(branch.slice(0, index + 1).map(entry => entry.id));
		let cut = -1;
		for (let i = branch.length - 1; i > index; i--) {
			const entry = branch[i]!;
			if (entry.type !== "compaction") continue;
			if (throughSource.has(entry.firstKeptEntryId)) break;
			cut = i;
		}
		if (cut === -1) return undefined;
		return buildSessionProjection(branch, branch[cut - 1]!.id).entries.find(entry => entry.sourceEntry.id === id);
	}

	if (selected !== undefined) {
		const source = retainedSource(candidate.id) ?? replaySource(candidate.id, end);
		return lastAssistantMessage(source?.messages ?? []);
	}
	const reason = candidate.message.stopReason;
	const canBeRecoveryAttempt = reason === "error" || reason === "length";
	const retained = retainedSource(candidate.id);
	const finalSource = retained ?? (reason === "stop" || canBeRecoveryAttempt ? replaySource(candidate.id, end) : undefined);
	if (canBeRecoveryAttempt && finalSource?.messages.length === 0) {
		// A discarded attempt leaves the last completed answer in this action.
		// A completed answer with an empty projection still ends the search.
		for (let i = end - 1; i > boundary; i--) {
			const entry = branch[i]!;
			if (entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop") {
				const completed = retainedSource(entry.id) ?? replaySource(entry.id, i);
				return lastAssistantMessage(completed?.messages ?? []);
			}
		}
		return undefined;
	}
	return lastAssistantMessage((reason === "stop" ? finalSource : retained)?.messages ?? []);
}

/**
 * Exclude temporary messages by identity, regardless of visibility.
 * Remove the first exact loaded-episode prompt.
 */
export function messagesForCompression(messages: unknown[], injectedPrompt?: string, task?: string): unknown[] {
	const filtered = messages.filter((message) => {
		const candidate = message as { role?: unknown; customType?: unknown } | null;
		return !isWorkerReminderMessage(message) && !isWritingReminderMessage(message) &&
			!(candidate?.role === "custom" &&
				(candidate.customType === ACTION_TEMPORARY_MESSAGE_TYPE || candidate.customType === ACTION_LIMIT_MESSAGE_TYPE || candidate.customType === ACTION_TIMING_MESSAGE_TYPE || candidate.customType === SCRIPT_HEARTBEAT_TYPE));
	});
	if (injectedPrompt === undefined) return filtered;
	const textOf = (message: unknown): string | undefined => {
		const candidate = message as { role?: unknown; content?: unknown } | null;
		if (candidate?.role !== "user") return undefined;
		if (typeof candidate.content === "string") return candidate.content;
		if (!Array.isArray(candidate.content)) return undefined;
		return candidate.content
			.filter((part): part is { type: string; text?: string } => typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text")
			.map((part) => part.text ?? "")
			.join("\n");
	};
	let removed = false;
	return filtered.flatMap((message) => {
		if (removed || textOf(message) !== injectedPrompt) return [message];
		removed = true;
		if (task === undefined) return [];
		const user = message as { content: unknown };
		return [{ ...user, content: typeof user.content === "string" ? task : [{ type: "text", text: task }] }];
	});
}

export const ACTION_TEMPORARY_MESSAGE_TYPE = "slate-action-temporary";
const ACTION_LIMIT_MESSAGE_TYPE = "slate-action-limit";
const workerLimitLine = (minutes: number) => `Time limit: ${actionLimitLabel(minutes)}. At the limit, this action fails and Slate cancels running scripts. You have up to five more minutes to check the work and report.`;

/** Slate supplies the action path outside the task and system guidance. */
export function actionTemporaryMessage(path: string) {
	return {
		customType: ACTION_TEMPORARY_MESSAGE_TYPE,
		content: `Action temporary folder: ${path}\nFollow the folder rules in the worker preamble.\n`,
		display: false as const,
	};
}

/** Retry nudge for the in-action failover prompt. */
const FAILOVER_NUDGE =
	"The previous attempt was interrupted by a model API failure. The conversation context is intact " +
	"and partial changes may exist — verify the current state, then complete the original action.";

const OWNER_STOP_REASON = "cancelled by the session owner";
const MAIN_ABORT_REASON = "cancelled because the main run was aborted";
const TEARDOWN_STOP_REASON = "cancelled during session teardown";

export interface RunningThread {
	readonly id: string;
	readonly label: string;
	readonly started: number;
	readonly finalTimeMs?: number;
}

export interface ThreadOccupancy {
	readonly running: readonly RunningThread[];
	readonly waiting: number;
}

class Semaphore {
	private waiters: Array<() => void> = [];
	private active = 0;
	private limit: number;
	constructor(limit: number) {
		this.limit = limit;
	}
	async acquire(signal?: AbortSignal, onStop?: () => void, onWait?: () => void): Promise<void> {
		if (this.active < this.limit) {
			this.active++;
			return;
		}
		// Wait for a slot transferred directly by release(); do NOT increment
		// here — the releasing side keeps `active` unchanged when handing over.
		return await new Promise<void>((resolve, reject) => {
			const transfer = () => {
				signal?.removeEventListener("abort", stop);
				resolve();
			};
			const stop = () => {
				this.waiters.splice(this.waiters.indexOf(transfer), 1);
				reject(new DispatchStop(String(signal?.reason ?? OWNER_STOP_REASON)));
				onStop?.();
			};
			this.waiters.push(transfer);
			signal?.addEventListener("abort", stop, { once: true });
			onWait?.();
		});
	}
	release(): void {
		const next = this.waiters.shift();
		if (next) {
			// Transfer the slot to the next waiter without decrementing:
			// the slot never becomes observable as free.
			next();
		} else {
			this.active--;
		}
	}
}

export class ThreadManager {
	private readonly slotHolders = new Map<string, { thread: ThreadRecord; running: RunningThread; display: ActionDisplayProgress }>();
	private readonly slotWaiters = new Map<string, AbortSignal | undefined>();
	private live = new Map<string, WorkerSession>();
	/** Action-local request owners. Removed and invalidated before shutdown awaits. */
	private readonly stopActions = new Map<string, (reason: string) => void>();
	private requestContracts = new Map<string, WorkerRequestContract>();
	/** Opens started by this manager but not yet returned to a dispatch. */
	private openingWorkers = new Set<Promise<void>>();
	/** Cleanup already claimed by a terminal path and removed from live. */
	private closingWorkers = new Set<Promise<void>>();
	/** Dispatch finalizers that manager teardown must join before it can return. */
	private actionFinalizers = new Map<string, Promise<void>>();
	private readonly independentEnabled: boolean;
	private readonly independentStops = new Map<string, AbortController>();
	private quitting = false;
	private removeMainAbortListener?: () => void;
	private readonly independentNotices: string[] = [];
	private finalWarnings = new WeakMap<ThreadRecord, string[]>();
	private transcriptPaths = new WeakMap<ThreadRecord, string>();
	private transcriptLinkWarnings = new WeakSet<ThreadRecord>();
	private unsavedTerminal = new WeakSet<ThreadRecord>();
	private liveWarnings = new WeakMap<ThreadRecord, string[]>();
	/** One manager-wide teardown operation. Its presence permanently closes this manager. */
	private teardownPromise: Promise<void> | undefined;
	private teardownStarted = false;
	/** threadId → "provider/id" a LIVE session was switched to by model failover (AF12). */
	private failoverLive = new Map<string, string>();
	private semaphore: Semaphore;
	/** Session-owned persisted thread and episode state. */
	private store: SlateStore;
	/** This manager's immutable session configuration. */
	private config: SlateConfig;
	/** Frozen worker-extension resolver, bound by value to this session (AD41/CN20). */
	private resolveExtensions: () => WorkerExtensionSet;
	/** One immutable logical policy and shared preference owner for this parent session. */
	private logicalRuntime?: Readonly<LogicalRuntime>;
	/** Pi retry settings captured read-only at the parent-session boundary. */
	private compressorRetryPolicy?: CompressorRetryPolicy;
	/** This session's shared cache key, set at construction. */
	private sessionScope: ThreadSessionScope;
	/** Captured by value so an older dispatch never writes into a replacement session's folder. */
	private readonly runtimeFolder: string;
	private readonly readReviewFile: ReviewFileReader;
	private readonly actionClock: HeartbeatClock;

	constructor(
		store: SlateStore,
		config: SlateConfig,
		// This session's frozen worker-extension resolver is bound by value.
		resolveExtensions: () => WorkerExtensionSet = () => EMPTY_WORKER_EXTENSION_SET,
		logicalRuntime?: Readonly<LogicalRuntime>,
		compressorRetryPolicy?: CompressorRetryPolicy,
		// Shared cache key for this parent session.
		sessionScope: ThreadSessionScope = {},
		readReviewFile?: ReviewFileReader,
		privateClock: HeartbeatClock = heartbeatClock,
	) {
		this.actionClock = privateClock;
		this.store = store;
		this.independentEnabled = config.workflow?.asyncThreadScheduling === true;
		this.runtimeFolder = store.runtimeFolder;
		this.config = config;
		this.resolveExtensions = resolveExtensions;
		this.logicalRuntime = logicalRuntime;
		this.compressorRetryPolicy = compressorRetryPolicy;
		this.sessionScope = sessionScope;
		this.readReviewFile = readReviewFile ?? ((file) => readFileSync(file, "utf8"));
		this.semaphore = new Semaphore(sanitizeMaxConcurrent(config.maxConcurrent));
	}

	occupancy(): ThreadOccupancy {
		if (this.teardownStarted) return { running: [], waiting: 0 };
		let waiting = 0;
		for (const signal of this.slotWaiters.values()) {
			if (!signal?.aborted) waiting++;
		}
		const running = [...this.slotHolders.values()].map(slot => slot.running).sort((a, b) =>
			a.id.length - b.id.length || (a.id < b.id ? -1 : 1));
		return { running, waiting };
	}

	resultComplete(thread: ThreadRecord): boolean {
		return thread.status !== "queued" && thread.status !== "running" && !this.actionFinalizers.has(thread.id);
	}

	resultWarnings(thread: ThreadRecord): readonly string[] | undefined {
		return this.finalWarnings.get(thread);
	}

	inspectionThreads(): ThreadRecord[] {
		const threads = new Map(this.store.threads);
		for (const [id, slot] of this.slotHolders) threads.set(id, slot.thread);
		return [...threads.values()];
	}

	inspectionThread(id: string): ThreadRecord | undefined {
		return this.slotHolders.get(id)?.thread ?? this.store.threads.get(id);
	}

	inspectionStatus(thread: ThreadRecord): ThreadRecord["status"] {
		if (this.slotHolders.get(thread.id)?.thread === thread) return "running";
		return thread.status === "queued" && this.slotWaiters.get(thread.id)?.aborted ? "cancelled" : thread.status;
	}

	inspectionValues(thread: ThreadRecord): { timeMs?: number; costUsd?: number; contextTokens?: number } {
		const slot = this.slotHolders.get(thread.id);
		if (slot?.thread === thread) {
			const { display, running } = slot;
			return { timeMs: display.finalTimeMs ?? performance.now() - running.started,
				costUsd: display.costUsd, contextTokens: display.contextTokens };
		}
		if (thread.status === "queued" || thread.status === "running") return {};
		const { finalTimeMs, finalCostUsd, finalContextTokens } = thread;
		if (finalTimeMs !== undefined || finalCostUsd !== undefined || finalContextTokens !== undefined) {
			return { timeMs: finalTimeMs, costUsd: finalCostUsd, contextTokens: finalContextTokens };
		}
		const episode = thread.episodeId === undefined ? undefined : this.store.episodes.get(thread.episodeId);
		return {
			costUsd: actionCost(episode ?? {}).total,
			contextTokens: episode?.contextTokens,
		};
	}

	private retainDisplayValues(thread: ThreadRecord, display: ActionDisplayProgress): void {
		thread.finalTimeMs = display.finalTimeMs;
		thread.finalCostUsd = display.costUsd;
		thread.finalContextTokens = display.contextTokens;
	}

	inspectionTranscript(thread: ThreadRecord): string | undefined {
		return thread.transcript ?? (thread.status === "running" || this.store.threads.get(thread.id) !== thread
			? this.transcriptPaths.get(thread) : undefined);
	}

	inspectionWarnings(thread: ThreadRecord): readonly string[] {
		return this.finalWarnings.get(thread) ?? this.liveWarnings.get(thread) ?? thread.transcriptWarnings ?? [];
	}

	getConfig(): SlateConfig {
		return this.config;
	}

	/** The live model after an in-action failover. Disposal removes the marker. */
	liveFailoverModel(threadId: string): string | undefined {
		return this.live.has(threadId) ? this.failoverLive.get(threadId) : undefined;
	}

	dispatch(
		opts: DispatchOptions,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
		onProgress?: (p: DispatchProgress) => void,
	): Promise<DispatchResult> {
		return this.dispatchAction(opts, ctx, signal, onProgress);
	}

	dispatchWithStart(
		opts: DispatchOptions,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
		onProgress?: (p: DispatchProgress) => void,
	): { start: Promise<string | undefined>; terminal: Promise<DispatchResult> } {
		let resolve!: (id: string | undefined) => void;
		const start = new Promise<string | undefined>((accept) => { resolve = accept; });
		const terminal = (async () => {
			try {
				return await this.dispatchAction(opts, ctx, signal, onProgress, resolve);
			} finally {
				resolve(undefined);
			}
		})();
		// Mark the rejection as handled without changing the promise the caller receives.
		void terminal.catch(() => {});
		return { start, terminal };
	}

	/** Admit work without taking the initiating call's stop signal. */
	async dispatchIndependent(opts: DispatchOptions, ctx: ExtensionContext): Promise<{
		id: string;
		start: Promise<string | undefined>;
		terminal: Promise<DispatchResult>;
	}> {
		if (!this.independentEnabled) throw new Error("Independent actions require workflow.asyncThreadScheduling.");
		let admit!: (id: string) => void;
		let refuse!: (error: unknown) => void;
		let publishStart!: (id: string | undefined) => void;
		const admitted = new Promise<string>((resolve, reject) => { admit = resolve; refuse = reject; });
		const start = new Promise<string | undefined>((resolve) => { publishStart = resolve; });
		const stop = new AbortController();
		const terminal = this.dispatchAction(opts, ctx, stop.signal, undefined, publishStart, { stop, admit })
			.finally(() => publishStart(undefined));
		void terminal.catch(refuse);
		return { id: await admitted, start, terminal };
	}

	stopIndependent(id: string): void {
		this.independentStops.get(id)?.abort(OWNER_STOP_REASON);
	}

	stopAllIndependent(): void {
		for (const id of [...this.independentStops.keys()]) this.stopIndependent(id);
	}

	observeMainExecution(signal?: AbortSignal): void {
		if (!this.independentEnabled || this.teardownStarted) return;
		this.removeMainAbortListener?.();
		this.removeMainAbortListener = undefined;
		if (signal?.aborted) this.stopForMainAbort();
		else if (signal) {
			const stop = () => this.stopForMainAbort();
			signal.addEventListener("abort", stop, { once: true });
			this.removeMainAbortListener = () => signal.removeEventListener("abort", stop);
		}
	}

	settleMainRun(aborted: boolean): void {
		this.removeMainAbortListener?.();
		this.removeMainAbortListener = undefined;
		if (aborted) this.stopForMainAbort();
	}

	private stopForMainAbort(): void {
		for (const stop of this.independentStops.values()) stop.abort(MAIN_ABORT_REASON);
	}

	private warnIndependent(thread: ThreadRecord, ctx: ExtensionContext, operation: string, error: unknown, outcome = "", folder?: string): void {
		const detail = sanitizeForNotify(error instanceof Error ? error.message : String(error), 200);
		const warningDetail = folder === undefined ? detail : retainedActionTemporary(sanitizeForNotify(folder, 200), detail);
		const message = `slate: thread ${thread.id}: ${operation} failed: ${warningDetail}.${outcome}`;
		if (!this.quitting && ctx.hasUI) {
			try {
				ctx.ui.notify(message, "warning");
				// Keep independent notices for quit, which can close the interface before shutdown.
				if (!this.teardownStarted && this.independentStops.has(thread.id)) this.independentNotices.push(message);
				return;
			} catch { /* Use standard error when the notice fails. */ }
		}
		console.warn(message);
	}

	private warnTranscriptLink(thread: ThreadRecord, ctx: ExtensionContext, error: unknown): void {
		if (this.transcriptLinkWarnings.has(thread)) return;
		this.transcriptLinkWarnings.add(thread);
		const warnings = this.finalWarnings.get(thread) ?? this.liveWarnings.get(thread);
		warnings?.push("Slate could not save the worker transcript link.");
		this.warnIndependent(thread, ctx, "save transcript link", error);
	}

	private saveAction(
		thread: ThreadRecord, ctx: ExtensionContext, independent: boolean, operation: string,
		episodeError?: EpisodePersistenceError,
	): void {
		const terminal = thread.status !== "queued" && thread.status !== "running";
		if (terminal) {
			const warnings = this.finalWarnings.get(thread) ?? this.liveWarnings.get(thread);
			if (warnings?.length) thread.transcriptWarnings = [...warnings];
			const ref = this.transcriptPaths.get(thread);
			if (ref && !thread.transcript) {
				try {
					closeSync(openTranscript(ctx.cwd, ref));
					thread.transcript = ref;
				} catch (error) {
					if (!isMissingTranscript(error)) {
						this.warnTranscriptLink(thread, ctx, error);
						const currentWarnings = this.finalWarnings.get(thread) ?? this.liveWarnings.get(thread);
						if (currentWarnings?.length) thread.transcriptWarnings = [...currentWarnings];
					}
				}
			}
		}
		try { this.store.save(); } catch (error) {
			if (terminal) this.unsavedTerminal.add(thread);
			if (independent) {
				let outcome = thread.status === "queued" || thread.status === "running" ? "" : ` Unsaved state: ${thread.status}.`;
				if (episodeError !== undefined) {
					const cause = episodeError.originalError;
					const detail = sanitizeForNotify(cause instanceof Error ? cause.message : String(cause), 200);
					outcome += ` failure episode persistence failed: ${detail}.`;
				}
				this.warnIndependent(thread, ctx, operation, error, outcome);
			}
			throw error;
		}
	}

	validateWorkerArguments(input: WorkerChoiceInput): void {
		if (!this.logicalRuntime) throw new Error("Logical model policy is unavailable for this parent session.");
		this.logicalRuntime.validateWorkerArguments(input);
	}

	private async dispatchAction(
		opts: DispatchOptions,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
		onProgress?: (p: DispatchProgress) => void,
		publishStart?: (id: string) => void,
		independent?: { stop: AbortController; admit: (id: string) => void },
	): Promise<DispatchResult> {
		requireActionTimeLimit(opts.timeLimitMinutes);
		// Worker dispatch stays open for handoff preparation. The owner writes
		// handoff entries with slate_log. The pi input hook in mode.ts refuses
		// new user prompts while Slate is paused.
		if (opts.threadId !== undefined) {
			throw new Error('The "thread" field was removed. Create a new thread and pass earlier episode ids through "context".');
		}
		if (opts.freshContext !== undefined) {
			throw new Error('The "freshContext" field was removed. Pass earlier episode ids through "context".');
		}
		const selected = validateReviewPerspectives(opts.reviewPerspectives, opts.type);
		if (typeof opts.task !== "string" || opts.task.trim() === "") {
			throw new Error("task must be a non-empty string.");
		}
		checkWorkerChoice(opts);
		const reason = sanitizeDispatchReason(opts.reason);
		if (reason === undefined) throw new Error("reason must be a non-empty string of at most 200 characters after invisible and control characters are removed.");
		if (this.teardownStarted) {
			opts.onErrorDisplay?.({ displayStatus: "cancelled" });
			throw new Error("Slate worker manager teardown has started. No new action was admitted.");
		}
		const runtime = this.logicalRuntime;
		if (!runtime || !runtime.policy || runtime.criticalErrors.length > 0) throw new Error(runtime?.criticalErrors.join(" ") || "Logical model policy is unavailable for this parent session.");
		const choice = runtime.workerChoice(ctx, opts);
		const initialRoute = "route" in choice ? choice.route : runtime.selectWorker(ctx, choice);
		const capturedChange = this.store.currentChange;
		const capturedOwner = this.store.changeOwnerSessionId;
		const validation = await runtime.validateWorker(ctx, initialRoute);
		if (!validation.ok) throw new Error(workerRefusal(runtime, ctx, choice.category, initialRoute, new Set(), validation.reason, true));
		if (this.teardownStarted) {
			opts.onErrorDisplay?.({ displayStatus: "cancelled" });
			throw new Error("Slate worker manager teardown started while the action route was being validated. No action was admitted.");
		}
		const type = parseThreadType(opts.type, true)!
		const contextEpisodeIds = normalizeContextEpisodeIds(opts.contextEpisodeIds);
		const accepted: DispatchOptions = { ...opts, reason, type, contextEpisodeIds };
		const prompt = this.buildPrompt(accepted, ctx.cwd);
		const reviewGuidance = selected === undefined ? undefined : loadImplementationReviewGuidance(selected, this.readReviewFile);
		const folderGuidance = changeGuidance(capturedChange, isJudgementThreadType(type));
		if (this.store.currentChange !== capturedChange || this.store.changeOwnerSessionId !== capturedOwner) {
			throw new Error("The current change or its session owner changed during action validation. No action was admitted.");
		}
		let sessionId: string | undefined;
		try {
			sessionId = ctx.sessionManager?.getSessionId?.();
		} catch (cause) {
			throw new Error("Cannot create a thread without a nonempty session ID.", { cause });
		}
		if (typeof sessionId !== "string" || sessionId.length === 0) {
			throw new Error("Cannot create a thread without a nonempty session ID.");
		}
		const cwd = capturedChange === undefined ? undefined : ctx.cwd;
		const fields = independent ? { ...this.threadFields(accepted), name: accepted.name?.trim() } : undefined;
		// Finish callbacks before the final retirement check and synchronous enrollment.
		if (independent && this.teardownStarted) {
			throw new Error("Slate worker manager teardown started while preparing the action. No action was admitted.");
		}
		const admission = runtime.admit();
		if (!admission) throw new Error("Logical model policy could not admit this action.");
		const temporary = capturedChange === undefined ? undefined : allocateActionTemporary(cwd!, capturedChange);
		if (temporary) this.store.actionTemporaryOwners.add(temporary);
		let thread: ThreadRecord;
		let actionMessage: ReturnType<typeof actionTemporaryMessage> | undefined;
		try {
			if (temporary) actionMessage = actionTemporaryMessage(`slate-changes/${capturedChange}/tmp/${basename(temporary.path)}`);
			thread = this.createThread(accepted, sessionId, fields);
		} catch (error) {
			if (temporary) {
				const message = retainedActionTemporary(temporary.path, error);
				this.store.actionTemporaryOwners.delete(temporary);
				throw new Error(message, { cause: error });
			}
			throw error;
		}
		if (independent) {
			this.independentStops.set(thread.id, independent.stop);
			independent.admit(thread.id);
		}
		return await this.runDispatch(thread, accepted, prompt, ctx, signal, onProgress, admission, choice, reviewGuidance, temporary, folderGuidance, actionMessage, publishStart, independent !== undefined);
	}

	private threadFields(opts: DispatchOptions) {
		const type = parseThreadType(opts.type, true)!
		const configuredTools = opts.tools ?? this.config.workerTools;
		const tools = [...new Set(configuredTools && configuredTools.length > 0 ? configuredTools : DEFAULT_WORKER_TOOLS)];
		return { type, tools };
	}

	private createThread(opts: DispatchOptions, sessionId: string, prepared?: ReturnType<ThreadManager["threadFields"]> & { name: string | undefined }): ThreadRecord {
		const id = this.store.claimNextThreadId();
		const { type, tools } = prepared ?? this.threadFields(opts);
		const now = Date.now();
		const record: ThreadRecord = {
			id,
			sessionId,
			name: (prepared ? prepared.name : opts.name?.trim()) || id,
			...(opts.description === undefined ? {} : { description: opts.description }),
			status: "queued",
			timeLimitMinutes: opts.timeLimitMinutes,
			actionUsedMs: null,
			task: opts.task,
			type,
			tools,
			createdAt: now,
			updatedAt: now,
		};
		this.store.threads.set(id, record);
		if (prepared) return record;
		try {
			this.store.save();
		} catch (error) {
			this.removeThread(record, "failed", error instanceof Error ? error.message : String(error));
			throw error;
		}
		return record;
	}

	private buildPrompt(opts: DispatchOptions, cwd: string): string {
		const contextIds = normalizeContextEpisodeIds(opts.contextEpisodeIds);
		const limit = workerLimitLine(opts.timeLimitMinutes);
		if (contextIds.length === 0) return opts.task.startsWith("/") ? opts.task : `${limit}\n\n${opts.task}`;
		const parts = [limit, "", "## Context from prior episodes (loaded by Slate)", ""];
		for (const id of contextIds) {
			const episode = this.store.episodes.get(id);
			if (!episode) throw new Error(`Unknown context episode "${sanitizeForNotify(id, 80)}". Known episodes: ${[...this.store.episodes.keys()].join(", ") || "none"}.`);
			const file = resolveEpisodeFile(cwd, episode.file);
			if (file === undefined) throw new Error(`Episode "${sanitizeForNotify(id, 80)}" is not a safe readable Slate episode file.`);
			parts.push(readFileSync(file, "utf8").trim(), "");
		}
		parts.push("## Action", "", opts.task);
		return parts.join("\n");
	}

	// ---------------------------------------------------------------- routing --
	//
	// The DECISION is route.ts's (pure). What lives here is the part that cannot be
	// pure: reading this session's frozen resolver, pi's settings and the live
	// worker session, and assembling them into the planner's inputs.


	/**
	 * OPEN a worker session for a thread and capture what it opened on.
	 *
	 * The dispatch options are intentionally out of scope here. The only model in
	 * scope is the exact physical route from the immutable admitted candidate.
	 * The new session receives the frozen worker-extension set for this orchestrator session.
	 */
	private async openWorkerFor(args: {
		thread: ThreadRecord;
		ctx: ExtensionContext;
		open: SessionOpenDecision;
		tools: string[] | undefined;
		report: (message: string) => void;
		reportCleanup?: WorkerCleanupReport;
		requestContract: WorkerRequestContract;
		reviewGuidance?: string;
		changeGuidance?: string;
		/**
		 * Report the created worker session to the action that owns it.
		 *
		 * The action keeps this reference even when opening fails later, so the
		 * failed result can still read the startup work of its own session.
		 */
		observeSession?: (session: OpenedWorkerSession) => void;
		recordScript: (fact: ScriptFact) => void;
		recordScriptToolFailure: (name: string, script?: number) => void;
		recordScriptNested: (name: string, failed: boolean) => void;
		onStep?: (label: string, longDescription: string) => void;
		/** Record an ordinary startup failure at the point the open promise observes it. */
		observeStartupFailure?: (detail: string) => void;
	}): Promise<{ session: OpenedWorkerSession }> {
		if (this.teardownStarted) {
			throw new DispatchStop(`slate: worker startup for thread ${args.thread.id} was cancelled during session teardown`);
		}
		// Publish the action owner before openWorkerSession reaches any awaited
		// extension load or startup work. Teardown can now invalidate that owner even
		// while no WorkerSession exists yet.
		this.requestContracts.set(args.thread.id, args.requestContract);
		let finishOpening!: () => void;
		const openingDone = new Promise<void>((resolve) => { finishOpening = resolve; });
		this.openingWorkers.add(openingDone);
		let opening: OpenedWorkerSession | undefined;
		let session: OpenedWorkerSession;
		let opened = false;
		try {
			// Startup preparation belongs to the owned opening lifetime. A synchronous
			// throw from role selection or from extension resolution used to escape this
			// scope. The opening promise then never settled, and a later disposeAll
			// waited for it forever.
			try {
				const type = effectiveThreadType(args.thread, args.report);
				const extensions = this.resolveExtensions();
				session = await openWorkerSession({
					ctx: args.ctx,
					sessionFile: undefined,
					runtimeFolder: this.runtimeFolder,
					model: args.open.model,
					tools: args.tools,
					promptDocs: this.config.workerPromptDocs,
					config: this.config,
					extensionPaths: extensions.paths,
					extensionToolNames: extensions.toolNames,
					reviewerCharter: isJudgementThreadType(type),
					reviewGuidance: args.reviewGuidance,
					changeGuidance: args.changeGuidance,
					onStep: args.onStep,
					report: args.report,
					reportCleanup: args.reportCleanup,
					recordScript: args.recordScript,
					recordScriptToolFailure: args.recordScriptToolFailure,
					recordScriptNested: args.recordScriptNested,
					onCreated: (created) => {
						opening = created;
						args.observeSession?.(created);
						if (this.teardownStarted || args.requestContract?.invalidationSignal.aborted === true) {
							created.closeManagedOperations();
							void created.abort().catch((error: unknown) => {
								args.report(`slate: worker startup abort failed — ${sanitizeForNotify(error instanceof Error ? error.message : String(error))}`);
							});
							return;
						}
						this.live.set(args.thread.id, created);
					},
					deferShutdownOnOpenFailure: true,
					// ONE key for the whole main session, and the cache-key switch is the only
					// thing that withholds it. Every worker of this session shares one group.
					promptCacheKey: this.config.cacheKeyEnabled === false ? undefined : this.sessionScope.promptCacheKey,
					requestContract: args.requestContract,
				});
			} catch (error) {
				if (opening !== undefined && this.live.get(args.thread.id) === opening) this.live.delete(args.thread.id);
				this.failoverLive.delete(args.thread.id);
				args.observeStartupFailure?.(error instanceof Error ? error.message : String(error));
				throw error;
			}
			if (this.teardownStarted || args.requestContract?.invalidationSignal.aborted === true || this.live.get(args.thread.id) !== session) {
				session.closeManagedOperations();
				await session.settleManagedOperations();
				const cause = this.teardownStarted ? "session teardown" : "action cancellation";
				throw new DispatchStop(`slate: worker startup for thread ${args.thread.id} was cancelled during ${cause}`);
			}
			// A freshly opened session starts on its configured model — drop any stale
			// failover marker (possible if a previous live session was disposed mid-dispatch
			// after its marker was set).
			this.failoverLive.delete(args.thread.id);
			opened = true;
			return { session };
		} finally {
			if (!opened) {
				// This action never became live. Manager teardown can already have
				// invalidated and removed the same owner while startup was paused, and
				// both operations are idempotent, so this repeat stays safe. One thread
				// id owns at most one contract, so this removal is exact.
				args.requestContract.invalidate();
				this.requestContracts.delete(args.thread.id);
			}
			this.openingWorkers.delete(openingDone);
			finishOpening();
		}
	}

	/**
	 * Remove a worker from the live maps before awaiting extension shutdown.
	 * Every terminal path converges here. WorkerSession memoizes shutdown, so an
	 * overlapping host cleanup and action cleanup emit session_shutdown once.
	 */
	private async closeWorker(threadId: string, session: WorkerSession | undefined): Promise<void> {
		const requestContract = this.requestContracts.get(threadId);
		requestContract?.invalidate();
		this.requestContracts.delete(threadId);
		if (session === undefined) return;
		session.closeManagedOperations?.();
		if (session.settleManagedOperations !== undefined) await session.settleManagedOperations();
		if (this.live.get(threadId) === session) this.live.delete(threadId);
		this.failoverLive.delete(threadId);
		const closing = (async () => {
			const lifecycle = session as WorkerSession & { shutdownWorker?: () => Promise<void>; dispose?: () => void };
			if (lifecycle.shutdownWorker) await lifecycle.shutdownWorker();
			else lifecycle.dispose?.();
		})();
		this.closingWorkers.add(closing);
		try {
			await closing;
		} finally {
			this.closingWorkers.delete(closing);
		}
	}

	/** The level a session is ACTUALLY on (post-clamp), when it is one pi/slate both know. */
	private sessionEffort(session: WorkerSession | undefined): LogicalModelEffort | undefined {
		try {
			const level = session?.thinkingLevel as LogicalModelEffort | undefined;
			return level !== undefined && LOGICAL_MODEL_EFFORTS.includes(level) ? level : undefined;
		} catch {
			return undefined;
		}
	}

	private captureAppliedRoute(
		session: WorkerSession,
		candidate: RecoveryCandidate,
	):
		| { ok: true; model: { provider: string; id: string }; effort: LogicalModelEffort }
		| { ok: false; reason: string } {
		let model: { provider?: unknown; id?: unknown } | undefined;
		try { model = session.model; } catch { model = undefined; }
		if (model?.provider !== candidate.provider || model.id !== candidate.model) {
			return { ok: false, reason: `The worker session did not apply physical route ${candidate.provider}/${candidate.model}.` };
		}
		const effort = this.sessionEffort(session);
		if (effort !== candidate.effort) {
			return { ok: false, reason: `The worker session applied effort ${String(effort)} instead of required effort ${candidate.effort}.` };
		}
		return { ok: true, model: { provider: candidate.provider, id: candidate.model }, effort };
	}

	private removeThread(thread: ThreadRecord, status: "failed" | "cancelled", reason: string): void {
		thread.status = status;
		thread.outcomeReason = reason;
		thread.updatedAt = Date.now();
		this.store.threads.delete(thread.id);
	}

	private cancelBeforeStart(thread: ThreadRecord): never {
		const reason = `Thread ${thread.id} was cancelled before the action started. No thread or episode was recorded.`;
		this.removeThread(thread, "cancelled", reason);
		try {
			this.store.save();
		} catch {
			/* the in-memory removal remains authoritative */
		}
		throw new DispatchStop(reason);
	}

	private async runDispatch(
		thread: ThreadRecord,
		opts: DispatchOptions,
		prompt: string,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
		onProgress: ((p: DispatchProgress) => void) | undefined,
		admission: RecoveryAdmission,
		choice: WorkerChoice,
		reviewGuidance?: string,
		temporary?: ActionTemporary,
		changeGuidance?: string,
		actionMessage?: ReturnType<typeof actionTemporaryMessage>,
		publishStart?: (id: string) => void,
		independent = false,
	): Promise<DispatchResult> {
		const episodeId = slateEpisodeId(thread.id)!;
		// Enroll synchronously before the semaphore can suspend this action. Manager
		// teardown snapshots this map, so a queued action cannot begin terminal work
		// after teardown has already returned.
		let finishFinalizer!: () => void;
		const finalizer = new Promise<void>((resolve) => { finishFinalizer = resolve; });
		this.actionFinalizers.set(thread.id, finalizer);
		let acquired = false;
		let shutdown = async (): Promise<void> => {};
		let captureErrorAnswer = () => {};
		const display = new ActionDisplayProgress("route" in choice ? choice.route.logicalModel : undefined,
			"route" in choice ? choice.route.effort : undefined);
		let result: DispatchResult | undefined;
		let failure: { error: unknown; stopOnly?: boolean } | undefined;
		const warnings: string[] = [];
		const cleanupWarnings: string[] = [];
		this.liveWarnings.set(thread, warnings);
		const lines: string[] = [];
		const progressWarnings: string[] = [];
		const progress = onProgress && new ThreadProgress(onProgress, (error, update) => {
			let detail = "unknown error";
			try { detail = sanitizeForNotify(error instanceof Error ? error.message : String(error), 200); } catch { /* Keep the fallback. */ }
			const message = `slate: progress callback failed — ${detail}`;
			if (update?.displayStatus === "waiting") {
				display.waitingWarning = message;
				display.warn(message);
				return;
			}
			if (progressWarnings.includes(message)) return;
			display.warn(message);
			progressWarnings.push(message);
			warnings.push(message);
			lines.push(`⚠ ${message}`);
		});
		const retainEarlyOutcome = (reason: string) => {
			if (thread.status !== "queued" && thread.status !== "running") return;
			thread.status = signal?.aborted ? "cancelled" : "failed";
			thread.outcomeReason = reason;
			thread.updatedAt = Date.now();
			this.retainDisplayValues(thread, display);
			try { this.saveAction(thread, ctx, true, "save terminal state"); } catch { /* The record stays in memory. */ }
		};
		const checkStop = () => {
			if (!this.teardownStarted && !signal?.aborted) return;
			display.status = "cancelled";
			if (!independent) this.cancelBeforeStart(thread);
			throw new DispatchStop(String(signal?.reason ?? TEARDOWN_STOP_REASON));
		};
		try {
			if (independent) this.saveAction(thread, ctx, true, "save waiting state");
			if (signal?.aborted) checkStop();
			await this.semaphore.acquire(independent ? signal : undefined, () => {
				display.status = "cancelled";
				retainEarlyOutcome(String(signal?.reason ?? OWNER_STOP_REASON));
			}, () => {
					this.slotWaiters.set(thread.id, signal);
					progress?.update(() => ({ ...display.details(), threadId: thread.id, threadName: thread.name, done: false, displayStatus: "waiting",
						lines: [], usage: { turns: 0, input: 0, output: 0, cost: 0, contextTokens: 0 },
						warnings: [...warnings] }));
				});
			acquired = true;
			this.slotWaiters.delete(thread.id);
			checkStop();
			const started = display.started = performance.now();
			display.startedAt = Date.now();
			this.slotHolders.set(thread.id, { thread, display, running: Object.freeze({
				id: thread.id, label: thread.description || thread.name, started,
				get finalTimeMs() { return display.finalTimeMs; },
			}) });
			const lease = this.logicalRuntime?.ownership.acquire(thread.id);
			if (lease?.kind === "busy") throw new Error(`Thread ${thread.id} cannot start because its recovery owner is busy.`);
			try {
				result = await this.runDispatchInner(thread, opts, prompt, episodeId, ctx, signal, warnings, lines, progressWarnings, progress, admission, choice, reviewGuidance, (close, answer) => { shutdown = close; captureErrorAnswer = answer; }, changeGuidance, actionMessage, display, publishStart, independent);
			} finally {
				if (lease?.kind === "acquired") lease.lease.release();
			}
		} catch (error) {
			display.stopTime();
			failure = { error, stopOnly: error instanceof DispatchStop };
			if (independent) retainEarlyOutcome(signal?.aborted ? String(signal.reason ?? OWNER_STOP_REASON) : sanitizeForNotify(error instanceof Error ? error.message : String(error), 200));
		} finally {
			try {
				let retention: string | undefined;
				let folderReason: string | undefined;
				try { await shutdown(); } catch (error) {
					const warning = `Worker cleanup failed: ${sanitizeForNotify(error instanceof Error ? error.message : String(error), 200)}.`;
					if (!failure) failure = { error };
					else if (failure.error !== error) {
						const reason = failure.error instanceof Error ? failure.error.message : String(failure.error);
						failure.error = new Error(hasWorkerFailureReport(reason) ? `${warning}\n${reason}` : `${reason} ${warning}`, { cause: failure.error });
					}
					if (independent) this.warnIndependent(thread, ctx, "close worker", error);
					cleanupWarnings.push(warning);
					if (temporary) {
						retention = retainedActionTemporary(temporary.path, error);
						folderReason = "worker close did not complete";
					}
				}
				if (temporary && retention === undefined) retention = await finishActionTemporary(temporary);
				if (temporary && retention !== undefined) {
					cleanupWarnings.push(retention);
					if (independent) {
						// Keep the path separate so it does not use the error message limit.
						const reason = folderReason ?? retention.slice(retainedActionTemporary(temporary.path, "").length);
						this.warnIndependent(thread, ctx, "clean up action folder", reason, "", temporary.path);
					}
					if (failure) {
					const reason = failure.error instanceof Error ? failure.error.message : String(failure.error);
					failure.error = new Error(hasWorkerFailureReport(reason) ? `${retention}\n${reason}` : `${reason} ${retention}`, { cause: failure.error });
				}
					else if (result) {
						display.warn(retention);
						result = { ...result, warnings: [...result.warnings, retention], display: display.details() };
					}
				}
			} finally {
				progress?.close();
				if (temporary) this.store.actionTemporaryOwners.delete(temporary);
				const final = [...warnings, ...cleanupWarnings];
				this.finalWarnings.set(thread, final);
				if (this.store.threads.get(thread.id) === thread && thread.status !== "queued" && thread.status !== "running") {
					if (final.length && (thread.transcriptWarnings?.length !== final.length ||
						final.some((warning, index) => thread.transcriptWarnings?.[index] !== warning))) {
						thread.transcriptWarnings = final;
						if (!this.unsavedTerminal.has(thread)) {
							try { this.saveAction(thread, ctx, independent, "save cleanup warnings"); }
							catch (error) {
								if (!independent) this.warnIndependent(thread, ctx, "save cleanup warnings", error);
							}
						}
					}
				}
				this.liveWarnings.delete(thread);
				this.slotWaiters.delete(thread.id);
				if (acquired) {
					this.slotHolders.delete(thread.id);
					this.semaphore.release();
				}
				if (independent) this.independentStops.delete(thread.id);
				this.actionFinalizers.delete(thread.id);
				this.stopActions.delete(thread.id);
				finishFinalizer();
			}
		}
		if (failure) {
			captureErrorAnswer();
			display.status = display.status === "cancelled" ? "cancelled" : "failed";
			for (const warning of cleanupWarnings) display.warn(warning);
			const reason = failure.error instanceof Error ? failure.error.message : String(failure.error);
			opts.onErrorDisplay?.({ threadId: thread.id, threadName: thread.name, type: thread.type,
				episodeId: thread.episodeId, ...display.details(), displayReason: reason, displayFailureReason: reason,
				...(display.status === "cancelled" && !failure.stopOnly ? { displayAdditionalError: reason } : {}),
				warnings: [...warnings, ...cleanupWarnings] }, thread.actionLimitReached);
			const time = actionTimeText(thread);
			const hasTime = thread.timeLimitMinutes !== undefined && reason.includes(`Time limit: ${actionLimitLabel(thread.timeLimitMinutes)}.`);
			if (thread.episodeId && (hasTime || !time)) throw failure.error;
			const message = hasTime || !time ? reason : hasWorkerFailureReport(reason) ? `${time}\n${reason}` : `${reason} ${time}`;
			throw failure.stopOnly ? new DispatchStop(message) : new Error(message, { cause: failure.error });
		}
		return result!;
	}

	private async runDispatchInner(
		thread: ThreadRecord,
		opts: DispatchOptions,
		prompt: string,
		episodeId: string,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
		warnings: string[],
		lines: string[],
		progressWarnings: string[],
		progress: ThreadProgress<DispatchProgress> | undefined,
		admission: RecoveryAdmission,
		choice: WorkerChoice,
		reviewGuidance?: string,
		registerShutdown?: (close: () => Promise<void>, answer: () => void) => void,
		changeGuidance?: string,
		actionMessage?: ReturnType<typeof actionTemporaryMessage>,
		display = new ActionDisplayProgress(),
		publishStart?: (id: string) => void,
		independent = false,
	): Promise<DispatchResult> {
		const usage: UsageStats = { turns: 0, input: 0, output: 0, cost: 0, contextTokens: 0 };
		let workerCostUsd: number | undefined;
		let reportedContextTokens: number | undefined;
		const episodeUsage: Partial<Pick<EpisodeRecord, "input" | "output" | "cacheRead" | "cacheWrite">> = {};
		const addEpisodeUsage = (field: keyof typeof episodeUsage, value: number | undefined) => {
			if (value === undefined) return;
			episodeUsage[field] = (episodeUsage[field] ?? 0) + value;
		};
		let compactionAttempted = false;
		const compactionUsage: EpisodeUsage = {};
		let compactionCostUsd: number | undefined;
		let toolCostUsd: number | undefined;
		let invalidToolCostWarning: string | undefined;
		const updateDisplayCost = (compressorCostUsd?: number) => {
			display.costUsd = actionCost({ workerCostUsd, compressorCostUsd, compactionCostUsd, toolCostUsd }).total;
		};
		const seenCompactionEvents = new WeakSet<object>();
		const addCompactionUsage = (reported: (EpisodeUsage & { cost?: { total?: number } }) | undefined) => {
			if (reported === undefined) return;
			for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
				const value = reported[field];
				if (value !== undefined) compactionUsage[field] = (compactionUsage[field] ?? 0) + value;
			}
			const cost = reported.cost?.total;
			if (cost !== undefined) {
				compactionCostUsd = (compactionCostUsd ?? 0) + cost;
				updateDisplayCost();
			}
		};
		const emit = (done: boolean, status?: "ok" | "failed", immediate = false) => {
			if (done && status === "failed" && !display.failureReason) display.failed(thread.outcomeReason);
			progress?.update(() => ({ threadId: thread.id, threadName: thread.name, lines: [...lines], usage: { ...usage }, done, status,
				...display.details(!done), warnings: [...warnings], ...(!done ? { displayPreview: display.previewText(), displayAnswer: undefined } : {}),
				displayStatus: !done ? "running" : status === "failed" && display.status !== "cancelled" ? "failed" : display.status }), done, immediate);
		};

		let session: OpenedWorkerSession | undefined;
		/** The worker session this action opened, kept readable after a failed open. */
		let startupSession: OpenedWorkerSession | undefined;
		let shutdownPromise: Promise<void> | undefined;
		const closeOwnedWorker = () => shutdownPromise ??= this.closeWorker(thread.id, session ?? startupSession);
		const closeBeforeFinal = async () => {
			try { await closeOwnedWorker(); }
			catch (error) {
				emit(true, "failed");
				throw error;
			}
		};
		const saveAndClose = async (operation: string, close: () => Promise<void>, episodeError?: EpisodePersistenceError) => {
			let saveError: unknown;
			this.retainDisplayValues(thread, display);
			try { this.saveAction(thread, ctx, independent, operation, episodeError); }
			catch (error) { saveError = error; }
			await close();
			return saveError;
		};
		let unsubscribe: (() => void) | undefined;
		let onAbort: (() => void) | undefined;
		let callerAbort: Promise<void> | undefined;
		let messagesBefore = 0;
		let startupLeaf: string | null | undefined;
		const selectFinalAnswer = (messages: unknown[]) => {
			if (started === undefined) return { message: lastAssistantMessage(messages), heading: "Last worker text" as const };
			if (reached() || sawScript || stopRecord?.kind !== "normal") {
				const manager = (session ?? startupSession)?.sessionManager;
				const project = (text: WorkerAssistantMsg) => manager?.getBranch ? projectedActionAnswer(manager, startupLeaf ?? null, text) : text;
				if (latestCompleteReport) return { message: project(latestCompleteReport), heading: "Worker report" as const };
				for (let i = lastWorkerTexts.length - 1; i >= 0; i--) {
					const text = lastWorkerTexts[i]!;
					const message = project(text);
					if (message || (text.stopReason !== "error" && text.stopReason !== "length")) {
						return { message, heading: "Last worker text" as const };
					}
				}
				return { message: undefined, heading: "Last worker text" as const };
			}
			const message = session && startupLeaf !== undefined
				? projectedActionAnswer(session.sessionManager, startupLeaf) : lastAssistantMessage(messages);
			return { message, heading: undefined };
		};
		const captureErrorAnswer = () => {
			if (display.details().displayAnswer !== undefined) return;
			try {
				const answer = selectFinalAnswer((session ?? startupSession)?.messages.slice(messagesBefore) ?? []);
				display.finalAnswer(answer.message, answer.heading === "Last worker text");
			} catch { display.finalAnswer(); }
		};
		registerShutdown?.(closeOwnedWorker, captureErrorAnswer);
		let actionMessageFailure: unknown;
		let actionCompacted = false;
		/** The refusal of this action, reported to the caller exactly once. */
		let reportedRefusal: string | undefined;
		let workerCallStarted = false;
		let observationOrder = 0;
		let cancellationObservation: { kind: "caller" | "session owner" | "session teardown"; order: number } | undefined;
		// Startup cancellation ordering affects the stored outcome, not the row.
		let startupFailureOrder: number | undefined;
		let startupFailureDetail: string | undefined;
		let terminalFailureBeforeStop: string | undefined;
		let promptFailure: string | undefined;
		let settlementFailureBeforeStop: string | undefined;
		const recordTerminalFailure = (reason: string) => {
			if (!signal?.aborted && !this.teardownStarted) terminalFailureBeforeStop ??= reason;
		};
		const reportedStartupDetails: string[] = [];
		const startupWarningPrefix = "slate: worker extension startup failed — ";
		const lifecycleWarnings: string[] = [];
		const observeCancellation = (kind: NonNullable<typeof cancellationObservation>["kind"]) => {
			if (cancellationObservation !== undefined) return;
			cancellationObservation = { kind, order: ++observationOrder };
		};
		const observeStartupFailure = () => {
			if (startupFailureOrder === undefined) startupFailureOrder = ++observationOrder;
		};
		const isStartupWarning = (message: string) => /worker extension (?:startup failed|failed to load)/u.test(message);
		const isLifecycleWarning = (message: string) => message === SHELL_STOP_WARNING || /worker (?:extension (?:startup|shutdown) failed|session disposal failed|extension failed to load|settlement (?:abort|idle wait) failed|(?:startup|caller) abort failed|(?:script result|nested tool outcome) could not be recorded)/u.test(message);
		const appendLifecycleWarnings = (message: string): string => {
			const reports: string[] = [];
			if (lifecycleWarnings.length > 0) reports.push(`Lifecycle failures: ${lifecycleWarnings.join(" ")}`);
			if (progressWarnings.length > 0) reports.push(`Progress callback failures: ${progressWarnings.join(" ")}`);
			return reports.length === 0 ? message : `${message} ${reports.join(" ")}`;
		};
		const cancellationReason = (): string =>
			independent ? String(signal?.reason ?? (this.teardownStarted ? TEARDOWN_STOP_REASON : OWNER_STOP_REASON)) :
			cancellationObservation?.kind === "caller"
				? "cancelled by the caller"
				: cancellationObservation?.kind === "session teardown"
					? "cancelled during session teardown"
					: signal?.aborted === true ? "cancelled by the caller" : "cancelled during session teardown";
		const startupCancellation = () =>
			startupFailureOrder !== undefined &&
			cancellationObservation !== undefined &&
			cancellationObservation.order < startupFailureOrder &&
			reportedRefusal === undefined;
		let completedWorkerText: string | undefined;
		let latestAssistant: WorkerAssistantMsg | undefined;
		const lastWorkerTexts: WorkerAssistantMsg[] = [];
		const lateLimitMessages = new Set<WorkerAssistantMsg>();
		let latestCompleteReport: WorkerAssistantMsg | undefined;
		let sawScript = false;
		// Keep observed errors outside Pi's projected history. A retry or a successful
		// overflow continuation supersedes only the attempt it actually replaces.
		const terminalCandidates: WorkerAssistantMsg[] = [];
		let overflowContinuation: WorkerAssistantMsg | undefined;
		let retryingCandidate: WorkerAssistantMsg | undefined;
		let captureExecutionReports = false;
		let executionReport: string | undefined;
		const completedFacts = createCompletedFactRecorder();
		// Count completed errors independently of bounded transcript facts.
		const toolErrors = new Map<string, number>();
		const nestedToolCounts = new Map<string, { failed: number; succeeded: number }>();
		let frozenCompletedFacts: FrozenCompletedFacts | undefined;
		let status: "ok" | "failed" = "ok";
		let diagnostics: string | undefined;
		let ordinarySucceededBeforeSettlement = false;
		let settlementRefusal: string | undefined;
		/** The selected logical route. It changes only after proved physical exhaustion. */
		let startedRoute: RecoveryCandidate | undefined;
		let finalRoute: RecoveryCandidate | undefined;
		let workerSelection: string | undefined;
		let hasRoutingReport = false;
		const reportFailure = (reason: string) => {
			hasRoutingReport = true;
			return reason;
		};
		const withRoutingFailure = (message: string) => hasRoutingReport && diagnostics
			? `${message}\n${diagnostics}` : message;
		const category = "route" in choice ? undefined : choice.category;
		let lastExecution: { model: { provider: string; id: string }; effort: LogicalModelEffort } | undefined;
		type End = "normal" | "limit" | "stop" | "failure" | "final-check";
		let stopRecord: { kind: End; used: number | null; failure?: string } | undefined;
		const isTerminalEnd = () => stopRecord?.kind === "limit" || stopRecord?.kind === "stop" || stopRecord?.kind === "failure";
		let started: number | undefined;
		let attemptsEnded = false;
		let workerSettled = false;
		const teardownCompression = new AbortController();
		let clearDeadline: (() => void) | undefined;
		const deadlineMs = opts.timeLimitMinutes * 60_000;
		const warningMs = deadlineMs * 0.8;
		const finalDeadlineMs = deadlineMs + 300_000;
		let warned = false;
		let pendingTiming: "warning" | "notice" | undefined;
		let limitClaim: ReturnType<NonNullable<WorkerSession["workerScripts"]>["claimAtLimit"]> | undefined;
		const reached = () => thread.actionLimitReached === true;
		const limitFailure = `The action reached its time limit of ${actionLimitLabel(opts.timeLimitMinutes)}.`;
		let clockFault = false;
		const used = () => {
			if (started === undefined || clockFault) return null;
			try { return Math.max(0, this.actionClock.now() - started); }
			catch (error) {
				clockFault = true;
				stopWarning(error);
				return null;
			}
		};
		const markLimit = () => {
			if (reached()) return;
			thread.actionLimitReached = true;
			try { this.saveAction(thread, ctx, independent, "save action time limit fact"); }
			catch {
				const warning = "Slate could not save the action time limit fact.";
				warnings.push(warning);
				lifecycleWarnings.push(warning);
			}
		};
		const decide = (kind: End, failure?: string, sample?: number | null) => {
			if (stopRecord && (stopRecord.kind !== "normal" || kind === "normal")) return;
			const elapsed = stopRecord ? stopRecord.used : sample === undefined ? used() : sample;
			if (elapsed !== null && elapsed >= deadlineMs) markLimit();
			const causes = reached() && kind !== "normal" ? [...new Set([failure, promptFailure, ...priorFailures()].filter(Boolean))].join(". ") : failure;
			stopRecord = { kind, used: elapsed, failure: reached() ? [limitFailure, causes].filter(Boolean).join(" ") : causes };
			if (kind !== "normal") pendingTiming = undefined;
			if (kind === "limit" && limitClaim?.runnerPending()) {
				const warning = "A worker script runner did not return after Slate cancelled it at the time limit.";
				warnings.push(warning);
				lines.push(warning);
				emit(false, undefined, true);
			}
		};
		const stopWarning = (error: unknown) => {
			const warning = `Slate could not finish a worker stop step: ${sanitizeForNotify(error instanceof Error ? error.message : String(error))}.`;
			if (!lifecycleWarnings.includes(warning)) {
				warnings.push(warning);
				lifecycleWarnings.push(warning);
			}
		};
		const closeOperations = (cause: "limit" | "stop") => {
			try { (session ?? startupSession)?.closeManagedOperations?.(cause); }
			catch (error) { stopWarning(error); }
		};
		const abortWork = (cause: "limit" | "stop") => {
			requestContract.invalidate();
			closeOperations(cause);
			const owned = session ?? startupSession;
			if (owned && !callerAbort) {
				try {
					callerAbort = Promise.resolve(owned.abort()).catch((error: unknown) => { stopWarning(error); });
				} catch (error) { stopWarning(error); }
			}
		};
		const priorFailures = () => {
			const owned = session ?? startupSession;
			return [
				terminalFailureBeforeStop,
				owned?.includedOperationFailure?.(),
				...terminalCandidates.map(prior => prior.errorMessage ?? `worker stopReason: ${prior.stopReason}`),
				owned?.workerScripts?.recordedFailure(),
			];
		};
		const stopAction = (reason: string, sample?: number | null) => {
			if (this.teardownStarted) teardownCompression.abort(reason);
			if (!attemptsEnded) decide("stop", reason, sample);
			if (!workerSettled && stopRecord?.kind !== "limit") abortWork("stop");
		};
		const checkDeadline = (elapsed = stopRecord || attemptsEnded ? null : used()) => {
			if (stopRecord || attemptsEnded || started === undefined) return;
			if (signal?.aborted || this.teardownStarted) { stopAction(cancellationReason(), elapsed); return; }
			if (elapsed === null) {
				decide("failure", "Slate could not check the worker time limit.", null);
				abortWork("stop");
				return;
			}
			if (elapsed >= finalDeadlineMs) {
				decide("limit", undefined, elapsed);
				abortWork("limit");
				return;
			}
			const scripts = (session ?? startupSession)?.workerScripts;
			const atLimit = elapsed >= deadlineMs && !reached();
			if (!atLimit && (elapsed < warningMs || warned || reached())) return;
			pendingTiming = atLimit ? "notice" : "warning";
			warned = true;
			clearDeadline?.();
			clearDeadline = undefined;
			armDeadline(elapsed, atLimit ? finalDeadlineMs : deadlineMs);
			if (atLimit) {
				markLimit();
				try { limitClaim = scripts?.claimAtLimit?.(); }
				catch (error) { stopWarning(error); }
			}
			try { scripts?.wake?.(); }
			catch (error) { stopWarning(error); }
		};
		const armDeadline = (elapsed: number, next = reached() ? finalDeadlineMs : warned ? deadlineMs : warningMs) => {
			if (stopRecord || attemptsEnded || clearDeadline) return;
			clearDeadline = this.actionClock.schedule(() => {
				clearDeadline = undefined;
				if (stopRecord || attemptsEnded) return;
				const sample = used();
				checkDeadline(sample);
				if (sample !== null) armDeadline(sample);
			}, Math.max(1, Math.ceil(next - elapsed)));
		};
		const normalEnd = () => {
			if (started === undefined || stopRecord || attemptsEnded) return;
			const elapsed = used();
			checkDeadline(elapsed);
			decide("normal", undefined, elapsed);
		};
		const resumeWork = () => {
			// Post-run compaction can be followed by a new turn. Time resumes from task start.
			if (attemptsEnded || started === undefined) return;
			if (stopRecord?.kind === "normal") stopRecord = undefined;
			if (!stopRecord) {
				const elapsed = used();
				checkDeadline(elapsed);
				if (elapsed !== null) armDeadline(elapsed);
			}
		};
		const requestContract = createWorkerRequestContract(independent ? signal : undefined, recordTerminalFailure, {
			checkDeadline,
			normalEnd,
			noticePending: () => pendingTiming === "notice",
			deliverTiming(due, waiting, send) {
				if (!pendingTiming) return false;
				const elapsed = used();
				checkDeadline(elapsed);
				const message = pendingTiming;
				if (elapsed === null || !message || (!due && (!waiting || (message === "notice" && limitClaim?.waitingForResult())))) return false;
				pendingTiming = undefined;
				if (message === "notice") (session ?? startupSession)?.workerScripts?.discardDueHeartbeats();
				const limit = `Used time: ${actionDurationLabel(elapsed)}. Time limit: ${actionLimitLabel(opts.timeLimitMinutes)}.`;
				const text = message === "notice"
					? `${limit} Spare time left: ${actionDurationLabel(finalDeadlineMs - elapsed)}. Slate cancelled running scripts. Check and clean up the work. Report what is done, what remains and how much more time you need.`
					: `${limit} Remaining time: ${actionDurationLabel(deadlineMs - elapsed)}. Finish or report before the limit.`;
				return send(text).then(() => true, () => {
					warnings.push(`Slate could not deliver the worker time ${message}.`);
					return false;
				});
			},
			heartbeatTime() {
				const elapsed = used();
				if (elapsed === null) return "";
				const deadline = reached() ? finalDeadlineMs : deadlineMs;
				return `Used action time: ${actionDurationLabel(elapsed)}. Remaining time: ${actionDurationLabel(Math.max(0, deadline - elapsed))}.\n`;
			},
		});
		// Teardown must sample the clock before it closes this worker's operations.
		this.stopActions.set(thread.id, stopAction);
		let stoppedAtSettlement = false;
		/** An apply-time rejection ends a blocking dispatch without an episode unless work completed. */
		let aborted: DispatchAbort | undefined;
		const retryEvidence = new WorkerRetryEvidence();
		// Routing notices go to BOTH channels: the progress lines (so they are visible
		// while the action runs) and the tool result (so the ORCHESTRATOR reads them —
		// a cost cliff or an evidence gap is its decision to make, not the user's).
		const routeWarn = (message: string, summary = message, priority = 1) => {
			const nestedSettlement = message.startsWith(NESTED_SETTLEMENT_WARNING_PREFIX);
			if (!nestedSettlement && isStartupWarning(message)) {
				if (message.startsWith(startupWarningPrefix)) reportedStartupDetails.push(message.slice(startupWarningPrefix.length));
				if (this.teardownStarted) observeCancellation("session teardown");
				observeStartupFailure();
			}
			if (!nestedSettlement && isLifecycleWarning(message)) lifecycleWarnings.push(message);
			display.warn(summary, priority);
			warnings.push(message);
			lines.push(`⚠ ${message}`);
			if (captureExecutionReports && executionReport === undefined) executionReport = message;
			emit(false);
		};
		// ONE action-scoped refusal report at the managed request boundary. Worker
		// startup, initial work, a later turn, recovery continuation and worker
		// history compaction all cross the same contract, so no event position needs
		// its own detector. The FIRST observation stops this action: the reader below
		// runs before the ordinary prompt, before logical recovery and after the
		// action settles. A refusal makes the action fail visibly, and no later
		// success may replace that result. The contract itself refuses every later
		// request of a refused action, so a continuation that races this reader
		// cannot reach a provider either.
		const captureRefusal = (): string | undefined => {
			const refusal = requestContract.refusal();
			if (refusal !== undefined && reportedRefusal === undefined) {
				reportedRefusal = refusal;
				routeWarn(refusal);
			}
			return reportedRefusal;
		};
		// The early check uses the final assistant after prompt settles to decide
		// recovery. Pi strips recovered transient errors from session.messages.
		// Terminal failures retained from included work take precedence at freeze.
		// Thrown prompts and orchestrator aborts also fail the action.
		const deriveOutcome = (thrown?: { error: unknown }) => {
			const final = latestAssistant ?? lastAssistantMessage(session ? session.messages.slice(messagesBefore) : []);
			if (signal?.aborted) {
				return { status: "failed" as const, diagnostics: independent ? cancellationReason() : "aborted by orchestrator", final };
			}
			if (thrown) {
				const msg = thrown.error instanceof Error ? thrown.error.message : String(thrown.error);
				return { status: "failed" as const, diagnostics: msg, final };
			}
			if (!final) {
				const noResponse = "worker produced no assistant message";
				return {
					status: "failed" as const,
					diagnostics: executionReport === undefined ? noResponse : `${noResponse}. ${executionReport}`,
					final,
				};
			}
			if (final.stopReason === "error" || final.stopReason === "aborted") {
				return {
					status: "failed" as const,
					diagnostics: final.errorMessage ?? `worker stopReason: ${final.stopReason}`,
					final,
				};
			}
			return { status: "ok" as const, diagnostics: undefined, final };
		};

		const recordNested = (name: string, failed: boolean) => {
			const counts = nestedToolCounts.get(name) ?? { failed: 0, succeeded: 0 };
			counts[failed ? "failed" : "succeeded"]++;
			nestedToolCounts.set(name, counts);
			completedFacts.addNestedTool(name, failed);
		};

		const isStep = (name: unknown, parent?: unknown) =>
			(session ?? startupSession)?.isWorkerStepCall?.(name, parent) === true;
		// Pi can copy a message when it projects the transcript.
		const stepIds = new Set<string>();
		const isRecordedStep = (part: { type: string; name?: string; id?: string }) =>
			part.type === "toolCall" && part.name === WORKER_STEP_TOOL && part.id !== undefined && stepIds.has(part.id);
		const isStepResult = (message: { role: string; toolName?: string; toolCallId?: string }) =>
			message.role === "toolResult" && message.toolName === WORKER_STEP_TOOL &&
			message.toolCallId !== undefined && stepIds.has(message.toolCallId);
		const isWorkResult = (message: Parameters<typeof isStepResult>[0]) => message.role === "toolResult" && !isStepResult(message);
		const observeWorkerEvent = (event: { type: string; [k: string]: unknown }) => {
			if (event.type === "turn_start") resumeWork();
			retryEvidence.observe(event);
			if (event.type === "tool_execution_end") {
				const cost = (event.result as { usage?: { cost?: { total?: unknown } } } | undefined)?.usage?.cost?.total;
				if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
					toolCostUsd = (toolCostUsd ?? 0) + cost;
					updateDisplayCost();
					emit(false);
				} else if (cost !== undefined && invalidToolCostWarning === undefined) {
					const name = typeof event.toolName === "string" ? sanitizeForNotify(event.toolName) : "(unknown)";
					invalidToolCostWarning = `slate: ignored invalid worker tool cost from ${name}.`;
					routeWarn(invalidToolCostWarning);
				}
			}
			if ((event.type === "tool_execution_start" || event.type === "tool_execution_end") &&
				isStep(event.toolName, event.parentToolCallId)) return;
			if (event.type === "message_update") {
				// Streaming deltas are deliberately not completed facts.
			} else if (event.type === "tool_execution_start") {
				if (typeof event.parentToolCallId !== "string" && typeof event.toolCallId === "string") {
					completedFacts.startTool(event.toolCallId, event.args);
				}
				display.toolStarted(event.toolName);
				display.previewTool(event.toolName, event.args);
				lines.push(`→ ${(event as unknown as { toolName: string }).toolName}`);
				emit(false);
			} else if (event.type === "tool_execution_end") {
				const tool = event as unknown as { toolName: string; result: unknown; isError: boolean };
				if (isSkippedNestedReply(tool.result)) return;
				const scripts = (session ?? startupSession)?.workerScripts;
				const ownedNested = typeof event.parentToolCallId === "string" && scripts?.owns(event.parentToolCallId);
				const ownedReply = scriptReplyEvidence(tool.result);
				const stoppedAfterLimit = reached() && isTerminalEnd();
				const lateNested = event.parentToolCallId !== undefined && (isTerminalEnd() || attemptsEnded);
				if (tool.isError && !ownedReply && !ownedNested && !stoppedAfterLimit && !lateNested) {
					display.toolFailed(tool.toolName);
					emit(false);
				}
				if (typeof event.parentToolCallId === "string") {
					if (!ownedNested) recordNested(tool.toolName, tool.isError);
				} else if (!ownedReply) {
					completedFacts.addTool(tool.toolName, tool.result, tool.isError,
						typeof event.toolCallId === "string" ? event.toolCallId : undefined);
					if (tool.isError && !stoppedAfterLimit) toolErrors.set(tool.toolName, (toolErrors.get(tool.toolName) ?? 0) + 1);
				} else if (typeof event.toolCallId === "string") {
					completedFacts.discardToolStart(event.toolCallId);
				}
			} else if (event.type === "turn_end") {
				const message = (event as unknown as { message: WorkerAssistantMsg }).message;
				if (message?.role === "assistant") {
					(session ?? startupSession)?.workerReminderCompletedTurn?.(message.stopReason);
				}
			} else if (event.type === "auto_retry_start") {
				// Keep the failed attempt until another assistant response actually replaces it.
				// Pi can cancel during backoff without producing a replacement message.
				retryingCandidate = terminalCandidates.at(-1) === latestAssistant ? latestAssistant : undefined;
			} else if (event.type === "auto_retry_end") {
				retryingCandidate = undefined;
			} else if (event.type === "compaction_start") {
				compactionAttempted = true;
			} else if (event.type === "compaction_end") {
				if (event.result !== undefined && event.aborted !== true) actionCompacted = true;
				compactionAttempted = true;
				if (event.reason === "overflow" && event.willRetry === true && event.result !== undefined &&
					terminalCandidates.at(-1) === latestAssistant) {
					overflowContinuation = latestAssistant;
				}
				if (seenCompactionEvents.has(event)) return;
				seenCompactionEvents.add(event);
				const compactionEvent = event as unknown as {
					result?: { usage?: EpisodeUsage & { cost?: { total?: number } } };
					aborted?: boolean;
				};
				addCompactionUsage(compactionEvent.result?.usage);
			} else if (event.type === "message_end") {
				const msg = (event as unknown as { message: WorkerAssistantMsg }).message;
				if (msg.role !== "assistant") return;
				const incomplete = msg.stopReason === "error" || msg.stopReason === "aborted";
				for (const part of msg.content ?? []) {
					if (part.type === "toolCall" && part.id !== undefined && isStep(part.name)) stepIds.add(part.id);
				}
				const content = msg.content?.filter(part => !isRecordedStep(part));
				const justSteps = content?.length !== msg.content?.length && !content?.some(part => part.type === "toolCall" ||
					(part.type === "text" && /\S/u.test(part.text ?? "")));
				if (retryingCandidate !== undefined && retryingCandidate !== msg) {
					const replaced = terminalCandidates.indexOf(retryingCandidate);
					if (replaced !== -1) terminalCandidates.splice(replaced, 1);
					retryingCandidate = undefined;
				}
				if (overflowContinuation !== undefined) {
					const replaced = terminalCandidates.indexOf(overflowContinuation);
					if (replaced !== -1) terminalCandidates.splice(replaced, 1);
					overflowContinuation = undefined;
				}
				const providerError = msg.stopReason === "error";
				if (providerError && (!isTerminalEnd() || !reached())) terminalCandidates.push(msg);
				const elapsed = stopRecord || attemptsEnded ? null : used();
				// The attempt can still fail or retry. Only the final deadline ends it here.
				if (!providerError || elapsed === null || elapsed < deadlineMs || elapsed >= finalDeadlineMs) checkDeadline(elapsed);
				if (msg.stopReason === "aborted" && (!isTerminalEnd() || !reached())) terminalCandidates.push(msg);
				const reportClosed = isTerminalEnd() || attemptsEnded;
				const lateAtLimit = reportClosed && reached();
				if (lateAtLimit) lateLimitMessages.add(msg);
				if (!lateAtLimit) {
					latestAssistant = msg;
					if (content?.some(part => part.type === "text" && /\S/u.test(part.text ?? ""))) {
						if (started !== undefined) lastWorkerTexts.push(msg);
					}
				}
				if (started !== undefined && !reportClosed && !signal?.aborted && ((session ?? startupSession)?.workerScripts?.canReport() ?? true) &&
					msg.stopReason === "stop" && !msg.content?.some(part => part.type === "toolCall") &&
					msg.content?.some(part => part.type === "text" && /\S/u.test(part.text ?? ""))) latestCompleteReport = msg;
				const emittedText = lateAtLimit && !incomplete ? "" : completedFacts.addAssistant(content, msg.stopReason);
				if (/\S/u.test(emittedText)) completedWorkerText = emittedText;
				usage.turns++;
				usage.input += msg.usage?.input ?? 0;
				usage.output += msg.usage?.output ?? 0;
				addEpisodeUsage("input", msg.usage?.input);
				addEpisodeUsage("output", msg.usage?.output);
				addEpisodeUsage("cacheRead", msg.usage?.cacheRead);
				addEpisodeUsage("cacheWrite", msg.usage?.cacheWrite);
				const reportedCost = msg.usage?.cost?.total;
				if (reportedCost !== undefined) {
					workerCostUsd = (workerCostUsd ?? 0) + reportedCost;
					usage.cost += reportedCost;
					updateDisplayCost();
				}
				const contextTokens = msg.usage?.totalTokens;
				if (typeof contextTokens === "number" && Number.isFinite(contextTokens) && Number.isInteger(contextTokens) && contextTokens >= 0) {
					reportedContextTokens = contextTokens;
					usage.contextTokens = contextTokens;
					if (contextTokens > 0) display.contextTokens = contextTokens;
				}
				if (!justSteps && !lateAtLimit) {
					display.response();
					display.previewMessage(content);
					const text = emittedText.replace(/\s+/g, " ").trim();
					if (text) lines.push(text.length > 120 ? `${text.slice(0, 120)}...` : text);
					emit(false);
				}
			}
		};

		thread.status = "running";
		if (prompt !== opts.task) thread.taskPrefixLength = prompt.length - opts.task.length;
		display.status = "running";
		thread.updatedAt = Date.now();
		let runningSaveFailed = false;
		try {
			const runtime = this.logicalRuntime;
			if (!runtime) throw new DispatchAbort("Logical route admission was lost before worker startup.");
			let logicalRoute: RecoveryCandidate;
			try { logicalRoute = runtime.selectWorker(ctx, choice); }
			catch (error) { throw new DispatchAbort(`Logical worker startup stopped before billed work: ${error instanceof Error ? error.message : String(error)}`); }
			const excluded = new Set<string>();
			const refusal = (route: RecoveryCandidate, error?: string, credential = false) =>
				reportFailure(workerRefusal(runtime, ctx, choice.category, route, excluded, error, credential));
			const queuedValidation = await runtime.validateWorker(ctx, logicalRoute);
			if (independent && signal?.aborted) throw new DispatchStop(cancellationReason());
			if (this.teardownStarted) throw new DispatchStop("Logical worker startup was cancelled during session teardown.");
			if (!queuedValidation.ok) throw new DispatchAbort(refusal(logicalRoute, queuedValidation.reason, true));
			startedRoute = finalRoute = logicalRoute;
			workerSelection = `${category === undefined ? "Selected concrete variant" : `Selected for category ${category}`}: ${describeWorkerRoute(logicalRoute)}`;
			thread.selectedModel = logicalRoute.logicalModel;
			thread.selectedEffort = logicalRoute.effort;
			try { this.saveAction(thread, ctx, independent, "save running state"); }
			catch (error) {
				runningSaveFailed = true;
				if (independent) throw error;
				const reason = `Slate could not start thread ${thread.id}: ${sanitizeForNotify(error instanceof Error ? error.message : String(error), 200)}. ` +
					"Nothing ran and no episode was recorded.";
				this.removeThread(thread, "failed", reason);
				try { this.store.save(); } catch { /* the in-memory rollback remains authoritative */ }
				throw new Error(reason);
			}
			display.selectVariant(logicalRoute.logicalModel, logicalRoute.effort);
			emit(false);
			const open = planSessionOpen(logicalRoute);
			requestContract.expect(logicalRoute);
			onAbort = () => {
				observeCancellation(independent ? "session owner" : "caller");
				stopAction(cancellationReason());
			};
			if (signal?.aborted === true) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			try {
				({ session } = await this.openWorkerFor({
					thread,
					ctx,
					open,
					tools: thread.tools,
					report: routeWarn,
					reportCleanup: independent ? (operation, error) => this.warnIndependent(thread, ctx, operation, error) : undefined,
					requestContract,
					reviewGuidance,
					changeGuidance,
					observeStartupFailure: (detail) => {
						if (this.teardownStarted) observeCancellation("session teardown");
						observeStartupFailure();
						recordTerminalFailure(detail);
						// worker.ts rethrows this exact aggregate after reporting each handler
						// error. Only that replay is redundant. Loader warnings do not cover
						// a later direct failure, such as a built-in-tool collision.
						const reportedAggregate = `slate: worker extension startup did not complete: ${reportedStartupDetails.join("; ")}`;
						if (reportedStartupDetails.length === 0 || detail !== reportedAggregate) startupFailureDetail = detail;
					},
					recordScript: ({ number, outcome, result, cause, input }) => {
						sawScript = true;
						completedFacts.addScript(number, cause ? `${outcome} by ${cause}` : outcome, result, input);
					},
					recordScriptToolFailure: (name, script) => {
						if (isTerminalEnd() || attemptsEnded) return;
						if (script !== undefined) {
							toolErrors.set(name, (toolErrors.get(name) ?? 0) + 1);
						}
						display.toolFailed(name);
						emit(false, undefined, script !== undefined);
					},
					recordScriptNested: recordNested,
					onStep: (value, longDescription) => {
						const label = displayLabel(value, MAX_STEP_CHARACTERS);
						if (!label) return;
						display.step = label;
						display.longStep = longDescriptionText(longDescription) || undefined;
						display.lastStepAt = Date.now();
						emit(false);
					},
					observeSession: (created) => {
						startupSession = created;
						try {
							const file = created.sessionManager?.getSessionFile?.();
							if (file) {
								const ref = transcriptReference(ctx.cwd, file);
								if (!ref) throw new Error("Invalid worker transcript location.");
								this.transcriptPaths.set(thread, ref);
								// Save the link before a startup handler can write worker messages.
								this.store.appendTranscriptLink(thread, ref);
							}
						} catch (error) { this.warnTranscriptLink(thread, ctx, error); }
						if (unsubscribe === undefined) unsubscribe = created.subscribe(observeWorkerEvent);
						// Append after capture and before startup handlers can request a turn.
						// Pi appends this non-triggering message synchronously while idle.
						if (actionMessage) void created.sendCustomMessage(actionMessage, { triggerTurn: false })
							.catch((error: unknown) => { actionMessageFailure = error; });
					},
				}));
			} catch (error) {
				if (this.teardownStarted) observeCancellation("session teardown");
				throw error;
			}
			if (actionMessageFailure !== undefined) throw new Error("Worker action-folder message could not be delivered.", { cause: actionMessageFailure });
			if (signal?.aborted === true) throw new DispatchStop(independent ? cancellationReason() : "Logical worker startup was cancelled by the caller.");
			if (this.live.get(thread.id) !== session) throw new DispatchStop("Logical worker startup was cancelled during session teardown.");
			// Worker startup crosses this same request owner. A refusal recorded there
			// ends the action HERE, so no ordinary request follows the refused one.
			// The action owns the startup work of its own worker session, so that work
			// stays inside the action slice. The catch below records the accepted pair,
			// the refusal and the completed startup output of this failed action.
			const refusedAtStartup = captureRefusal();
			if (refusedAtStartup !== undefined) throw new Error(refusedAtStartup);
			try { session.setThinkingLevel(logicalRoute.effort); }
			catch (error) {
				throw new DispatchAbort(`Logical worker startup could not apply fixed effort: ${sanitizeForNotify(error instanceof Error ? error.message : String(error), 200)}.`);
			}
			const appliedValidation = await runtime.validateWorker(ctx, logicalRoute);
			if (!independent && signal?.aborted && appliedValidation.ok) throw new Error("aborted before worker start");
			if (!independent && this.teardownStarted) {
				observeCancellation("session teardown");
				observeStartupFailure();
				throw new Error("Logical worker startup was cancelled during session teardown.");
			}
			const checkPromptOwner = () => {
				if (signal?.aborted) throw new DispatchStop(independent ? cancellationReason() : "Logical worker startup was cancelled by the caller.");
				if (this.teardownStarted || this.live.get(thread.id) !== session) {
					throw new DispatchStop("Logical worker startup was cancelled during session teardown.");
				}
			};
			checkPromptOwner();
			if (!appliedValidation.ok) throw new DispatchAbort(refusal(logicalRoute, appliedValidation.reason, true));

			messagesBefore = session.messages.length;
			startupLeaf = session.sessionManager?.getLeafId();
			// Startup assistant messages remain completed facts, but they cannot
			// classify the ordinary task or a slash command that returns no response.
			latestAssistant = undefined;
			latestCompleteReport = undefined;
			executionReport = undefined;
			terminalCandidates.length = 0;
			overflowContinuation = undefined;
			retryingCandidate = undefined;
			session.resetIncludedOperationFailure?.();
			// Test doubles that bypass openWorkerFor's callback still receive capture.
			if (unsubscribe === undefined) unsubscribe = session.subscribe(observeWorkerEvent);

			checkPromptOwner();

			// Pi recognizes a command only at the start of the exact prompt.
			if (prompt.startsWith("/")) await session.sendCustomMessage({
				customType: ACTION_LIMIT_MESSAGE_TYPE, content: workerLimitLine(opts.timeLimitMinutes), display: false,
			}, { deliverAs: "nextTurn" });
			checkPromptOwner();

			// Attempt 1. Pi owns retries on this physical route. Route validation may
			// await credential work, so capture the final live route and effort only
			// after it settles. Keep capture and prompt invocation in one synchronous
			// path so an extension callback cannot change the selection between them.
			retryEvidence.reset();
			const applied = this.captureAppliedRoute(session, logicalRoute);
			if (!applied.ok) throw new DispatchAbort(`Logical worker startup stopped before billed work: ${applied.reason}`);
			let thrown: { error: unknown } | undefined;
			try {
				captureExecutionReports = true;
				if (publishStart && !signal?.aborted && !this.teardownStarted &&
					this.live.get(thread.id) === session && requestContract.refusal() === undefined) {
					publishStart(thread.id);
				}
				checkPromptOwner();
				started = this.actionClock.now();
				const promptRun = session.prompt(prompt);
				armDeadline(0);
				// COMMIT POINT: prompt execution has started. A caller may no longer
				// roll this dispatch back or repeat its action on another thread.
				workerCallStarted = true;
				await promptRun;
			} catch (error) {
				if (error instanceof DispatchStop) throw error;
				thrown = { error };
			}
			lastExecution = requestContract.latestAccepted();
			let outcome = deriveOutcome(thrown);
			if (thrown) promptFailure = outcome.diagnostics;
			// A refusal from worker startup or from this prompt, including one inside
			// automatic history compaction, is a terminal fault for this action. It
			// therefore starts no logical recovery and no substitute request.
			const refusedBeforeRecovery = captureRefusal();
			({ status, diagnostics } = outcome);


			// Logical recovery starts only after direct Pi events prove that retries on
			// the current physical route are exhausted. The same worker session and its
			// transcript are retained. Only the continuation nudge is added.
			const recoverySession = session;
			const isAborted = () => signal?.aborted === true || (reached() && isTerminalEnd());
			const initialAttempt = refusedBeforeRecovery !== undefined
				? { kind: "terminal-fault" as const, reason: refusedBeforeRecovery }
				: thrown !== undefined && !isAborted()
					? { kind: "unknown" as const, reason: "The worker prompt threw without cancellation evidence." }
				: outcome.final === undefined
					? { kind: "terminal-fault" as const, reason: outcome.diagnostics ?? "The worker produced no assistant response." }
				: lastExecution === undefined
					? { kind: "unknown" as const, reason: outcome.diagnostics ?? "The worker prompt has no validated physical execution facts." }
					: retryEvidence.classify({
						final: outcome.final,
						value: outcome.final,
						actualEffort: lastExecution.effort,
						aborted: isAborted(),
						contextWindow: recoverySession.model?.contextWindow,
					});
			if (initialAttempt.kind === "retry-exhausted" && category !== undefined) {
				const failed = [describeWorkerRoute(logicalRoute)];
				const skipped: string[] = [];
				excluded.add(logicalRoute.provider);
				const candidates = function* () {
					while (true) {
						const candidate = runtime.selectCategory(ctx, category, excluded);
						if (!candidate) return;
						excluded.add(candidate.provider);
						yield candidate;
					}
				};
				const stoppedRecovery = () => isAborted() || this.live.get(thread.id) !== recoverySession;
				const warnUnusable = (route: RecoveryCandidate, reason: string) => {
					skipped.push(describeWorkerRoute(route));
					routeWarn(`Slate skipped ${describeWorkerRoute(route)} during recovery: ${reason}`);
				};
				const retainedToolResults = recoverySession.messages.slice(messagesBefore).filter(isWorkResult);
				const recoveryAttempts = new Set<WorkerAssistantMsg>();
				if (outcome.final !== undefined) recoveryAttempts.add(outcome.final);
				const recovery = await executeRecovery({
					candidates: candidates(),
					retainedToolResults,
					validateSwitch: async (candidate) => {
						if (stoppedRecovery()) return { ok: true };
						const validation = await runtime.validateWorker(ctx, candidate);
						if (stoppedRecovery()) return { ok: true };
						if (!validation.ok) warnUnusable(candidate, validation.reason);
						return validation;
					},
					attempt: async ({ candidate, retainedToolResults: retained }) => {
						if (isAborted() || this.live.get(thread.id) !== recoverySession) return { kind: "cancelled" as const };
						const beforeToolResults = recoverySession.messages.filter(isWorkResult);
						if (retained.some((message) => !beforeToolResults.includes(message))) {
							return { kind: "unknown" as const, reason: "A retained tool result disappeared before logical recovery." };
						}
						retryEvidence.reset();
						try {
							await recoverySession.setModel(resolveModel(ctx, `${candidate.provider}/${candidate.model}`));
							recoverySession.setThinkingLevel(candidate.effort);
						} catch (error) {
							return { kind: "terminal-fault" as const, reason: `The recovery route could not be applied: ${sanitizeForNotify(error instanceof Error ? error.message : String(error), 200)}.` };
						}
						if (isAborted() || this.live.get(thread.id) !== recoverySession) return { kind: "cancelled" as const };
						const recoveryValidation = await runtime.validateWorker(ctx, candidate);
						if (stoppedRecovery()) return { kind: "cancelled" as const };
						if (!recoveryValidation.ok) {
							warnUnusable(candidate, recoveryValidation.reason);
							return { kind: "unavailable" as const };
						}
						// No Slate-owned await may separate this final capture from prompt().
						const recoveryApplied = this.captureAppliedRoute(recoverySession, candidate);
						if (!recoveryApplied.ok) return { kind: "terminal-fault" as const, reason: recoveryApplied.reason };
						requestContract.expect(candidate);
						this.failoverLive.set(thread.id, `${recoveryApplied.model.provider}/${recoveryApplied.model.id}`);
						let retryThrow: { error: unknown } | undefined;
						resumeWork();
						if (isTerminalEnd()) return { kind: "cancelled" as const };
						try { await recoverySession.prompt(FAILOVER_NUDGE); } catch (error) { retryThrow = { error }; }
						lastExecution = requestContract.latestAccepted();
						const retryOutcome = deriveOutcome(retryThrow);
						outcome = retryOutcome;
						if (retryThrow) promptFailure = retryOutcome.diagnostics;
						// Recovery may replace failures in its ordinary attempt chain, not
						// other included turns. Wait for proved recovery success below.
						// A refused recovery request, including a refused compaction inside
						// this prompt, ends the operation. No further candidate may replace it.
						const refusedRecovery = captureRefusal();
						if (refusedRecovery !== undefined) return { kind: "terminal-fault" as const, reason: refusedRecovery };
						if (retryThrow !== undefined && !isAborted()) return { kind: "unknown" as const, reason: "The recovery prompt threw without cancellation evidence." };
						const classified = retryEvidence.classify({
							final: retryOutcome.final,
							value: retryOutcome.final,
							actualEffort: recoveryApplied.effort,
							aborted: isAborted(),
							contextWindow: recoverySession.model?.contextWindow,
						});
						if (classified.kind === "retry-exhausted") {
							failed.push(describeWorkerRoute(candidate));
							if (retryOutcome.final !== undefined) recoveryAttempts.add(retryOutcome.final);
						}
						if (classified.kind === "terminal-fault" && classified.permanentProviderRefusal) {
							return { kind: "terminal-fault" as const, reason: refusal(candidate, retryOutcome.final?.errorMessage) };
						}
						return classified;
					},
				});
				if (recovery.kind === "success") {
					// Every exhausted route is one attempt in this ordinary recovery chain.
					// Leave failures from other included work in their observed order.
					for (const recoveredAttempt of recoveryAttempts) {
						const replaced = terminalCandidates.indexOf(recoveredAttempt);
						if (replaced !== -1) terminalCandidates.splice(replaced, 1);
					}
					finalRoute = recovery.candidate;
					status = "ok";
					diagnostics = undefined;
				} else {
					status = "failed";
					diagnostics = recovery.kind === "unknown" || recovery.kind === "terminal-fault"
						? recovery.reason
						: recovery.kind === "cancelled" ? "logical recovery was cancelled"
							: reportFailure([
								`No usable variant remains in category ${category}.`,
								`Failed after retries: ${failed.join(", ")}.`,
								...(skipped.length ? [`Skipped without a request: ${skipped.join(", ")}.`] : []),
								"Ask the user before using a higher category.",
							].join("\n"));
				}
			} else if (initialAttempt.kind === "retry-exhausted") {
				status = "failed";
				diagnostics = reportFailure([`Variant failed: ${describeWorkerRoute(logicalRoute)}.`,
					"Slate does not switch a concrete call.", providerErrorLine(outcome.final?.errorMessage)].join("\n"));
			} else if (initialAttempt.kind === "terminal-fault" && initialAttempt.permanentProviderRefusal) {
				status = "failed";
				diagnostics = refusal(logicalRoute, outcome.final?.errorMessage);
			} else if (initialAttempt.kind !== "success") {
				status = "failed";
				diagnostics = initialAttempt.kind === "unknown"
					? initialAttempt.reason
					: initialAttempt.kind === "cancelled" ? "worker action was cancelled" : diagnostics;
			}
			// The last read of the same owner. It records the refusal of an action whose
			// work already stopped at the reader that observed it first. A refused action
			// is failed here whatever the classified outcome said.
			const refusedDuringAction = captureRefusal();
			if (refusedDuringAction !== undefined) {
				status = "failed";
				diagnostics = refusedDuringAction;
				hasRoutingReport = false;
			}

		} catch (error) {
			if (runningSaveFailed) throw error;
			// The ONE non-billed exit (module header). Everything else in this method —
			// including a session that could not be opened — keeps its historical
			// behaviour of becoming a FAILED episode, because by then the action was
			// attempted; a DispatchAbort is raised only from the pre-prompt routing
			// phase, where nothing has been spent, so it must not manufacture work.
			recordTerminalFailure(error instanceof Error ? error.message : String(error));
			if (this.teardownStarted) observeCancellation("session teardown");
			if (error instanceof DispatchAbort) {
				aborted = signal?.aborted === true
					? new DispatchStop(independent ? cancellationReason() : "Logical worker startup was cancelled by the caller.")
					: error;
			} else {
				status = "failed";
				const failure = error instanceof Error ? error.message : String(error);
				// A refusal latched on this owner survives a failed opening, and a startup
				// error is an independent fact. Report both, and each one exactly once.
				const refused = captureRefusal();
				diagnostics = refused === undefined || refused === failure ? failure : `${failure}; ${refused}`;
				// A request that startup already accepted keeps its physical facts. A
				// prompt that ran recorded its own facts, and those stay unchanged.
				if (lastExecution === undefined) lastExecution = requestContract.latestAccepted();
				// The action owns the worker session it opened, so a failed opening keeps
				// that transcript readable for the failed result. This adoption starts no
				// lifetime: openWorkerSession already shut such a session down, and every
				// later shutdown of the same session is memoized.
				if (session === undefined) session = startupSession;
			}
		} finally {
			ordinarySucceededBeforeSettlement = workerCallStarted && status === "ok";
			const ownedSession = session ?? startupSession;
			const scriptFailure = ownedSession?.workerScripts?.failure() ??
				(ownedSession?.workerHasQueuedWork?.() ? "worker has queued work" :
					sawScript && latestAssistant?.stopReason === "length" ? "worker response is incomplete" : undefined);
			// No route attempt follows this decision. A rejected included operation
			// may leave the ordinary request running until this point.
			const retainedError = terminalCandidates[0];
			const decidedFailure = (status === "failed" ? diagnostics : undefined) ??
				ownedSession?.includedOperationFailure?.() ??
				(retainedError ? retainedError.errorMessage ?? `worker stopReason: ${retainedError.stopReason}` : undefined) ??
				scriptFailure;
			if (decidedFailure !== undefined && !signal?.aborted && !this.teardownStarted) {
				recordTerminalFailure(decidedFailure);
				if (scriptFailure !== undefined) settlementFailureBeforeStop = decidedFailure;
			}
			if (signal?.aborted || this.teardownStarted) decide("stop", cancellationReason());
			else if (decidedFailure !== undefined || aborted) {
				const kind = scriptFailure !== undefined && decidedFailure === scriptFailure ? "final-check" : "failure";
				decide(kind, decidedFailure ?? aborted?.message);
			}
			else normalEnd();
			attemptsEnded = true;
			clearDeadline?.();
			if (started !== undefined) thread.actionUsedMs = stopRecord?.used ?? undefined;
			requestContract.invalidate();
			if (reached() && stopRecord?.kind === "failure") abortWork("stop");
			else closeOperations(stopRecord?.kind === "limit" ? "limit" : "stop");
			try {
				await ownedSession?.settleManagedOperations?.();
				await callerAbort;
			}
			finally {
				workerSettled = true;
				if (session === undefined) session = startupSession;
			}
			if (lastExecution === undefined) lastExecution = requestContract.latestAccepted();
			settlementRefusal = captureRefusal();
			if (settlementRefusal !== undefined) {
				status = "failed";
				diagnostics = diagnostics === undefined || diagnostics.includes(settlementRefusal)
					? diagnostics ?? settlementRefusal
					: hasRoutingReport ? `${settlementRefusal}\n${diagnostics}` : `${diagnostics}; ${settlementRefusal}`;
			}
			frozenCompletedFacts = completedFacts.freeze();
			// Only the settled, frozen action gets a stored outcome. The early
			// outcome above decides retry and recovery, not durable success.
			const terminal = terminalCandidates[0];
			const terminalFailure = terminal?.errorMessage ?? (terminal ? `worker stopReason: ${terminal.stopReason}` : undefined);
			const includedFailure = ownedSession?.includedOperationFailure?.();
			const repeatsProviderError = (cause: string | undefined) => hasRoutingReport && cause !== undefined &&
				terminalCandidates.some((message) => (message.errorMessage ?? `worker stopReason: ${message.stopReason}`) === cause);
			let settledOutcomeFailure: string | undefined;
			if (workerCallStarted && status === "ok") {
				const failure = includedFailure ?? terminalFailure;
				if (failure !== undefined) {
					status = "failed";
					diagnostics = failure;
				} else {
					const settled = deriveOutcome();
					if (settled.status === "failed") {
						status = "failed";
						diagnostics = settledOutcomeFailure = settled.diagnostics;
					}
				}
			}
			const settledScriptFailure = scriptFailure ?? ownedSession?.workerScripts?.failure();
			if (settledScriptFailure !== undefined && !signal?.aborted && !this.teardownStarted) {
				status = "failed";
				for (const cause of [terminalFailure, includedFailure, settledScriptFailure]) {
					if (cause !== undefined && !repeatsProviderError(cause) && !diagnostics?.includes(cause)) {
						diagnostics = hasRoutingReport && diagnostics ? `${cause}\n${diagnostics}` : diagnostics ? `${diagnostics}. ${cause}` : cause;
					}
				}
			}
			stoppedAtSettlement = independent && signal?.aborted === true;
			const stopped = signal?.aborted === true || this.teardownStarted;
			if (stopped && terminalFailureBeforeStop !== undefined) {
				display.statusReason = settlementFailureBeforeStop ?? (hasRoutingReport ? diagnostics : terminalFailureBeforeStop);
				if (settlementFailureBeforeStop !== undefined) {
					status = "failed";
					diagnostics = settlementFailureBeforeStop;
				}
			}
			display.status = stopped
				? terminalFailureBeforeStop === undefined ? "cancelled" : "failed"
				: status === "failed" || aborted ? "failed" : "successful";
			if (stopRecord?.kind === "failure" && status === "ok" && stopRecord.failure !== undefined) {
				status = "failed";
				diagnostics = stopRecord.failure;
			}
			if (reached()) {
				status = "failed";
				diagnostics = hasRoutingReport && diagnostics ? `${limitFailure}\n${diagnostics}` : stopRecord?.failure ?? limitFailure;
				if (!hasRoutingReport && stopRecord?.kind === "normal") {
					const causes = stopped ? [settlementRefusal, includedFailure]
						: [settlementRefusal, includedFailure, terminalFailure, settledOutcomeFailure, settledScriptFailure];
					for (const cause of causes) {
						if (cause !== undefined && !diagnostics.includes(cause)) diagnostics += ` ${cause}`;
					}
				}
				display.status = "failed";
				display.statusReason = diagnostics;
			}
			captureExecutionReports = false;
			unsubscribe?.();
			if (onAbort) signal?.removeEventListener("abort", onAbort);
		}

		if (startupFailureDetail !== undefined) {
			routeWarn(`${startupWarningPrefix}${sanitizeForNotify(startupFailureDetail, 200)}`);
		}
		const cancelledDuringStartup = startupCancellation();

		if (aborted && (independent || frozenCompletedFacts?.hasFacts || toolCostUsd !== undefined || invalidToolCostWarning !== undefined)) {
			status = "failed";
			diagnostics = diagnostics ?? aborted.message;
			aborted = undefined;
		}

		if (aborted) {
			display.stopTime();
			captureErrorAnswer();
			// Apply-time rejection occurs before the worker call. Remove the accepted
			// placeholder so an unbilled abort leaves neither a thread nor an episode.
			this.removeThread(thread, aborted instanceof DispatchStop ? "cancelled" : "failed", aborted.message);
			try {
				this.store.save();
			} catch {
				/* the in-memory removal remains authoritative */
			}
			// The finalizer reports a rejected close. Include lifecycle warnings here after close.
			await closeOwnedWorker().catch(() => {});
			const message = hasRoutingReport ? [appendLifecycleWarnings("").trim(), aborted.message].filter(Boolean).join("\n")
				: appendLifecycleWarnings(aborted.message);
			throw aborted instanceof DispatchStop ? new DispatchStop(message) : new Error(message);
		}

		const cancelledAfterStart = workerCallStarted &&
			(signal?.aborted === true || (session !== undefined && this.live.get(thread.id) !== session));
		const cancelledAction = !reached() && (independent ? stoppedAtSettlement : cancelledDuringStartup || cancelledAfterStart);
		const preserveCancellableEvidence = frozenCompletedFacts?.hasFacts || toolCostUsd !== undefined || invalidToolCostWarning !== undefined;
		if (cancelledAction && preserveCancellableEvidence && settlementFailureBeforeStop === undefined) {
			status = "failed";
			if (independent) {
				const reason = cancellationReason();
				if (!(diagnostics ?? "").includes(reason)) diagnostics = diagnostics ? `${reason}${hasRoutingReport ? "\n" : ": "}${diagnostics}` : reason;
			} else if (cancelledDuringStartup) diagnostics = cancellationReason();
			else if (ordinarySucceededBeforeSettlement && settlementRefusal === undefined) diagnostics = cancellationReason();
			else diagnostics ??= cancellationReason();
		}
		if (cancelledAction && !preserveCancellableEvidence && settlementFailureBeforeStop === undefined) {
			display.stopTime();
			captureErrorAnswer();
			const reason = independent || cancelledDuringStartup ? cancellationReason() : signal?.aborted === true ? "cancelled by the caller" : "cancelled during session teardown";
			thread.status = "cancelled";
			thread.outcomeReason = reason;
			thread.updatedAt = Date.now();
			const cancellationSaveError = await saveAndClose("save cancelled state", closeOwnedWorker);
			if (cancellationSaveError !== undefined) {
				throw new Error(appendLifecycleWarnings(`Thread ${thread.id} was ${reason}, and Slate could not save that terminal state: ${sanitizeForNotify(cancellationSaveError instanceof Error ? cancellationSaveError.message : String(cancellationSaveError), 200)}.`));
			}
			throw new DispatchStop(appendLifecycleWarnings(`Thread ${thread.id} was ${reason}. No episode was recorded.`));
		}

		if (sawScript && latestCompleteReport === undefined) routeWarn("slate: no complete worker report exists.");
		if (status === "failed" && display.status !== "cancelled") display.status = "failed";
		const routingFailure = status === "failed" && hasRoutingReport ? diagnostics : undefined;
		const failedTools = [...toolErrors.keys()].sort();
		// List at most five bounded names and report how many names are omitted.
		const listedTools = failedTools.slice(0, 5).map((name) => `${headerField(name, 80) ?? "(unknown)"} (${toolErrors.get(name)})`);
		const omittedTools = failedTools.length - listedTools.length;
		const toolErrorWarning = failedTools.length > 0
			? `slate: completed tool calls failed: ${listedTools.join(", ")}${omittedTools > 0 ? `, and ${omittedTools} more` : ""}.`
			: undefined;
		if (toolErrorWarning) routeWarn(toolErrorWarning);
		const actionMessages = session ? session.messages.slice(messagesBefore) : [];
		if ((stopRecord?.kind === "normal" || stopRecord?.kind === "final-check") && workerReminderDeliveryMissing(
			actionMessages,
			session?.workerReminderHandledToolResult?.() === true,
			actionCompacted,
		)) {
			display.warn("Review the worker transcript before you rely on the result.", 2);
			routeWarn("slate: a worker tool result reached the reminder handler, but the reminder is missing. Review the worker transcript before you rely on the result.");
			emit(false);
		}
		const compressionMessages = messagesForCompression(
			actionMessages.flatMap<typeof actionMessages[number]>(message => {
				if (isStepResult(message)) return [];
				if (message.role !== "assistant") return [message];
				if (lateLimitMessages.has(message)) return [];
				if (!message.content) return [message];
				const content = message.content.filter(part => !isRecordedStep(part));
				if (content.length === message.content.length) return [message];
				return content.some(part => part.type === "toolCall" || (part.type === "text" && /\S/u.test(part.text)))
					? [{ ...message, content }] : [];
			}),
			prompt,
			Array.isArray(opts.contextEpisodeIds) && opts.contextEpisodeIds.length ? undefined : opts.task,
		);

		const shellStopWarning = warnings.includes(SHELL_STOP_WARNING) ? SHELL_STOP_WARNING : undefined;
		// Keep facts from the last route that actually reached prompt execution.
		// A rejected recovery switch must not replace the prior execution history.
		const ranModel = lastExecution?.model;
		const actualModel = ranModel ? `${ranModel.provider}/${ranModel.id}` : undefined;
		const actualEffort = lastExecution?.effort;

		// An event-local response flag and recorded billing survive host rewrites of
		// session.messages. Either selects compression even when the rewritten slice
		// no longer contains an assistant message. A reported zero cost still proves
		// that a call produced billing evidence.
		const actionHasBillingEvidence =
			workerCostUsd !== undefined ||
			toolCostUsd !== undefined ||
			compactionCostUsd !== undefined ||
			Object.values(compactionUsage).some((quantity) => quantity > 0);
		// Zeros for unused sources belong in the episode, not the billing evidence.
		const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const workerAndCompactionAccounting = {
			...(!requestContract.requestStarted() ? { ...zeroUsage, workerCostUsd: 0 } : {}),
			...episodeUsage,
			...(workerCostUsd !== undefined ? { workerCostUsd } : {}),
			...(!compactionAttempted ? { compactionUsage: zeroUsage, compactionCostUsd: 0 } : {}),
			...(Object.keys(compactionUsage).length > 0 ? { compactionUsage } : {}),
			...(compactionCostUsd !== undefined ? { compactionCostUsd } : {}),
		};
		if (status === "failed" && !frozenCompletedFacts?.hasFacts && !actionHasBillingEvidence) {
			captureErrorAnswer();
			const reason = diagnostics ?? "the worker action failed";
			const totalActionCost = display.costUsd ?? 0;
			let failed: ReturnType<typeof writeFailedEpisode>;
			try {
				failed = writeFailedEpisode({
					ctx, episodeId, threadId: thread.id, threadName: thread.name, task: opts.task,
					diagnostics: hasRoutingReport ? [shellStopWarning, invalidToolCostWarning, reason].filter(Boolean).join("\n")
						: [shellStopWarning, invalidToolCostWarning === undefined ? reason : `${reason}. ${invalidToolCostWarning}`].filter(Boolean).join(" "),
					failureReport: hasRoutingReport,
					workerModel: ranModel, workerCostUsd: totalActionCost, runtimeFolder: this.runtimeFolder,
					actionTime: actionTimeText(thread), noCompleteReport: selectFinalAnswer(actionMessages).heading === "Last worker text",
				});
			} catch (error) {
				display.stopTime();
				const storageCause = error instanceof EpisodePersistenceError ? error.originalError : error;
				const storageDetail = sanitizeForNotify(storageCause instanceof Error ? storageCause.message : String(storageCause), 200);
				const storageReason = `failure episode persistence failed: ${storageDetail}`;
				thread.status = "failed";
				thread.outcomeReason = hasRoutingReport ? `${storageReason}\n${reason}` : `${reason}; ${storageReason}`;
				thread.updatedAt = Date.now();
				this.store.workerCostUsd += totalActionCost;
				const episodeError = error instanceof EpisodePersistenceError ? error : undefined;
				const saveError = await saveAndClose("save terminal state", closeBeforeFinal, episodeError);
				if (!independent && saveError !== undefined) {
					const detail = `thread state persistence failed: ${sanitizeForNotify(saveError instanceof Error ? saveError.message : String(saveError), 200)}`;
					thread.outcomeReason = hasRoutingReport ? `${detail}\n${thread.outcomeReason}` : `${thread.outcomeReason}; ${detail}`;
				}
				emit(true, "failed");
				const saveDetail = saveError === undefined ? "" : ` Slate could not save its terminal thread state: ${sanitizeForNotify(saveError instanceof Error ? saveError.message : String(saveError), 200)}.`;
				throw new Error(withRoutingFailure(appendLifecycleWarnings(`${hasRoutingReport ? "" : `Thread ${thread.id} failed: ${sanitizeForNotify(reason, 200)}. `}Slate could not store episode ${episodeId}: ${storageDetail}.${saveDetail}`)));
			}
			display.stopTime();
			const episode: EpisodeRecord = {
				id: episodeId, threadId: thread.id, task: opts.task, status: "failed", file: failed.file,
				reason: opts.reason!,
				...(startedRoute ? { logicalModel: startedRoute.logicalModel, requestedModel: `${startedRoute.provider}/${startedRoute.model}`, requestedEffort: startedRoute.effort } : {}),
				...(actualModel ? { model: actualModel } : {}),
				...(actualEffort ? { effort: actualEffort } : {}),
				...workerAndCompactionAccounting,
				...(reportedContextTokens !== undefined ? { contextTokens: reportedContextTokens } : {}),
				compressorUsage: zeroUsage, compressorCostUsd: 0, createdAt: Date.now(),
			};
			this.store.episodes.set(episodeId, episode);
			thread.episodeId = episodeId;
			thread.status = "failed";
			thread.outcomeReason = reason;
			thread.updatedAt = Date.now();
			this.store.workerCostUsd += totalActionCost;
			const saveError = await saveAndClose("save terminal state", closeBeforeFinal);
			if (saveError !== undefined) {
				emit(true, "failed");
				throw new Error(withRoutingFailure(appendLifecycleWarnings(`Slate stored episode ${episodeId}, but could not save its thread record: ${sanitizeForNotify(saveError instanceof Error ? saveError.message : String(saveError), 200)}.`)));
			}
			emit(true, "failed");
			return { episodeText: failed.text, episode, thread, usage, warnings, display: display.details(), workerSelection, routingFailure };
		}
		// Capture before compression so an episode-write failure does not itself
		// remove the exact output. The returned union is the single source for the
		// path, byte count, truncation fact and structural grammar result.
		//
		// BG6: this feature must NEVER fail a dispatch and never fail an episode, so
		// EVERY step of it sits inside one guard — reading the final message,
		// extracting its text, the capture, both warnings and the progress emit.
		// The guard used to cover only the two fs calls inside captureObservation, so
		// a throw from any other step escaped, left the thread stuck "running" and
		// lost the episode the action had already paid for. The fallback below is the
		// answer to a throw: it is the same not-stored fact a failed write records,
		// because both mean there is no file to point at.
		let observation: ObservationCapture | ObservationRecord = {
			stored: false,
			reason: "write-failed",
			grammar: "absent",
			zeroFindings: false,
		};
		let answer: ReturnType<typeof selectFinalAnswer> | undefined;
		try {
			answer = selectFinalAnswer(actionMessages);
			const finalMessage = answer.message;
			observation = captureObservation(ctx.cwd, episodeId, finalMessage ? (finalMessage.content ?? []) : undefined, this.runtimeFolder);
			const warningsBeforeObservation = warnings.length;
			if (!observation.stored && observation.reason === "write-failed" && "warning" in observation) routeWarn(observation.warning);
			const judgementType = isJudgementThreadType(thread.type);
			// SE1: the id can come from a restored snapshot, so every observation
			// warning uses the shared notification sanitizer.
			const safeEpisodeId = sanitizeForNotify(episodeId, 80);
			if (judgementType && !observation.stored && observation.reason === "no-final-message") {
				routeWarn(
					`slate: episode ${safeEpisodeId} produced no final response, so no compact findings row is available.`,
				);
			} else if (judgementType && !observation.stored && observation.reason === "no-final-text") {
				routeWarn(
					`slate: episode ${safeEpisodeId}'s final response contained no text blocks, so no compact findings row is available.`,
				);
			} else if (shouldWarnFindingsGrammar(
				status,
				judgementType,
				observation.grammar,
				"zeroFindings" in observation && observation.zeroFindings,
			)) {
				const responseScope = observation.stored ? "stored final response" : "final response";
				if (observation.grammar === "absent") {
					routeWarn(
						`slate: episode ${safeEpisodeId}'s ${responseScope} has no pipe-delimited findings row. Use exactly five fields for each finding. Put a file and line or line range in the location field, with no pipe character. Otherwise end with the exact line No findings.`, "",
					);
				} else {
					routeWarn(
						`slate: episode ${safeEpisodeId}'s ${responseScope} has a malformed findings row. Use exactly five pipe-delimited fields for each finding. Put a file and line or line range in the location field, with no pipe character.`, "",
					);
				}
			}
			if (warnings.length > warningsBeforeObservation) emit(false);
		} catch (error) {
			// Reporting is BEST EFFORT on purpose: the throw may have come from the
			// progress channel itself, and the dispatch must survive a broken one.
			// Whatever `observation` holds by now is kept — a capture that succeeded
			// before a later step threw keeps its real facts.
			try {
				routeWarn(
					`slate: could not record observations for episode ${sanitizeForNotify(episodeId, 80)} — ` +
						sanitizeForNotify(error instanceof Error ? error.message : String(error)),
				);
			} catch {
				/* nothing about an observation may end a dispatch */
			}
		} finally {
			try { display.finalAnswer(answer?.message, answer?.heading === "Last worker text"); } catch { display.finalAnswer(); }
		}
		const durableObservations = durableObservation(observation);

		let compressed: Awaited<ReturnType<typeof compressEpisode>>;
		try {
			compressed = await compressEpisode({
				runtimeFolder: this.runtimeFolder,
				ctx,
				episodeId,
				threadId: thread.id,
				threadName: thread.name,
				task: opts.task,
				status,
				diagnostics,
				contextEpisodeIds: normalizeContextEpisodeIds(opts.contextEpisodeIds),
				actionTime: actionTimeText(thread),
				report: answer?.heading ? answer.message?.content?.filter(part => part.type === "text").map(part => part.text).join("\n") : undefined,
				noCompleteReport: answer?.heading === "Last worker text",
				messages: compressionMessages as unknown[],
				observations: durableObservations,
				workerModel: ranModel,
				workerEffort: actualEffort,
				completedText: completedWorkerText,
				completedFacts: frozenCompletedFacts,
				toolErrorWarning: [toolErrorWarning, invalidToolCostWarning, shellStopWarning].filter(Boolean).join(" "),
				nestedToolCounts,
				logicalRuntime: this.logicalRuntime!,
				admission: admission!,
				retryPolicy: this.compressorRetryPolicy,
				signal: reached() && !independent
					? signal ? AbortSignal.any([signal, teardownCompression.signal]) : teardownCompression.signal
					: signal,
				stopWithoutRequest: independent || reached(),
			});
		} catch (error) {
			display.stopTime();
			updateDisplayCost(error instanceof EpisodePersistenceError ? error.costUsd : undefined);
			// The live session has grown, but no episode will publish its new cache and
			// prefix evidence. The next choice must not reuse the older measurements.
			// Compression includes the episode-file write. If that write fails, the
			// earlier observation normally becomes an unreferenced orphan. It remains
			// until the user removes it. Persist every cost and recoverable session fact.
			//
			// A later session can reuse the id after snapshot repair drops a thread,
			// snapshot repair rebuilds a stale episode counter, or the process exits
			// before this increment is saved. A storing dispatch at that id overwrites
			// the orphan through writeFreshFile's unlink-and-recreate path. Known accepted
			// limitation: a non-storing dispatch (no-final-message, no-final-text or
			// write-failed) leaves stale prose while its episode header says "not stored".
			//
			// Never add failure-time rollback or orphan sweeping. Measurements on ext4
			// showed that inode reuse after unlink makes dev-plus-ino and strengthened
			// timestamp identities delete a later live file. writeFreshFile replaces the
			// canonical name only while storing the new artifact. Detached cleanup cannot
			// prove ownership and must not delete that name.
			this.store.workerCostUsd += display.costUsd ?? 0;
			const actionFailure = diagnostics ?? "the worker action failed";
			const storageCause = error instanceof EpisodePersistenceError ? error.originalError : undefined;
			const storageDetail = storageCause === undefined
				? undefined
				: sanitizeForNotify(storageCause instanceof Error ? storageCause.message : String(storageCause), 200);
			const compressionDetail = sanitizeForNotify(error instanceof Error ? error.message : String(error), 200);
			thread.status = "failed";
			thread.outcomeReason = hasRoutingReport
				? `${storageDetail === undefined ? compressionDetail : `failure episode persistence failed: ${storageDetail}`}\n${actionFailure}`
				: storageDetail === undefined
				? compressionDetail
				: status === "failed"
					? `${actionFailure}; failure episode persistence failed: ${storageDetail}`
					: `failure episode persistence failed: ${storageDetail}`;
			thread.updatedAt = Date.now();
			const episodeError = error instanceof EpisodePersistenceError ? error : undefined;
			const saveError = await saveAndClose("save terminal state", closeBeforeFinal, episodeError);
			if (!independent && saveError !== undefined) {
				const detail = `thread state persistence failed: ${sanitizeForNotify(saveError instanceof Error ? saveError.message : String(saveError), 200)}`;
				thread.outcomeReason = hasRoutingReport ? `${detail}\n${thread.outcomeReason}` : `${thread.outcomeReason}; ${detail}`;
			}
			const safeEpisodeId = sanitizeForNotify(episodeId, 80);
			lines.push(`✗ slate could not store episode ${safeEpisodeId}.`);
			emit(true, "failed");
			const persistenceMessage = storageDetail !== undefined
				? status === "failed" && !hasRoutingReport
					? `Thread ${thread.id} failed: ${sanitizeForNotify(actionFailure, 200)}. Slate could not store episode ${safeEpisodeId}: ${storageDetail}.`
					: `Slate could not store episode ${safeEpisodeId}: ${storageDetail}.`
				: `slate could not store episode ${safeEpisodeId}.`;
			const saveDetail = saveError === undefined
				? ""
				: ` Slate could not save its thread record: ${sanitizeForNotify(saveError instanceof Error ? saveError.message : String(saveError), 200)}.`;
			throw new Error(withRoutingFailure(appendLifecycleWarnings(`${persistenceMessage}${saveDetail}`)));
		}

		display.stopTime();
		updateDisplayCost(compressed.costUsd);
		display.summary = compressed.summary;
		const episode: EpisodeRecord = {
			id: episodeId,
			threadId: thread.id,
			task: opts.task,
			status,
			file: compressed.file,
			reason: opts.reason!,
			...(startedRoute ? { logicalModel: startedRoute.logicalModel, requestedModel: `${startedRoute.provider}/${startedRoute.model}`, requestedEffort: startedRoute.effort } : {}),
			...(actualModel ? { model: actualModel } : {}),
			...(actualEffort ? { effort: actualEffort } : {}),
			observations: durableObservations,
			...workerAndCompactionAccounting,
			...(reportedContextTokens !== undefined ? { contextTokens: reportedContextTokens } : {}),
			...(toolCostUsd !== undefined ? { toolCostUsd } : {}),
			...(!compressed.requestStarted ? { compressorUsage: zeroUsage, compressorCostUsd: 0 } : {}),
			...(compressed.compressorUsage ? { compressorUsage: compressed.compressorUsage } : {}),
			...(compressed.costUsd !== undefined ? { compressorCostUsd: compressed.costUsd } : {}),
			createdAt: Date.now(),
		};
		this.store.episodes.set(episodeId, episode);
		thread.episodeId = episodeId;
		thread.status = status === "failed" ? "failed" : "successful";
		if (status === "failed") thread.outcomeReason = diagnostics ?? "the worker action failed";
		thread.updatedAt = Date.now();
		// Accumulate session-wide worker spend, including compression and compaction,
		// BEFORE save so it persists with the snapshot.
		this.store.workerCostUsd += display.costUsd ?? 0;
		const saveError = await saveAndClose("save terminal state", closeBeforeFinal);
		if (saveError !== undefined) {
			emit(true, "failed");
			throw new Error(withRoutingFailure(appendLifecycleWarnings(`Slate stored episode ${episodeId}, but could not save its thread record: ${sanitizeForNotify(saveError instanceof Error ? saveError.message : String(saveError), 200)}.`)));
		}

		if (status === "ok" && category !== undefined && finalRoute && !this.teardownStarted) {
			this.logicalRuntime!.publishWorker(admission, category, finalRoute);
		}
		if (status === "failed") display.failed(diagnostics, compressed.text);
		emit(true, status);
		return { episodeText: compressed.text, episode, thread, usage, warnings, display: display.details(), workerSelection, routingFailure };
	}

	async disposeAll(reason?: string): Promise<void> {
		if (reason === "quit") {
			this.quitting = true;
			for (const message of this.independentNotices) console.warn(message);
		}
		this.independentNotices.length = 0;
		this.removeMainAbortListener?.();
		this.removeMainAbortListener = undefined;
		if (this.teardownPromise !== undefined) return this.teardownPromise;
		// Close dispatch admission before the first await. Running dispatches
		// retain persistence ownership and converge on their shared finalizer.
		this.teardownStarted = true;
		for (const stop of this.stopActions.values()) stop(TEARDOWN_STOP_REASON);
		const contracts = [...this.requestContracts.values()];
		this.requestContracts.clear();
		for (const contract of contracts) contract.invalidate();
		const live = [...this.live.entries()];
		const openings = [...this.openingWorkers];
		const alreadyClosing = [...this.closingWorkers];
		const actionFinalizers = new Map(this.actionFinalizers);
		for (const [id, session] of live) {
			if (this.stopActions.has(id) || this.independentStops.has(id)) continue;
			session.closeManagedOperations?.();
			void session.abort?.().catch(() => {});
		}
		this.live.clear();
		this.openingWorkers.clear();
		this.failoverLive.clear();
		this.teardownPromise = (async () => {
			const orphanClosures = live
				.filter(([threadId]) => !actionFinalizers.has(threadId))
				.map(([threadId, session]) => this.closeWorker(threadId, session));
			await Promise.allSettled([
				...actionFinalizers.values(),
				...orphanClosures,
				...openings,
				...alreadyClosing,
			]);
		})();
		for (const stop of [...this.independentStops.values()]) stop.abort(TEARDOWN_STOP_REASON);
		return this.teardownPromise;
	}
}
