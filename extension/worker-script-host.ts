import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentSession, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { OWNED_SCRIPT_TOOLS, SLATE_TOOL_NAMES } from "./worker-extensions.ts";
import { SCRIPT_RESULT_TYPE, scriptReply, scriptReplyEvidence, type WorkerScripts } from "./worker-scripts.ts";

type ExecuteNested = (parent: string, ...args: Parameters<ExtensionToolContext["executeTool"]>) => ReturnType<ExtensionToolContext["executeTool"]>;
type RunNested = (call: Awaited<ReturnType<ExecuteNested>>["toolCall"], parent: string,
	signal?: AbortSignal, update?: NonNullable<Parameters<ExecuteNested>[3]>["onUpdate"]) => ReturnType<ExecuteNested>;
type NestedRecorder = { constructor: new () => NestedRecorder };
type NestedScope = { nextId: number; holdsQueue: boolean; recorder: NestedRecorder };
type NestedRunner = {
	scopes: Map<string, NestedScope>;
	clear(): void;
	takeRecord(id: string): unknown;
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

/** Join Pi 1.11.0's tool and turn boundaries without replacing its runner. */
export function bindWorkerScripts(session: AgentSession, scripts: WorkerScripts, nestedFact: (name: string, failed: boolean) => void, warn?: (message: string) => void) {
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
	const directParents = new Map<string, number>();
	const retainedAllocators = new WeakSet<NestedScope>();
	const running = new AsyncLocalStorage<{ id: string; scope: NestedScope }>();
	const runningDirect = new Set<string>();
	let boundRunner: NestedRunner | undefined;
	const bindRunner = () => {
		const runner = host._nestedToolCalls;
		if (!runner || runner === boundRunner) return;
		boundRunner = runner;
		const isOpenScope = (id: string) => scripts.owns(id) || runningDirect.has(id);
		const retainAllocator = (id: string, scope: NestedScope) => {
			// Open calls keep their record. New calls share only the next identifier.
			const Recorder = scope.recorder.constructor;
			const fresh = { ...scope, recorder: new Recorder() };
			retainedAllocators.add(fresh);
			runner.scopes.set(id, fresh);
		};
		runner.clear = () => {
			for (const [id, scope] of runner.scopes) {
				if (isOpenScope(id)) continue;
				if (directParents.has(id)) retainAllocator(id, scope);
				else runner.scopes.delete(id);
			}
		};
		const takeRecord = runner.takeRecord.bind(runner);
		runner.takeRecord = id => {
			if (isOpenScope(id)) return undefined;
			const scope = runner.scopes.get(id);
			const result = takeRecord(id);
			if (scope && directParents.has(id)) retainAllocator(id, scope);
			return result;
		};
		const runNested = runner.host.runToolCall.bind(runner.host);
		runner.host.runToolCall = async (call, parent, signal, update) => {
			const scope = runner.scopes.get(call.id);
			const run = () => runNested(call, parent, signal, update);
			if (!scripts.owns(parent)) {
				runningDirect.add(call.id);
				try { return await run(); }
				finally { runningDirect.delete(call.id); }
			}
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
			return scope?.holdsQueue ? running.run({ id: call.id, scope }, run) : run();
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
	const execute: ExecuteNested = (...args) => {
		// Pi creates the runner before awaiting the nested tool start event.
		const result = piExecute(...args);
		bindRunner();
		return result;
	};
	host._executeNestedToolCall = async (parent, name, args, options) => {
		const owned = scripts.owns(parent);
		if (!owned && executionOwner.getStore() === undefined) {
			directParents.set(parent, (directParents.get(parent) ?? 0) + 1);
			const scope = scopeMap()?.get(parent);
			if (scope) retainedAllocators.delete(scope);
			try { return await execute(parent, name, args, options); }
			finally {
				const remaining = directParents.get(parent)! - 1;
				if (remaining > 0) directParents.set(parent, remaining);
				else {
					directParents.delete(parent);
					const scopes = scopeMap();
					const remainingScope = scopes?.get(parent);
					if (remainingScope && retainedAllocators.has(remainingScope)) scopes?.delete(parent);
				}
			}
		}
		const scopes = scopeMap();
		const parentScope = scopes?.get(parent);
		const caller = running.getStore();
		const queue = boundRunner?.host;
		let refusal: string | undefined;
		if (!owned) refusal = "Slate cannot prove that the nested call belongs to an open script.";
		else if (OWNED_SCRIPT_TOOLS.includes(name)) refusal = `Slate blocks nested ${name} calls. Call tools from the current script.`;
		else if (SLATE_TOOL_NAMES.includes(name)) refusal = `Slate scripts cannot call the Slate tool "${name}".`;
		else if (!scripts.direct(parent) && !parentScope) refusal = "Slate cannot prove that the nested call's parent is open.";
		else if (caller?.scope.holdsQueue && scopes?.get(caller.id) === caller.scope && !parentScope?.holdsQueue &&
			(queue?.isSequential() || queue?.getTools().find(tool => tool.name === name)?.executionMode === "sequential")) {
			refusal = "Slate refused a nested call that would wait for its own parent.";
		}
		const admission = refusal ? undefined : scripts.admit(parent, { id: `${parent}/${parentScope?.nextId ?? 1}`, name });
		if (!admission) {
			if (!scripts.stopped()) recordNested(name, true);
			return { toolCall: { id: `${parent}/0`, type: "toolCall", name, arguments: {} },
				result: scriptReply(refusal ?? "Slate cannot prove that the nested call belongs to an open script.", true), isError: true };
		}
		let failed = true;
		try {
			const signal = options?.signal ? AbortSignal.any([options.signal, admission.signal]) : admission.signal;
			const result = await executionOwner.run(parent, () => execute(parent, name, args, { ...options, signal }));
			failed = result.isError;
			return result;
		} finally {
			try { recordNested(name, failed); }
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
	agent.finishTurn = async (turn, signal) => {
		const dueToTools = turn.toolResults.length > 0 && !(topLevelEnds === turn.toolResults.length && allTerminate);
		topLevelEnds = 0;
		allTerminate = true;
		const prior = (await finishTurn.call(agent, turn, signal)) ?? undefined;
		if (prior?.action === "end" || turn.message.stopReason === "error" || turn.message.stopReason === "aborted") return prior;
		while (!signal?.aborted && !scripts.stopped()) {
			const delivery = scripts.deliver(async content => {
				const before = session.sessionManager.getLeafId();
				await host._commitBoundaryDrafts([
					{ type: "custom_message", customType: SCRIPT_RESULT_TYPE, content, display: false },
				]);
				const expected = JSON.stringify(content);
				const committed = session.sessionManager.getBranch().some(entry =>
					entry.parentId === before && entry.type === "custom_message" &&
					entry.customType === SCRIPT_RESULT_TYPE && entry.display === false &&
					JSON.stringify(entry.content) === expected);
				if (!committed) throw new Error("Pi did not commit the script result");
			});
			if (delivery !== false) {
				if (await delivery) return { action: "continue" };
				continue;
			}
			if (dueToTools || hasQueue() || prior?.action === "continue" || !scripts.waiting()) break;
			if (delayed > 0 && !canRunNested()) return { action: "continue" };
			await scripts.wait(signal);
		}
		return prior;
	};
	return {
		hasQueue,
		releaseOwner: (owner: string) => { scopeMap()?.delete(owner); },
		context(owner: string, signal: AbortSignal): ExtensionToolContext {
			const context = session.extensionRunner.createToolContext(owner, signal);
			const executeTool: ExtensionToolContext["executeTool"] = (...args) => executionOwner.run(owner, () => context.executeTool(...args));
			return Object.defineProperty(Object.create(context) as ExtensionToolContext, "executeTool", { value: executeTool });
		},
		attachEvidence(owner: string, id: string) {
			const scopes = scopeMap();
			const scope = scopes?.get(owner);
			if (scope !== undefined && scopes && !scripts.owns(id) && !scopes.has(id)) scopes.set(id, scope);
		},
	};
}
