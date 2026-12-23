import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentSession, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { OWNED_SCRIPT_TOOLS, SLATE_TOOL_NAMES } from "./worker-extensions.ts";
import { SCRIPT_RESULT_TYPE, scriptReply, type WorkerScripts } from "./worker-scripts.ts";

type ExecuteNested = (parent: string, ...args: Parameters<ExtensionToolContext["executeTool"]>) => ReturnType<ExtensionToolContext["executeTool"]>;
type PiScriptHost = {
	_executeNestedToolCall: ExecuteNested;
	_nestedToolCalls?: { scopes: Map<string, unknown> };
	_commitBoundaryDrafts(drafts: [{ type: "custom_message"; customType: string; content: ReturnType<typeof scriptReply>["content"]; display: false }]): void;
};

/** Join Pi 1.11.0's tool and turn boundaries without replacing its runner. */
export function bindWorkerScripts(session: AgentSession, scripts: WorkerScripts, nestedFact: (name: string, failed: boolean) => void) {
	const host = session as unknown as PiScriptHost;
	const agent = session.agent;
	const finishTurn = agent.finishTurn;
	if (typeof host._executeNestedToolCall !== "function" || typeof host._commitBoundaryDrafts !== "function" ||
		typeof finishTurn !== "function" || typeof agent.hasQueuedMessages !== "function" ||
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
	const executionOwner = new AsyncLocalStorage<string>();
	const execute = host._executeNestedToolCall.bind(host);
	host._executeNestedToolCall = async (parent, name, args, options) => {
		if (!scripts.owns(parent)) return execute(parent, name, args, options);
		let refusal: string | undefined;
		if (executionOwner.getStore() !== parent.split("/", 1)[0]) refusal = "Slate cannot prove that the nested call belongs to an open script.";
		else if (OWNED_SCRIPT_TOOLS.includes(name)) refusal = `Slate blocks nested ${name} calls. Call tools from the current script.`;
		else if (SLATE_TOOL_NAMES.includes(name)) refusal = `Slate scripts cannot call the Slate tool "${name}".`;
		// After Pi clears a parent's scope, a forwarding call could wait behind that parent.
		else if (!scripts.direct(parent) && !scopeMap()?.has(parent)) refusal = "Slate cannot prove that the nested call's parent is open.";
		const admission = refusal ? undefined : scripts.admit(parent);
		if (!admission) {
			if (!scripts.stopped()) nestedFact(name, true);
			return { toolCall: { id: `${parent}/0`, type: "toolCall", name, arguments: {} },
				result: scriptReply(refusal ?? "Slate worker script admission is closed.", true), isError: true };
		}
		try {
			const signal = options?.signal ? AbortSignal.any([options.signal, admission.signal]) : admission.signal;
			const result = await execute(parent, name, args, { ...options, signal });
			nestedFact(name, result.isError);
			return result;
		} catch (error) {
			nestedFact(name, true);
			throw error;
		} finally { admission.end(); }
	};

	const hasQueue = () => agent.hasQueuedMessages() || session.pendingMessageCount > 0;
	const steer = agent.steer.bind(agent);
	const followUp = agent.followUp.bind(agent);
	agent.steer = message => { steer(message); scripts.wake(); };
	agent.followUp = message => { followUp(message); scripts.wake(); };
	const returned = new Map<string, string>();
	let topLevelEnds = 0;
	let allTerminate = true;
	session.subscribe(event => {
		if (event.type === "agent_end") { returned.clear(); scripts.endRun(); }
		if (event.type === "message_end" && event.message.role === "toolResult" && event.message.toolName === "codemode") {
			const owner = returned.get(event.message.toolCallId);
			if (owner !== undefined) {
				returned.delete(event.message.toolCallId);
				scripts.expose(owner);
			}
		}
		if (event.type === "queue_update") scripts.wake();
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
		if (prior?.action === "end" || turn.message.stopReason === "error" || turn.message.stopReason === "aborted") {
			scripts.endRun();
			return prior;
		}
		while (!signal?.aborted && !scripts.stopped()) {
			const delivered = scripts.deliver(content => host._commitBoundaryDrafts([
				{ type: "custom_message", customType: SCRIPT_RESULT_TYPE, content, display: false },
			]));
			if (delivered) return { action: "continue" };
			if (dueToTools || hasQueue() || prior?.action === "continue" || !scripts.waiting()) break;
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
		attachEvidence(owner: string, id: string, pending: boolean) {
			if (pending) returned.set(id, owner);
			const scopes = scopeMap();
			const scope = scopes?.get(owner);
			if (scope !== undefined && scopes && !scripts.owns(id) && !scopes.has(id)) scopes.set(id, scope);
		},
	};
}
