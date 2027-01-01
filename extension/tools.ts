/**
 * Slate tools for dispatch and thread lookup.
 */

import { actionLimitLabel, actionTimeText, requireActionTimeLimit, validActionTimeLimit } from "./state.ts";
import { readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { type TranscriptRowInput, defaultRow, renderCompactCall, renderCompactResult, renderThreadCall, renderThreadResult, type DisplayDetails } from "./render.ts";
import {
	displayThreadType,
	isModelSpec,
	isThinkingLevel,
	parseThreadType,
	resolveEpisodeFile,
	renderThreadId,
	threadDescription as normalizeThreadDescription,
	MAX_THREAD_DESCRIPTION_CHARACTERS,
	MAX_LONG_DESCRIPTION_CHARACTERS,
	sanitizeDispatchReason,
	THREAD_TYPE_GLOSSES,
	THREAD_TYPES,
	type EpisodeRecord,
	actionCost,
	type EpisodeUsage,
	type SlateStore,
	type ThreadRecord,
} from "./state.ts";
import { checkWorkerChoice } from "./logical-model-runtime.ts";
import { MAX_CONTEXT_EPISODES, type DispatchProgress, type ThreadManager } from "./threads.ts";
import { episodeFailureToolText } from "./episodes.ts";
import { hasWorkerFailureReport, workerFailureToolText } from "./worker-failure-report.ts";
import { threadModeWarning } from "./thread-progress.ts";
import { JUDGEMENT_THREAD_TYPES } from "./worker.ts";
import { REVIEW_PERSPECTIVES } from "./review-perspectives.ts";
import { CHANGE_RECORDS_DOC, SAFE_RECORD_WRITE_DOC } from "./paths.ts";
import { implementerReportName, trackIdentifier, TRACK_IDENTIFIER_MAX, TRACK_IDENTIFIER_PATTERN } from "./record-names.ts";
import { THREAD_LOOKUP_NAMES } from "./worker-extensions.ts";
import type { HandoffPurpose } from "./handoff.ts";
import { descriptionParameter } from "./writing-reminder.ts";

const HANDOFF_TOOL_NAME = "handoff";
const threadTypeGlosses = THREAD_TYPES.map((type) => `${type} ${THREAD_TYPE_GLOSSES[type]}`).join(", ");
const judgementThreadTypes = JUDGEMENT_THREAD_TYPES.join(" and ");

const THREAD_TYPE_PARAMETER_DESCRIPTION =
	`Required. Pick by main job: ${threadTypeGlosses}. ` +
	`Slate adds its reviewer evidence charter to ${judgementThreadTypes} threads.`;

const USAGE_FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const;

export interface ThreadLookupTools {
	setEnabled(enabled: boolean): void;
	allowedNames(): readonly string[];
	withheld(name: string): boolean;
	callRefusal(name: string): string | undefined;
}

export function createThreadLookupTools(pi: ExtensionAPI, store: SlateStore, getManager: () => ThreadManager): ThreadLookupTools {
	let enabled = false;
	const parameters = () => Type.Object({ id: Type.String({ description: "Generated thread ID, such as t1." }) });
	const definitions = new Map<string, ToolDefinition<ReturnType<typeof parameters>>>();
	const permission = (name: string) => {
		const schema = definitions.get(name)?.parameters;
		if (!schema || pi.getAllTools().find(tool => tool.name === name)?.parameters !== schema) return "unowned";
		return enabled ? "allowed" : "off";
	};
	const off = "Slate thread lookup is unavailable because workflow.asyncThreadScheduling is off.";
	const inactive = "Slate thread lookup is not active.";
	const allowedNames = () => THREAD_LOOKUP_NAMES.filter(name => permission(name) === "allowed");
	const withheld = (name: string) => permission(name) === "off";
	return {
		setEnabled(value) {
			if (enabled === value) return;
			enabled = value;
			if (definitions.size > 0) {
				// Pi keeps the names registered. Hidden exposure prevents activation on
				// refresh, explicit selection and transcript restore.
				for (const definition of definitions.values()) {
					pi.registerTool({ ...definition, exposure: enabled ? "direct" : "hidden" });
				}
				return;
			}
			if (!enabled) return;
			for (const name of THREAD_LOOKUP_NAMES) {
				const definition: ToolDefinition<ReturnType<typeof parameters>> = {
					name,
					...defaultRow(name),
					label: name === "thread_status" ? "Thread status" : "Thread result",
					exposure: "direct",
					description: name === "thread_status"
						? "Read one thread state by generated thread ID. The state can be terminal before the result is complete. This tool does not wait."
						: "Read one finished result by generated thread ID. An episode is the stored report of the work. This tool returns the episode and recorded final facts, or reports the current state if the result is not ready. This tool does not wait.",
					parameters: parameters(),
					async execute(_callId, { id }, _signal, _update, ctx) {
						if (!enabled) throw new Error(off);
						if (permission(name) !== "allowed") throw new Error("Slate thread lookup is not available in this tool selection.");
						if (!pi.getActiveTools().includes(name)) throw new Error(inactive);
						const thread = store.threads.get(id);
						if (!thread) throw new Error("Unknown thread ID in this session.");
						const manager = getManager();
						const complete = manager.resultComplete(thread);
						if (name === "thread_status") {
							const { id, name, type, status, updatedAt, episodeId } = thread;
							const outcomeReason = thread.outcomeReason && workerFailureToolText(thread.outcomeReason);
							const time = actionTimeText(thread, status === "queued" || status === "running");
							const text = `Thread ${id} (${name}). Type: ${type}. State: ${status}. Updated: ${updatedAt} milliseconds since the Unix epoch.` +
								` Result complete: ${complete ? "yes" : "no"}.` +
								(episodeId ? ` Episode ID: ${episodeId}.` : "") +
								(outcomeReason && hasWorkerFailureReport(outcomeReason)
									? ` ${time}`.trimEnd() + `\nOutcome reason:\n${outcomeReason}`
									: (outcomeReason ? ` Outcome reason: ${outcomeReason}` : "") + ` ${time}`.trimEnd());
							return { content: [{ type: "text", text }], details: { id, name, type, status, updatedAt, episodeId, outcomeReason, complete } };
						}
						if (!complete) return {
							content: [{ type: "text", text: `No result is ready yet. State: ${thread.status}.` }],
							details: { id, status: thread.status, complete },
						};
						const episodeId = thread.episodeId;
						const episode = episodeId ? store.episodes.get(episodeId) : undefined;
						const warnings = manager.resultWarnings(thread);
						const facts = [`State: ${thread.status}.`];
						const time = actionTimeText(thread);
						if (time) facts.push(time);
						if (thread.actionLimitReached === true) facts.push(LONG_WORK_NOTICE);
						const outcomeReason = thread.outcomeReason && workerFailureToolText(thread.outcomeReason);
						const hasReport = outcomeReason !== undefined && hasWorkerFailureReport(outcomeReason);
						if (!episodeId || outcomeReason) facts.push(hasReport ? `Outcome reason:\n${outcomeReason}` : `Outcome reason: ${outcomeReason ?? "not available"}`);
						if (episodeId) facts.push(...lookupEpisodeFacts(episode));
						facts.push(warnings === undefined ? "Separate worker warnings were not retained."
							: warnings.length === 0 ? "Worker warnings: none." : `Worker warnings:\n${warnings.join("\n")}`);
						let episodeText: string | undefined;
						if (episode) {
							try {
								const file = resolveEpisodeFile(ctx.cwd, episode.file);
								if (file !== undefined) episodeText = readFileSync(file, "utf8");
							} catch { /* Report that the recorded episode is unavailable. */ }
						}
						if (episodeId) facts.push(`Episode ${episodeId}: ${episodeText === undefined ? "unavailable" : "see the next text block"}.`);
						return {
							content: [{ type: "text", text: facts.join("\n") }, ...(episodeText === undefined ? [] : [{ type: "text" as const, text: episodeFailureToolText(episodeText, thread.outcomeReason) ?? episodeText }])],
							details: { id, status: thread.status, complete, episodeId, outcomeReason },
						};
					},
				};
				definitions.set(name, definition);
				pi.registerTool(definition);
			}
		},
		allowedNames,
		withheld,
		callRefusal(name) {
			const decision = permission(name);
			if (decision === "off") return off;
			if (decision === "allowed" && !pi.getActiveTools().includes(name)) return inactive;
			return undefined;
		},
	};
}

const LONG_WORK_NOTICE = "If no work is left, check the result and do not repeat the work. If work is left, check the rule for long work before a worker continues it.";

export function createHandoffTool(
	pi: ExtensionAPI,
	accept: (ctx: ExtensionToolContext, callId: string, brief: string, purpose?: HandoffPurpose) => void,
): ThreadLookupTools {
	let enabled = false;
	const parameters = Type.Object({
		brief: Type.String({ description: "The brief to keep in the first message of the reset conversation." }),
		purpose: Type.Optional(Type.Union([
			Type.Literal("track-boundary"), Type.Literal("post-check"), Type.Literal("context-budget"), Type.Literal("user-request"),
		])),
	});
	const owned = () => pi.getAllTools().find(tool => tool.name === HANDOFF_TOOL_NAME)?.parameters === parameters;
	const off = "The Slate handoff tool requires orchestrator mode.";
	const inactive = "The Slate handoff tool is not active.";
	const definition: ToolDefinition<typeof parameters> = {
		name: HANDOFF_TOOL_NAME,
		...defaultRow(HANDOFF_TOOL_NAME),
		label: "Handoff",
		description: "Reset the conversation in this session when this run ends. Keep the supplied brief.",
		parameters,
		prepareArguments(args) {
			const original = args as Record<string, unknown> | null;
			if (typeof original?.brief !== "string") throw new Error("Provide the brief as text.");
			if (Object.hasOwn(original, "purpose") && typeof original.purpose !== "string") throw new Error("Provide the purpose as text.");
			return args as Static<typeof parameters>;
		},
		async execute(callId, { brief, purpose }, _signal, _update, ctx) {
			if (!enabled) throw new Error(off);
			if (!owned() || !pi.getActiveTools().includes(HANDOFF_TOOL_NAME)) throw new Error(inactive);
			accept(ctx, callId, brief, purpose);
			return {
				content: [{ type: "text", text: "Slate accepted the handoff. Stop now. The reset starts when this run ends. Acceptance does not prove a transfer." }],
				details: {},
				terminate: true,
			};
		},
	};
	return {
		setEnabled(value) {
			if (enabled === value) return;
			enabled = value;
			pi.registerTool({ ...definition, exposure: enabled ? "direct" : "hidden" });
		},
		allowedNames: () => enabled && owned() ? [HANDOFF_TOOL_NAME] : [],
		withheld: name => name === HANDOFF_TOOL_NAME && owned(),
		callRefusal(name) {
			if (name !== HANDOFF_TOOL_NAME || !owned()) return;
			if (!enabled) return off;
			return pi.getActiveTools().includes(name) ? undefined : inactive;
		},
	};
}

function lookupEpisodeFacts(episode: EpisodeRecord | undefined): string[] {
	const show = (value: string | number | undefined) => value ?? "not available";
	const usage = (label: string, counts: EpisodeUsage | undefined, cost: number | undefined) =>
		`${label}: input tokens ${show(counts?.input)}, output tokens ${show(counts?.output)}, cache read tokens ${show(counts?.cacheRead)}, cache write tokens ${show(counts?.cacheWrite)}, cost in US dollars ${show(cost)}.`;
	return [
		`Accepted model: ${show(episode?.model)}. Effort (thinking level): ${show(episode?.effort)}.`,
		"Accepted model and effort describe local Pi acceptance, not proof of remote execution.",
		...(episode?.effortUnmeasured ? ["The accepted effort has no capability measurement."] : []),
		"Recorded usage can be partial.",
		usage("Worker", episode, episode?.workerCostUsd),
		episode?.toolCostUsd === undefined ? "No worker tool reported a valid cost."
			: `Worker tools: cost in US dollars ${episode.toolCostUsd}.`,
		`Final worker context tokens: ${show(episode?.contextTokens)}.`,
		usage("Episode compression", episode?.compressorUsage, episode?.compressorCostUsd),
		usage("Context compaction", episode?.compactionUsage, episode?.compactionCostUsd),
	];
}

/** Render recorded costs and usage without turning an unreported quantity into zero. */
function dispatchCost(episode: EpisodeRecord): { total: string; partial: boolean } {
	const { total, partial } = actionCost(episode);
	return { total: `${partial ? "≥" : ""}$${(total ?? 0).toFixed(4)}`, partial };
}

function dispatchCostLine(episode: EpisodeRecord, { total, partial }: ReturnType<typeof dispatchCost>): string {
	const usageSources: EpisodeUsage[] = [episode, episode.compressorUsage ?? {}, episode.compactionUsage ?? {}];
	const quantities = USAGE_FIELDS.map((field) => {
		let quantity = 0;
		let complete = true;
		for (const source of usageSources) {
			const value = source[field];
			if (value === undefined) complete = false;
			else quantity += value;
		}
		const label = field === "cacheRead" ? "cache read" : field === "cacheWrite" ? "cache write" : field;
		return `${label} ${complete ? "" : "≥"}${quantity.toLocaleString("en-US")}`;
	});
	const costScope = partial ? " across reported calls and models. Some cost was not reported" : " across all calls and models";
	const model = episode.model ?? "unknown model";
	const effort = episode.effort ? `@${episode.effort}` : "@unknown effort";
	const warm = episode.cacheRead !== undefined && episode.cacheRead > 0 ? " | warm" : "";
	return `Cost: ${total}${costScope} | tokens: ${quantities.join(", ")} | ended ${model} ${effort}${warm}`;
}

const THREAD_PAGE_ROWS = 20;
const MAX_THREAD_CURSOR = "t9007199254740992";

function compareThreadIds(a: string, b: string): number {
	// Canonical decimal IDs sort by digit count and then by digit value.
	return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

function validateThreadCursor(value: unknown): asserts value is string {
	if (typeof value !== "string" || value.length > MAX_THREAD_CURSOR.length
		|| !/^t[1-9][0-9]*$/u.test(value) || compareThreadIds(value, MAX_THREAD_CURSOR) > 0) {
		throw new Error('Invalid before value. Use a thread ID such as "t9". Omit both before and parentSession to use the default list.');
	}
}

function inspectThreadArguments(args: unknown) {
	try {
		if (typeof args === "object" && args !== null && !Array.isArray(args)) {
			const before = Object.getOwnPropertyDescriptor(args, "before");
			const detail = Object.getOwnPropertyDescriptor(args, "detail");
			const parentSession = Object.getOwnPropertyDescriptor(args, "parentSession");
			if ([before, detail, parentSession].every((entry) => !entry || Object.hasOwn(entry, "value"))) {
				return { before, detail, parentSession };
			}
		}
	} catch {
		// Proxy inspection can throw. Do not return the proxy's error text.
	}
	throw new Error("Invalid threads arguments. Use an object such as {}.");
}

function threadLabel(value: string, limit: number, quoted = false): string {
	let text = "";
	let bytes = 0;
	let scanned = 0;
	for (const point of value) {
		// Bound the work even when the label contains only characters we omit.
		if (++scanned > limit * 4) return text + "…";
		if (/[\p{Cc}\p{Bidi_Control}]/u.test(point)) continue;
		const char = point.replace(/[\p{Zl}\p{Zp}]/u, " ").replace(/\p{Cs}/u, "�");
		const escaped = quoted && (char === '"' || char === "\\") ? "\\" + char : char;
		bytes += Buffer.byteLength(escaped, "utf8");
		if (bytes > limit - 3) return text + "…";
		text += escaped;
	}
	return text;
}

const ROUTING_LABEL_ESCAPE = /[\s\p{White_Space}\p{Cc}\p{Bidi_Control}\p{Cs}"\\]/u;

function routingLabel(value: string, limit: number): string {
	if (!ROUTING_LABEL_ESCAPE.test(value)) return threadLabel(value, limit);

	let text = "";
	let bytes = 0;
	for (const point of value) {
		const encoded = JSON.stringify(point).slice(1, -1);
		const escaped = encoded === point && point !== " " && ROUTING_LABEL_ESCAPE.test(point)
			? "\\u" + point.charCodeAt(0).toString(16).padStart(4, "0")
			: encoded;
		bytes += Buffer.byteLength(escaped, "utf8");
		if (bytes > limit - 3) return `"${text}…"`;
		text += escaped;
	}
	return `"${text}"`;
}

function threadPageRow(thread: ThreadRecord, store: SlateStore, getManager: () => ThreadManager, detail: boolean): string {
	const row = `${thread.id} "${threadLabel(thread.name, 200, true)}" [${thread.status}] type=${displayThreadType(thread.type)}`;
	const episode = ` — episode: ${thread.episodeId ?? "(none)"}`;
	if (!detail) return row + episode;

	const last = thread.episodeId === undefined ? undefined : store.episodes.get(thread.episodeId);
	const marks: string[] = [];
	if (thread.category) marks.push(`category=${thread.category}`);
	if (last?.logicalModel) marks.push(`logical=${routingLabel(last.logicalModel, 80)}`);
	const requestedModel = isModelSpec(last?.requestedModel) ? last.requestedModel : undefined;
	if (requestedModel) {
		const effort = isThinkingLevel(last?.requestedEffort) ? `@${last.requestedEffort}` : "";
		marks.push(`requested=${routingLabel(requestedModel, 120)}${effort}`);
	}
	const reason = sanitizeDispatchReason(last?.reason);
	if (reason) marks.push(`reason=${JSON.stringify(reason)}`);
	if (last?.model) {
		const effort = last.effort ? `@${routingLabel(last.effort, 48)}` : "";
		const unmeasured = last.effortUnmeasured ? "(unmeasured)" : "";
		const differs = requestedModel !== undefined && requestedModel !== last.model ? " (different from requested)" : "";
		marks.push(`last=${routingLabel(last.model, 120)}${effort}${unmeasured}${differs}`);
	}
	const live = getManager().liveFailoverModel(thread.id);
	if (live) marks.push(`live=${routingLabel(live, 120)} (failover)`);
	const date = new Date(thread.updatedAt);
	const updated = Number.isNaN(date.getTime()) ? "unavailable" : date.toISOString();
	const models = marks.length > 0 ? ` ${marks.join(" ")}` : "";
	return `${row}${models}${episode} — updated ${updated}`;
}

function validateThreadMode(hasBefore: boolean, parentSession: boolean | undefined): void {
	if (hasBefore && parentSession === true) {
		throw new Error("Use either before or parentSession: true, not both.");
	}
}

function threadPart(thread: ThreadRecord, boundaries: readonly number[]): number {
	let low = 0;
	let high = boundaries.length;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (compareThreadIds(thread.id, `t${boundaries[mid]}`) > 0) low = mid + 1;
		else high = mid;
	}
	return low;
}

function listThreads(
	store: SlateStore,
	getManager: () => ThreadManager,
	ctx: ExtensionToolContext,
	{ before, detail, parentSession }: { before?: string; detail?: boolean; parentSession?: boolean },
) {
	const count = store.threads.size;
	if (count === 0) {
		return { text: "No threads yet. Use the thread tool to create one.", details: { count, failedCount: 0 } };
	}
	const sessionId = ctx.sessionManager.getSessionId();
	const totals = { queued: 0, running: 0, successful: 0, failed: 0, cancelled: 0 };
	const all = [...store.threads.values()].sort((a, b) => compareThreadIds(b.id, a.id));
	const current = all.filter((thread) => thread.sessionId === sessionId);
	for (const thread of all) totals[thread.status]++;

	const boundaries = store.resetBoundaries.get(sessionId) ?? [];
	let rows: ThreadRecord[];
	let mode = boundaries.length ? "current session since the latest reset" : "current session";
	let limit = THREAD_PAGE_ROWS;
	if (before !== undefined) {
		rows = all.filter((thread) => compareThreadIds(thread.id, before) < 0);
	} else if (parentSession === true) {
		const parent = all.find((thread) => thread.sessionId !== sessionId || threadPart(thread, boundaries) !== boundaries.length);
		const parentBoundaries = parent?.sessionId === undefined ? [] : store.resetBoundaries.get(parent.sessionId) ?? [];
		const part = parent ? threadPart(parent, parentBoundaries) : 0;
		rows = parent ? all.filter((thread) => thread.sessionId === parent.sessionId && threadPart(thread, parentBoundaries) === part) : [];
		mode = parent?.sessionId === sessionId ? "earlier part of the current session" :
			parentBoundaries.length ? "part of the parent session" : "parent session";
		if (parent?.sessionId !== undefined) limit = rows.length;
	} else {
		rows = current.filter((thread) => threadPart(thread, boundaries) === boundaries.length);
		limit = rows.length;
	}

	const summary = `Threads: ${count}. Queued: ${totals.queued}. Running: ${totals.running}. Successful: ${totals.successful}. Failed: ${totals.failed}. Cancelled: ${totals.cancelled}. Current session: ${current.length}.`;
	const page = rows.slice(0, limit);
	const listing = before === undefined
		? `${mode}, ${page.length} ${page.length === 1 ? "thread" : "threads"}`
		: `all sessions, threads older than ${before}${page.length === 0 ? ", 0 threads" : ""}`;
	const lines = [summary, `Listing: ${listing}.`];
	for (const thread of page) lines.push(threadPageRow(thread, store, getManager, detail === true));
	if (before !== undefined && page.length === 0) lines.push("No older threads.");
	if (page.length < rows.length) {
		const last = page.at(-1)!;
		const remaining = all.length - all.indexOf(last) - 1;
		const nextArgs = JSON.stringify({ before: last.id, detail });
		lines.push(`Remaining threads: ${remaining}. Next call: threads(${nextArgs})`);
	}
	return { text: lines.join("\n"), details: { count, failedCount: totals.failed } };
}

function requireThreadDescription(field: "description" | "longDescription", value: unknown): string {
	const limit = field === "description" ? MAX_THREAD_DESCRIPTION_CHARACTERS : MAX_LONG_DESCRIPTION_CHARACTERS;
	const description = normalizeThreadDescription(value, limit);
	if (description === undefined) throw new Error(`${field} must be visible text of at most ${limit} characters.`);
	return description;
}

const WORKER_CHOICE_GUIDANCE = "Every `thread` call supplies either `category`, or one concrete `model` with its `effort` and an optional `provider`, and a short `reason`. Slate selects the model of a category. auxiliary: no judgment is needed. routine: judgment is needed and no signal applies. demanding: one signal applies. critical: at least two signals apply, or the harm cannot be undone. Signals: an unclear task, several interacting constraints, a result that is hard to verify, possible harm to security, data, production or people outside the project. If two categories are plausible, choose the higher one. State the evidence for the category in `reason`. Use the concrete form only when the user names a model, or after a permanent refusal that names the next variant.";

export function registerSlateTools(pi: ExtensionAPI, store: SlateStore, getManager: () => ThreadManager,
	transcript?: TranscriptRowInput): void {
	const parameters = Type.Object({
		name: Type.Optional(Type.String({ description: "Short name for a NEW thread (e.g. \"recon\")" })),
		trackNumber: Type.Optional(Type.Union([
			Type.String({ pattern: TRACK_IDENTIFIER_PATTERN, maxLength: TRACK_IDENTIFIER_MAX }),
			Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
		], { description: "Required for an implementer on an open change. A positive safe integer or canonical dotted path number. At most 128 ASCII characters. Each component is 1 through 9007199254740991, without leading zeros." })),
		type: Type.Union(THREAD_TYPES.map((value) => Type.Literal(value)), {
			description: THREAD_TYPE_PARAMETER_DESCRIPTION,
		}),
		task: Type.String({ description: "The single bounded action to execute" }),
		timeLimitMinutes: Type.Integer({ minimum: 1, maximum: 1440, description: "Action time limit in whole minutes. Choose a limit that fits the work." }),
		description: Type.String({ description: descriptionParameter("Short thread description."), maxLength: MAX_THREAD_DESCRIPTION_CHARACTERS }),
		longDescription: Type.String({ description: descriptionParameter("Long thread description."), maxLength: MAX_LONG_DESCRIPTION_CHARACTERS }),
		context: Type.Optional(
			Type.Array(Type.String(), { description: "Earlier episode ids to load in caller order", maxItems: MAX_CONTEXT_EPISODES }),
		),
		category: Type.Optional(Type.String({ description: "Choose auxiliary, routine, demanding, or critical. Do not supply model, effort, or provider with a category." })),
		model: Type.Optional(Type.String({ description: "Concrete logical model from the active pool. Supply effort and optionally provider, not category." })),
		effort: Type.Optional(Type.String({ description: "Rated thinking level of the concrete model." })),
		provider: Type.Optional(Type.String({ description: "One permitted provider for the concrete model." })),
		reason: Type.String({ description: "Required short reason. State the evidence for the category, or why you need a concrete model.", maxLength: 200 }),
		tools: Type.Optional(Type.Array(Type.String(), { description: "Worker tool allowlist (new threads only)" })),
		reviewPerspectives: Type.Optional(Type.Array(
			Type.String({ description: `Names: ${REVIEW_PERSPECTIVES.map((role) => role.name).join(", ")}` }),
			{ description: "Built-in implementation review only, type reviewer. Reviewer I and Test-quality and structure reviewer each run alone. Other specialists may merge only with matching scope and evidence." },
		)),
	});
	type Execute = ToolDefinition<typeof parameters>["execute"];
	const preserveThreadErrors = (run: (
		...args: [...Parameters<Execute>, (details: DisplayDetails, actionLimitReached?: boolean) => void]
	) => ReturnType<Execute>): Execute => async (...args) => {
		threadModeWarning(pi, args[4]);
		let errorDisplay: DisplayDetails = {};
		let limitReached = false;
		try { return await run(...args, (details, reached) => {
			errorDisplay = details;
			limitReached = reached === true;
		}); }
		catch (error) {
			const cause = error instanceof Error ? error.message : String(error);
			const minutes = args[1]?.timeLimitMinutes;
			const bounded = workerFailureToolText(cause);
			const text = validActionTimeLimit(minutes) && !cause.includes(`Time limit: ${actionLimitLabel(minutes)}.`)
				? hasWorkerFailureReport(cause)
					? `${actionTimeText({ timeLimitMinutes: minutes, actionUsedMs: null })}\n${bounded}`
					: `${bounded} ${actionTimeText({ timeLimitMinutes: minutes, actionUsedMs: null })}`
				: bounded;
			const name = args[1]?.name;
			return { content: [{ type: "text", text: limitReached ? `${text}\n${LONG_WORK_NOTICE}` : text }], isError: true, details: {
				threadName: typeof name === "string" ? name : undefined,
				displayAnswer: "",
				...errorDisplay,
				displayFailureReason: errorDisplay.displayFailureReason ?? cause,
				displayStatus: errorDisplay.displayStatus === "cancelled" ? "cancelled" : "failed",
			} satisfies DisplayDetails };
		}
	};
	const threadDescription = [
		"Dispatch one bounded action in a new worker thread and receive an episode",
		"(a compressed, structured record of its work).",
		"Every call creates a new thread. Use a short `name` to describe the action.",
		"See the `type` parameter for the thread-type choices and their meanings.",
		"Every new thread requires a type.",
		"Use `context` to inject episodes by id from any thread.",
		"Independent calls can run in parallel within the global concurrency limit.",
		WORKER_CHOICE_GUIDANCE,
		"`tools` sets the new thread's worker tool allowlist.",
		"A failed action produces one failed episode. Slate compresses any worker response and uses a fixed episode when no response exists.",
		"File-changing tasks require the track workflow's pre-implementation gates first.",
	].join(" ");
	pi.registerTool({
		name: "thread",
		label: "Thread",
		description: threadDescription,
		prepareLoadout() {
			// Keep the registered text without replacing descriptions from other tools.
			void getManager().getConfig().workflow?.asyncThreadScheduling;
			return undefined;
		},
		promptSnippet: "Dispatch one bounded action to a new worker thread and return a compressed episode",
		promptGuidelines: [
			"Use the thread tool to delegate bounded tactical actions to worker threads; dispatch independent actions to different threads in the same message to run them in parallel.",
			"Pass prior episode ids in the thread tool's context parameter instead of restating their content.",
		],
		parameters,
		prepareArguments(args) {
			// Pi calls this before optional-null normalization and Value.Convert.
			if (args && typeof args === "object") {
				const original = args as Record<string, unknown>;
				requireActionTimeLimit(original.timeLimitMinutes);
				checkWorkerChoice(original);
				if (Object.prototype.hasOwnProperty.call(original, "trackNumber")) trackIdentifier(original.trackNumber);
				for (const field of ["description", "longDescription"] as const) {
					if (Object.hasOwn(original, field)) requireThreadDescription(field, original[field]);
				}
				if (original.model != null && (typeof original.model !== "string" || typeof original.effort !== "string" ||
					(original.provider != null && typeof original.provider !== "string"))) {
					getManager().validateWorkerArguments(original);
				}
			}
			return args as Static<typeof parameters>;
		},

		execute: preserveThreadErrors(async (_toolCallId, params, signal, onUpdate, ctx, onErrorDisplay) => {
			const raw = params as unknown as Record<string, unknown>;
			requireActionTimeLimit(raw.timeLimitMinutes);
			if (Object.prototype.hasOwnProperty.call(raw, "thread")) {
				throw new Error('The "thread" field was removed. Create a new thread and pass earlier episode ids through "context".');
			}
			if (Object.prototype.hasOwnProperty.call(raw, "freshContext")) {
				throw new Error('The "freshContext" field was removed. Pass earlier episode ids through "context".');
			}
			checkWorkerChoice(raw);
			if (Object.prototype.hasOwnProperty.call(raw, "trackNumber")) trackIdentifier(raw.trackNumber);
			const type = parseThreadType(params.type, true);
			if (type === "implementer" && store.currentChange && params.trackNumber === undefined) {
				throw new Error("An implementer on an open change requires trackNumber for its report.");
			}
			const description = requireThreadDescription("description", params.description);
			requireThreadDescription("longDescription", params.longDescription);
			const displayedType = (threadId: string) => displayThreadType(store.threads.get(threadId)?.type ?? type);
			// Presentation fields are internal display metadata, not a supported consumer contract.
			const onProgress = onUpdate && ((p: DispatchProgress) => {
				const episodeId = p.done ? store.threads.get(p.threadId)?.episodeId : undefined;
				onUpdate({
					content: [
						{
							type: "text",
							text: `[${p.threadName}] ${p.done ? (p.status ?? "done") : (p.displayStatus ?? "running")}\n${p.lines.slice(-8).join("\n")}`,
						},
					],
					details: {
						...p,
						type: displayedType(p.threadId),
						...(episodeId === undefined ? {} : { episodeId }),
					} satisfies DisplayDetails,
				});
			});

			// Validate the final identifier at report-name construction.
			const reportName = type === "implementer" && store.currentChange
				? implementerReportName(params.trackNumber) : undefined;
			const reportTask = reportName !== undefined
				? `${params.task}\n\nImplementer report: slate-changes/${store.currentChange}/${reportName}. ` +
					"Start reports with `>>`. Later appends use only `>>`. " +
					"Never use `>`, write, edit or `sed -i` on an existing report. " +
					"Under `slate-changes/`, write only this report, assigned implementation maps and action scratch. " +
					"Before each action’s first report write, copy the report to a temporary file. " +
					"For a new report, use an empty copy. " +
					"Write each new text to its own temporary file. " +
					"Create reports with the first `>>`. " +
					"Append each temporary file with `>>`. " +
					"After the last write, the implementer checks the whole report once with `cat` and `cmp`. " +
					"The report must equal the start copy plus all appended temporary files in order. " +
					"Report the path, comparison and result in the final response. " +
					"Report a failed or unclear append or check and stop. Never retry that append. " +
					"Map duties apply in new or migrated changes. " +
					`For maps, read <${CHANGE_RECORDS_DOC}> § Manual records and safe writes before writing. ` +
					"Maps explain committed source at implementation end. " +
					"For each delivered source commit, fixers update affected statements and the named commit, even if no statement changes. " +
					`Create assigned new maps only with the installed safe-record-write command. Read <${SAFE_RECORD_WRITE_DOC}>: introduction and § Record preparation and recovery execution for edits, preservation and present-record repair, all for command creation (also absent-record restoration). Hash and successor checks: record-only. ` +
					"Keep interrupted edits as edits even when their destinations vanish. " +
					"Pause map writes unless the task names the destination, creation or edit, write and check methods, read-only sources and, for edits, the eligible stored-bytes hash and verified preserved-copy path." +
					" Tasks name checked map-attempt entries. A record-only worker checks stored bytes against the writer's same-attempt report. The orchestrator logs the result." +
					(store.sourceChange
						? ` If the source folder has this track's report, continue it in this new report and name slate-changes/${store.sourceChange}/${reportName} as read-only in the new report's first entry. Do not edit the source report. If an assigned map exists only in the source folder, pause map writing until a record-only worker creates its successor copy. Do not create a replacement map from scratch. Never write in the read-only source folder \`slate-changes/${store.sourceChange}/\`.`
						: "")
				: params.task;
			const result = await getManager().dispatch(
				{
					name: params.name,
					description,
					onErrorDisplay,
					type,
					task: reportTask,
					timeLimitMinutes: params.timeLimitMinutes,
					contextEpisodeIds: params.context,
					category: params.category,
					model: params.model,
					effort: params.effort,
					provider: params.provider,
					reason: params.reason,
					tools: params.tools,
					reviewPerspectives: raw.reviewPerspectives,
				},
				ctx,
				signal,
				onProgress,
			);

			const threadId = renderThreadId(result.thread.id) ?? "(unknown)";
			const resultStatus = result.episode.status === "failed" ? "FAILED" : "OK";
			const headline = `[episode ${result.episode.id} | thread ${threadId} "${result.thread.name}" | STATUS: ${resultStatus}]`;
			// Routing notices reach the orchestrator in the tool result.
			const notices = result.warnings.length > 0 ? `${result.warnings.map((w) => `⚠ ${w}`).join("\n")}\n\n` : "";
			const selection = result.workerSelection ? `${result.workerSelection}\n` : "";
			const episodeWithBoundedReport = episodeFailureToolText(result.episodeText, result.routingFailure);
			const routingFailure = result.routingFailure && episodeWithBoundedReport === undefined
				? `${workerFailureToolText(result.routingFailure)}\n` : "";
			const cost = dispatchCost(result.episode);
			const notice = result.thread.actionLimitReached === true ? `${LONG_WORK_NOTICE}\n` : "";
			return {
				content: [{ type: "text", text: `${headline}\n${dispatchCostLine(result.episode, cost)}\n${selection}${routingFailure}\n${notice}${notices}${episodeWithBoundedReport ?? result.episodeText}` }],
				details: {
					threadId: result.thread.id,
					threadName: result.thread.name,
					type: displayThreadType(result.thread.type),
					episodeId: result.episode.id,
					status: result.episode.status,
					episodeFile: result.episode.file,
					// `ran*` keeps the established renderer detail names. The values are the
					// latest post-clamp physical pair accepted for local Pi handoff, not remote
					// execution proof and not the logical model argument shown on the call line.
					ranModel: result.episode.model,
					ranEffort: result.episode.effort,
					ranEffortUnmeasured: result.episode.effortUnmeasured,
					...result.display,
					warnings: result.warnings,
					usage: result.usage,
					done: true,
				} satisfies DisplayDetails,
			};
		}),

		renderCall(args, theme, context) {
			return renderThreadCall(args, theme, context);
		},
		renderResult(result, options, theme, context) {
			return renderThreadResult(result, { ...options, threadDevMode: getManager().getConfig().threadDevMode === true }, theme, context,
				transcript?.visible, transcript?.click, transcript?.paintedLine);
		},
	});

	const threadsParameters = Type.Object({
		before: Type.Optional(Type.String({ description: "List up to 20 threads from all sessions that are older than this thread ID." })),
		parentSession: Type.Optional(Type.Union([Type.Literal(true), Type.Literal(false)], {
			description: "List the newest earlier group with threads, in this session or an earlier one. Do not combine true with before.",
		})),
		detail: Type.Optional(Type.Union([Type.Literal(true), Type.Literal(false)], {
			description: "Show model choices, effort, the reason for the choice, and update times.",
		})),
	});
	const prepareThreadsArguments = (args: unknown): Static<typeof threadsParameters> => {
		const { before, detail, parentSession } = inspectThreadArguments(args);
		const prepared: Static<typeof threadsParameters> = {};
		if (parentSession) {
			const value: unknown = parentSession.value;
			if (typeof value !== "boolean") {
				throw new Error("Invalid parentSession value. Use true or false.");
			}
			prepared.parentSession = value;
		}
		validateThreadMode(before !== undefined, prepared.parentSession);
		if (before) {
			const value: unknown = before.value;
			validateThreadCursor(value);
			prepared.before = value;
		}
		if (detail) {
			const value: unknown = detail.value;
			if (typeof value !== "boolean") {
				throw new Error("Invalid detail value. Use true or false.");
			}
			prepared.detail = value;
		}
		return prepared;
	};
	pi.registerTool({
		name: "threads",
		label: "Threads",
		renderCall: (args, theme, context) => renderCompactCall("threads", args, theme, context),
		renderResult: (result, options, theme, context) => renderCompactResult("threads", result, options, theme, context),
		description:
			"List worker threads and their episode IDs, newest thread first. " +
			"By default, list threads in the current session since the latest reset, if any. " +
			"Set parentSession to true to list the newest earlier group with threads, in this session or an earlier one. " +
			"Slate groups threads without a saved session ID together and lists up to 20 when that group is the parent. " +
			"Set before to a thread ID to list up to 20 older threads from all sessions. " +
			"Use only one of before or parentSession: true. Follow the next call to list older threads. " +
			"Lists and totals use only the thread records available in this session. The totals include the current session count. " +
			"Set detail to true to see categories, model choices, effort, reasons, and update times.",
		promptSnippet: "List worker threads and their episodes",
		parameters: threadsParameters,
		prepareArguments: prepareThreadsArguments,
		async execute(_toolCallId, args, _signal, _onUpdate, ctx) {
			const { text, details } = listThreads(store, getManager, ctx, prepareThreadsArguments(args));
			return { content: [{ type: "text", text }], details };
		},
	});

	pi.registerTool({
		name: "episode",
		label: "Episode",
		renderCall: (args, theme, context) => renderCompactCall("episode", args, theme, context),
		renderResult: (result, options, theme, context) => renderCompactResult("episode", result, options, theme, context),
		description: "Fetch the full text of a stored episode by id (e.g. \"t1.e2\").",
		promptSnippet: "Fetch a stored episode's full text by id",
		parameters: Type.Object({
			id: Type.String({ description: "Episode id, e.g. \"t1.e2\"" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const episode = store.episodes.get(params.id);
			if (!episode) {
				throw new Error("Unknown episode. Use threads to find episode IDs.");
			}
			const file = resolveEpisodeFile(ctx.cwd, episode.file);
			if (file === undefined) throw new Error(`Episode "${params.id}" is no longer a safe readable slate episode file.`);
			return {
				content: [{ type: "text", text: readFileSync(file, "utf8") }],
				details: { id: episode.id, threadId: episode.threadId, status: episode.status },
			};
		},
	});
}
