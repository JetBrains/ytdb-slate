import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentSession, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { OWNED_SCRIPT_TOOLS, SLATE_TOOL_NAMES } from "./worker-extensions.ts";
import { SCRIPT_HEARTBEAT_TYPE } from "./worker-heartbeat.ts";
import { createShellStop, SHELL_STOP_WARNING } from "./worker-tree-stop.ts";
import { trackDirectNested, WORKER_NESTED_CLOSED_REASON } from "./worker-nested-lifecycle.ts";
import { SCRIPT_RESULT_TYPE, scriptReply, scriptReplyEvidence, skippedNestedReply, type WorkerScripts } from "./worker-scripts.ts";

type ExecuteNested = (parent: string, ...args: Parameters<ExtensionToolContext["executeTool"]>) => ReturnType<ExtensionToolContext["executeTool"]>;
type RunNested = (call: Awaited<ReturnType<ExecuteNested>>["toolCall"], parent: string,
	signal?: AbortSignal, update?: NonNullable<Parameters<ExecuteNested>[3]>["onUpdate"]) => ReturnType<ExecuteNested>;
type NestedOutcome = Awaited<ReturnType<ExecuteNested>>;
type ScriptCall = NonNullable<ReturnType<WorkerScripts["admit"]>>;
type NestedScope = { nextId: number };
type CallRecord = { state: "queued" | "open" | "closed"; scope?: NestedScope; root?: true; owner?: string; scriptCall?: ScriptCall; skipped?: NestedOutcome; direct?: CallRecord };
const CALLER = Symbol("nested caller");
const SOURCE = Symbol("nested cancellation source");
type NestedOptions = NonNullable<Parameters<ExecuteNested>[3]> & {
	[CALLER]?: { record: CallRecord; signal: AbortSignal | undefined };
	[SOURCE]?: AbortSignal;
};
type NestedRunner = {
	scopes: Map<string, NestedScope>;
	host: {
		runToolCall: RunNested;
		isSequential(): boolean;
		getTools(): { name: string; executionMode?: string }[];
	};
};
type PiScriptHost = {
	_executeNestedToolCall: ExecuteNested;
	_findLastAssistantMessage(): unknown;
	_nestedToolCalls?: NestedRunner;
	_commitBoundaryDrafts(drafts: [{ type: "custom_message"; customType: string; content: ReturnType<typeof scriptReply>["content"]; display: false }]): void | Promise<void>;
};

export const ACTION_TIMING_MESSAGE_TYPE = "slate-action-timing";

export interface WorkerActionTiming {
	checkDeadline(): void;
	normalEnd(): void;
	deliverTiming?(due: boolean, waiting: boolean, send: (text: string) => Promise<void>): Promise<boolean> | false;
	noticePending?(): boolean;
	heartbeatTime?(): string;
}

/** Join the Pi tool and turn boundaries without replacing its runner. */
export function bindWorkerScripts(session: AgentSession, scripts: WorkerScripts, nestedFact: (name: string, failed: boolean) => void, warn?: (message: string) => void, timing?: WorkerActionTiming) {
	const host = session as unknown as PiScriptHost;
	const agent = session.agent;
	type Event = Parameters<Parameters<typeof agent.subscribe>[0]>[0];
	const runEvents = agent as unknown as { processEvents(event: Event): Promise<void> };
	const finishTurn = agent.finishTurn;
	if (typeof host._executeNestedToolCall !== "function" || typeof host._findLastAssistantMessage !== "function" ||
		typeof host._commitBoundaryDrafts !== "function" ||
		typeof finishTurn !== "function" || typeof agent.hasQueuedMessages !== "function" ||
		typeof runEvents.processEvents !== "function" ||
		typeof session.extensionRunner.createToolContext !== "function") {
		throw new Error("Pi worker script host is missing a tool or turn boundary");
	}
	const scopeMap = () => {
		const runner = host._nestedToolCalls;
		if (runner === undefined) return;
		if (!(runner.scopes instanceof Map)) {
			scripts.fail("Pi worker script host is missing nested tool scopes");
			return;
		}
		return runner.scopes;
	};
	const canRunNested = () => host._findLastAssistantMessage() !== undefined;
	let delayed = 0;
	const calls = new WeakMap<AbortSignal, CallRecord>();
	const shellStop = process.platform === "linux" || process.platform === "darwin"
		? createShellStop(() => warn?.(SHELL_STOP_WARNING)) : undefined;
	if (shellStop) scripts.setBeforeAbort(shellStop.stopOwners);
	const owners = new Map<string, CallRecord>();
	const parentQueueWatch = new AsyncLocalStorage<{ name: string; watch(): void } | undefined>();
	const boundRunners = new WeakSet<NestedRunner>();
	const bindRunner = () => {
		const runner = host._nestedToolCalls;
		if (!runner || boundRunners.has(runner)) return;
		boundRunners.add(runner);
		// Pi consults these functions after the start event and only without its queue mark.
		const { isSequential, getTools } = runner.host;
		runner.host.isSequential = () => {
			const sequential = isSequential.call(runner.host);
			if (sequential) parentQueueWatch.getStore()?.watch();
			return sequential;
		};
		runner.host.getTools = () => {
			const tools = getTools.call(runner.host);
			const watch = parentQueueWatch.getStore();
			if (watch && tools.find(tool => tool.name === watch.name)?.executionMode === "sequential") watch.watch();
			return tools;
		};
		const runNested = runner.host.runToolCall.bind(runner.host);
		runner.host.runToolCall = async (call, parent, signal, update) => {
			const record = signal && calls.get(signal);
			if (record?.skipped) return { ...record.skipped, result: skippedNestedReply(record.skipped.result) };
			if (record) {
				record.state = "open";
				record.scope = runner.scopes.get(call.id);
			}
			try {
				if (scripts.owns(parent)) {
					if (!signal?.aborted && !scripts.stopped() && !canRunNested()) {
						delayed++;
						scripts.wake();
						try {
							while (!signal?.aborted && !scripts.stopped() && !canRunNested()) await scripts.wait(signal);
						} finally { delayed--; }
					}
					if (signal?.aborted || scripts.stopped()) {
						return { toolCall: call, result: scriptReply("Slate stopped the nested call.", true), isError: true };
					}
				}
				const observe = record?.scriptCall?.open(call.arguments);
				const run = () => runNested(call, parent, signal, observe ? partial => {
					observe(partial);
					return update?.(partial);
				} : update);
				return await (shellStop && record?.owner && signal && call.name === "bash"
					? shellStop.run(record.owner, signal, run, () => record.direct?.state === "open") : run());
			} finally {
				record?.scriptCall?.closed();
				if (record) record.state = "closed";
			}
		};
	};
	const executionOwner = new AsyncLocalStorage<string>();
	const recordNested = (name: string, failed: boolean) => {
		try { nestedFact(name, failed); }
		catch {
			scripts.fail("worker nested tool outcome could not be recorded");
			warn?.("slate: worker nested tool outcome could not be recorded.");
		}
	};
	const processEvents = runEvents.processEvents.bind(agent);
	type ReplyEvidence = NonNullable<ReturnType<typeof scriptReplyEvidence>>;
	const returned = new WeakMap<object, ReplyEvidence>();
	const replies = new WeakMap<object, ReplyEvidence>();
	runEvents.processEvents = async event => {
		if (event.type === "message_end" && event.message.role === "assistant") {
			await processEvents(event);
			scripts.wake();
			return;
		}
		if (event.type === "tool_execution_end") {
			const evidence = scriptReplyEvidence(event.result);
			await processEvents(event);
			if (evidence) {
				// Pi uses this array to build the reply. Give each reply its own array.
				event.result.content = [...(event.result.content ?? [])];
				returned.set(event.result.content, evidence);
			}
			return;
		}
		if (event.type === "message_start" && event.message.role === "toolResult") {
			const evidence = returned.get(event.message.content);
			if (evidence) {
				returned.delete(event.message.content);
				replies.set(event.message, evidence);
			}
		}
		const reply = event.type === "message_end" && event.message.role === "toolResult" ? event.message : undefined;
		const evidence = reply && replies.get(reply);
		await processEvents(event);
		if (reply && evidence) {
			// Pi copies the final replacement into the same message object.
			replies.delete(reply);
			if (evidence.pending) scripts.expose(evidence.owner);
			else scripts.recordReply(evidence.owner, { ...reply, details: reply.details });
		}
	};
	const piExecute = host._executeNestedToolCall.bind(host);
	const createToolContext = session.extensionRunner.createToolContext.bind(session.extensionRunner);
	session.extensionRunner.createToolContext = (id, signal) => {
		const context = createToolContext(id, signal);
		const record: CallRecord = (signal && calls.get(signal)) ?? { state: "open", root: true };
		const descriptors = Object.getOwnPropertyDescriptors(context);
		const executeTool: ExtensionToolContext["executeTool"] = (name, args, options) => {
			const nested: NestedOptions = { ...options, [CALLER]: { record, signal } };
			const run = () => context.executeTool(name, args, nested);
			return record.owner === id ? executionOwner.run(id, run) : run();
		};
		descriptors.executeTool.value = executeTool;
		return Object.create(Object.getPrototypeOf(context), descriptors) as ExtensionToolContext;
	};
	const execute = (parent: string, name: string, args: Parameters<ExecuteNested>[2], options?: NestedOptions, scriptCall?: ScriptCall): ReturnType<ExecuteNested> => {
		const caller = options?.[CALLER];
		const record: CallRecord = { state: "queued", owner: caller?.record.owner, scriptCall };
		if (scriptCall && scripts.direct(parent)) record.direct = record;
		else if (caller?.signal === options?.[SOURCE]) record.direct = caller?.record.direct;
		const signal = AbortSignal.any(options?.signal ? [options.signal] : []);
		calls.set(signal, record);
		const scopes = scopeMap();
		const shared = scopes?.get(parent);
		const scoped = caller && !caller.record.root ? caller.record : undefined;
		if (scoped && scopes) {
			if (scoped.scope) scopes.set(parent, scoped.scope);
			else scopes.delete(parent);
		}
		const id = `${parent}/${scopes?.get(parent)?.nextId ?? 1}`;
		const parentSignal = caller?.signal?.aborted ? undefined : caller?.signal;
		const leave = AbortSignal.any([signal, scripts.stopSignal]);
		return new Promise((resolve, reject) => {
			const cancel = () => {
				if (record.state !== "queued") return;
				record.state = "closed";
				record.skipped = {
					toolCall: { type: "toolCall", id, name, arguments: (args ?? {}) as NestedOutcome["toolCall"]["arguments"] },
					result: scriptReply(scripts.stopped() ? WORKER_NESTED_CLOSED_REASON : "Slate stopped the nested call.", true),
					isError: true,
				};
				resolve(record.skipped);
			};
			const watch = parentSignal && { name, watch() {
				if (parentSignal.aborted) cancel();
				else if (record.state === "queued") parentSignal.addEventListener("abort", cancel, { once: true });
			} };
			// Pi reads the scope before awaiting the start event.
			const run = () => parentQueueWatch.run(watch, () => piExecute(parent, name, args, { ...options, signal }));
			const work = trackDirectNested(scripts.owns(parent) ? undefined : id, run);
			bindRunner();
			if (scoped) {
				const active = scopeMap();
				scoped.scope = active?.get(parent);
				if (shared) active?.set(parent, shared);
				else active?.delete(parent);
			}
			const forget = () => {
				leave.removeEventListener("abort", cancel);
				parentSignal?.removeEventListener("abort", cancel);
			};
			leave.addEventListener("abort", cancel, { once: true });
			void work.then(value => { forget(); resolve(value); }, error => { forget(); reject(error); });
			if (leave.aborted) cancel();
		});
	};
	host._executeNestedToolCall = async (parent, name, args, options?: NestedOptions) => {
		const owned = scripts.owns(parent);
		if (!owned && executionOwner.getStore() === undefined) return execute(parent, name, args, options);
		const caller = options?.[CALLER]?.record;
		let refusal: string | undefined;
		if (!owned || !caller || caller.owner !== parent.split("/", 1)[0]) refusal = "Slate cannot prove that the nested call belongs to an open script.";
		else if (OWNED_SCRIPT_TOOLS.includes(name)) refusal = `Slate blocks nested ${name} calls. Call tools from the current script.`;
		else if (SLATE_TOOL_NAMES.includes(name)) refusal = `Slate scripts cannot call the Slate tool "${name}".`;
		else if (caller.state !== "open") refusal = "Slate cannot prove that the nested call's parent is open.";
		const admission = refusal ? undefined : scripts.admit(parent, { id: `${parent}/${caller?.scope?.nextId ?? 1}`, name });
		if (!admission) {
			if (!scripts.stopped()) {
				recordNested(name, true);
				scripts.nestedFailed(executionOwner.getStore() ?? parent, name);
			}
			return { toolCall: { id: `${parent}/0`, type: "toolCall", name, arguments: {} },
				result: scriptReply(refusal ?? "Slate cannot prove that the nested call belongs to an open script.", true), isError: true };
		}
		let failed = true;
		try {
			const source = options?.signal;
			const signal = source ? AbortSignal.any([source, admission.signal]) : admission.signal;
			// Pi aborts each open direct call when its script ends. The first abort
			// stops every shell that still inherits cancellation from such a call.
			const endScriptCalls = shellStop && source && scripts.direct(parent)
				? () => {
				if (!scripts.stopped()) shellStop.stopScriptEnd(parent);
			} : undefined;
			if (endScriptCalls) source!.addEventListener("abort", endScriptCalls, { once: true });
			const result = await executionOwner.run(parent, () => execute(parent, name, args, { ...options, signal, [SOURCE]: source }, admission))
				.finally(() => { if (endScriptCalls) source!.removeEventListener("abort", endScriptCalls); });
			failed = result.isError;
			return result;
		} finally {
			try {
				recordNested(name, failed);
				if (failed) scripts.nestedFailed(parent, name);
			}
			finally { admission.end(); }
		}
	};

	const hasQueue = () => agent.hasQueuedMessages() || session.pendingMessageCount > 0;
	const steer = agent.steer.bind(agent);
	const followUp = agent.followUp.bind(agent);
	agent.steer = message => { steer(message); scripts.wake(); };
	agent.followUp = message => { followUp(message); scripts.wake(); };
	let topLevelEnds = 0;
	let allTerminate = true;
	session.subscribe(event => {
		if (event.type === "agent_end") {
			topLevelEnds = 0;
			allTerminate = true;
		}
		if (event.type === "tool_execution_end" && event.parentToolCallId === undefined) {
			topLevelEnds++;
			allTerminate &&= event.result.terminate === true;
		}
	});
	const commit = async (customType: string, content: ReturnType<typeof scriptReply>["content"]) => {
		const before = session.sessionManager.getLeafId();
		await host._commitBoundaryDrafts([{ type: "custom_message", customType, content, display: false }]);
		const expected = JSON.stringify(content);
		const committed = session.sessionManager.getBranch().some(entry =>
			entry.parentId === before && entry.type === "custom_message" &&
			entry.customType === customType && entry.display === false &&
			JSON.stringify(entry.content) === expected);
		if (!committed) throw new Error("Pi did not commit the script message");
	};
	agent.finishTurn = async (turn, signal) => {
		const dueToTools = turn.toolResults.length > 0 && !(topLevelEnds === turn.toolResults.length && allTerminate);
		topLevelEnds = 0;
		allTerminate = true;
		const prior = (await finishTurn.call(agent, turn, signal)) ?? undefined;
		if (prior?.action === "end" || turn.message.stopReason === "error" || turn.message.stopReason === "aborted") return prior;
		let resultSent = false;
		let timingSent = false;
		let heartbeatSent = false;
		while (!signal?.aborted && !scripts.stopped()) {
			timing?.checkDeadline();
			if (signal?.aborted || scripts.stopped()) break;
			const delivery = scripts.deliver(content => commit(SCRIPT_RESULT_TYPE, content));
			if (delivery !== false) {
				if (await delivery) resultSent = true;
				continue;
			}
			const queued = dueToTools || hasQueue() || prior?.action === "continue";
			const delayedCall = delayed > 0 && !canRunNested();
			const requestDue = resultSent || timingSent || heartbeatSent;
			const timeDelivery = timing?.deliverTiming?.(requestDue || queued || delayedCall, scripts.waiting(), text =>
				commit(ACTION_TIMING_MESSAGE_TYPE, [{ type: "text", text }]));
			if (timeDelivery) {
				if (await timeDelivery) timingSent = true;
				continue;
			}
			const heartbeat = timing?.noticePending?.() ? false :
				scripts.deliverHeartbeats(content => commit(SCRIPT_HEARTBEAT_TYPE, content), signal,
					heartbeatSent ? undefined : timing?.heartbeatTime, true);
			if (heartbeat !== false) {
				if (await heartbeat) heartbeatSent = true;
				continue;
			}
			if (requestDue) return { action: "continue" };
			if (queued || !scripts.waiting()) break;
			if (delayedCall) return { action: "continue" };
			await scripts.wait(signal);
		}
		if (resultSent && !scripts.stopped()) return { action: "continue" };
		if (!signal?.aborted && !scripts.stopped() && !dueToTools && !hasQueue() && prior?.action !== "continue" &&
			!scripts.waiting() && !scripts.failure() && (turn.message.stopReason === "stop" || turn.toolResults.length > 0)) timing?.normalEnd();
		return prior;
	};
	return {
		hasQueue,
		releaseOwner: (owner: string) => { owners.delete(owner); },
		context(owner: string, signal: AbortSignal): ExtensionToolContext {
			const record: CallRecord = { state: "open", owner };
			calls.set(signal, record);
			owners.set(owner, record);
			return session.extensionRunner.createToolContext(owner, signal);
		},
		attachEvidence(owner: string, id: string) {
			const scopes = scopeMap();
			const scope = owners.get(owner)?.scope;
			if (scope !== undefined && scopes && !scripts.owns(id) && !scopes.has(id)) scopes.set(id, scope);
		},
	};
}
