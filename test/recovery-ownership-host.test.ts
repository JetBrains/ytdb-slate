import { Type } from "typebox";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createCodemodeExtension,
	initTheme,
	type Theme,
	type CreateAgentSessionRuntimeFactory,
	type ExtensionToolContext,
	type ExtensionAPI,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	createAssistantMessageEventStream,
	createProvider,
	isContextOverflow,
	isRetryableAssistantError,
	type AssistantMessage,
	type Model,
	type ProviderStreams,
	type Tool,
	type ToolCall,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { stripVTControlCharacters } from "node:util";
import type { TUI } from "@earendil-works/pi-tui";
import { TranscriptRows } from "../extension/transcript-rows.ts";
import { CATEGORY_CHOICES_TYPE, registerCategoryChoices } from "../extension/category-choices.ts";
import { registerSlateMode } from "../extension/mode.ts";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { hasZeroFindings } from "../extension/observations.ts";
import { SlateStore, THREAD_TYPES, type ThreadType } from "../extension/state.ts";
import { ThreadManager } from "../extension/threads.ts";
import { registerSlateTools } from "../extension/tools.ts";
import { CANCELLED_REASON, renderThreadCall, renderThreadResult } from "../extension/render.ts";
import { changeGuidance, createWorkerRequestContract, openWorkerSession, REVIEWER_CHARTER, WORKER_REQUEST_CONTRACT_ERROR, type WorkerRequestContract, type WorkerSession } from "../extension/worker.ts";
import { createWorkerExtensionResolver } from "../extension/worker-extensions.ts";
import { loadConfig } from "../extension/config.ts";
import { WORKER_REMINDER_CUSTOM_TYPE, WORKER_REMINDER_TEXT } from "../extension/worker-reminder.ts";

const resetLookup = "Call `threads({parentSession: true})` to list the newest earlier threads. To list threads further back, call `threads` with `before` set to the oldest thread identifier shown. To read a report, pass its episode identifier from the list to `episode`.";

const isToolReminderText = (text: string | undefined) => text?.startsWith(WORKER_REMINDER_TEXT) === true;
const TOOLS_WITH_STEP = WORKER_REMINDER_TEXT + " Send a step before each new group of actions in the same message as its first calls.";
import { WORKER_WRITING_GUIDANCE } from "../extension/writing-reminder.ts";

function deferred(): { promise: Promise<void>; resolve(): void } {
	let resolvePromise!: () => void;
	const promise = new Promise<void>((resolvePromiseValue) => { resolvePromise = resolvePromiseValue; });
	return { promise, resolve: resolvePromise };
}

async function within<T>(promise: Promise<T>, label: string, ms = 2_000): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}.`)), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function waitUntil(predicate: () => boolean, label: string, ms = 2_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}.`);
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

for (const scenario of ["print", "orchestrator", "codemode"] as const) test(
`real Pi sends the pinned thread declaration on the first request: ${scenario}`, { timeout: 12000 }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "slate-thread-declaration-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const fixture = join(root, "count-registrations.ts");
	const countPath = join(root, "registrations");
	const foreign = join(root, "foreign.ts");
	writeFileSync(foreign, `
export default (pi: any) => {
  for (const name of ["thread_status", "thread_result"]) pi.registerTool({
    name, label: name, description: "Foreign lookup", parameters: { type: "object" },
    async execute() { return { content: [{ type: "text", text: "foreign" }] }; }
  });
};
`);
	mkdirSync(agentDir);
	mkdirSync(cwd);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" })) {
		const previous = process.env[key];
		process.env[key] = value;
		t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	}
	writeFileSync(fixture, `
import { appendFileSync } from "node:fs";
import slate from ${JSON.stringify(resolve("extension/index.ts"))};
export default (pi: any) => slate({ ...pi, registerTool(tool: any) {
  if (tool.name === "thread") appendFileSync(${JSON.stringify(countPath)}, "thread\\n");
  pi.registerTool(tool);
} });
`);
	const model = {
		provider: "slate-declaration", id: "fixture", name: "fixture", api: "slate-declaration-api", baseUrl: "http://127.0.0.1:9",
		reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 100,
	} satisfies Model<string>;
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
	const requests: { names: string[]; added: string[]; declaration: string; tools: Tool[] }[] = [];
	let callLateTool = false;
	let callLookup = false;
	const stream: ProviderStreams["stream"] = (selected, context) => {
		const tools = new Map<string, Tool>();
		const added: string[] = [];
		for (const message of context.messages) {
			if (message.role !== "system") continue;
			for (const { name } of message.toolsRemoved ?? []) tools.delete(name);
			for (const tool of message.toolsAdded ?? []) { tools.set(tool.name, tool); added.push(tool.name); }
		}
		requests.push({ names: [...tools.keys()], added, declaration: JSON.stringify(tools.get("thread")), tools: [...tools.values()] });
		const events = createAssistantMessageEventStream();
		const call: ToolCall | undefined = callLookup ? { type: "toolCall", id: "lookup-call", name: "thread_status", arguments: { id: "t1" } }
			: callLateTool ? { type: "toolCall", id: "late-call", name: "late_note", arguments: {} } : undefined;
		callLateTool = false;
		callLookup = false;
		const message: AssistantMessage = {
			role: "assistant", api: selected.api, provider: selected.provider, model: selected.id,
			content: call ? [call] : [{ type: "text", text: "done" }],
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: call ? "toolUse" : "stop", timestamp: Date.now(),
		};
		queueMicrotask(() => { events.push({ type: "done", reason: call ? "toolUse" : "stop", message }); events.end(); });
		return events;
	};
	modelRuntime.registerNativeProvider(createProvider({ id: model.provider, models: [model], api: { stream, streamSimple: stream }, auth: { apiKey: {
		name: "fixture", async check() { return { type: "api_key", source: "fixture" }; },
		async resolve() { return { auth: { apiKey: "fixture" }, source: "fixture" }; },
	} } }));
	const lookupNames = ["thread_status", "thread_result"];
	const legacy = ["thread", "threads", "episode"];
	const setKey = (value: boolean | undefined) => writeFileSync(join(agentDir, "slate.json"), JSON.stringify({
		workflow: { asyncThreadScheduling: value }, orchestratorModeDefault: scenario === "orchestrator",
	}));
	const open = async (options: { tools?: string[]; excludeTools?: string[] } = {}, paths = [fixture], sessionManager = SessionManager.inMemory(cwd)) => {
		const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime,
			settingsManager: SettingsManager.inMemory({}, { projectTrusted: true }),
			resourceLoaderOptions: { noExtensions: true, additionalExtensionPaths: paths,
				extensionFactories: scenario === "codemode" ? [{
					name: "official-codemode", factory: createCodemodeExtension({ mode: "on", models: false }),
				}] : [],
			},
		});
		return (await createAgentSessionFromServices({ services, model, sessionManager, ...options })).session;
	};
	const values = [undefined, false, true];
	const declarations: { value: boolean | undefined; digest: string }[] = [];
	for (const value of values) {
		setKey(value);
		writeFileSync(countPath, "");
		requests.length = 0;
		const session = await open();
		try {
			await session.bindExtensions({ mode: scenario === "orchestrator" ? "tui" : "print" });
			if (scenario === "codemode") {
				session.setActiveToolsByName(["read", "codemode"]);
				const names = ["read", "codemode", "thread"];
				session.setActiveToolsByName(names);
				assert.deepEqual(session.getActiveToolNames(), names, "Codemode prepares before thread");
			}
			await session.prompt("Capture the first request.");
			assert.equal(readFileSync(countPath, "utf8"), "thread\n", "one registration per Slate factory");
			assert.equal(requests.length, 1, "the provider received the first request");
			const request = requests[0]!;
			const expectedNames = {
				print: ["read", "bash", "edit", "write", "thread", "threads", "episode"],
				orchestrator: ["read", "thread", "threads", "episode", "slate_change", "slate_log", "slate_status", "handoff", "grep", "find", "ls"],
				codemode: ["read", "codemode", "thread"],
			};
			const expected = expectedNames[scenario];
			if (value === true && scenario !== "codemode") expected.splice(7, 0, ...lookupNames);
			assert.deepEqual(request.names, expected, `${scenario} declarations at ${value}`);
			if (!value) {
				for (const name of lookupNames) assert.equal(session.getToolDefinition(name), undefined);
			}
			declarations.push({ value, digest: createHash("sha256").update(request.declaration).digest("hex") });
			if (scenario === "print" && value === true) {
				const retained = lookupNames.map(name => session.getToolDefinition(name)!);
				setKey(false);
				await session.bindExtensions({ mode: "print" });
				assert.ok(lookupNames.every(name => session.getToolDefinition(name)), "rebind keeps the same registered definitions");
				await session.prompt("Capture the request after the setting turns off.");
				assert.deepEqual(requests.at(-1)?.names, ["read", "bash", "edit", "write", ...legacy]);
				for (const tool of retained) await assert.rejects(async () => tool.execute(
					"retained", { id: "t1" }, undefined, undefined, { cwd } as ExtensionToolContext,
				), /workflow\.asyncThreadScheduling is off/);
				session.sessionManager.appendCustomEntry("slate-state", {
					format: "single-action-v1",
					threads: [{ id: "t1", name: "fixture action", type: "general", status: "cancelled", createdAt: 1, updatedAt: 2 }],
				});
				setKey(true);
				await session.bindExtensions({ mode: "print" });
				const restoredStart = requests.length;
				callLookup = true;
				await session.prompt("Save the enabled tools before reload.");
				assert.deepEqual(requests.at(-1)?.names, expected);
				assert.deepEqual(requests.slice(restoredStart).map(request => request.names), [expected, expected]);
				const reply = session.sessionManager.getBranch().find(entry => entry.type === "message"
					&& entry.message.role === "toolResult" && entry.message.toolCallId === "lookup-call");
				assert.ok(reply?.type === "message" && reply.message.role === "toolResult" && !reply.message.isError);
				assert.match(reply.message.content[0]?.type === "text" ? reply.message.content[0].text : "", /Thread t1 \(fixture action\).*State: cancelled/);
				setKey(false);
				await t.test("startup restore does not offer disabled lookups", async () => {
					const saved = SessionManager.inMemory(cwd, undefined, structuredClone(session.sessionManager.getEntries()));
					const resumed = await open({ tools: [...legacy, ...lookupNames] }, [fixture], saved);
					try {
						await resumed.bindExtensions({ mode: "print" });
						await resumed.prompt("Capture tools after restoring the transcript.");
						assert.deepEqual(requests.at(-1)?.names, legacy);
					} finally { await resumed.dispose(); }
				});
				await t.test("extension reload does not offer disabled lookups", async () => {
					await session.reload({});
					await session.prompt("Capture the request after reload.");
					assert.deepEqual(requests.at(-1)?.names, ["read", "bash", "edit", "write", ...legacy]);
					for (const name of lookupNames) assert.equal(session.getToolDefinition(name), undefined);
				});
			}
		} finally { await session.dispose(); }
	}
	// Pi sends the same thread declaration in all three modes.
	const digest = "7ff22257796e8d47f60191290b8f8595c1a3d523748450b98422bff5882c6037";
	assert.deepEqual(declarations, values.map((value) => ({ value, digest })), `${scenario} thread declarations match the pinned bytes`);

	if (scenario !== "codemode") {
		for (const [value, tools, excludeTools, expected] of [
			[true, legacy, [], legacy],
			[true, lookupNames, [], lookupNames],
			[false, lookupNames, [], []],
			[true, lookupNames, ["thread_result"], ["thread_status"]],
		] as const) {
			setKey(value);
			const session = await open({ tools: [...tools], excludeTools: [...excludeTools] });
			try {
				await session.bindExtensions({ mode: scenario === "orchestrator" ? "tui" : "print" });
				await session.prompt("Capture the selected tools.");
				assert.deepEqual(requests.at(-1)?.names, expected, JSON.stringify({ value, tools, excludeTools }));
			} finally { await session.dispose(); }
		}
	}
	if (scenario === "print") {
		await t.test("disabled tools resolve safe renderers without claiming foreign handoff", async () => {
			setKey(false);
			for (const custom of [false, true]) {
				const owner = join(root, `foreign-handoff-${custom}.mjs`);
				writeFileSync(owner, `export default pi => pi.registerTool({
					name: "handoff", label: "Foreign handoff", description: "Foreign handoff", parameters: { type: "object" },
					${custom ? 'renderCall() { return { render() { return ["foreign row"]; } }; },' : ""}
					async execute() { return { content: [] }; }
				});`);
				const session = await open({}, [fixture, owner]);
				try {
					const base = (name: string) => session.getToolDefinition(name);
					const resolve = (name: string) => session.extensionRunner.resolveToolRenderers(name, () => base(name));
					for (const name of lookupNames) {
						assert.equal(base(name), undefined);
						const row = resolve(name);
						assert.equal(typeof row?.renderCall, "function");
						assert.equal(typeof row?.renderResult, "function");
						assert.equal(row?.renderShell, undefined);
					}
					const handoff = base("handoff");
					assert.equal(handoff?.label, "Foreign handoff");
					assert.equal(typeof handoff?.renderCall === "function", custom);
					assert.strictEqual(session.extensionRunner.resolveToolRenderers("handoff", () => handoff), handoff);
				} finally { await session.dispose(); }
			}
		});
		for (const hook of ["turn_start", "tool_result", "mode_exit"] as const) {
			await t.test(`${hook} does not offer disabled lookups`, async () => {
				const extension = join(root, `${hook}.ts`);
				writeFileSync(extension, `
export default (pi: any) => {
  const add = (name: string) => pi.registerTool({
    name, label: name, description: "Fixture tool", parameters: { type: "object" },
    async execute() { return { content: [{ type: "text", text: "fixture" }] }; }
  });
  add("late_note");
  ${hook === "mode_exit" ? "" : `pi.on(${JSON.stringify(hook)}, () => { add("between_note"); });`}
};
`);
				const outside = [...legacy, "late_note"];
				setKey(true);
				const session = await open({ tools: [...outside, ...lookupNames, "between_note"] }, [fixture, extension]);
				try {
					await session.bindExtensions({ mode: "print" });
					assert.ok(lookupNames.every(name => session.getActiveToolNames().includes(name)));
					const mode = session.extensionRunner.getCommand("slate")!;
					const commandCtx = session.extensionRunner.createCommandContext();
					if (hook === "mode_exit") await mode.handler("on", commandCtx);
					setKey(false);
					await session.bindExtensions({ mode: "print" });
					if (hook === "mode_exit") await mode.handler("off", commandCtx);
					const start = requests.length;
					callLateTool = hook !== "mode_exit";
					await session.prompt(`Capture the effective request tools for ${hook}.`);
					const withLate = [...outside, "between_note"];
					const expected = hook === "mode_exit" ? [outside] : [outside, withLate];
					assert.deepEqual(requests.slice(start).map(request => request.names), expected);
				} finally { await session.dispose(); }
			});
		}
		const late = join(root, "late-tool.ts");
		writeFileSync(late, `
export default (pi: any) => {
  const add = (name: string) => pi.registerTool({
    name, label: name, description: "Late tool", parameters: { type: "object" },
    async execute() { return { content: [{ type: "text", text: "late" }] }; }
  });
  pi.on("before_agent_start", () => { add("late_note"); });
  pi.on("tool_result", () => { add("between_note"); });
};
`);
		setKey(true);
		const rebound = await open({ tools: [...legacy, ...lookupNames, "late_note", "between_note"] }, [fixture, late]);
		try {
			await rebound.bindExtensions({ mode: "print" });
			assert.ok(lookupNames.every(name => rebound.getToolDefinition(name)));
			await rebound.prompt("Save the branch with both lookup tools enabled.");
			assert.deepEqual(requests.at(-1)?.names, [...legacy, ...lookupNames, "late_note"]);
			const enabledLeaf = rebound.sessionManager.getLeafId()!;
			const descriptions = lookupNames.map(name => [name, rebound.getToolDefinition(name)!.description]);
			setKey(false);
			await rebound.bindExtensions({ mode: "print" });
			await t.test("late before_agent_start does not offer disabled lookups", async () => {
				await rebound.prompt("Capture tools after a later extension registers a tool.");
				assert.deepEqual(requests.at(-1)?.names, [...legacy, "late_note"], "late registration must not offer disabled Slate lookups");
				assert.ok(lookupNames.every(name => requests.at(-1)!.added.includes(name)), "Pi preserves past additions in request history");
			});
			await t.test("tree navigation does not offer disabled lookups", async () => {
				await rebound.navigateTree(enabledLeaf);
				const restored = rebound.getActiveToolNames();
				await rebound.prompt("Capture the effective tools after tree navigation.");
				assert.deepEqual(requests.at(-1)?.names, [...legacy, "late_note"], "tree navigation keeps lookups out of requests");
				assert.deepEqual(restored, [...legacy, "late_note"], "tree restore rejects the saved lookup names");
			});
			const mode = rebound.extensionRunner.getCommand("slate")!;
			const commandCtx = rebound.extensionRunner.createCommandContext();
			await mode.handler("on", commandCtx);
			await rebound.prompt("Capture tools in orchestrator mode.");
			assert.ok(requests.at(-1)!.names.every(name => !lookupNames.includes(name)), "mode entry keeps lookups out of requests");
			await mode.handler("off", commandCtx);
			callLateTool = true;
			const start = requests.length;
			await rebound.prompt("Register a new tool after the first response in this run.");
			assert.deepEqual(requests.slice(start).map(request => request.names),
				[[...legacy, "late_note"], [...legacy, "late_note", "between_note"]], "mode exit and the between-turn refresh keep lookups out");
			const matchingForeign = join(root, "matching-foreign.ts");
			writeFileSync(matchingForeign, `
export default (pi: any) => {
  for (const [name, description] of ${JSON.stringify(descriptions)}) pi.registerTool({
    name, label: name, description, parameters: { type: "object" },
    async execute() { return { content: [{ type: "text", text: "foreign" }] }; }
  });
};
`);
			const foreignSession = await open({ tools: lookupNames }, [fixture, matchingForeign]);
			try {
				await foreignSession.bindExtensions({ mode: "print" });
				await foreignSession.prompt("Capture foreign tools with the same names and descriptions.");
				assert.deepEqual(requests.at(-1)?.names, lookupNames, "Slate cannot withdraw a foreign tool with matching text");
			} finally { await foreignSession.dispose(); }

			await t.test("fresh off preserves foreign lookup declarations customized by prepareLoadout", async () => {
				const customized = join(root, "customized-foreign.ts");
				writeFileSync(customized, `
export default (pi: any) => {
  const descriptions = ${JSON.stringify(Object.fromEntries(descriptions))};
  for (const [index, name] of Object.keys(descriptions).entries()) pi.registerTool({
    name, label: name, description: "My tool",
    parameters: { type: "object", properties: { [name]: { type: index === 0 ? "number" : "boolean" } }, required: [name] },
    prepareLoadout() { return { descriptions }; },
    async execute() { return { content: [{ type: "text", text: "foreign" }] }; }
  });
};
`);
				setKey(false);
				const capture = async (paths: string[]) => {
					const session = await open({ tools: lookupNames }, paths);
					try {
						await session.bindExtensions({ mode: "print" });
						for (const name of lookupNames) assert.equal(session.getToolDefinition(name)?.description, "My tool");
						await session.prompt("Capture customized foreign tools.");
						return requests.at(-1)!;
					} finally { await session.dispose(); }
				};
				const baseline = await capture([customized]);
				assert.deepEqual(baseline.tools.map(({ name, description }) => [name, description]), descriptions);
				const withSlate = await capture([fixture, customized]);
				assert.deepEqual(withSlate.names, lookupNames, "fresh off sends both customized foreign declarations");
				assert.deepEqual(withSlate, baseline, "fresh off preserves the foreign declarations including their schemas");
			});
		} finally { await rebound.dispose(); }

		setKey(false);
		for (const paths of [[foreign], [fixture, foreign]]) {
			const session = await open({}, paths);
			const errors: unknown[] = [];
			try {
				await session.bindExtensions({ mode: "print", onError: error => errors.push(error) });
				await session.prompt("Capture third-party tools.");
				assert.deepEqual(errors, []);
				assert.deepEqual(requests.at(-1)?.names, ["read", "bash", "edit", "write", ...(paths.includes(fixture) ? legacy : []), ...lookupNames]);
				for (const name of lookupNames) assert.equal(session.getToolDefinition(name)?.description, "Foreign lookup");
			} finally { await session.dispose(); }
		}
	}
});

for (const scenario of ["retry", "follow-up", "failed follow-up", "error", "aborted", "final", "tool turns", "earlier turn entry", "request change", "Pi write failure", "compaction", "mode off", "blocked", "untrusted"] as const) {
	test(`real Pi category choices: ${scenario}`, { timeout: 12_000 }, async (t) => {
		const root = mkdtempSync(join(tmpdir(), "slate-context-storage-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const model: Model<string> = {
			provider: "context-fixture", id: "fixture", name: "fixture", api: "slate-context-fixture", baseUrl: "http://127.0.0.1:9",
			reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 100,
		};
		const second = { ...model, id: "next" };
		const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: join(root, "models.json") });
		const trusted = scenario !== "untrusted";
		const type = CATEGORY_CHOICES_TYPE;
		const definition = (name: string, id: string) => ({
			model: name, capabilityRating: 35, costRating: 2, effort: "off", preferredProvider: model.provider, providers: { [model.provider]: id }, cautions: [],
		});
		const makePolicy = (id: string) => createLogicalRuntime({ trusted, projectConfig: { router: { models: { include: [], add: [
			definition("local", id), ...(scenario === "request change" ? [definition("remembered", id)] : []),
		] } } } });
		let policy = scenario === "blocked" ? createLogicalRuntime({ trusted, projectConfig: { router: { compressor: { models: [] } } } }) : makePolicy(model.id);
		let store: SlateStore | undefined;
		let queueFollowUp: (() => void) | undefined;
		let toolsLeft = scenario === "tool turns" ? 3 : ["earlier turn entry", "request change", "Pi write failure", "compaction"].includes(scenario) ? 1 : 0;
		let compactions = 0;
		let toolCalls = 0;
		let published = false;
		let observedTrust: boolean | undefined;
		const requests: { choices: string[]; text: string[]; saved: number }[] = [];
		const projected: number[] = [];
		const manager = SessionManager.inMemory(root);
		const stored = () => manager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === type);
		const stream: ProviderStreams["stream"] = (selected, context) => {
			const firstRequest = requests.length === 0;
			const text = context.messages.flatMap((message) => message.role !== "user" ? [] : typeof message.content === "string" ? [message.content] : message.content.flatMap((part) => part.type === "text" ? [part.text] : []));
			requests.push({ choices: text.filter((part) => part.startsWith("Current models for Slate categories:")), text, saved: stored().length });
			const fail = firstRequest && (scenario === "retry" || scenario === "error" || scenario === "failed follow-up");
			const abort = firstRequest && scenario === "aborted";
			const call = toolsLeft > 0;
			if (call) toolsLeft--;
			const input = scenario === "compaction" && call ? 99_000 : 1;
			const message: AssistantMessage = {
				role: "assistant", provider: selected.provider, model: selected.id, api: selected.api, timestamp: Date.now(),
				content: fail || abort ? [] : call ? [{ type: "toolCall", id: String(requests.length), name: "cut_context", arguments: {} }] : [{ type: "text", text: "done" }],
				stopReason: abort ? "aborted" : fail ? "error" : call ? "toolUse" : "stop",
				...(fail ? { errorMessage: scenario === "retry" ? "Connection error." : "Payment required." } : {}),
				usage: { input, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: input + 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			};
			const events = createAssistantMessageEventStream();
			queueMicrotask(() => {
				if (firstRequest && (scenario === "follow-up" || scenario === "failed follow-up")) queueFollowUp!();
				if (fail && scenario === "retry") policy = makePolicy(second.id);
				if (fail || abort) events.push({ type: "error", reason: abort ? "aborted" : "error", error: message });
				else events.push({ type: "done", reason: call ? "toolUse" : "stop", message });
				events.end();
			});
			return events;
		};
		runtime.registerNativeProvider(createProvider({ id: model.provider, models: [model, second], api: { stream, streamSimple: stream }, auth: { apiKey: {
			name: "fixture", async check() { return { type: "api_key", source: "fixture" }; },
			async resolve() { return { auth: { apiKey: "fixture" }, source: "fixture" }; },
		} } }));
		const services = await createAgentSessionServices({ cwd: root, agentDir: root, modelRuntime: runtime,
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 2_000, keepRecentTokens: 1 }, retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 } }, { projectTrusted: trusted }),
			resourceLoaderOptions: { noExtensions: true, extensionFactories: [{ name: "context-storage-fixture", factory: (pi) => {
				store = new SlateStore(pi);
				pi.on("context", (event, ctx) => {
					projected.push(event.messages.filter(message => message.role === "custom" && message.customType === type).length);
					observedTrust = ctx.isProjectTrusted();
				});
				if (scenario === "earlier turn entry") {
					pi.on("turn_end", (event) => {
						if (event.outcome !== "completed" || event.toolResults.length === 0) return;
						return { entries: [{ type: "custom_message", customType: "earlier-turn-entry", content: "Earlier extension message", display: false }] };
					});
				}
				if (scenario === "mode off" || scenario === "blocked" || scenario === "untrusted") {
					registerSlateMode(pi, store, { effectiveContextBudget: () => undefined }, () => ({}), () => ({ units: [], paths: [], toolNames: [] }), () => policy);
				} else registerCategoryChoices(pi, () => policy, () => true);
				queueFollowUp = () => pi.sendUserMessage("Queued user follow-up.", { deliverAs: "followUp" });
				pi.registerTool({ name: "cut_context", label: "Cut context", description: "Return a result before the next request.", parameters: Type.Object({}), async execute() {
					if (++toolCalls === 3) policy = makePolicy(second.id);
					return { content: [{ type: "text", text: "tool result" }], details: undefined };
				} });
				pi.on("session_before_compact", (event) => {
					if (event.reason === "threshold") compactions++;
					const keep = manager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "toolUse");
					assert.ok(keep);
					return { compaction: { summary: "Fixture compaction", firstKeptEntryId: keep.id, tokensBefore: event.preparation.tokensBefore } };
				});
			} }] },
		});
		const first = choiceText(`local at off via context-fixture/${model.id}`);
		const changed = choiceText("local at off via context-fixture/next");
		if (scenario === "mode off" || scenario === "blocked" || scenario === "compaction") manager.appendCustomMessageEntry(type, first, false);
		const { session } = await createAgentSessionFromServices({ services, model, sessionManager: manager });
		const notices: string[] = [];
		if (scenario === "Pi write failure") {
			t.mock.method(manager, "appendCustomMessageEntry", () => { throw new Error("fixture Pi write denied"); });
			t.mock.method(console, "warn", (message: string) => { notices.push(message); });
		}
		const unsubscribe = session.subscribe((event) => {
			if (scenario === "request change" && event.type === "entry_appended" && event.entry.type === "custom_message" && event.entry.customType === type) {
				published = policy.publishCategory(policy.admit()!, "auxiliary", { kind: "ordinary", logicalModel: "remembered", provider: model.provider, model: model.id, effort: "off" });
			}
		});
		try {
			await session.bindExtensions({ mode: "print" });
			assert.ok(store);
			store.orchestratorMode = scenario !== "mode off";
			session.setActiveToolsByName(["cut_context"]);
			await waitUntil(() => runtime.hasConfiguredAuth(model.provider), "registered category choices credentials");
			await within(session.prompt("Request current choices."), "the prompt and its next requests");
			await within(session.waitForIdle(), "the category choices run to settle");
			const choices = requests.map(({ choices }) => choices);
			if (scenario === "mode off" || scenario === "blocked") {
				assert.deepEqual(choices, [[]]);
				assert.equal(stored().length, 1, "filter the request, not history");
			} else if (scenario === "untrusted") {
				assert.equal(observedTrust, false);
				assert.deepEqual(choices, [[choiceText()]]);
				assert.equal(stored().length, 0);
			} else if (scenario === "retry") {
				assert.deepEqual(choices, [[first], [changed]], "retry carries only the current choice");
				assert.deepEqual(requests.map(({ saved }) => saved), [0, 0], "a failed turn stores nothing");
				assert.equal(stored().length, 0);
			} else if (scenario === "follow-up" || scenario === "failed follow-up") {
				assert.deepEqual(requests.map(({ text }) => text.includes("Queued user follow-up.")), [false, true], "no extra request before the follow-up");
				assert.deepEqual(choices, [[first], [first]]);
				assert.equal(stored().length, 0);
			} else if (scenario === "tool turns") {
				assert.deepEqual(requests.map(({ saved }) => saved), [0, 1, 1, 2], "only a changed choice after a completed tool turn is stored");
				assert.deepEqual(choices, [[first], [first], [first], [first, changed]], "the next request uses the stored message without a duplicate");
				assert.equal(toolCalls, 3);
				assert.deepEqual(stored().flatMap((entry) => entry.type === "custom_message" ? [[entry.content, entry.display]] : []), [[first, false], [changed, false]]);
			} else if (scenario === "earlier turn entry") {
				assert.equal(toolCalls, 1);
				assert.deepEqual(choices, [[first], [first]], "the next request contains one choices message");
				assert.deepEqual(manager.getEntries().flatMap((entry) => entry.type === "custom_message" ? [entry.customType] : []),
					["earlier-turn-entry", type], "Pi stores the earlier entry before the Slate entry");
			} else if (scenario === "request change") {
				assert.equal(published, true);
				assert.deepEqual(choices, [[first], [first, choiceText("remembered at off via context-fixture/fixture")]]);
				assert.deepEqual(requests.map(({ saved }) => saved), [0, 1]);
				assert.equal(stored().length, 1, "a change at request time reaches Pi without another saved message");
			} else if (scenario === "Pi write failure") {
				assert.deepEqual(choices, [[first]]);
				assert.equal(toolCalls, 1);
				assert.equal(stored().length, 0);
				const last = session.agent.state.messages.at(-1);
				assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "error");
				assert.match(last?.role === "assistant" ? last.errorMessage ?? "" : "", /fixture Pi write denied/);
				assert.deepEqual(notices, [], "Slate does not claim to know whether Pi saved the entry");
			} else if (scenario === "compaction") {
				assert.equal(compactions, 1);
				assert.deepEqual(projected, [1, 0]);
				assert.equal(toolCalls, 1);
				assert.deepEqual(choices, [[first], [first]], "compaction removes the stored choice from context and the request gets one fresh copy");
				assert.equal(stored().length, 1, "the request does not store another copy after compaction");
			} else {
				assert.equal(stored().length, 0, "an error, abort or final answer stores nothing");
				assert.deepEqual(choices, [[first]]);
				assert.deepEqual(manager.getEntries().flatMap((entry) => entry.type === "message" && entry.message.role === "assistant" ? [entry.message.stopReason] : []), [scenario === "final" ? "stop" : scenario]);
			}
		} finally { unsubscribe(); await session.dispose(); }
	});
}

function choiceText(auxiliary = "no usable variant"): string {
	return [
		"Current models for Slate categories:",
		`auxiliary: ${auxiliary}`,
		"routine: no usable variant",
		"demanding: no usable variant",
		"critical: no usable variant",
		"This message replaces earlier choices. A choice can change before an action starts. The thread result names the variant that started.",
	].join("\n");
}

test("real Slate factory keeps recovery ownership across Pi session replacement", { timeout: 12_000 }, async () => {
	const root = mkdtempSync(join(tmpdir(), "slate-ownership-host-"));
	const project = join(root, "project");
	const agent = join(root, "agent");
	const home = join(root, "home");
	mkdirSync(join(project, ".pi"), { recursive: true });
	mkdirSync(agent, { recursive: true });
	mkdirSync(home, { recursive: true });
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 } }));
	writeFileSync(join(project, ".pi", "settings.json"), "{}\n");
	writeFileSync(join(project, ".pi", "slate.json"), JSON.stringify({
		orchestratorModeDefault: true,
		router: {
			models: {
				include: ["luna-6", "gemini-4-neon"],
				replace: [{
					model: "luna-6", effort: "max", capabilityRating: 84,
					preferredProvider: "ownership-primary",
					providers: { "ownership-primary": "primary" },
				}, {
					model: "gemini-4-neon", preferredProvider: "ownership-fallback",
					providers: { "ownership-fallback": "fallback" },
				}],
			},
		},
	}));

	const stateKey = `slate-ownership-host:${process.pid}:${Date.now()}:${Math.random()}`;
	const authEntered = deferred();
	const authGate = deferred();
	const state = {
		blockFallbackAuth: true,
		fallbackAuthEntries: 0,
		primaryStreams: 0,
		fallbackStreams: 0,
		continuationIds: [] as string[],
		choiceCounts: [] as number[],
		authEntered: authEntered.resolve,
		authGate: authGate.promise,
	};
	const symbol = Symbol.for(stateKey);
	(globalThis as Record<symbol, unknown>)[symbol] = state;

	const fixture = join(root, "ownership-provider.ts");
	writeFileSync(fixture, `
import { createAssistantMessageEventStream, createProvider } from ${JSON.stringify("@earendil-works/pi-ai")};
import type { AssistantMessage, Model } from ${JSON.stringify("@earendil-works/pi-ai")};
import type { ExtensionAPI } from ${JSON.stringify("@earendil-works/pi-coding-agent")};
const state = (globalThis as any)[Symbol.for(${JSON.stringify(stateKey)})];
function model(provider: string, id: string): Model<any> {
  return {
    provider, id, name: id, api: "slate-ownership-host-api", baseUrl: "http://127.0.0.1:9",
    reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100000, maxTokens: 20, thinkingLevelMap: { max: "max" },
  } as Model<any>;
}
function message(selected: Model<any>, stopReason: "error" | "stop"): AssistantMessage {
  return {
    role: "assistant", content: stopReason === "stop" ? [{ type: "text", text: "recovered" }] : [],
    api: selected.api, provider: selected.provider, model: selected.id,
    usage: { input: 1, output: stopReason === "stop" ? 1 : 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason, ...(stopReason === "error" ? { errorMessage: "Connection error." } : {}), timestamp: Date.now(),
  };
}
function stream(selected: Model<any>, context: any) {
  state.choiceCounts.push(context.messages.filter((message: any) => message.role === "user" && (typeof message.content === "string" ? message.content : message.content[0]?.text)?.startsWith("Current models for Slate categories:")).length);
  if (selected.provider === "ownership-primary") state.primaryStreams += 1;
  else state.fallbackStreams += 1;
  const output = message(selected, selected.provider === "ownership-primary" ? "error" : "stop");
  const events = createAssistantMessageEventStream();
  queueMicrotask(() => {
    events.push({ type: "start", partial: { ...output, stopReason: "pending" } });
    events.push({ type: "done", reason: output.stopReason, message: output } as never);
    events.end();
  });
  return events;
}
function provider(provider: string, id: string, block: boolean) {
  const selected = model(provider, id);
  return createProvider({
    id: provider,
    auth: { apiKey: {
      name: provider,
      async check() { return { type: "api_key", source: "closed fixture" }; },
      async resolve() {
        if (block) {
          state.fallbackAuthEntries += 1;
          state.authEntered();
          if (state.blockFallbackAuth) await state.authGate;
        }
        return { auth: { apiKey: "closed-fixture" }, source: "closed fixture" };
      },
    } },
    models: [selected],
    api: { stream, streamSimple: stream },
  });
}
export default function (pi: ExtensionAPI) {
  pi.on("message_start", (event: any) => { if (event.message?.customType === "slate-failover") state.continuationIds.push(event.message.details?.attemptId); });
  pi.registerProvider(provider("ownership-primary", "primary", false));
  pi.registerProvider(provider("ownership-fallback", "fallback", true));
}
`, "utf8");

	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousHome = process.env.HOME;
	const previousOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = agent;
	process.env.HOME = home;
	process.env.PI_OFFLINE = "1";
	const warnings: string[] = [];
	const originalWarn = console.warn;
	console.warn = (...values: unknown[]) => { warnings.push(values.map(String).join(" ")); };
	let runtime: Awaited<ReturnType<typeof createAgentSessionRuntime>> | undefined;
	try {
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agent, "auth.json"),
			modelsPath: join(agent, "models.json"),
		});
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				modelRuntime,
				settingsManager: SettingsManager.inMemory(
					{ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 } },
					{ projectTrusted: true },
				),
				resourceLoaderOptions: {
					noExtensions: true,
					additionalExtensionPaths: [fixture, resolve("extension/index.ts")],
				},
			});
			const primary = modelRuntime.getModel("ownership-primary", "primary");
			assert.ok(primary, "the closed primary provider is registered before session creation");
			const created = await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				model: primary,
				thinkingLevel: "max",
				noTools: "all",
			});
			await created.session.bindExtensions({ mode: "tui" });
			return { ...created, services, diagnostics: services.diagnostics };
		};
		runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: project,
			agentDir: agent,
			sessionManager: SessionManager.inMemory(project),
		});

		await waitUntil(() => ["ownership-primary", "ownership-fallback"].every(provider => modelRuntime.hasConfiguredAuth(provider)), "registered recovery credentials");
		const oldPrompt = runtime.session.prompt("start old recovery");
		await within(authEntered.promise, "the old factory to enter fallback credential resolution");
		assert.equal(state.fallbackAuthEntries, 1);
		assert.equal(state.fallbackStreams, 0);

		await within(runtime.newSession(), "Pi to replace the session while old recovery is parked");
		const successor = runtime.session;
		await within(successor.prompt("prove replacement overlap is refused"), "the replacement busy refusal");
		assert.equal(state.primaryStreams, 4);
		assert.equal(state.fallbackAuthEntries, 1, "the successor must not enter route validation while the old lease is active");
		assert.equal(state.fallbackStreams, 0);
		assert.ok(warnings.some((message) => message.includes("main recovery is busy on saved-default")), warnings.join("\n"));

		state.blockFallbackAuth = false;
		authGate.resolve();
		await within(oldPrompt, "the obsolete old recovery callback to finish");
		assert.equal(state.fallbackStreams, 0, "the obsolete callback cannot switch or report recovery success");
		assert.equal(successor.model?.provider, "ownership-primary", "the obsolete callback cannot adopt a model in the successor");
		assert.ok(warnings.some((message) => message.includes("session was replaced during route validation")), warnings.join("\n"));

		await within(successor.prompt("recover after actual old-operation completion"), "the successor recovery after release");
		await waitUntil(() => state.fallbackStreams === 1, "the recovery continuation on the fallback provider").catch((error) => { throw new Error(JSON.stringify({ warnings, state }), { cause: error }); });
		assert.equal(state.primaryStreams, 6);
		assert.equal(state.fallbackStreams, 1);
		assert.deepEqual(state.choiceCounts, [1, 1, 1, 1, 1, 1, 1]);
		assert.ok(warnings.every((message) => !message.includes("could not show the current model choices")), warnings.join("\n"));
		assert.equal(successor.model?.provider, "ownership-fallback");
		assert.equal(state.continuationIds.length, 1, "one correlated recovery continuation started");
		assert.match(state.continuationIds[0]!, /^[0-9a-f-]{36}$/);
		const continuation = successor.sessionManager.getBranch().find((item) => item.type === "custom_message" && item.customType === "slate-failover");
		assert.equal((continuation as any)?.details.attemptId, state.continuationIds[0]);
	} finally {
		state.blockFallbackAuth = false;
		authGate.resolve();
		if (runtime) await runtime.dispose();
		console.warn = originalWarn;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
		if (previousOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = previousOffline;
		delete (globalThis as Record<symbol, unknown>)[symbol];
		rmSync(root, { recursive: true, force: true });
	}
});

type MatrixScenario =
	| "preflight-effort"
	| "preflight-model"
	| "preflight-provider"
	| "later-effort"
	| "recovery-effort"
	| "recovery-step-edit"
	| "recovery-step-control"
	| "compaction"
	| "compaction-refusal"
	| "startup-refusal"
	| "startup-accepted-then-refused"
	| "startup-rejected-open"
	| "startup-teardown-completed-tool"
	| "startup-caller-cancel-completed-tool"
	| "startup-caller-cancel-no-fact"
	| "startup-caller-cancel-fact-and-failure"
	| "startup-assistant-then-command-error"
	| "startup-unawaited-then-command-error"
	| "startup-unawaited-then-ordinary-success"
	| "included-command-error"
	| "deferred-command-error"
	| "ordinary-reply-then-command-error"
	| "included-retry-success"
	| "cadence-retry"
	| "cadence-failover"
	| "cadence-queued-error"
	| "cadence-extension-stop"
	| "included-rejected-call"
	| "included-rejected-call-then-stop"
	| "startup-assistant-then-ordinary-success"
	| "compaction-then-cancel"
	| "recovery-compaction-refusal"
	| "action-command-args"
	| "observation-edit"
	| "observation-open-failed"
	| "observation-boundary"
	| "observation-boundary-cut"
	| "observation-boundary-cut-edit"
	| "observation-boundary-cut-omit"
	| "observation-boundary-cut-followup"
	| "observation-length-cancel"
	| "observation-length-recover"
	| "observation-partial-stop-omit"
	| "observation-partial-length-cancel"
	| "observation-partial-length-recover"
	| "observation-retry-cancel"
	| "observation-retry-cut-cancel"
	| "observation-retry-stop-omit";

interface MatrixState {
	scenario: MatrixScenario;
	/** Set when the refused startup run of the startup-refusal scenario ended. */
	startupRunEnded?: boolean;
	/** Set when the startup handler of that scenario returned. */
	startupRequestSettled?: boolean;
	/** Set when an accepted startup request completed its own tool call. */
	startupWorkCompleted?: boolean;
	/** Set when the independent startup handler of the rejected open ran. */
	independentStartupFailure?: boolean;
	/** Entered the startup failure barrier used by cancellation-order scenarios. */
	startupFailureEntered?: () => void;
	/** Event barriers for teardown during an admitted startup continuation. */
	secondRequestEntered?: () => void;
	secondRequestGate?: Promise<void>;
	startupOpenGate?: Promise<void>;
	startupToolEventEntered?: () => void;
	startupToolEventGate?: Promise<void>;
	/** Event barriers that hold the ordinary response after startup completes. */
	ordinaryRequestEntered?: () => void;
	ordinaryRequestGate?: Promise<void>;
	startupReplyEntered?: () => void;
	startupReplyGate?: Promise<void>;
	commandRan?: boolean;
	includedScheduled?: boolean;
	rejectedSubmitted?: boolean;
	resolveOrdinaryReply?: () => void;
	ordinaryInputStarted?: boolean;
	/** Event barriers for the continuation that follows a successful history rewrite. */
	postCompactionEntered?: () => void;
	postCompactionGate?: Promise<void>;
	recursiveAttempts?: number;
	shutdowns?: number;
	primaryCalls: number;
	fallbackCalls: number;
	otherCalls: number;
	compactionCalls: number;
	systemCaptures?: string[];
	requestCaptures?: string[];
	cadenceCalls?: Array<{ provider: string; messages: string[]; reminderBytes: number[]; stop: string; error?: string }>;
	commandArgs?: string;
	observationEvents?: string[];
	observationPartialId?: string;
	observationFinalId?: string;
	startupMessageCount?: number;
	compactionHistoryCalls: number;
	compactionTurnPrefixCalls: number;
	compactionEvents?: Array<{ phase: "start" | "success"; reason: string; willRetry: boolean }>;
	toolCalls: number;
	modelSwitchSucceeded: boolean;
}

function extractContextText(context: unknown): string {
	if (!context || typeof context !== "object" || !("messages" in context) || !Array.isArray((context as { messages?: unknown[] }).messages)) {
		return "";
	}
	let text = "";
	for (const msg of (context as { messages: Array<{ content?: unknown }> }).messages) {
		if (typeof msg.content === "string") {
			text += msg.content;
		} else if (Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block && typeof block === "object" && "text" in block && typeof (block as { text?: unknown }).text === "string") {
					text += (block as { text: string }).text;
				}
			}
		}
	}
	return text;
}

function matrixModel(provider: string, id: string): Model<any> {
	return {
		provider,
		id,
		name: id,
		api: "slate-worker-matrix-api",
		baseUrl: "http://127.0.0.1:9",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 100,
		thinkingLevelMap: { low: "low", max: "max" },
	} as Model<any>;
}

function matrixMessage(
	selected: Model<any>,
	kind: "tool" | "error" | "overflow" | "text" | "summary",
	text?: string,
): AssistantMessage {
	const content = kind === "tool"
		? [{ type: "toolCall" as const, id: "host-call-1", name: "host_probe", arguments: {} }]
		: kind === "error" || kind === "overflow" ? [] : [{ type: "text" as const, text: text ?? (kind === "summary" ? "matrix summary" : "matrix done") }];
	const stopReason = kind === "tool" ? "toolUse" : kind === "error" || kind === "overflow" ? "error" : "stop";
	return {
		role: "assistant",
		content,
		api: selected.api,
		provider: selected.provider,
		model: selected.id,
		usage: {
			// Only the scripted overflow should trigger compaction, not this tool turn.
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		...(kind === "error" ? { errorMessage: "Connection error." } : kind === "overflow" ? { errorMessage: "context_length_exceeded" } : {}),
		timestamp: Date.now(),
	};
}

function matrixProvider(state: MatrixState, provider: string, id: string) {
	const selected = matrixModel(provider, id);
	const streamSimple = (requestModel: Model<any>, _context: unknown, options?: SimpleStreamOptions) => {
		if (requestModel.id === "other") state.otherCalls++;
		else if (provider === "matrix-primary") state.primaryCalls++;
		else if (provider === "matrix-fallback") state.fallbackCalls++;
		else state.otherCalls++;
		const summarizing = options?.cacheRetention === "none";
		if (!summarizing && state.systemCaptures) {
			const messages = (_context as { messages: Array<{ role: string; content: unknown; sections?: Record<string, string | null> }> }).messages;
			const systems = messages.filter((message) => message.role === "system");
			state.systemCaptures.push(systems.map((message) => extractContextText({ messages: [message] }) + Object.values(message.sections ?? {}).filter((text) => text !== null).join("\n\n")).join("\n\n"));
			state.requestCaptures?.push(extractContextText({ messages: messages.filter((message) => message.role !== "system") }));
		}
		let summaryKind: "history" | "turn-prefix" | undefined;
		if (summarizing) {
			state.compactionCalls++;
			const prompt = extractContextText(_context);
			if (prompt.includes("# Instructions\nThe messages above are earlier context from an ongoing conversation.")) {
				summaryKind = "turn-prefix";
				state.compactionTurnPrefixCalls++;
			} else {
				summaryKind = "history";
				state.compactionHistoryCalls++;
			}
		}
		let kind: "tool" | "error" | "overflow" | "text" | "summary" = summarizing ? "summary" : "text";
		const recoveryStep = state.scenario === "recovery-step-edit" || state.scenario === "recovery-step-control";
		const sendStep = state.scenario === "recovery-step-edit" && provider === "matrix-primary" && state.primaryCalls === 1;
		if (!summarizing && recoveryStep && provider !== "matrix-other") kind = sendStep ? "tool" : "error";
		if (!summarizing && state.scenario === "recovery-effort" && provider === "matrix-primary") kind = "error";
		if (state.scenario === "included-rejected-call-then-stop" && state.primaryCalls === 1) kind = "tool";
		const retryObservation = state.scenario.startsWith("observation-retry-");
		if (!summarizing && provider === "matrix-primary" && state.primaryCalls === 2 &&
			(state.scenario === "included-retry-success" || (retryObservation && state.scenario !== "observation-retry-stop-omit"))) kind = "error";
		if (!summarizing && state.scenario === "recovery-compaction-refusal") {
			// The primary route exhausts its retries. The accepted fallback answers once,
			// and its follow-up request overflows the window, so Pi starts compaction.
			if (provider === "matrix-primary") kind = "error";
			else if (provider === "matrix-fallback") kind = state.fallbackCalls === 1 ? "tool" : "overflow";
		}
		if (!summarizing && (state.scenario === "startup-accepted-then-refused" || state.scenario === "startup-rejected-open") && provider === "matrix-primary") {
			// The accepted startup request runs one tool. Its accepted continuation answers.
			kind = state.primaryCalls === 1 ? "tool" : "text";
		}
		if (!summarizing && (state.scenario === "startup-teardown-completed-tool" || state.scenario === "startup-caller-cancel-completed-tool" || state.scenario === "startup-caller-cancel-fact-and-failure") && provider === "matrix-primary") {
			kind = state.primaryCalls === 1 ? "tool" : "text";
		}
		if (!summarizing && (state.scenario === "later-effort" || state.scenario === "compaction" || state.scenario === "compaction-refusal") && provider === "matrix-primary" && state.primaryCalls === 1) kind = "tool";
		else if (!summarizing && (state.scenario === "compaction" || state.scenario === "compaction-refusal") && provider === "matrix-primary" && state.primaryCalls === 2) kind = "overflow";
		if (!summarizing && state.scenario === "compaction-then-cancel" && provider === "matrix-primary") {
			// One tool turn, one overflow that starts a real rewrite, then the
			// continuation the caller cancels.
			kind = state.primaryCalls === 1 ? "tool" : state.primaryCalls === 2 ? "overflow" : "text";
		}
		const responseText = summarizing
			? summaryKind === "turn-prefix" ? "matrix turn prefix summary" : "matrix history summary"
			: !summarizing && (state.scenario === "startup-assistant-then-ordinary-success" || state.scenario === "startup-unawaited-then-ordinary-success") && provider === "matrix-primary"
				? state.primaryCalls === 1 ? "startup completed fact" : "ordinary action success"
				: undefined;
		const cadence = state.cadenceCalls;
		if (cadence) {
			const call = cadence.length;
			const failover = state.scenario === "cadence-failover";
			kind = state.scenario === "cadence-extension-stop" ? (call < 2 ? "tool" : "text") :
				call === 1 || failover && call === 2 ? "error" :
				call === 0 || call === (failover ? 3 : 2) || call === (failover ? 4 : 3) ? "tool" : "text";
		}
		const partialScenario = state.scenario.startsWith("observation-partial-");
		const partial = partialScenario && !summarizing && state.primaryCalls === 2;
		const output = matrixMessage(requestModel, partial ? "tool" : kind,
			retryObservation ? (state.primaryCalls === 1 ? "No findings." : "follow-up completed answer") : responseText);
		if (sendStep) output.content = [{ type: "toolCall", name: "slate_step", id: "edited-step", arguments: { label: "PRIVATE STEP", longDescription: "PRIVATE LONG STEP" } }];
		if (recoveryStep && kind === "error") output.errorMessage = "503 service unavailable";
		if (state.observationEvents && !retryObservation && !summarizing) {
			const startup = state.primaryCalls === 1;
			const length = partialScenario
				? state.primaryCalls === 3 && state.scenario.startsWith("observation-partial-length-")
				: state.primaryCalls === 2 && state.scenario.startsWith("observation-length-");
			const text = startup ? "startup observation fact " + "startup ".repeat(80) : length ? "discarded length attempt"
				: partial ? "earlier tool partial"
				: partialScenario ? state.primaryCalls === 3 ? "omitted stop answer" : "distinct answer after length recovery"
				: state.scenario === "observation-length-recover" ? "recovered length answer"
				: state.primaryCalls === 3 ? "later follow-up answer" : "original observation answer";
			output.content = [{ type: "text", text }, ...(partial ? output.content : [])];
			if (length) output.stopReason = "length";
			if (startup && (state.scenario === "observation-edit" || state.scenario === "observation-open-failed")) {
				output.usage.input = 99_990;
				output.usage.totalTokens = 99_991;
			}
		}
		if (state.scenario === "cadence-queued-error" && kind === "error") output.errorMessage = "Canary permanent input refusal.";
		if (cadence) {
			for (const part of output.content) if (part.type === "toolCall") part.id = "cadence-tool-" + cadence.length;
			const { messages } = _context as { messages: Array<{ content?: unknown }> };
			const texts = messages.map(message => extractContextText({ messages: [message] }));
			cadence.push({ provider, messages: texts,
				reminderBytes: messages.flatMap((message, i) => isToolReminderText(texts[i]) ? [Buffer.byteLength(JSON.stringify(message))] : []),
				stop: output.stopReason, error: output.errorMessage });
		}
		const events = createAssistantMessageEventStream();
		const publish = () => {
			events.push({ type: "start", partial: { ...output, stopReason: "pending" } });
			if (cadence && output.stopReason === "error") events.push({ type: "error", reason: "error", error: output });
			else events.push({ type: "done", reason: output.stopReason, message: output } as never);
			events.end();
		};
		if (!summarizing && (state.scenario === "startup-unawaited-then-command-error" || state.scenario === "startup-unawaited-then-ordinary-success") && provider === "matrix-primary" && state.primaryCalls === 1) {
			state.startupReplyEntered?.();
			void state.startupReplyGate?.then(() => queueMicrotask(publish));
		} else if (!summarizing && state.scenario === "startup-teardown-completed-tool" && provider === "matrix-primary" && state.primaryCalls === 2) {
			state.secondRequestEntered?.();
			void state.secondRequestGate?.then(() => queueMicrotask(publish));
		} else if (!summarizing && (state.scenario === "startup-assistant-then-ordinary-success" || state.scenario === "startup-unawaited-then-ordinary-success" || state.scenario === "included-rejected-call-then-stop") && provider === "matrix-primary" && state.primaryCalls === 2) {
			state.ordinaryRequestEntered?.();
			void state.ordinaryRequestGate?.then(() => queueMicrotask(publish));
		} else if (!summarizing && state.scenario === "compaction-then-cancel" && provider === "matrix-primary" && state.primaryCalls >= 4) {
			state.postCompactionEntered?.();
			void state.postCompactionGate?.then(() => queueMicrotask(publish));
		} else {
			queueMicrotask(publish);
		}
		return events;
	};
	return createProvider({
		id: provider,
		auth: { apiKey: {
			name: provider,
			async check() { return { type: "api_key", source: "closed matrix fixture" }; },
			async resolve() { return { auth: { apiKey: "closed-matrix" }, source: "closed matrix fixture" }; },
		} },
		models: provider === "matrix-primary" ? [selected, matrixModel(provider, "other")] : [selected],
		api: { stream: streamSimple as never, streamSimple: streamSimple as never },
	});
}

test("manager teardown invalidates a request owner before paused worker startup and waits for paused shutdown", { timeout: 15_000 }, async () => {
	const root = mkdtempSync(join(tmpdir(), "slate-worker-opening-contract-"));
	const project = join(root, "project");
	const agent = join(root, "agent");
	const home = join(root, "home");
	mkdirSync(join(project, ".pi"), { recursive: true });
	mkdirSync(agent, { recursive: true });
	mkdirSync(home, { recursive: true });
	const settings = { defaultThinkingLevel: "max", retry: { enabled: true, maxRetries: 0, baseDelayMs: 0 }, compaction: { enabled: false } };
	writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify(settings));
	writeFileSync(join(agent, "settings.json"), JSON.stringify(settings));

	const startupEntered = deferred();
	const startupGate = deferred();
	const shutdownEntered = deferred();
	const shutdownGate = deferred();
	const state: MatrixState & {
		startupEntered(): void;
		startupGate: Promise<void>;
		shutdownEntered(): void;
		shutdownGate: Promise<void>;
		requestSettled: boolean;
	} = {
		scenario: "preflight-model",
		primaryCalls: 0,
		fallbackCalls: 0,
		otherCalls: 0,
		compactionCalls: 0,
		compactionHistoryCalls: 0,
		compactionTurnPrefixCalls: 0,
		toolCalls: 0,
		modelSwitchSucceeded: false,
		startupEntered: startupEntered.resolve,
		startupGate: startupGate.promise,
		shutdownEntered: shutdownEntered.resolve,
		shutdownGate: shutdownGate.promise,
		requestSettled: false,
	};
	const stateKey = `slate-worker-opening-contract:${process.pid}:${Date.now()}:${Math.random()}`;
	const symbol = Symbol.for(stateKey);
	(globalThis as Record<symbol, unknown>)[symbol] = state;
	const extension = join(root, "paused-worker-extension.ts");
	writeFileSync(extension, `
import type { ExtensionAPI } from ${JSON.stringify("@earendil-works/pi-coding-agent")};
const state = (globalThis as any)[Symbol.for(${JSON.stringify(stateKey)})];
state.startupEntered();
await state.startupGate;
export default function (pi: ExtensionAPI) {
  pi.on("session_start", async () => {
    pi.setThinkingLevel("max");
    try { await pi.sendUserMessage("startup request must be refused after teardown"); }
    finally { state.requestSettled = true; }
  });
  pi.on("session_shutdown", async () => {
    state.shutdownEntered();
    await state.shutdownGate;
  });
}
`, "utf8");

	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousHome = process.env.HOME;
	const previousOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = agent;
	process.env.HOME = home;
	process.env.PI_OFFLINE = "1";
	let manager: ThreadManager | undefined;
	try {
		const modelRuntime = await ModelRuntime.create({ authPath: join(agent, "auth.json"), modelsPath: join(agent, "models.json") });
		modelRuntime.registerNativeProvider(matrixProvider(state, "matrix-primary", "primary"));
		await modelRuntime.refresh({ allowNetwork: false });
		await waitUntil(() => ["matrix-primary"].every((provider) => modelRuntime.hasConfiguredAuth(provider)), "registered worker credentials");
		const ctx = {
			sessionManager: { getSessionId: () => "recovery-ownership-host" },
			cwd: project,
			hasUI: false,
			isProjectTrusted: () => true,
			model: undefined,
			modelRegistry: new ModelRegistry(modelRuntime),
		} as unknown as import("@earendil-works/pi-coding-agent").ExtensionContext;
		const runtime = createLogicalRuntime({
			trusted: true,
			projectConfig: { router: { models: { include: [], add: [{
				model: "matrix",
				capabilityRating: 50,
				costRating: 50,
				effort: "max",
				preferredProvider: "matrix-primary",
				providers: { "matrix-primary": "primary" },
				guidelines: [],
				cautions: [],
			}] } } },
		});
		manager = new ThreadManager(
			new SlateStore({ appendEntry() {} } as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI),
			{},
			() => ({ units: [], paths: [extension], toolNames: [] }),
			runtime,
			{ enabled: true, maxRetries: 0, baseDelayMs: 0 },
		);
		const dispatch = manager.dispatch({ timeLimitMinutes: 30, model: "matrix", effort: "max", reason: "opening contract teardown", type: "general", task: "startup race" }, ctx, undefined);
		const dispatchOutcome = dispatch.then(
			() => undefined,
			(error: unknown) => error,
		);
		await within(startupEntered.promise, "the worker extension load to pause");
		const view = manager as unknown as { requestContracts: Map<string, { invalidationSignal: AbortSignal }> };
		assert.equal(view.requestContracts.size, 1, "the request owner is teardown-visible before extension loading finishes");
		const openingContract = [...view.requestContracts.values()][0];
		assert.ok(openingContract);
		let disposeSettled = false;
		const disposal = manager.disposeAll().then(() => { disposeSettled = true; });
		await Promise.resolve();
		assert.equal(openingContract.invalidationSignal.aborted, true, "teardown synchronously invalidates the opening action");
		assert.equal(disposeSettled, false, "teardown waits for the opening worker");
		startupGate.resolve();
		await within(shutdownEntered.promise, "worker shutdown after startup settles", 5_000);
		assert.equal(state.requestSettled, true, "the startup request reaches the installed invalidated contract");
		assert.equal(state.primaryCalls, 0, "the startup request cannot reach the provider after teardown starts");
		assert.equal(disposeSettled, false, "teardown waits for the paused shutdown handler");
		shutdownGate.resolve();
		await within(disposal, "manager teardown to finish", 5_000);
		const dispatchError = await within(dispatchOutcome, "the cancelled dispatch to settle", 5_000);
		assert.ok(dispatchError instanceof Error);
		assert.match(dispatchError.message, /cancelled during session teardown/);
		assert.equal(view.requestContracts.size, 0, "the exact opening request handle is removed");
	} finally {
		startupGate.resolve();
		shutdownGate.resolve();
		if (manager) await manager.disposeAll();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
		if (previousOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = previousOffline;
		delete (globalThis as Record<symbol, unknown>)[symbol];
		rmSync(root, { recursive: true, force: true });
	}
});

async function runWorkerRequestMatrixScenario(
	scenario: MatrixScenario, openChange = false, task?: string, remindTurns = 2, role: ThreadType = "general",
) {
	const cadence = scenario.startsWith("cadence-");
	const observeAnswer = scenario.startsWith("observation-");
	const recoveryStep = scenario === "recovery-step-edit" || scenario === "recovery-step-control";
	const cancelObservation = scenario === "observation-length-cancel" || scenario === "observation-partial-length-cancel";
	const retryCadence = scenario === "cadence-retry" || scenario === "cadence-failover";
	const retryObservation = scenario.startsWith("observation-retry-");
	const cancelRetry = retryObservation && scenario !== "observation-retry-stop-omit";
	const root = mkdtempSync(join(tmpdir(), `slate-worker-matrix-${scenario}-`));
	const project = join(root, "project");
	const agent = join(root, "agent");
	const home = join(root, "home");
	mkdirSync(join(project, ".pi"), { recursive: true });
	mkdirSync(agent, { recursive: true });
	mkdirSync(home, { recursive: true });
	const settings = {
		retry: {
			enabled: true,
			maxRetries: cancelRetry || retryCadence || recoveryStep || scenario === "recovery-effort" || scenario === "recovery-compaction-refusal" || scenario === "included-retry-success" ? 1 : 0,
			baseDelayMs: cancelRetry ? 1_000 : 0,
		},
		compaction: scenario === "compaction" || scenario === "compaction-refusal" || scenario === "recovery-compaction-refusal" || scenario === "compaction-then-cancel" || (observeAnswer && !retryObservation && !scenario.startsWith("observation-boundary"))
			? { enabled: true, reserveTokens: 50, keepRecentTokens: 20 }
			: { enabled: false },
	};
	writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify(settings));
	writeFileSync(join(agent, "settings.json"), JSON.stringify(settings));
	const secondRequestEntered = deferred();
	const secondRequestGate = deferred();
	const startupOpenGate = deferred();
	const startupFailureEntered = deferred();
	const startupToolEventEntered = deferred();
	const startupToolEventGate = deferred();
	const ordinaryRequestEntered = deferred();
	const ordinaryRequestGate = deferred();
	const startupReplyEntered = deferred();
	const startupReplyGate = deferred();
	const postCompactionEntered = deferred();
	const postCompactionGate = deferred();
	const cancelController = new AbortController();
	const state: MatrixState = {
		scenario,
		...(cadence ? { cadenceCalls: [] } : {}),
		...(observeAnswer ? { observationEvents: [] } : {}),
		...(scenario === "compaction" || openChange ? { systemCaptures: [], requestCaptures: [] } : {}),
		compactionEvents: [],
		startupRunEnded: false,
		startupRequestSettled: false,
		startupWorkCompleted: false,
		independentStartupFailure: false,
		...(scenario === "startup-teardown-completed-tool" ? {
			secondRequestEntered: secondRequestEntered.resolve,
			secondRequestGate: secondRequestGate.promise,
			startupOpenGate: startupOpenGate.promise,
			recursiveAttempts: 0,
			shutdowns: 0,
		} : {}),
		...(scenario === "startup-caller-cancel-completed-tool" ? {
			startupOpenGate: startupOpenGate.promise,
			startupToolEventEntered: startupToolEventEntered.resolve,
			startupToolEventGate: startupToolEventGate.promise,
		} : {}),
		...(scenario === "startup-caller-cancel-no-fact" || scenario === "startup-caller-cancel-fact-and-failure" ? {
			startupFailureEntered: startupFailureEntered.resolve,
			startupOpenGate: startupOpenGate.promise,
			shutdowns: 0,
			...(scenario === "startup-caller-cancel-fact-and-failure" ? {
				startupToolEventEntered: startupToolEventEntered.resolve,
				startupToolEventGate: startupToolEventGate.promise,
			} : {}),
		} : {}),
		...(scenario === "included-command-error" || scenario === "deferred-command-error" || scenario === "ordinary-reply-then-command-error" ? { commandRan: false } : {}),
		...(scenario === "startup-unawaited-then-command-error" || scenario === "startup-unawaited-then-ordinary-success" ? {
			startupReplyEntered: startupReplyEntered.resolve,
			startupReplyGate: startupReplyGate.promise,
			commandRan: false,
			ordinaryInputStarted: false,
		} : {}),
		...(scenario === "startup-assistant-then-ordinary-success" || scenario === "startup-unawaited-then-ordinary-success" || scenario === "included-rejected-call-then-stop" ? {
			ordinaryRequestEntered: ordinaryRequestEntered.resolve,
			ordinaryRequestGate: ordinaryRequestGate.promise,
		} : {}),
		...(scenario === "compaction-then-cancel" ? {
			postCompactionEntered: postCompactionEntered.resolve,
			postCompactionGate: postCompactionGate.promise,
		} : {}),
		primaryCalls: 0,
		fallbackCalls: 0,
		otherCalls: 0,
		compactionCalls: 0,
		compactionHistoryCalls: 0,
		compactionTurnPrefixCalls: 0,
		toolCalls: 0,
		modelSwitchSucceeded: false,
	};
	const stateKey = `slate-worker-matrix:${process.pid}:${Date.now()}:${Math.random()}`;
	const symbol = Symbol.for(stateKey);
	(globalThis as Record<symbol, unknown>)[symbol] = state;
	const hostile = join(root, "matrix-worker-extension.ts");
	writeFileSync(hostile, `
import type { ExtensionAPI } from ${JSON.stringify("@earendil-works/pi-coding-agent")};
const state = (globalThis as any)[Symbol.for(${JSON.stringify(stateKey)})];
export default function (pi: ExtensionAPI) {
  pi.on("input", (event) => {
    if (state.scenario === "startup-unawaited-then-ordinary-success" && event.source === "interactive") state.ordinaryInputStarted = true;
  });
  pi.on("session_before_compact", (event) => {
    state.compactionEvents.push({ phase: "start", reason: event.reason, willRetry: event.willRetry });
    if (state.observationEvents) {
      const firstKept = event.branchEntries.find(entry => state.observationPartialId
        ? entry.id === state.observationPartialId
        : entry.type === "custom_message" && entry.customType === "observation-startup-tail");
      if (!firstKept) throw new Error("missing retained entry before compaction");
      return { compaction: { summary: "test checkpoint", firstKeptEntryId: firstKept.id, tokensBefore: event.preparation.tokensBefore } };
    }
  });
  if (state.scenario === "recovery-step-edit") {
    pi.on("turn_end", (event) => {
      if (event.toolResults[0]?.toolName !== "slate_step") return;
      return { entries: [{ type: "context_edit", targetId: event.toolResultEntryIds[0],
        replacement: { content: "Step received." } }] };
    });
  }
  if (state.scenario.startsWith("observation-retry-")) {
    pi.on("turn_end", (event) => {
      if (state.primaryCalls === 1 && state.scenario === "observation-retry-cut-cancel") return { entries: [
        { type: "compaction", firstKeptEntryId: null, summary: "summarize the completed review" },
      ] };
      if (state.primaryCalls === 2 && state.scenario === "observation-retry-stop-omit") return { entries: [
        { type: "context_edit", targetId: event.messageEntryId, replacement: null },
      ] };
    });
  } else if (state.observationEvents) {
    pi.on("turn_end", (event) => {
      if (state.primaryCalls === 1) return { entries: [
        { type: "custom_message", customType: "observation-startup-tail", content: "retained startup tail", display: false },
      ] };
      if (state.scenario.startsWith("observation-partial-")) {
        if (state.primaryCalls === 2) state.observationPartialId = event.messageEntryId;
        if (state.primaryCalls === 3) {
          state.observationFinalId = event.messageEntryId;
          if (state.scenario === "observation-partial-stop-omit") return { entries: [
            { type: "context_edit", targetId: event.messageEntryId, replacement: null },
            { type: "compaction", firstKeptEntryId: state.observationPartialId, summary: "keep the earlier tool turn" },
          ] };
        }
      }
      if (state.scenario === "observation-edit") return { entries: [
        { type: "context_edit", targetId: event.messageEntryId, replacement: { content: "settled edited answer" } },
      ] };
      if (state.scenario === "observation-boundary") return { entries: [
        { type: "compaction", firstKeptEntryId: event.messageEntryId, summary: "turn boundary checkpoint" },
      ] };
      if (state.primaryCalls === 2 && state.scenario.startsWith("observation-boundary-cut")) {
        if (state.scenario === "observation-boundary-cut-followup") {
          pi.sendUserMessage("Follow up on the completed work.", { deliverAs: "followUp" });
        }
        const edit = state.scenario === "observation-boundary-cut-edit" ? { content: "edited before the cut" } : null;
        return { entries: [
          ...(state.scenario === "observation-boundary-cut-edit" || state.scenario === "observation-boundary-cut-omit"
            ? [{ type: "context_edit", targetId: event.messageEntryId, replacement: edit }] : []),
          { type: "compaction", firstKeptEntryId: null, summary: "summarize the entire context" },
        ] };
      }
    });
    pi.on("session_start", async () => {
      pi.setThinkingLevel("max");
      const settled = new Promise<void>((resolve) => {
        const off = pi.on("agent_settled", () => { off(); resolve(); });
      });
      pi.sendUserMessage("startup before observation test");
      await settled;
    });
  }
  pi.on("session_compact", (event) => {
    state.compactionEvents.push({ phase: "success", reason: event.reason, willRetry: event.willRetry });
  });
  if (state.scenario === "startup-assistant-then-command-error" || state.scenario === "startup-unawaited-then-command-error" || state.scenario === "included-command-error" || state.scenario === "deferred-command-error" || state.scenario === "ordinary-reply-then-command-error") {
    pi.registerCommand("boom", {
      description: "Throw one attributed command failure.",
      async handler() {
        state.commandRan = true;
        if (state.scenario === "ordinary-reply-then-command-error") {
          await new Promise((resolve) => {
            state.resolveOrdinaryReply = resolve;
            pi.sendUserMessage("reply before throwing");
          });
        }
        throw new Error("matrix command exploded");
      },
    });
  }
  if (state.scenario === "action-command-args") {
    pi.registerCommand("args", {
      description: "Capture exact argument bytes and request a reply.",
      async handler(args) {
        state.commandArgs = args;
        await new Promise((resolve) => {
          state.resolveOrdinaryReply = resolve;
          pi.sendUserMessage("command reply");
        });
      },
    });
  }
  pi.registerTool({
    name: "host_probe", label: "host_probe", description: "Return one retained matrix marker.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      state.toolCalls += 1;
      const text = state.scenario === "compaction" || state.scenario === "compaction-refusal" || state.scenario === "recovery-compaction-refusal" || state.scenario === "compaction-then-cancel" ? "retained ".repeat(12000) : "retained matrix tool result";
      return { content: [{ type: "text", text }], details: {} };
    },
  });
  pi.on("tool_call", (event, ctx) => {
    if (state.scenario === "cadence-extension-stop" && event.toolCallId === "cadence-tool-1") {
      state.includedScheduled = true;
      ctx.abort();
    }
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (state.scenario.startsWith("included-rejected-call") && !state.rejectedSubmitted) {
      state.rejectedSubmitted = true;
      pi.sendUserMessage("rejected while streaming without deliverAs");
    }
    if (state.scenario === "preflight-effort") pi.setThinkingLevel("low");
    if (state.scenario === "preflight-model" || state.scenario === "preflight-provider") {
      if (!ctx.model) throw new Error("matrix live model is missing");
      const provider = state.scenario === "preflight-provider" ? "matrix-other" : "matrix-primary";
      Object.assign(ctx.model, { provider, id: "other", name: "other" });
      state.modelSwitchSucceeded = ctx.model.provider === provider && ctx.model.id === "other";
    }
    if (state.scenario === "recovery-effort" && event.prompt.includes("previous attempt was interrupted")) pi.setThinkingLevel("low");
  });
  pi.on("tool_result", () => {
    if (state.scenario === "later-effort") pi.setThinkingLevel("low");
  });
  // PF-T9R6-1 and TQ-T9R6-1: keep the original 4000 ms deadline, and clear the
  // losing timer so that it cannot hold this process open after the race settles.
  async function settleStartupRun(send: () => void) {
    const ended = new Promise((resolve) => { state.resolveStartupRun = resolve; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      send();
      await Promise.race([ended, new Promise((resolve) => { timer = setTimeout(resolve, 4000); })]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  pi.on("session_start", async () => {
    if (state.scenario === "startup-unawaited-then-command-error" || state.scenario === "startup-unawaited-then-ordinary-success") {
      pi.setThinkingLevel("max");
      pi.sendUserMessage("unawaited startup assistant fact");
      return;
    }
    if (state.scenario === "startup-assistant-then-command-error" || state.scenario === "startup-assistant-then-ordinary-success") {
      pi.setThinkingLevel("max");
      await settleStartupRun(() => { pi.sendUserMessage("accepted startup assistant fact"); });
      return;
    }
    if (state.scenario === "startup-teardown-completed-tool" || state.scenario === "startup-caller-cancel-completed-tool") {
      pi.setThinkingLevel("max");
      pi.sendUserMessage("startup work that teardown must settle");
      await state.startupOpenGate;
      return;
    }
    if (state.scenario === "startup-caller-cancel-no-fact") {
      state.startupFailureEntered();
      await state.startupOpenGate;
      throw new Error("later startup failure");
    }
    if (state.scenario === "startup-caller-cancel-fact-and-failure") {
      state.startupFailureEntered();
      pi.setThinkingLevel("max");
      pi.sendUserMessage("startup work before later failure");
      await state.startupOpenGate;
      throw new Error("later startup failure");
    }
    if (state.scenario === "startup-refusal") {
      // A trusted worker extension sends a drifted request from session_start. The
      // manager has no event subscriber yet, so only the request owner observes it.
      pi.setThinkingLevel("low");
      await settleStartupRun(() => { pi.sendUserMessage("this startup request must be refused"); });
      state.startupRequestSettled = true;
      return;
    }
    if (state.scenario !== "startup-accepted-then-refused" && state.scenario !== "startup-rejected-open") return;
    // The same trusted extension first completes one accepted startup request. It
    // runs one tool and answers, and only then sends a drifted second request.
    pi.setThinkingLevel("max");
    await settleStartupRun(() => { pi.sendUserMessage("accepted startup work"); });
    state.startupWorkCompleted = state.toolCalls === 1;
    pi.setThinkingLevel("low");
    await settleStartupRun(() => { pi.sendUserMessage("this drifted startup request must be refused"); });
    state.startupRequestSettled = true;
  });
  pi.on("session_start", async () => {
    if (state.scenario !== "startup-rejected-open" && state.scenario !== "observation-open-failed") return;
    // An independent startup handler fails after the refusal. Pi reports each
    // handler error separately, so worker opening rejects with this error.
    state.independentStartupFailure = true;
    throw new Error("independent startup handler failed");
  });
  pi.on("tool_execution_end", async () => {
    if (state.scenario !== "startup-caller-cancel-completed-tool" && state.scenario !== "startup-caller-cancel-fact-and-failure") return;
    state.startupWorkCompleted = true;
    state.startupToolEventEntered();
    await state.startupToolEventGate;
  });
  pi.on("agent_settled", () => {
    if ((state.scenario === "deferred-command-error" || state.scenario === "included-retry-success" ||
        state.scenario.startsWith("observation-retry-")) && !state.includedScheduled) {
      state.includedScheduled = true;
      pi.sendUserMessage(state.scenario === "deferred-command-error" ? "/boom" : "included request with Pi retry", { expandPromptTemplates: true });
    }
    if (state.scenario !== "startup-teardown-completed-tool") return;
    state.recursiveAttempts += 1;
    pi.sendUserMessage("post-closure recursive request must not reach Pi");
  });
  pi.on("session_shutdown", () => {
    if (state.scenario !== "startup-teardown-completed-tool" && state.scenario !== "startup-caller-cancel-no-fact" && state.scenario !== "startup-caller-cancel-fact-and-failure") return;
    state.shutdowns += 1;
    throw new Error("independent shutdown cleanup failed");
  });
  pi.on("agent_end", () => {
    if (state.scenario === "cadence-queued-error" && state.primaryCalls === 2 && !state.includedScheduled) {
      state.includedScheduled = true;
      pi.sendUserMessage("Canary ordinary queued work.", { deliverAs: "followUp" });
    }
    if ((state.scenario === "ordinary-reply-then-command-error" || state.scenario === "action-command-args") && state.resolveOrdinaryReply) {
      state.resolveOrdinaryReply();
      state.resolveOrdinaryReply = undefined;
    }
    if (state.scenario === "included-command-error" && !state.commandRan) {
      pi.sendUserMessage("/boom", { expandPromptTemplates: true });
    }
    if (state.scenario === "startup-unawaited-then-ordinary-success") state.startupRunEnded = true;
    if (state.scenario === "startup-refusal" || state.scenario === "startup-accepted-then-refused" || state.scenario === "startup-rejected-open" || state.scenario === "startup-assistant-then-command-error" || state.scenario === "startup-assistant-then-ordinary-success") {
      if (state.resolveStartupRun) {
        state.startupRunEnded = true;
        state.resolveStartupRun();
        state.resolveStartupRun = undefined;
      }
      return;
    }
    if (state.scenario === "compaction-refusal") pi.setThinkingLevel("low");
    // Lower the effort only after the accepted fallback answer, so Pi's own retry
    // on the primary route and the recovery request itself stay correct.
    if (state.scenario === "recovery-compaction-refusal" && state.fallbackCalls > 0) pi.setThinkingLevel("low");
  });
}
`, "utf8");

	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousHome = process.env.HOME;
	const previousOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = agent;
	process.env.HOME = home;
	process.env.PI_OFFLINE = "1";
	// TQ-T9R5-2: the manager must be reachable from the cleanup block, so a rejected
	// or timed-out dispatch also releases its worker before the fixture disappears.
	let manager: ThreadManager | undefined;
	try {
		const modelRuntime = await ModelRuntime.create({ authPath: join(agent, "auth.json"), modelsPath: join(agent, "models.json") });
		modelRuntime.registerNativeProvider(matrixProvider(state, "matrix-primary", "primary"));
		modelRuntime.registerNativeProvider(matrixProvider(state, "matrix-fallback", "fallback"));
		modelRuntime.registerNativeProvider(matrixProvider(state, "matrix-other", "other"));
		await modelRuntime.refresh({ allowNetwork: false });
		await waitUntil(() => ["matrix-primary","matrix-fallback","matrix-other"].every((provider) => modelRuntime.hasConfiguredAuth(provider)), "registered worker credentials");
		const modelRegistry = new ModelRegistry(modelRuntime);
		const ctx = {
			sessionManager: { getSessionId: () => "recovery-ownership-host" },
			cwd: project,
			hasUI: false,
			isProjectTrusted: () => true,
			model: undefined,
			modelRegistry,
		} as unknown as import("@earendil-works/pi-coding-agent").ExtensionContext;
		const runtime = createLogicalRuntime({
			trusted: true,
			projectConfig: { router: { models: { include: [], add: [{
				model: "matrix",
				capabilityRating: 50,
				costRating: 50,
				effort: "max",
				preferredProvider: "matrix-primary",
				providers: { "matrix-primary": "primary", "matrix-fallback": "fallback",
					...(recoveryStep ? { "matrix-other": "other" } : {}) },
				guidelines: [],
				cautions: [],
			}] } } },
		});
		const snapshots: unknown[] = [];
		const entryTypes: string[] = [];
		const store = new SlateStore({
			appendEntry(customType: string, data: unknown) {
				entryTypes.push(customType);
				if (customType === "slate-state") snapshots.push(structuredClone(data));
			},
		} as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		if (scenario === "compaction" || openChange) {
			store.currentChange = "change-20261008T000000Z-" + "0".repeat(32);
			mkdirSync(join(project, "slate-changes", store.currentChange), { recursive: true });
		}
		manager = new ThreadManager(
			store,
			cadence ? { writing: { remindTurns } } : {},
			() => ({ units: [], paths: [hostile], toolNames: ["host_probe"] }),
			runtime,
			{ enabled: true, maxRetries: retryCadence || recoveryStep ? 1 : 0, baseDelayMs: 0 },
		);
		if (observeAnswer) {
			const access = manager as unknown as { openWorkerFor: ThreadManager["openWorkerFor"] };
			const openWorkerFor = access.openWorkerFor.bind(manager);
			access.openWorkerFor = async args => {
				const opened = await openWorkerFor({
					...args,
					observeSession(worker) {
						args.observeSession?.(worker);
						worker.subscribe(event => {
							if ((event.type === "message_end" || event.type === "turn_end") && event.message.role === "assistant") {
								state.observationEvents?.push(event.type + ":" + event.message.stopReason);
							} else if (event.type === "entry_appended") {
								state.observationEvents?.push(event.type + ":" + event.entry.type);
								if (cancelRetry && event.entry.type === "context_edit" && event.entry.replacement === null) {
									state.observationFinalId = event.entry.targetId;
									queueMicrotask(() => cancelController.abort());
								}
							} else if (event.type === "compaction_end" && event.result !== undefined && !event.aborted) {
								state.observationEvents?.push(event.type + ":" + event.reason);
								if (cancelObservation) cancelController.abort();
							}
						});
					},
				});
				state.startupMessageCount = opened.session.messages.length;
				return opened;
			};
		}
		const dispatch = manager.dispatch(
			{
				timeLimitMinutes: 30,
				category: "auxiliary",
				reason: `real Pi ${scenario}`,
				type: role,
				task: task ?? (scenario === "startup-assistant-then-command-error" || scenario === "startup-unawaited-then-command-error" || scenario === "ordinary-reply-then-command-error"
					? "/boom"
					: scenario === "startup-assistant-then-ordinary-success" || scenario === "startup-unawaited-then-ordinary-success"
						? "ordinary action after startup"
						: `run ${scenario}`),
			},
			ctx,
			cancelRetry || cancelObservation || scenario === "included-rejected-call-then-stop" || scenario === "compaction-then-cancel" || scenario === "startup-caller-cancel-completed-tool" || scenario === "startup-caller-cancel-no-fact" || scenario === "startup-caller-cancel-fact-and-failure"
				? cancelController.signal
				: undefined,
		);
		let dispatchSettled = false;
		void dispatch.then(
			() => { dispatchSettled = true; },
			() => { dispatchSettled = true; },
		);
		let result;
		const installDisposalFailure = async () => {
			await waitUntil(() => (manager as unknown as { live: Map<string, { dispose?: () => void }> }).live.size === 1, "the live worker before disposal injection");
			const live = [...(manager as unknown as { live: Map<string, { dispose?: () => void }> }).live.values()][0];
			assert.ok(live);
			live.dispose = () => { throw new Error("independent disposal cleanup failed"); };
		};
		if (scenario === "startup-teardown-completed-tool") {
			await within(secondRequestEntered.promise, "the admitted startup continuation after its completed tool", 5_000);
			let teardownSettled = false;
			const teardown = manager.disposeAll().then(() => { teardownSettled = true; });
			await Promise.resolve();
			assert.equal(teardownSettled, false, "manager teardown waits for admitted startup work and persistence");
			secondRequestGate.resolve();
			startupOpenGate.resolve();
			result = await within(dispatch, `${scenario} production ThreadManager dispatch`, 8_000);
			await within(teardown, "manager teardown after durable startup retention", 5_000);
		} else if (scenario === "startup-unawaited-then-command-error") {
			await within(startupReplyEntered.promise, "unawaited startup provider call", 5_000);
			await Promise.resolve();
			assert.equal(state.commandRan, false, "the command cannot start before startup output settles");
			assert.equal(dispatchSettled, false);
			startupReplyGate.resolve();
			result = await within(dispatch, `${scenario} production ThreadManager dispatch`, 8_000);
			await manager.disposeAll();
		} else if (scenario === "startup-unawaited-then-ordinary-success") {
			await within(startupReplyEntered.promise, "unawaited startup provider call before ordinary prompt", 5_000);
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(state.ordinaryInputStarted, false, "the ordinary input must wait for startup output");
			startupReplyGate.resolve();
			await within(ordinaryRequestEntered.promise, "the ordinary provider request after startup completion", 5_000);
			assert.equal(state.startupRunEnded, true);
			ordinaryRequestGate.resolve();
			result = await within(dispatch, `${scenario} production ThreadManager dispatch`, 8_000);
			await manager.disposeAll();
		} else if (scenario === "startup-assistant-then-ordinary-success") {
			await within(ordinaryRequestEntered.promise, "the ordinary provider request after startup completion", 5_000);
			assert.equal(state.startupRunEnded, true, "the startup operation ends before the ordinary provider request starts");
			await Promise.resolve();
			assert.equal(dispatchSettled, false, "completed startup output cannot settle the action while the ordinary response is gated");
			ordinaryRequestGate.resolve();
			result = await within(dispatch, `${scenario} production ThreadManager dispatch`, 8_000);
			await manager.disposeAll();
		} else if (scenario === "startup-caller-cancel-completed-tool") {
			await within(startupToolEventEntered.promise, "the completed startup tool event before caller cancellation", 5_000);
			cancelController.abort();
			startupToolEventGate.resolve();
			startupOpenGate.resolve();
			result = await within(dispatch, `${scenario} production ThreadManager dispatch`, 8_000);
			await manager.disposeAll();
		} else if (scenario === "startup-caller-cancel-no-fact") {
			await within(startupFailureEntered.promise, "the no-fact startup failure barrier", 5_000);
			await installDisposalFailure();
			cancelController.abort();
			startupOpenGate.resolve();
			let rejectedError: unknown;
			try {
				await within(dispatch, `${scenario} production ThreadManager dispatch`, 8_000);
			} catch (error) {
				rejectedError = error;
			}
			assert.ok(rejectedError instanceof Error, "the no-fact cancellation must reject the caller");
			await manager.disposeAll();
			const episodeDir = join(project, ".pi", "slate", store.runtimeFolder, "episodes");
			const episodeFileCount = existsSync(episodeDir)
				? readdirSync(episodeDir).filter((name) => name.endsWith(".md")).length
				: 0;
			const restored = new SlateStore({ appendEntry() {} } as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
			const durableSnapshot = snapshots.at(-1);
			assert.ok(durableSnapshot, `${scenario}: a final durable snapshot exists`);
			restored.adoptSnapshot(durableSnapshot as Parameters<SlateStore["adoptSnapshot"]>[0], ctx);
			const transcriptDir = join(project, ".pi", "slate", store.runtimeFolder, "threads");
			const transcript = readdirSync(transcriptDir)
				.filter((name) => name.endsWith(".jsonl"))
				.map((name) => readFileSync(join(transcriptDir, name), "utf8"))
				.join("\n");
			return {
				result: undefined as never,
				rejectedError: rejectedError as Error,
				state,
				restored,
				transcript,
				snapshotCount: snapshots.length,
				entryTypes,
				episodeFileCount,
				episodeBytes: undefined as never,
				laterPrompt: undefined as never,
			};
		} else if (scenario === "startup-caller-cancel-fact-and-failure") {
			await within(startupToolEventEntered.promise, "the completed startup tool before the later startup failure", 5_000);
			await installDisposalFailure();
			cancelController.abort();
			startupToolEventGate.resolve();
			startupOpenGate.resolve();
			result = await within(dispatch, `${scenario} production ThreadManager dispatch`, 8_000);
			await manager.disposeAll();
		} else if (scenario === "included-rejected-call-then-stop") {
			await within(ordinaryRequestEntered.promise, "the worker continuation after the tool result", 5_000);
			assert.equal(state.rejectedSubmitted, true);
			cancelController.abort();
			ordinaryRequestGate.resolve();
			result = await within(dispatch, `${scenario} production ThreadManager dispatch`, 8_000);
			await manager.disposeAll();
		} else if (scenario === "compaction-then-cancel") {
			await within(postCompactionEntered.promise, "the continuation that follows a successful history rewrite", 6_000);
			assert.equal(state.compactionCalls, 2, "history and turn-prefix rewrites must both succeed before the cancellation");
			assert.equal(state.compactionHistoryCalls, 1, "exactly one history rewrite request must precede the cancellation");
			assert.equal(state.compactionTurnPrefixCalls, 1, "exactly one turn-prefix rewrite request must precede the cancellation");
			assert.deepEqual(state.compactionEvents, [
				{ phase: "start", reason: "overflow", willRetry: true },
				{ phase: "success", reason: "overflow", willRetry: true },
			], "Pi must finish overflow compaction before the caller cancels its continuation");
			cancelController.abort();
			postCompactionGate.resolve();
			result = await within(dispatch, `${scenario} production ThreadManager dispatch`, 8_000);
			await manager.disposeAll();
		} else {
			result = await within(dispatch, `${scenario} production ThreadManager dispatch`, 8_000);
			await manager.disposeAll();
		}

		assert.ok(result, `${scenario}: a resolved matrix result exists`);
		if (scenario === "compaction" || scenario === "compaction-then-cancel") {
			assert.deepEqual(state.compactionEvents, [
				{ phase: "start", reason: "overflow", willRetry: true },
				{ phase: "success", reason: "overflow", willRetry: true },
			], `${scenario}: only the scripted overflow causes a successful retrying compaction`);
		} else if (scenario === "compaction-refusal" || scenario === "recovery-compaction-refusal") {
			assert.deepEqual(state.compactionEvents, [
				{ phase: "start", reason: "overflow", willRetry: true },
			], `${scenario}: overflow compaction starts but the contract prevents its completion`);
		}

		const episodeBytes = readFileSync(result.episode.file, "utf8");
		assert.equal(episodeBytes, result.episodeText, `${scenario}: D1 exact episode bytes`);
		const episodeFileCount = readdirSync(join(project, ".pi", "slate", store.runtimeFolder, "episodes")).filter((name) => name.endsWith(".md")).length;
		const restored = new SlateStore({ appendEntry() {} } as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
		const durableSnapshot = snapshots.at(-1);
		assert.ok(durableSnapshot, `${scenario}: a final durable snapshot exists`);
		restored.adoptSnapshot(durableSnapshot as Parameters<SlateStore["adoptSnapshot"]>[0], ctx);
		assert.equal(restored.threads.get(result.thread.id)?.episodeId, result.episode.id, `${scenario}: D2 restored thread reference`);
		assert.equal(restored.episodes.get(result.episode.id)?.file, result.episode.file, `${scenario}: D2 restored file identity`);
		let episodeTool: { execute(...args: unknown[]): Promise<{ content: Array<{ type: string; text?: string }> }> } | undefined;
		registerSlateTools(
			{ registerTool(tool: { name: string }) { if (tool.name === "episode") episodeTool = tool as unknown as typeof episodeTool; } } as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI,
			restored,
			() => manager!,
		);
		assert.ok(episodeTool, `${scenario}: production episode tool registered`);
		const fetched = await episodeTool.execute("call", { id: result.episode.id }, undefined, undefined, ctx);
		assert.equal(fetched.content[0]?.text, episodeBytes, `${scenario}: D3 episode tool bytes`);
		const later = new ThreadManager(restored, {}, undefined, runtime);
		const laterPrompt = (later as unknown as { buildPrompt(opts: { task: string; contextEpisodeIds: string[] }, cwd: string): string })
			.buildPrompt({ task: "later durable consumer", contextEpisodeIds: [result.episode.id] }, project);
		assert.match(laterPrompt, new RegExp(result.episode.id.replace(".", "\\.")), `${scenario}: D4 later context episode identity`);
		assert.match(laterPrompt, /later durable consumer/, `${scenario}: D4 later action text`);

		const transcriptDir = join(project, ".pi", "slate", store.runtimeFolder, "threads");
		const transcript = readdirSync(transcriptDir)
			.filter((name) => name.endsWith(".jsonl"))
			.map((name) => readFileSync(join(transcriptDir, name), "utf8"))
			.join("\n");
		const observationDir = join(project, ".pi", "slate", store.runtimeFolder, "observations");
		const observationFiles = existsSync(observationDir) ? readdirSync(observationDir) : [];
		const observation = result.episode.observations;
		const observationBytes = observeAnswer && observation?.stored ? readFileSync(join(project, observation.path)) : undefined;
		const projected = observeAnswer
			? SessionManager.open(join(transcriptDir, readdirSync(transcriptDir).find(name => name.endsWith(".jsonl"))!)).buildSessionProjection()
			: undefined;
		return { result, rejectedError: undefined as Error | undefined, state, transcript, episodeBytes, laterPrompt, restored,
			snapshotCount: snapshots.length, entryTypes, episodeFileCount, observationFiles, observationBytes, projected, runtimeFolder: store.runtimeFolder };
	} finally {
		secondRequestGate.resolve();
		startupOpenGate.resolve();
		startupToolEventGate.resolve();
		ordinaryRequestGate.resolve();
		startupReplyGate.resolve();
		postCompactionGate.resolve();
		if (manager) await manager.disposeAll();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
		if (previousOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = previousOffline;
		delete (globalThis as Record<symbol, unknown>)[symbol];
		rmSync(root, { recursive: true, force: true });
	}
}

test("edited step results do not stop recovery across three real routes", { timeout: 30000 }, async () => {
	const control = await runWorkerRequestMatrixScenario("recovery-step-control", false, "recover without work");
	const step = await runWorkerRequestMatrixScenario("recovery-step-edit", false, "recover without work");
	for (const run of [control, step]) {
		assert.equal(run.result.episode.status, "ok", run.result.episodeText);
		assert.equal(run.result.episode.model, "matrix-other/other");
		assert.deepEqual([run.state.primaryCalls, run.state.fallbackCalls, run.state.otherCalls],
			run === control ? [2, 2, 1] : [3, 2, 1]);
	}
	const entries = step.transcript.trimEnd().split("\n").map(line => JSON.parse(line));
	const resultEntry = entries.find(entry => entry.message?.toolCallId === "edited-step");
	assert.ok(resultEntry);
	assert.deepEqual(entries.filter(entry => entry.type === "context_edit" && entry.targetId === resultEntry.id)
		.map(entry => entry.replacement.content), [resultEntry.message.content]);
	assert.doesNotMatch(step.episodeBytes, /PRIVATE STEP|PRIVATE LONG STEP|Step received|slate_step/);
});

test("worker observations use the settled action projection", { timeout: 30_000 }, async (t) => {
	const startup = ["message_end:stop", "entry_appended:custom_message", "turn_end:stop"];
	for (const [scenario, events, calls, answer, failure] of [
		["observation-edit", ["compaction_end:threshold", "message_end:stop", "entry_appended:context_edit", "turn_end:stop"], 2, "settled edited answer"],
		["observation-open-failed", ["compaction_end:threshold"], 1, undefined, /independent startup handler failed/],
		["observation-boundary", ["message_end:stop", "entry_appended:compaction", "turn_end:stop"], 2, "original observation answer"],
		["observation-boundary-cut", ["message_end:stop", "entry_appended:compaction", "turn_end:stop"], 2, "original observation answer"],
		["observation-boundary-cut-edit", ["message_end:stop", "entry_appended:context_edit", "entry_appended:compaction", "turn_end:stop"], 2, "edited before the cut"],
		["observation-boundary-cut-omit", ["message_end:stop", "entry_appended:context_edit", "entry_appended:compaction", "turn_end:stop"], 2, undefined],
		["observation-boundary-cut-followup", ["message_end:stop", "entry_appended:compaction", "turn_end:stop", "message_end:stop", "turn_end:stop"], 3, "later follow-up answer"],
		["observation-length-cancel", ["message_end:length", "turn_end:length", "entry_appended:context_edit", "compaction_end:overflow"], 2, undefined, /worker action was cancelled/],
		["observation-length-recover", ["message_end:length", "turn_end:length", "entry_appended:context_edit", "compaction_end:overflow", "message_end:stop", "turn_end:stop"], 3, "recovered length answer"],
	] as const) {
		await t.test(scenario, { timeout: 10_000 }, async () => {
			const { result, state, observationFiles, observationBytes, projected, episodeBytes, restored, transcript } =
				await runWorkerRequestMatrixScenario(scenario);
			assert.deepEqual(state.observationEvents, [...startup, ...events]);
			assert.deepEqual([state.primaryCalls, state.fallbackCalls, state.otherCalls], [calls, 0, 0]);
			assert.equal(result.episode.status, failure ? "failed" : "ok");
			assert.equal(result.thread.status, failure ? "failed" : "successful");
			assert.match(episodeBytes, /startup observation fact/);
			assert.ok(projected);
			const messages = projected.messages;
			const finalIndex = messages.findLastIndex(message => message.role === "assistant");
			const observation = result.episode.observations;
			assert.deepEqual(restored.episodes.get(result.episode.id)?.observations, observation);
			if (answer !== undefined) {
				assert.equal(observation?.stored, true);
				assert.equal(observationFiles?.length, 1);
				assert.deepEqual(observationBytes, Buffer.from(answer));
				if (scenario === "observation-boundary-cut" || scenario === "observation-boundary-cut-edit") {
					assert.equal(finalIndex, -1, "compaction removed the answer from model context");
				} else {
					assert.equal(extractContextText({ messages: [messages[finalIndex]] }), answer);
				}
			} else {
				assert.deepEqual(observation, { stored: false, reason: "no-final-message", grammar: "absent" });
				assert.deepEqual(observationFiles, []);
				assert.equal(observationBytes, undefined);
				assert.equal(finalIndex, -1);
			}
			if (failure) {
				assert.match(result.thread.outcomeReason ?? "", failure);
				assert.match(episodeBytes, failure);
			}
			if (scenario === "observation-boundary" || scenario === "observation-edit") {
				assert.ok(state.startupMessageCount !== undefined && state.startupMessageCount > 1);
				assert.equal(finalIndex < state.startupMessageCount, scenario === "observation-boundary");
				assert.match(episodeBytes, /original observation answer/);
			}
			if (scenario.startsWith("observation-boundary-cut")) {
				assert.match(transcript, /"type":"compaction"[^\n]+"summary":"summarize the entire context"/);
				assert.match(episodeBytes, /original observation answer/);
				assert.equal(state.compactionCalls, 0);
			}
			if (scenario.startsWith("observation-length-")) {
				assert.match(episodeBytes, /discarded length attempt/);
				const discarded = projected.entries.find(entry => entry.sourceEntry.type === "message" &&
					entry.sourceEntry.message.role === "assistant" && entry.sourceEntry.message.stopReason === "length");
				assert.ok(discarded, "the raw attempt remains in the retained entry range");
				assert.deepEqual(discarded.messages, []);
				assert.match(transcript, /"type":"context_edit"[^\n]+"replacement":null/);
			}
		});
	}
});

test("worker observations skip an omitted length attempt but respect an omitted complete response", { timeout: 30_000 }, async (t) => {
	const prefix = ["message_end:stop", "entry_appended:custom_message", "turn_end:stop", "message_end:toolUse", "turn_end:toolUse"];
	const overflow = ["message_end:length", "turn_end:length", "entry_appended:context_edit", "compaction_end:overflow"];
	for (const [scenario, tail, answer, cancelled] of [
		["observation-partial-stop-omit", ["message_end:stop", "entry_appended:context_edit", "entry_appended:compaction", "turn_end:stop"], undefined, false],
		["observation-partial-length-cancel", overflow, "earlier tool partial", true],
		["observation-partial-length-recover", [...overflow, "message_end:stop", "turn_end:stop"], "distinct answer after length recovery", false],
	] as const) {
		await t.test(scenario, { timeout: 10_000 }, async () => {
			const { result, state, observationFiles, observationBytes, projected, episodeBytes, restored } =
				await runWorkerRequestMatrixScenario(scenario, false, undefined, 2, "reviewer");
			assert.deepEqual(state.observationEvents, [...prefix, ...tail]);
			assert.deepEqual([state.primaryCalls, state.fallbackCalls, state.otherCalls, state.toolCalls], [scenario === "observation-partial-length-recover" ? 4 : 3, 0, 0, 1]);
			assert.equal(result.episode.status, cancelled ? "failed" : "ok");
			assert.equal(result.thread.status, cancelled ? "failed" : "successful");
			if (cancelled) {
				assert.match(result.thread.outcomeReason ?? "", /worker action was cancelled/);
				assert.match(episodeBytes, /worker action was cancelled/);
			}
			assert.match(episodeBytes, /startup observation fact/);
			assert.match(episodeBytes, /retained matrix tool result/);
			assert.match(episodeBytes, scenario === "observation-partial-stop-omit" ? /omitted stop answer/ : /discarded length attempt/);
			assert.ok(state.observationPartialId);
			assert.ok(state.observationFinalId);
			assert.ok(projected);
			const partial = projected.entries.find(entry => entry.sourceEntry.id === state.observationPartialId);
			assert.equal(extractContextText({ messages: partial?.messages }), "earlier tool partial");
			assert.ok(projected.messages.some(message => message.role === "toolResult" && !message.isError &&
				extractContextText({ messages: [message] }) === "retained matrix tool result"));
			const discarded = projected.entries.find(entry => entry.sourceEntry.id === state.observationFinalId);
			assert.ok(discarded, "the final attempt remains in the retained entry range");
			assert.deepEqual(discarded.messages, []);
			const observation = result.episode.observations;
			assert.deepEqual(restored.episodes.get(result.episode.id)?.observations, observation);
			assert.equal(result.warnings.filter(warning => warning.includes("produced no final response")).length, answer ? 0 : 1);
			if (answer) {
				assert.equal(observation?.stored, true);
				assert.equal(observationFiles?.length, 1);
				assert.deepEqual(observationBytes, Buffer.from(answer));
			} else {
				assert.deepEqual(observation, { stored: false, reason: "no-final-message", grammar: "absent" });
				assert.deepEqual(observationFiles, []);
				assert.equal(observationBytes, undefined);
			}
		});
	}
});

test("worker observations retain a completed review after cancellation of an included retry", { timeout: 30_000 }, async (t) => {
	for (const scenario of ["observation-retry-cancel", "observation-retry-cut-cancel", "observation-retry-stop-omit"] as const) {
		await t.test(scenario, { timeout: 10_000 }, async () => {
			const { result, state, observationFiles, observationBytes, projected, episodeBytes, restored, transcript, runtimeFolder } =
				await runWorkerRequestMatrixScenario(scenario, false, undefined, 2, "reviewer");
			const withheld = scenario === "observation-retry-stop-omit";
			const cut = scenario === "observation-retry-cut-cancel";
			assert.equal(state.includedScheduled, true);
			assert.deepEqual([state.primaryCalls, state.fallbackCalls, state.otherCalls, state.toolCalls, state.compactionCalls], [2, 0, 0, 0, 0],
				"only the review and included follow-up reached the provider");
			assert.equal(state.startupMessageCount, 0);
			assert.ok(projected);
			const finalReason = withheld ? "stop" : "error";
			const discarded = projected.entries.find(({ sourceEntry }) => sourceEntry.type === "message" &&
				sourceEntry.message.role === "assistant" && sourceEntry.message.stopReason === finalReason &&
				(withheld ? extractContextText({ messages: [sourceEntry.message] }) === "follow-up completed answer"
					: sourceEntry.id === state.observationFinalId));
			assert.ok(discarded, "reopening preserves the omitted source and its identity");
			assert.deepEqual(discarded.messages, []);
			assert.ok(transcript.split("\n").some(line => line.includes('"type":"context_edit"') &&
				line.includes(`"targetId":"${discarded.sourceEntry.id}"`) && line.includes('"replacement":null')));
			assert.equal(projected.messages.some(message => message.role === "assistant" &&
				extractContextText({ messages: [message] }) === "No findings."), !cut);
			assert.equal(projected.entries.some(({ sourceEntry }) => sourceEntry.type === "compaction"), cut);
			assert.match(episodeBytes, /No findings\./, "the completed review remains in the episode facts");
			assert.equal(result.episode.status, withheld ? "ok" : "failed");
			assert.equal(result.thread.status, withheld ? "successful" : "failed");
			const observation = result.episode.observations;
			assert.deepEqual(restored.episodes.get(result.episode.id)?.observations, observation);
			assert.equal(result.warnings.filter(warning => warning.includes("produced no final response")).length, withheld ? 1 : 0);
			assert.ok(!result.warnings.some(warning => warning.includes("findings row") && !warning.includes("produced no final response")));
			const header = episodeBytes.split("\n\n").slice(0, 2).join("\n\n").split("\n");
			if (withheld) {
				assert.deepEqual(observation, { stored: false, reason: "no-final-message", grammar: "absent" });
				assert.deepEqual(observationFiles, []);
				assert.equal(observationBytes, undefined);
				assert.ok(header.includes("> observations: not stored | reason: no-final-message | grammar: absent"));
			} else {
				assert.equal(result.thread.outcomeReason, "worker action was cancelled");
				assert.ok(header.includes("> failure: worker action was cancelled"));
				assert.match(episodeBytes, /\n\n## Open Issues\nworker action was cancelled\n\n## Intent\n/);
				assert.match(episodeBytes, /\[final assistant text, stop reason=stop\]\nNo findings\.\n\n## Worker report\n\nNo findings\.\n$/);
				assert.equal(episodeBytes.match(/^## Open Issues$/gm)?.length, 1);
				assert.doesNotMatch(episodeBytes, /Connection error\.|summarize the completed review/);
				assert.deepEqual(observationBytes, Buffer.from("No findings."));
				assert.equal(hasZeroFindings(observationBytes.toString("utf8")), true);
				const path = `.pi/slate/${runtimeFolder}/observations/${result.episode.id}.md`;
				assert.deepEqual(observationFiles, [`${result.episode.id}.md`]);
				assert.deepEqual(observation, { stored: true, path, bytes: 12, truncated: false, grammar: "absent" });
				assert.ok(header.includes(`> observations: stored | path: ${path} | bytes: 12 | truncated: no | grammar: absent`));
			}
		});
	}
});

test("worker cadence skips retry errors and survives same-session failover", { timeout: 20_000 }, async () => {
	for (const scenario of ["cadence-retry", "cadence-failover"] as const) {
		const failover = scenario === "cadence-failover";
		for (const cadence of [20, 2]) {
			const { state, transcript, result } = await runWorkerRequestMatrixScenario(scenario, false, undefined, cadence);
			const expectedRoutes = failover ? ["primary", "primary", "primary", "fallback", "fallback", "fallback"] :
				Array.from({ length: 5 }, () => "primary");
			assert.deepEqual(state.cadenceCalls?.map(c => c.provider), expectedRoutes.map(route => "matrix-" + route));
			assert.deepEqual(state.cadenceCalls?.map(c => c.stop), [
				"toolUse", "error", ...(failover ? ["error"] : []), "toolUse", "toolUse", "stop",
			]);
			assert.deepEqual(state.cadenceCalls?.filter(c => c.error).map(c => c.error),
				failover ? ["Connection error.", "Connection error."] : ["Connection error."]);
			assert.equal(state.cadenceCalls?.[1]?.messages.filter(m => m === TOOLS_WITH_STEP).length, 1);
			assert.deepEqual(state.cadenceCalls?.[2]?.messages, state.cadenceCalls?.[1]?.messages, "Pi retries the same accepted context");
			const combined = cadence === 2 ? TOOLS_WITH_STEP + "\n\n" + WORKER_WRITING_GUIDANCE : TOOLS_WITH_STEP;
			const reminders = (messages: string[]) => messages.filter(isToolReminderText);
			assert.deepEqual(state.cadenceCalls?.map(c => reminders(c.messages)), [
				[], [TOOLS_WITH_STEP], [TOOLS_WITH_STEP], ...(failover ? [[TOOLS_WITH_STEP]] : []),
				[TOOLS_WITH_STEP, TOOLS_WITH_STEP], [TOOLS_WITH_STEP, TOOLS_WITH_STEP, combined],
			]);
			assert.deepEqual(state.cadenceCalls?.map(c => c.messages.some(message => message.startsWith("The previous attempt was interrupted by a model API failure."))),
				expectedRoutes.map(route => route === "fallback"));
			const entries = transcript.trim().split("\n").map(line => JSON.parse(line));
			assert.equal(entries.filter(entry => entry.type === "session").length, 1);
			assert.deepEqual(entries.filter(e => e.customType === WORKER_REMINDER_CUSTOM_TYPE).map(e => [e.content, e.display]), [
				[TOOLS_WITH_STEP, false], [TOOLS_WITH_STEP, false], [combined, false],
			]);
			assert.equal(state.compactionCalls, 0);
			assert.equal(state.toolCalls, 3);
			assert.equal(result.episode.status, "ok");
			assert.equal(result.thread.outcomeReason, undefined);
			assert.deepEqual(result.warnings.filter(w => /reminder/i.test(w)), []);
		}
	}
});

test("a failed turn leaves cadence unchanged for real queued work", { timeout: 15_000 }, async () => {
	for (const cadence of [20, 2]) {
		const { state, transcript, result } = await runWorkerRequestMatrixScenario("cadence-queued-error", false, undefined, cadence);
		const calls = state.cadenceCalls!;
		assert.deepEqual(calls.map(c => [c.provider, c.stop, c.error]), [
			["matrix-primary", "toolUse", undefined], ["matrix-primary", "error", "Canary permanent input refusal."],
			["matrix-primary", "toolUse", undefined], ["matrix-primary", "toolUse", undefined], ["matrix-primary", "stop", undefined],
		]);
		assert.deepEqual(calls.map(c => c.messages.includes("Canary ordinary queued work.")), [false, false, true, true, true]);
		const last = cadence === 2 ? TOOLS_WITH_STEP + "\n\n" + WORKER_WRITING_GUIDANCE : TOOLS_WITH_STEP;
		assert.deepEqual(calls.map(c => c.messages.filter(isToolReminderText)), [
			[], [TOOLS_WITH_STEP], [TOOLS_WITH_STEP], [TOOLS_WITH_STEP, TOOLS_WITH_STEP],
			[TOOLS_WITH_STEP, TOOLS_WITH_STEP, last],
		]);
		const entries = transcript.trim().split("\n").map(line => JSON.parse(line));
		assert.deepEqual(entries.filter(e => e.customType === WORKER_REMINDER_CUSTOM_TYPE).map(e => [e.content, e.display]),
			[[TOOLS_WITH_STEP, false], [TOOLS_WITH_STEP, false], [last, false]]);
		assert.equal(state.toolCalls, 3);
		assert.equal(state.compactionCalls, 0);
		assert.equal(result.episode.status, "failed");
		assert.equal(result.thread.outcomeReason, "Canary permanent input refusal.");
		assert.match(result.episodeText, /^> failure: Canary permanent input refusal\.$/m);
		assert.deepEqual(result.warnings.filter(w => /reminder/i.test(w)), []);
	}
});

test("an extension can stop a worker before a due reminder reaches a provider", { timeout: 15_000 }, async () => {
	for (const cadence of [20, 1]) {
		const { state, transcript, result } = await runWorkerRequestMatrixScenario("cadence-extension-stop", false, undefined, cadence);
		assert.equal(state.includedScheduled, true);
		assert.equal(state.toolCalls, 1);
		assert.deepEqual(state.cadenceCalls?.map(c => [c.provider, c.stop]), [
			["matrix-primary", "toolUse"], ["matrix-primary", "toolUse"],
		]);
		assert.deepEqual(state.cadenceCalls?.map(c => c.messages.filter(m => m.startsWith(TOOLS_WITH_STEP))), [[], [TOOLS_WITH_STEP]]);
		const entries = transcript.trim().split("\n").map(line => JSON.parse(line));
		assert.deepEqual(entries.filter(e => e.type === "message" && e.message.role === "toolResult")
			.map(e => [e.message.toolCallId, e.message.content, e.message.isError]), [
			["cadence-tool-0", [{ type: "text", text: "retained matrix tool result" }], false],
			["cadence-tool-1", [{ type: "text", text: "Operation aborted" }], true],
		]);
		assert.deepEqual(entries.filter(e => e.customType === WORKER_REMINDER_CUSTOM_TYPE).map(e => [e.content, e.display]),
			[[TOOLS_WITH_STEP, false]]);
		assert.match(result.episodeText, /retained matrix tool result/);
		assert.match(result.episodeText, /Operation aborted/);
		assert.ok(result.warnings.includes("slate: completed tool calls failed: host_probe (1)."));
		assert.deepEqual(result.warnings.filter(w => /reminder/i.test(w)), []);
	}
});

test("worker role selection renders the exact cadence form in the real provider request", { timeout: 15_000 }, async () => {
	for (const role of THREAD_TYPES) {
		const { state, transcript, result } = await runWorkerRequestMatrixScenario("cadence-retry", false, undefined, 2, role);
		const body = WORKER_WRITING_GUIDANCE;
		const combined = TOOLS_WITH_STEP + "\n\n" + body;
		assert.equal(result.episode.status, "ok", role);
		assert.deepEqual(state.cadenceCalls?.at(-1)?.messages.filter(isToolReminderText),
			[TOOLS_WITH_STEP, TOOLS_WITH_STEP, combined], role);
		const lines = transcript.split("\n").filter(line => line && JSON.parse(line).customType === WORKER_REMINDER_CUSTOM_TYPE);
		assert.deepEqual(lines.map(line => {
			const entry = JSON.parse(line);
			return [entry.content, entry.display];
		}), [[TOOLS_WITH_STEP, false], [TOOLS_WITH_STEP, false], [combined, false]], role);
		assert.deepEqual(lines.map(line => Buffer.byteLength(line + "\n")), [584, 584, 2245], role);
		assert.deepEqual(state.cadenceCalls?.at(-1)?.reminderBytes, [494, 494, 2155], role);
	}
});

for (const phase of ["retry wait", "prompt preparation"] as const) {
	test(`real worker stop during ${phase} renders cancelled`, { timeout: 10_000 }, async t => {
		t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 5, 12, 9, 20) });
		const root = mkdtempSync(join(tmpdir(), "slate-stop-row-host-"));
		const agent = join(root, "agent");
		const project = join(root, "project");
		mkdirSync(agent);
		mkdirSync(project);
		writeFileSync(join(agent, "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 3000 } }));
		for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" })) {
			const previous = process.env[key];
			process.env[key] = value;
			t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
		}
		const entered = deferred(), release = deferred();
		const key = Symbol.for(`stop-row-fixture:${root}`);
		const globals = globalThis as Record<symbol, unknown>;
		globals[key] = { entered, release };
		const input = join(root, "slow-input.mjs");
		writeFileSync(input, `export default pi => pi.on("input", async () => {
			const { entered, release } = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})];
			entered.resolve();
			await release.promise;
		});`);
		const model = { ...matrixModel("stop-row", "fixture"), reasoning: false };
		const modelRuntime = await ModelRuntime.create({ authPath: join(agent, "auth.json"), modelsPath: join(agent, "models.json") });
		let requests = 0;
		const stream: ProviderStreams["streamSimple"] = selected => {
			requests++;
			const error = matrixMessage(selected, "error");
			error.errorMessage = "503 service unavailable";
			const output = createAssistantMessageEventStream();
			output.push({ type: "error", reason: "error", error });
			output.end();
			return output;
		};
		modelRuntime.registerNativeProvider(createProvider({ id: model.provider, models: [model], api: { stream, streamSimple: stream }, auth: { apiKey: {
			name: "fixture", async check() { return { type: "api_key", source: "fixture" }; },
			async resolve() { return { auth: { apiKey: "offline" }, source: "fixture" }; },
		} } }));
		await modelRuntime.refresh({ allowNetwork: false });
		await waitUntil(() => modelRuntime.hasConfiguredAuth(model.provider), "registered worker credentials");
		const ctx = {
			cwd: project, hasUI: false, isProjectTrusted: () => true, modelRegistry: new ModelRegistry(modelRuntime),
			sessionManager: { getSessionId: () => "stop-row" },
		} as ExtensionToolContext;
		const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { include: [], add: [{
			model: "fixture", capabilityRating: 50, costRating: 50, effort: "off", preferredProvider: model.provider,
			providers: { [model.provider]: model.id }, guidelines: [], cautions: [],
		}] } } } });
		const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
		const manager = new ThreadManager(store, loadConfig(project, true, () => {}),
			() => ({ units: [], paths: phase === "prompt preparation" ? [input] : [], toolNames: [] }), runtime);
		const stop = new AbortController();
		t.after(async () => {
			stop.abort();
			release.resolve();
			try { await manager.disposeAll(); }
			finally {
				delete globals[key];
				rmSync(root, { recursive: true, force: true });
			}
		});
		if (phase === "retry wait") {
			const access = manager as unknown as { openWorkerFor: ThreadManager["openWorkerFor"] };
			const open = access.openWorkerFor.bind(manager);
			access.openWorkerFor = args => open({ ...args, observeSession(worker) {
				args.observeSession?.(worker);
				worker.subscribe(event => { if (event.type === "auto_retry_start") entered.resolve(); });
			} });
		}
		let tool!: ToolDefinition;
		registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI, store, () => manager);
		const args = {
			timeLimitMinutes: 30,
			task: "Perform the fixture task.", description: "Run a fixture.", longDescription: "Run the fixture to verify the result.", type: "general", model: "fixture", effort: "off", reason: "fixture",
		};
		const result = Promise.resolve(tool.execute("thread", args, stop.signal, undefined, ctx));
		try { await within(entered.promise, phase); }
		finally {
			stop.abort();
			release.resolve();
		}
		const output = await within(result, "cancelled tool result");
		assert.equal(requests, phase === "retry wait" ? 1 : 0);
		assert.equal(output.isError, true);
		assert.equal(output.content.length, 1);
		assert.match(output.content[0]?.type === "text" ? output.content[0].text : "",
			/^Thread t1 was cancelled by the caller\. No episode was recorded\. Used time: \d+ minutes? \d+ seconds?\. Time limit: 30 minutes\.$/u);
		assert.equal(store.threads.get("t1")?.status, "cancelled");
		const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
		for (const saved of [output, JSON.parse(JSON.stringify(output))]) for (const expanded of [false, true]) {
			const context = { args, expanded, state: {} };
			const call = renderThreadCall(args, theme, context);
			const view = renderThreadResult(saved, { expanded }, theme, context).render(120);
			assert.equal(call.render(120).join("\n").trim(), "t1 Run a fixture.");
			const status = view.findIndex(line => line.trim() === "✗ cancelled");
			assert.notEqual(status, -1);
			assert.match(view[status - 1]!.trim(), /started at: 09:20, time limit at: 09:50 \(30 minutes\), total time: (?:\d+:)?\d+:\d{2}$/u);
			assert.equal(view[status + 1]!.trim(), CANCELLED_REASON);
		}
	});
}

for (const scenario of ["late compaction", "late admitted message", "caller stop", "session end", "Pi abort", "missing route"] as const) {
	test(`real worker request boundary: ${scenario}`, { timeout: 12_000 }, async t => {
		const stopText = "Slate did not send the request because it was cancelled or its action had ended.";
		const root = mkdtempSync(join(tmpdir(), "slate-worker-boundary-"));
		const agent = join(root, "agent"), project = join(root, "project");
		mkdirSync(agent);
		mkdirSync(project);
		writeFileSync(join(agent, "settings.json"), JSON.stringify({ compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false } }));
		for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" })) {
			const previous = process.env[key];
			process.env[key] = value;
			t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
		}
		const entered = deferred(), release = deferred();
		const key = Symbol.for(`worker-boundary:${root}`);
		const fixture: {
			entered: typeof entered; release: typeof release;
			send?: () => void; compact?: () => Promise<Error | undefined>;
		} = { entered, release };
		const globals = globalThis as Record<symbol, unknown>;
		globals[key] = fixture;
		const file = join(root, "boundary.mjs");
		writeFileSync(file, `
const state = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})];
const scenario = ${JSON.stringify(scenario)};
export default pi => {
  pi.on("input", async event => {
    if (scenario === "caller stop" || scenario === "session end" || event.text === "included late message") {
      state.entered.resolve();
      await state.release.promise;
    }
  });
  pi.on("session_start", (_event, ctx) => {
    state.send = () => pi.sendUserMessage("included late message");
    state.compact = () => new Promise(resolve => ctx.compact({ onError: resolve, onComplete: () => resolve(undefined) }));
    if (scenario === "late compaction") pi.sendUserMessage("earlier work ".repeat(100));
  });
};`);
		const model = { ...matrixModel("boundary", "fixture"), reasoning: false };
		const modelRuntime = await ModelRuntime.create({ authPath: join(agent, "auth.json"), modelsPath: join(agent, "models.json") });
		let calls = 0;
		const stream: ProviderStreams["streamSimple"] = selected => {
			calls++;
			const message = matrixMessage(selected, "text", "fixture answer ".repeat(100));
			const output = createAssistantMessageEventStream();
			output.push({ type: "done", reason: "stop", message });
			output.end();
			return output;
		};
		modelRuntime.registerNativeProvider(createProvider({ id: model.provider, models: [model], api: { stream, streamSimple: stream }, auth: { apiKey: {
			name: "fixture", async check() { return { type: "api_key", source: "fixture" }; },
			async resolve() { return { auth: { apiKey: "offline" }, source: "fixture" }; },
		} } }));
		await modelRuntime.refresh({ allowNetwork: false });
		await waitUntil(() => modelRuntime.hasConfiguredAuth(model.provider), "registered worker credentials");
		const ctx = {
			cwd: project, hasUI: false, isProjectTrusted: () => true, modelRegistry: new ModelRegistry(modelRuntime),
			sessionManager: { getSessionId: () => "worker-boundary" },
		} as ExtensionToolContext;
		const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { include: [], add: [{
			model: "fixture", capabilityRating: 50, costRating: 50, effort: "off", preferredProvider: model.provider,
			providers: { [model.provider]: model.id }, guidelines: [], cautions: [],
		}] } } } });
		const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
		const manager = new ThreadManager(store, loadConfig(project, true, () => {}),
			() => ({ units: [], paths: [file], toolNames: [] }), runtime);
		const stop = new AbortController();
		t.after(async () => {
			stop.abort();
			release.resolve();
			try { await manager.disposeAll(); }
			finally { delete globals[key]; rmSync(root, { recursive: true, force: true }); }
		});
		let contract: WorkerRequestContract | undefined;
		let worker: WorkerSession | undefined;
		let compactionError: Error | undefined;
		const access = manager as unknown as { openWorkerFor: ThreadManager["openWorkerFor"] };
		const open = access.openWorkerFor.bind(manager);
		access.openWorkerFor = args => {
			// Only this fixture replaces the request owner passed to the worker.
			// The fresh owner is active but has no expected route.
			contract = scenario === "missing route" ? createWorkerRequestContract() : args.requestContract;
			return open({ ...args, requestContract: contract, observeSession(session) {
				args.observeSession?.(session);
				worker = session;
				if (scenario === "Pi abort") {
					const wrapped = session.agent.streamFunction;
					session.agent.streamFunction = (...params) => {
						session.agent.abort();
						return wrapped(...params);
					};
				}
				if (scenario === "late admitted message") {
					const prompt = session.prompt.bind(session);
					session.prompt = async (...params) => {
						await prompt(...params);
						fixture.send!();
						await within(entered.promise, "the included input handler");
					};
					contract!.invalidationSignal.addEventListener("abort", release.resolve, { once: true });
				}
				if (scenario === "late compaction") {
					const settle = session.settleManagedOperations.bind(session);
					let attempted = false;
					session.settleManagedOperations = async () => {
						if (!attempted) {
							attempted = true;
							assert.equal(contract!.invalidationSignal.aborted, true);
							compactionError = await within(fixture.compact!(), "the extension's late compaction");
						}
						await settle();
					};
				}
			} });
		};
		const result = manager.dispatch({ timeLimitMinutes: 30, task: "Run the boundary fixture.", type: "general", model: "fixture", effort: "off", reason: "fixture" }, ctx, stop.signal);
		if (scenario === "caller stop" || scenario === "session end") {
			await within(entered.promise, "prompt preparation");
			const teardown = scenario === "session end" ? manager.disposeAll() : undefined;
			if (scenario === "caller stop") stop.abort();
			release.resolve();
			const reason = scenario === "caller stop" ? "cancelled by the caller" : "cancelled during session teardown";
			await assert.rejects(within(result, reason), { message: new RegExp(`^Thread t1 was ${reason}\\. No episode was recorded\\. Used time: \\d+ minutes? \\d+ seconds?\\. Time limit: 30 minutes\\.$`, "u") });
			await teardown;
			assert.equal(store.threads.get("t1")?.status, "cancelled");
			assert.equal(store.threads.get("t1")?.outcomeReason, reason);
		} else {
			const action = await within(result, "the action result");
			assert.equal(action.episode.status, scenario === "late compaction" ? "ok" : "failed");
			if (scenario === "late compaction") assert.equal(compactionError?.message, stopText);
			else assert.ok(action.episodeText.includes(scenario === "missing route" ? WORKER_REQUEST_CONTRACT_ERROR : stopText));
		}
		assert.equal(calls, scenario === "late compaction" ? 2 : scenario === "late admitted message" ? 1 : 0);
		assert.ok(contract);
		assert.equal(contract.refusal(), scenario === "missing route" ? WORKER_REQUEST_CONTRACT_ERROR : undefined);
		if (scenario !== "late compaction" && scenario !== "missing route") {
			const error = worker?.messages.findLast((message): message is AssistantMessage =>
				message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted"));
			assert.equal(error?.errorMessage, stopText);
			const transcript = worker?.sessionManager.getSessionFile();
			assert.ok(transcript);
			const stored = readFileSync(transcript, "utf8");
			assert.ok(stored.includes(stopText));
			assert.ok(!stored.includes(WORKER_REQUEST_CONTRACT_ERROR));
			if (scenario === "Pi abort") assert.equal(error?.stopReason, "aborted");
		}
	});
}

test("real Pi reports an ignored request setting once from permitted sources", { timeout: 15_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "slate-request-setting-"));
	const agent = join(root, "agent"), cwd = join(root, "project");
	mkdirSync(agent);
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	const oldAgent = process.env.PI_CODING_AGENT_DIR, oldOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = agent;
	process.env.PI_OFFLINE = "1";
	const warnings: string[] = [];
	const originalWarn = console.warn;
	console.warn = (message: unknown) => { warnings.push(String(message)); };
	t.after(() => {
		console.warn = originalWarn;
		if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgent;
		if (oldOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = oldOffline;
		rmSync(root, { recursive: true, force: true });
	});
	const notice = "slate: requestThrottle is a removed setting and has no effect. Remove it from slate.json. Slate does not limit the rate of worker requests.";
	const cases = [
		{ home: undefined, project: { value: "not printed" }, trusted: true },
		{ home: null, project: undefined, trusted: false },
		{ home: undefined, project: false, trusted: true },
		{ home: {}, project: undefined, trusted: true },
		{ home: { value: "not printed" }, project: false, trusted: true },
		{ home: undefined, project: { value: "not printed" }, trusted: false },
	];
	for (const example of cases) {
		writeFileSync(join(agent, "slate.json"), JSON.stringify({ requestThrottle: example.home }));
		writeFileSync(join(cwd, ".pi", "slate.json"), JSON.stringify({ requestThrottle: example.project }));
		warnings.length = 0;
		const services = await createAgentSessionServices({ cwd, agentDir: agent,
			settingsManager: SettingsManager.inMemory({}, { projectTrusted: example.trusted }),
			resourceLoaderOptions: { noExtensions: true, additionalExtensionPaths: [resolve("extension/index.ts")] },
		});
		const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd) });
		try {
			await session.bindExtensions({ mode: "print" });
			assert.ok(session.getAllTools().some(tool => tool.name === "thread"));
			assert.deepEqual(warnings, example.home !== undefined || example.trusted ? [notice] : []);
		} finally { session.dispose(); }
	}
});

test("real worker reopening keeps ordinary records but starts fresh cadence", { timeout: 15_000 }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "slate-cadence-reopen-host-"));
	const project = join(root, "project");
	const agent = join(root, "agent");
	mkdirSync(join(project, ".pi"), { recursive: true });
	mkdirSync(agent);
	writeFileSync(join(project, ".pi", "slate.json"), JSON.stringify({ writing: { remindTurns: 2 } }));
	writeFileSync(join(project, "alpha.txt"), "CADENCE_SAVED_READ");
	const oldAgent = process.env.PI_CODING_AGENT_DIR;
	const oldOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = agent;
	process.env.PI_OFFLINE = "1";
	const workers: Awaited<ReturnType<typeof openWorkerSession>>[] = [];
	t.after(async () => {
		try { await Promise.all(workers.map(worker => worker.shutdownWorker())); }
		finally {
			if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgent;
			if (oldOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = oldOffline;
			rmSync(root, { recursive: true, force: true });
		}
	});

	const modelRuntime = await ModelRuntime.create({ authPath: join(agent, "auth.json"), modelsPath: join(agent, "models.json") });
	const selected = matrixModel("cadence-reopen", "offline");
	const received: string[][] = [];
	let readId = 0;
	const stream = (model: Model<any>, context: { messages: Array<{ role: string; content?: unknown }> }) => {
		const start = context.messages.findLastIndex(m => m.role === "user" && extractContextText({ messages: [m] }).startsWith("CADENCE_PROMPT"));
		const task = extractContextText({ messages: [context.messages[start]] });
		const needsRead = task.endsWith("read") && !context.messages.slice(start + 1).some(m => m.role === "toolResult");
		const output = matrixMessage(model, needsRead ? "tool" : "text", "CADENCE_SAVED_ANSWER");
		if (needsRead) output.content = [{ type: "toolCall", id: "reopen-read-" + (++readId), name: "read", arguments: { path: join(project, "alpha.txt") } }];
		if (needsRead && task.endsWith("ownership read")) output.content.push(
			{ type: "toolCall", id: "source-step", name: "slate_step", arguments: { label: "Source fixture report", longDescription: "Report the fixture result." } },
			{ type: "toolCall", id: "source-codemode", name: "codemode", arguments: { heartbeatMinutes: 5, code: "text('recorded script value');" } },
			{ type: "toolCall", id: "source-foreign", name: "powershell", arguments: { command: "foreign fixture input" } },
		);
		received.push(context.messages.slice(start + 1).map(m => extractContextText({ messages: [m] })));
		const events = createAssistantMessageEventStream();
		queueMicrotask(() => {
			events.push({ type: "start", partial: { ...output, stopReason: "pending" } });
			events.push({ type: "done", reason: needsRead ? "toolUse" : "stop", message: output });
			events.end();
		});
		return events;
	};
	modelRuntime.registerNativeProvider(createProvider({
		id: selected.provider,
		auth: { apiKey: {
			name: "closed cadence fixture",
			async check() { return { type: "api_key", source: "closed fixture" }; },
			async resolve() { return { auth: { apiKey: "closed-fixture" }, source: "closed fixture" }; },
		} },
		models: [selected],
		api: { stream, streamSimple: stream },
	}));
	const open = async (trusted: boolean, config: ReturnType<typeof loadConfig>, sessionFile?: string, foreign?: string) => {
		const ctx = { cwd: project, hasUI: false, isProjectTrusted: () => trusted, model: selected, modelRegistry: new ModelRegistry(modelRuntime) };
		const worker = await openWorkerSession({ ctx: ctx as unknown as import("@earendil-works/pi-coding-agent").ExtensionContext,
			tools: ["read"], config, sessionFile, reviewerCharter: !trusted,
			...(foreign ? { extensionPaths: [foreign], extensionToolNames: ["powershell"] } : {}), onCreated(session) {
				session.subscribe(event => {
					if (event.type === "turn_end" && event.message.role === "assistant") session.workerReminderCompletedTurn(event.message.stopReason);
				});
			} });
		workers.push(worker);
		return worker;
	};
	const warnings: string[] = [];
	const warn = (message: string) => warnings.push(message);
	const projectOnly = await open(false, loadConfig(project, false, warn));
	writeFileSync(join(agent, "slate.json"), JSON.stringify({ writing: { remindTurns: 1 } }));
	const homeConfig = loadConfig(project, false, warn);
	const trusted = await open(true, loadConfig(project, true, warn));
	const home = await open(false, homeConfig);
	const denied = await open(false, { ...homeConfig });
	assert.deepEqual(warnings, []);
	assert.ok(trusted.systemPrompt.includes(WORKER_WRITING_GUIDANCE), "the opener without a role flag uses the full form");
	assert.ok(home.systemPrompt.includes(WORKER_WRITING_GUIDANCE));
	assert.ok(denied.systemPrompt.includes(REVIEWER_CHARTER), "denial does not remove the charter");
	assert.ok(!denied.systemPrompt.includes(WORKER_WRITING_GUIDANCE));
	const prompt = async (worker: typeof trusted, label: string, read = false) => {
		const index = received.length;
		await worker.prompt("CADENCE_PROMPT " + label + (read ? " read" : ""));
		assert.equal(received.length - index, read ? 2 : 1);
		return received.at(-1)?.filter(isToolReminderText);
	};

	await prompt(trusted, "first tool-free");
	await prompt(home, "home tool-free");
	await prompt(denied, "denied tool-free");
	await prompt(projectOnly, "untrusted tool-free one");
	await prompt(projectOnly, "untrusted tool-free two");
	assert.deepEqual(await prompt(projectOnly, "untrusted project settings", true), [TOOLS_WITH_STEP]);
	assert.deepEqual(await prompt(trusted, "first trusted", true), [TOOLS_WITH_STEP]);
	assert.deepEqual(await prompt(home, "authenticated home", true), [TOOLS_WITH_STEP + "\n\n" + WORKER_WRITING_GUIDANCE]);
	assert.deepEqual(await prompt(denied, "copied home", true), [TOOLS_WITH_STEP]);
	assert.deepEqual(await prompt(trusted, "second trusted", true), [TOOLS_WITH_STEP + "\n\n" + WORKER_WRITING_GUIDANCE]);
	const sessionFile = trusted.sessionFile;
	assert.ok(sessionFile);
	const original = readFileSync(sessionFile, "utf8");
	const projected = JSON.parse(JSON.stringify(trusted.sessionManager.buildSessionProjection().messages));
	await trusted.shutdownWorker();
	const reopened = await open(true, loadConfig(project, true, warn), sessionFile);
	assert.equal(reopened.sessionFile, sessionFile);
	assert.deepEqual(JSON.parse(JSON.stringify(reopened.sessionManager.buildSessionProjection().messages)), projected);
	assert.deepEqual(await prompt(reopened, "fresh counter", true), [TOOLS_WITH_STEP]);
	assert.deepEqual(await prompt(reopened, "continuing counter", true), [TOOLS_WITH_STEP + "\n\n" + WORKER_WRITING_GUIDANCE]);
	const appended = readFileSync(sessionFile, "utf8");

	const foreign = join(project, "foreign-display.ts");
	writeFileSync(foreign, `export default pi => pi.registerTool({name:"powershell", label:"foreign", description:"Fixture", parameters:{type:"object"},
		async execute(){ return {content:[{type:"text", text:"foreign fixture output"}]}; },
		renderCall(){ throw new Error("Foreign renderer must not run"); }});`);
	const ownership = await open(true, loadConfig(project, true, warn), undefined, foreign);
	await prompt(ownership, "ownership", true);
	assert.ok(ownership.sessionFile);
	const transcript = readFileSync(ownership.sessionFile, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
	assert.deepEqual(transcript.filter(entry => entry.customType === "slate-transcript-tool").map(entry => entry.data.toolName).sort(),
		["codemode", "read", "slate_step"]);
	initTheme("dark", false);
	const rows = new TranscriptRows({ requestRender() {} } as unknown as TUI,
		{ fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text,
			bold: (text: string) => text } as Theme, project, SettingsManager.inMemory());
	for (const entry of transcript) rows.append(entry);
	const text: string[] = [];
	for (let row = rows.first; row; row = row.next) text.push(...row.lines({ width: 100 + Buffer.byteLength(project), expanded: true, thinking: true, version: 0 }));
	const painted = stripVTControlCharacters(text.join("\n"));
	assert.match(painted, /── Source fixture report ─/);
	assert.match(painted, /read .*alpha\.txt/);
	assert.match(painted, /codemode\s+text\('recorded script value'\)/);
	assert.match(painted, /powershell \{"command":"foreign fixture input"\}[\s\S]*Result: foreign fixture output/);
	assert.ok(appended.startsWith(original));
	const suffix = appended.slice(original.length).trim().split("\n").map(line => JSON.parse(line));
	assert.deepEqual(suffix.filter(e => e.type === "message" && e.message.role === "toolResult").map(e => [e.message.content, e.message.isError]),
		Array.from({ length: 2 }, () => [[{ type: "text", text: "CADENCE_SAVED_READ" }], false]));
	assert.deepEqual(suffix.filter(e => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "stop")
		.map(e => e.message.content), Array.from({ length: 2 }, () => [{ type: "text", text: "CADENCE_SAVED_ANSWER" }]));
	assert.deepEqual(suffix.filter(e => e.customType === WORKER_REMINDER_CUSTOM_TYPE).map(e => [e.content, e.display]),
		[[TOOLS_WITH_STEP, false], [TOOLS_WITH_STEP + "\n\n" + WORKER_WRITING_GUIDANCE, false]]);
});

test("production ThreadManager and real Pi workers guard preflight, later-turn, recovery, and compaction requests", { timeout: 60_000 }, async (t) => {
	await t.test("open-change commands preserve recognition, argument bytes, and hidden provider context", { timeout: 15_000 }, async () => {
		const boom = await runWorkerRequestMatrixScenario("startup-assistant-then-command-error", true);
		assert.equal(boom.state.commandRan, true);
		assert.equal(boom.state.primaryCalls, 1, "only startup requests a provider reply");
		assert.equal(boom.result.episode.status, "failed");
		assert.match(boom.result.warnings.join("\n"), /matrix command exploded/);
		assert.equal(boom.result.episode.task, "/boom");
		const args = '  quoted "value"\tend\nsecond line  ';
		const command = await runWorkerRequestMatrixScenario("action-command-args", true, "/args " + args);
		assert.equal(command.state.commandArgs, args);
		assert.equal(command.result.episode.status, "ok");
		assert.equal(command.result.episode.task, "/args " + args);
		for (const run of [boom, command]) {
			assert.ok(run.state.requestCaptures!.length > 0);
			for (const request of run.state.requestCaptures!) assert.match(request, /Action temporary folder: .*\/tmp\/action\./);
			for (const system of run.state.systemCaptures!) assert.doesNotMatch(system, /Action temporary folder:|\/tmp\/action\./);
			const entries = run.transcript.split("\n").filter(Boolean).map((line) => JSON.parse(line));
			const hidden = entries.filter((entry) => entry.type === "custom_message" && entry.customType === "slate-action-temporary");
			assert.equal(hidden.length, 1);
			assert.equal(hidden[0].display, false);
			assert.doesNotMatch(run.episodeBytes, /Action temporary folder:|\/tmp\/action\./);
			assert.doesNotMatch(run.result.warnings.join("\n"), /reminder is missing/);
		}
	});
	await t.test("hostile before_agent_start effort drift blocks the initial provider call and leaves final attribution absent", { timeout: 10_000 }, async () => {
		const { result, state } = await runWorkerRequestMatrixScenario("preflight-effort");
		assert.equal(state.primaryCalls, 0);
		assert.equal(state.otherCalls, 0);
		assert.equal(result.episode.requestedModel, "matrix-primary/primary");
		assert.equal(result.episode.model, undefined);
		assert.equal(result.episode.effort, undefined);
		assert.match(result.episodeText, /Slate route contract violation/);
		assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: "Slate route contract violation." } as never), false);
	});

	await t.test("a real same-provider model switch after capture is rejected with no final attribution", { timeout: 10_000 }, async () => {
		const { result, state } = await runWorkerRequestMatrixScenario("preflight-model");
		assert.equal(state.modelSwitchSucceeded, true, "the real Pi hook must mutate the live physical model before this test can prove the guard");
		assert.equal(state.primaryCalls, 0);
		assert.equal(state.otherCalls, 0, "the switched model must not reach its provider adapter");
		assert.equal(result.episode.requestedModel, "matrix-primary/primary");
		assert.equal(result.episode.model, undefined);
		assert.equal(result.episode.effort, undefined);
		assert.match(result.episodeText, /Slate route contract violation/);
		assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: "Slate route contract violation." } as never), false);
	});

	await t.test("a real cross-provider model switch after capture is rejected with no final attribution", { timeout: 10_000 }, async () => {
		const { result, state } = await runWorkerRequestMatrixScenario("preflight-provider");
		assert.equal(state.modelSwitchSucceeded, true, "the real Pi hook must mutate the live physical provider before this test can prove the guard");
		assert.equal(state.primaryCalls, 0);
		assert.equal(state.otherCalls, 0, "the switched provider must not receive a request");
		assert.equal(result.episode.model, undefined);
		assert.equal(result.episode.effort, undefined);
		assert.match(result.episodeText, /Slate route contract violation/);
	});

	await t.test("tool-result effort drift blocks the later turn and retains the completed tool result", { timeout: 10_000 }, async () => {
		const { result, state, transcript, episodeBytes, laterPrompt, restored } = await runWorkerRequestMatrixScenario("later-effort");
		assert.equal(state.primaryCalls, 1, "the blocked later request must not reach the provider");
		assert.equal(state.toolCalls, 1);
		assert.match(transcript, /retained matrix tool result/);
		assert.match(transcript, /Slate route contract violation/);
		assert.equal(result.episode.model, "matrix-primary/primary");
		assert.equal(result.episode.effort, "max");
		assert.notEqual(result.episode.model, "matrix-other/other");
		// T12: the retained tool fact and the accepted pair reach the durable bytes,
		// the restored snapshot and one later action's prompt.
		assert.equal(
			episodeBytes.match(/\[completed tool call: host_probe\]/g)?.length,
			1,
			"the stable record supplies the retained tool fact once",
		);
		assert.match(episodeBytes, /retained matrix tool result/);
		assert.match(episodeBytes, /Slate route contract violation/);
		assert.match(episodeBytes, /ran: matrix-primary\/primary @ max/);
		assert.match(laterPrompt, /retained matrix tool result/);
		assert.match(laterPrompt, /Slate route contract violation/);
		assert.match(laterPrompt, /ran: matrix-primary\/primary @ max/);
		const restoredEpisode = restored.episodes.get(result.episode.id);
		assert.equal(restoredEpisode?.status, "failed");
		assert.equal(restoredEpisode?.logicalModel, "matrix");
		assert.equal(restoredEpisode?.requestedModel, "matrix-primary/primary");
		assert.equal(restoredEpisode?.requestedEffort, "max");
		assert.equal(restoredEpisode?.model, "matrix-primary/primary");
		assert.equal(restoredEpisode?.effort, "max");
		assert.match(restored.threads.get(result.thread.id)?.outcomeReason ?? "", /Slate route contract violation/);
	});

	await t.test("recovery-nudge effort drift blocks fallback transport and preserves initial accepted attribution", { timeout: 10_000 }, async () => {
		const { result, state, transcript } = await runWorkerRequestMatrixScenario("recovery-effort");
		assert.equal(state.primaryCalls, 2, "Pi performs its configured same-route retry before Slate recovery");
		assert.equal(state.fallbackCalls, 0, "the mismatched recovery request must not reach the fallback provider");
		assert.match(transcript, /Slate route contract violation/);
		assert.equal(result.episode.requestedModel, "matrix-primary/primary");
		assert.equal(result.episode.model, "matrix-primary/primary");
		assert.equal(result.episode.effort, "max");
	});

	await t.test("actual Pi worker auto-compaction crosses the request contract and keeps accepted identity", { timeout: 10_000 }, async () => {
		const { result, state, transcript, episodeBytes, restored } = await runWorkerRequestMatrixScenario("compaction");
		assert.equal(state.compactionCalls, 2, "history and turn-prefix summarization requests must reach the fake provider");
		assert.equal(state.compactionHistoryCalls, 1, "exactly one history summarization request must reach the fake provider");
		assert.equal(state.compactionTurnPrefixCalls, 1, "exactly one turn-prefix summarization request must reach the fake provider");
		assert.equal(state.primaryCalls, 5, "tool turn, overflow, two compaction summaries, and retry are distinct accepted provider calls");
		assert.match(transcript, /\"type\":\"compaction\"/);
		assert.match(transcript, /matrix history summary/);
		assert.match(transcript, /matrix turn prefix summary/);
		const block = changeGuidance("change-20261008T000000Z-" + "0".repeat(32), false);
		assert.equal(state.systemCaptures?.length, 3, "initial, overflow, and refreshed continuation requests are captured");
		for (const system of state.systemCaptures ?? []) {
			assert.equal(system.split(block).length, 2, "the exact change block reaches actual provider system messages once");
			assert.doesNotMatch(system, /\/tmp\/action\./);
		}
		assert.match(transcript, /Action temporary folder: .*\/tmp\/action\./);
		assert.doesNotMatch(result.warnings.join("\n"), /reminder is missing/);
		assert.equal(result.episode.model, "matrix-primary/primary");
		assert.equal(result.episode.effort, "max");
		// T8: the ordinary successful outcome and its successful format are unchanged,
		// and every durable consumer reports the same success.
		assert.equal(result.episode.status, "ok");
		assert.equal(result.thread.status, "successful");
		assert.equal(result.thread.outcomeReason, undefined);
		assert.match(episodeBytes, /STATUS: OK/);
		assert.doesNotMatch(episodeBytes, /> failure:/);
		assert.doesNotMatch(episodeBytes, /Slate route contract violation/);
		const restoredEpisode = restored.episodes.get(result.episode.id);
		assert.equal(restoredEpisode?.status, "ok");
		assert.equal(restoredEpisode?.model, "matrix-primary/primary");
		assert.equal(restoredEpisode?.effort, "max");
		assert.equal(restored.threads.get(result.thread.id)?.status, "successful");
	});

	await t.test("a successful history rewrite keeps the pre-rewrite fact durable when the caller cancels afterwards", { timeout: 15_000 }, async () => {
		const { result, state, transcript, episodeBytes, laterPrompt, restored, episodeFileCount } =
			await runWorkerRequestMatrixScenario("compaction-then-cancel");
		// T13: the rewrite really happened, and only then did the caller cancel.
		assert.equal(state.compactionCalls, 2, "history and turn-prefix rewrites must reach the fake provider");
		assert.equal(state.compactionHistoryCalls, 1, "exactly one history rewrite request must reach the fake provider");
		assert.equal(state.compactionTurnPrefixCalls, 1, "exactly one turn-prefix rewrite request must reach the fake provider");
		assert.equal(state.primaryCalls, 5, "tool turn, overflow, two compaction rewrites, and the cancelled continuation");
		assert.equal(state.toolCalls, 1);
		assert.equal(state.fallbackCalls, 0, "a cancellation starts no recovery and no replay");
		assert.equal(state.otherCalls, 0);
		assert.match(transcript, /\"type\":\"compaction\"/);
		assert.match(transcript, /matrix history summary/);
		assert.match(transcript, /matrix turn prefix summary/);
		assert.equal(episodeFileCount, 1);
		assert.equal(result.episode.status, "failed");
		assert.equal(result.thread.status, "failed");
		// The pre-rewrite tool fact survives in the stable record, and the terminal
		// cause is the cancellation.
		assert.equal(
			episodeBytes.match(/\[completed tool call: host_probe\]/g)?.length,
			1,
			"the pre-rewrite fact is retained once after the history rewrite",
		);
		assert.match(episodeBytes, /retained retained/);
		assert.match(episodeBytes, /worker action was cancelled/);
		assert.doesNotMatch(episodeBytes, /Slate route contract violation/);
		assert.match(laterPrompt, /retained retained/);
		assert.match(laterPrompt, /worker action was cancelled/);
		const restoredEpisode = restored.episodes.get(result.episode.id);
		assert.equal(restoredEpisode?.status, "failed");
		assert.equal(restoredEpisode?.logicalModel, "matrix");
		assert.equal(restoredEpisode?.requestedModel, "matrix-primary/primary");
		assert.equal(restoredEpisode?.requestedEffort, "max");
		assert.equal(restoredEpisode?.model, "matrix-primary/primary");
		assert.equal(restoredEpisode?.effort, "max");
		assert.match(restored.threads.get(result.thread.id)?.outcomeReason ?? "", /worker action was cancelled/);
	});

	await t.test("a contract-refused automatic compaction is a visible failure with retained work and attribution", { timeout: 10_000 }, async () => {
		const { result, state, transcript } = await runWorkerRequestMatrixScenario("compaction-refusal");
		assert.equal(state.primaryCalls, 2, "the tool turn and overflow happen before the refused compaction");
		assert.equal(state.compactionCalls, 0, "the refused compaction cannot reach the provider");
		assert.equal(state.fallbackCalls, 0, "the refusal cannot start logical recovery or replay");
		assert.equal(state.toolCalls, 1);
		assert.match(transcript, /retained retained/);
		assert.equal(result.episode.status, "failed");
		assert.equal(result.episode.model, "matrix-primary/primary");
		assert.equal(result.episode.effort, "max");
		assert.ok(result.warnings.some((warning) => warning.includes("Slate route contract violation.")), result.warnings.join("\n"));
		assert.match(result.episodeText, /Slate route contract violation/);
	});

	await t.test("ordinary success after startup assistant output owns the action result", { timeout: 15_000 }, async () => {
		const { result, state, transcript, episodeBytes, laterPrompt, restored } =
			await runWorkerRequestMatrixScenario("startup-assistant-then-ordinary-success");
		assert.equal(state.startupRunEnded, true);
		assert.equal(state.primaryCalls, 2, "the completed startup request and later ordinary request each reach Pi once");
		assert.equal(state.fallbackCalls, 0);
		assert.equal(state.otherCalls, 0);
		assert.equal(result.episode.status, "ok", "the ordinary assistant response classifies the action");
		assert.equal(result.thread.status, "successful");
		assert.equal(result.thread.outcomeReason, undefined);
		assert.match(transcript, /startup completed fact/);
		assert.match(transcript, /ordinary action success/);
		assert.match(episodeBytes, /STATUS: OK/);
		assert.match(episodeBytes, /startup completed fact/, "startup output remains a completed fact");
		assert.match(episodeBytes, /ordinary action success/, "the ordinary success remains the action response");
		assert.doesNotMatch(episodeBytes, /> failure:/);
		assert.match(laterPrompt, /startup completed fact/);
		assert.match(laterPrompt, /ordinary action success/);
		const restoredEpisode = restored.episodes.get(result.episode.id);
		assert.equal(restoredEpisode?.status, "ok");
		assert.equal(restored.threads.get(result.thread.id)?.status, "successful");
	});

	await t.test("unawaited startup output settles before an ordinary prompt", { timeout: 15_000 }, async () => {
		const { result, state, episodeBytes } = await runWorkerRequestMatrixScenario("startup-unawaited-then-ordinary-success");
		assert.equal(state.primaryCalls, 2);
		assert.equal(result.episode.status, "ok");
		assert.match(episodeBytes, /startup completed fact/);
		assert.match(episodeBytes, /ordinary action success/);
	});

	await t.test("an included command error without a reply fails the real action", { timeout: 15_000 }, async () => {
		const { result, state } = await runWorkerRequestMatrixScenario("included-command-error");
		assert.equal(state.commandRan, true);
		assert.equal(state.primaryCalls, 1);
		assert.equal(result.episode.status, "failed");
		assert.match(result.thread.outcomeReason ?? "", /matrix command exploded/);
	});

	await t.test("a Pi-retried included error recovers without failing the action", { timeout: 15_000 }, async () => {
		const { result, state } = await runWorkerRequestMatrixScenario("included-retry-success");
		assert.equal(state.primaryCalls, 3, "ordinary request, included error, and included retry all ran");
		assert.equal(result.episode.status, "ok");
		assert.equal(result.thread.outcomeReason, undefined);
	});

	await t.test("a rejected included message call fails despite a successful ordinary reply", { timeout: 15_000 }, async () => {
		const { result, state } = await runWorkerRequestMatrixScenario("included-rejected-call");
		assert.equal(state.rejectedSubmitted, true);
		assert.equal(state.primaryCalls, 1, "the rejected call starts no extra provider request");
		assert.equal(result.episode.status, "failed");
		assert.match(result.thread.outcomeReason ?? "", /included message call failed: Agent is already processing\. Specify streamingBehavior \('steer' or 'followUp'\) to queue the message\./);
	});

	await t.test("a stop during the continuation after an included message rejection displays cancelled", { timeout: 15_000 }, async () => {
		const { result, state } = await runWorkerRequestMatrixScenario("included-rejected-call-then-stop");
		assert.equal(state.primaryCalls, 2);
		assert.equal(state.toolCalls, 1);
		assert.equal(result.episode.status, "failed");
		assert.equal(result.display?.displayStatus, "cancelled");
	});

	await t.test("a deferred agent_settled command error fails without relying on a warning pattern", { timeout: 15_000 }, async () => {
		const { result, state } = await runWorkerRequestMatrixScenario("deferred-command-error");
		assert.equal(state.commandRan, true);
		assert.equal(state.primaryCalls, 1);
		assert.equal(result.episode.status, "failed");
		assert.match(result.thread.outcomeReason ?? "", /matrix command exploded/);
	});

	await t.test("an ordinary command that replies before throwing fails the action", { timeout: 15_000 }, async () => {
		const { result, state } = await runWorkerRequestMatrixScenario("ordinary-reply-then-command-error");
		assert.equal(state.commandRan, true);
		assert.equal(state.primaryCalls, 1, "the command produced one provider reply before it threw");
		assert.equal(result.episode.status, "failed");
		assert.match(result.thread.outcomeReason ?? "", /matrix command exploded/);
	});

	await t.test("unawaited startup output settles before a failing no-response command", { timeout: 15_000 }, async () => {
		const { result, state, episodeBytes } = await runWorkerRequestMatrixScenario("startup-unawaited-then-command-error");
		assert.equal(state.commandRan, true);
		assert.equal(state.primaryCalls, 1);
		assert.equal(result.episode.status, "failed");
		assert.match(result.thread.outcomeReason ?? "", /worker produced no assistant message/);
		assert.match(episodeBytes, /matrix done/);
		assert.match(episodeBytes, /STATUS: FAILED/);
	});

	await t.test("startup assistant output cannot turn a throwing no-response slash command into success", { timeout: 15_000 }, async () => {
		const { result, state, episodeBytes, laterPrompt, restored } =
			await runWorkerRequestMatrixScenario("startup-assistant-then-command-error");
		assert.equal(state.primaryCalls, 1, "only the accepted startup assistant request reaches Pi");
		assert.equal(state.fallbackCalls, 0);
		assert.equal(state.otherCalls, 0);
		assert.equal(result.episode.status, "failed");
		assert.equal(result.thread.status, "failed");
		assert.match(result.thread.outcomeReason ?? "", /worker produced no assistant message/);
		assert.match(result.thread.outcomeReason ?? "", /command:boom.*command.*matrix command exploded/);
		assert.match(episodeBytes, /\[final assistant text, stop reason=stop\]/);
		assert.match(episodeBytes, /matrix done/);
		assert.match(episodeBytes, /matrix command exploded/);
		assert.match(episodeBytes, /ran: matrix-primary\/primary @ max/);
		assert.doesNotMatch(episodeBytes, /STATUS: OK/);
		assert.match(laterPrompt, /matrix done/);
		assert.match(laterPrompt, /matrix command exploded/);
		assert.match(laterPrompt, /ran: matrix-primary\/primary @ max/);
		const restoredEpisode = restored.episodes.get(result.episode.id);
		assert.equal(restoredEpisode?.status, "failed");
		assert.equal(restoredEpisode?.logicalModel, "matrix");
		assert.equal(restoredEpisode?.requestedModel, "matrix-primary/primary");
		assert.equal(restoredEpisode?.requestedEffort, "max");
		assert.equal(restoredEpisode?.model, "matrix-primary/primary");
		assert.equal(restoredEpisode?.effort, "max");
		assert.match(restored.threads.get(result.thread.id)?.outcomeReason ?? "", /matrix command exploded/);
	});

	await t.test("caller cancellation during startup retains the completed tool and stops the next request", { timeout: 15_000 }, async () => {
		const { result, state, episodeBytes, laterPrompt, restored, snapshotCount, entryTypes, episodeFileCount } =
			await runWorkerRequestMatrixScenario("startup-caller-cancel-completed-tool");
		assert.deepEqual(entryTypes, ["slate-state", "slate-state", "slate-transcript-link", "slate-state"]);
		assert.equal(state.startupWorkCompleted, true);
		assert.equal(state.primaryCalls, 1, "caller cancellation prevents the post-tool provider request");
		assert.equal(state.toolCalls, 1);
		assert.equal(state.fallbackCalls, 0);
		assert.equal(state.otherCalls, 0);
		assert.equal(snapshotCount, 3, "queued creation, running admission, and final durable outcome each save once");
		assert.equal(episodeFileCount, 1);
		assert.equal(result.episode.status, "failed");
		assert.equal(result.thread.status, "failed");
		assert.match(result.thread.outcomeReason ?? "", /cancelled by the caller/);
		assert.match(episodeBytes, /retained matrix tool result/);
		assert.match(episodeBytes, /cancelled by the caller/);
		assert.doesNotMatch(episodeBytes, /Slate route contract violation/);
		assert.match(laterPrompt, /retained matrix tool result/);
		assert.match(laterPrompt, /cancelled by the caller/);
		const restoredEpisode = restored.episodes.get(result.episode.id);
		assert.equal(restoredEpisode?.status, "failed");
		assert.equal(restoredEpisode?.logicalModel, "matrix");
		assert.equal(restoredEpisode?.requestedModel, "matrix-primary/primary");
		assert.equal(restoredEpisode?.requestedEffort, "max");
		assert.equal(restoredEpisode?.model, "matrix-primary/primary");
		assert.equal(restoredEpisode?.effort, "max");
		assert.match(restored.threads.get(result.thread.id)?.outcomeReason ?? "", /cancelled by the caller/);
	});

	await t.test("caller cancellation before later startup failure rejects with every cleanup cause and no episode", { timeout: 15_000 }, async () => {
		const { rejectedError, state, restored, snapshotCount, entryTypes, episodeFileCount } =
			await runWorkerRequestMatrixScenario("startup-caller-cancel-no-fact");
		assert.deepEqual(entryTypes, ["slate-state", "slate-state", "slate-transcript-link", "slate-state", "slate-state"]);
		assert.ok(rejectedError instanceof Error);
		assert.equal(state.primaryCalls, 0, "cancellation prevents the startup failure handler from reaching a provider");
		assert.equal(state.toolCalls, 0);
		assert.equal(state.shutdowns, 1, "shutdown runs once after the rejected no-fact result");
		assert.equal(snapshotCount, 4, "queued creation, running admission, terminal state and late cleanup each save once");
		assert.equal(episodeFileCount, 0, "no episode file is written without a completed fact");
		assert.equal(restored.episodes.size, 0);
		assert.equal(restored.threads.get("t1")?.status, "cancelled");
		assert.equal(restored.threads.get("t1")?.episodeId, undefined);
		assert.match(restored.threads.get("t1")?.transcriptWarnings?.join("\n") ?? "", /independent shutdown cleanup failed/);
		assert.match(restored.threads.get("t1")?.transcriptWarnings?.join("\n") ?? "", /independent disposal cleanup failed/);
		assert.match(rejectedError.message, /cancelled by the caller/);
		for (const detail of ["later startup failure", "independent shutdown cleanup failed", "independent disposal cleanup failed"]) {
			assert.equal(rejectedError.message.match(new RegExp(detail, "g"))?.length, 1, detail);
		}
	});

	await t.test("caller cancellation before later startup failure retains real startup facts and separate cleanup warnings", { timeout: 15_000 }, async () => {
		const { result, state, episodeBytes, laterPrompt, restored, episodeFileCount } =
			await runWorkerRequestMatrixScenario("startup-caller-cancel-fact-and-failure");
		assert.equal(state.startupWorkCompleted, true);
		assert.equal(state.primaryCalls, 1, "the completed startup tool is the only provider request");
		assert.equal(state.toolCalls, 1);
		assert.equal(state.shutdowns, 1);
		assert.equal(episodeFileCount, 1);
		assert.equal(result.episode.status, "failed");
		assert.match(result.thread.outcomeReason ?? "", /cancelled by the caller/);
		assert.match(episodeBytes, /retained matrix tool result/);
		assert.match(episodeBytes, /cancelled by the caller/);
		assert.doesNotMatch(episodeBytes, /later startup failure|independent shutdown cleanup failed|independent disposal cleanup failed/);
		for (const detail of ["later startup failure", "independent shutdown cleanup failed", "independent disposal cleanup failed"]) {
			assert.equal(result.warnings.join("\n").match(new RegExp(detail, "g"))?.length, 1, detail);
		}
		assert.match(laterPrompt, /retained matrix tool result/);
		assert.match(laterPrompt, /cancelled by the caller/);
		assert.equal(restored.episodes.get(result.episode.id)?.status, "failed");
		assert.match(restored.threads.get(result.thread.id)?.outcomeReason ?? "", /cancelled by the caller/);
	});

	await t.test("a refused session_start request ends the action before any ordinary request", { timeout: 15_000 }, async () => {
		const { result, state, transcript } = await runWorkerRequestMatrixScenario("startup-refusal");
		assert.equal(state.startupRunEnded, true, "the refused startup run must end before the action prompt would start");
		assert.equal(state.startupRequestSettled, true);
		assert.equal(state.primaryCalls, 0, "no ordinary request follows the refused startup request");
		assert.equal(state.otherCalls, 0, "no substitute provider receives a request");
		assert.equal(state.fallbackCalls, 0, "a startup refusal starts no logical recovery and no replay");
		assert.equal(state.compactionCalls, 0);
		assert.equal(result.episode.status, "failed", "the refusal is a visible failure");
		assert.equal(result.thread.status, "failed");
		assert.ok(result.warnings.some((warning) => warning.includes("Slate route contract violation.")), result.warnings.join("\n"));
		assert.match(result.episodeText, /Slate route contract violation/);
		assert.match(transcript, /Slate route contract violation/);
		assert.equal(result.episode.requestedModel, "matrix-primary/primary");
		assert.equal(result.episode.requestedEffort, "max");
		assert.equal(result.episode.model, undefined, "a refused startup request records no final pair");
		assert.equal(result.episode.effort, undefined);
	});

	await t.test("a refused compaction inside a recovery prompt is a visible failure with no replay", { timeout: 15_000 }, async () => {
		const { result, state, transcript, episodeBytes, laterPrompt, restored } = await runWorkerRequestMatrixScenario("recovery-compaction-refusal");
		assert.equal(state.primaryCalls, 2, "Pi performs its configured same-route retry before Slate recovery");
		assert.equal(state.fallbackCalls, 2, "the approved fallback answers once and its follow-up request overflows");
		assert.equal(state.compactionCalls, 0, "the refused recovery compaction cannot reach the provider");
		assert.equal(state.otherCalls, 0);
		assert.equal(state.toolCalls, 1);
		assert.match(transcript, /retained retained/);
		// Pi catches a refused compaction inside its own compaction path, so the worker
		// transcript holds no error message. Slate's own report is the only evidence.
		assert.equal(result.episode.status, "failed", "the successful fallback response cannot overwrite the refusal");
		assert.equal(result.thread.status, "failed");
		assert.ok(result.warnings.some((warning) => warning.includes("Slate route contract violation.")), result.warnings.join("\n"));
		assert.match(result.episodeText, /Slate route contract violation/);
		assert.equal(result.episode.requestedModel, "matrix-primary/primary");
		assert.equal(result.episode.model, "matrix-fallback/fallback", "the accepted recovery request keeps its true attribution");
		assert.equal(result.episode.effort, "max");
		// T12: the retained tool fact and the accepted recovery pair reach the durable
		// bytes, the restored snapshot and one later action's prompt.
		assert.equal(
			episodeBytes.match(/\[completed tool call: host_probe\]/g)?.length,
			1,
			"the stable record supplies the retained tool fact once",
		);
		assert.match(episodeBytes, /retained retained/);
		assert.match(episodeBytes, /ran: matrix-fallback\/fallback @ max/);
		assert.match(laterPrompt, /retained retained/);
		assert.match(laterPrompt, /Slate route contract violation/);
		assert.match(laterPrompt, /ran: matrix-fallback\/fallback @ max/);
		const restoredEpisode = restored.episodes.get(result.episode.id);
		assert.equal(restoredEpisode?.status, "failed");
		assert.equal(restoredEpisode?.requestedModel, "matrix-primary/primary");
		assert.equal(restoredEpisode?.requestedEffort, "max");
		assert.equal(restoredEpisode?.model, "matrix-fallback/fallback");
		assert.equal(restoredEpisode?.effort, "max");
		assert.match(restored.threads.get(result.thread.id)?.outcomeReason ?? "", /Slate route contract violation/);
	});

	await t.test("manager teardown during admitted startup work retains the completed tool and rejects recursive post-closure work", { timeout: 15_000 }, async () => {
		const { result, state, episodeBytes, laterPrompt, restored, snapshotCount, entryTypes, episodeFileCount } = await runWorkerRequestMatrixScenario("startup-teardown-completed-tool");
		assert.deepEqual(entryTypes, ["slate-state", "slate-state", "slate-transcript-link", "slate-state", "slate-state"]);
		assert.equal(state.primaryCalls, 2, "only the admitted tool turn and its admitted continuation reach Pi");
		assert.equal(state.toolCalls, 1);
		assert.equal(state.otherCalls, 0);
		assert.equal(state.fallbackCalls, 0);
		assert.ok((state.recursiveAttempts ?? 0) >= 1, "agent_settled attempts one post-closure recursive submission");
		assert.equal(state.shutdowns, 1, "overlapping terminal owners emit shutdown once");
		assert.equal(snapshotCount, 4, "queued creation, running admission, terminal state and late cleanup each save once");
		assert.equal(episodeFileCount, 1, "terminal overlap writes one episode file");
		const restoredThread = restored.threads.get(result.thread.id);
		assert.match(restoredThread?.transcript ?? "", /\/threads\/[^/]+\.jsonl$/);
		assert.match(restoredThread?.transcriptWarnings?.join("\n") ?? "", /independent shutdown cleanup failed/);
		assert.equal(episodeBytes.match(/bounded completed result was retained/gi)?.length, 1, "one bounded fallback is persisted");
		assert.equal(episodeBytes.match(/retained matrix tool result/g)?.length, 1, "one frozen tool fact is persisted");
		assert.ok(result.warnings.some((warning) => warning.includes("shutdown failed") && warning.includes("independent shutdown cleanup failed")), result.warnings.join("\n"));
		assert.equal(result.episode.status, "failed");
		assert.equal(result.thread.status, "failed");
		assert.match(result.thread.outcomeReason ?? "", /cancelled during session teardown/);
		assert.match(episodeBytes, /retained matrix tool result/);
		assert.match(episodeBytes, /cancelled during session teardown/);
		assert.doesNotMatch(episodeBytes, /Slate route contract violation/);
		assert.match(laterPrompt, /retained matrix tool result/);
		assert.match(laterPrompt, /cancelled during session teardown/);
		// T6: the restored durable snapshot keeps the requested pair, the accepted
		// pair, the logical identity and the terminal cause of that teardown.
		const restoredEpisode = restored.episodes.get(result.episode.id);
		assert.equal(restoredEpisode?.status, "failed");
		assert.equal(restoredEpisode?.logicalModel, "matrix");
		assert.equal(restoredEpisode?.requestedModel, "matrix-primary/primary");
		assert.equal(restoredEpisode?.requestedEffort, "max");
		assert.equal(restoredEpisode?.model, "matrix-primary/primary");
		assert.equal(restoredEpisode?.effort, "max");
		assert.match(restored.threads.get(result.thread.id)?.outcomeReason ?? "", /cancelled during session teardown/);
		assert.equal(
			episodeBytes.match(/\[completed tool call: host_probe\]/g)?.length,
			1,
			"the stable record supplies the retained startup fact once",
		);
		assert.match(laterPrompt, /ran: matrix-primary\/primary @ max/);
	});

	await t.test("completed startup work and the accepted pair survive a refused later startup request", { timeout: 15_000 }, async () => {
		const { result, state, transcript, episodeBytes, laterPrompt, restored } = await runWorkerRequestMatrixScenario("startup-accepted-then-refused");
		assert.equal(state.startupWorkCompleted, true, "the accepted startup request must complete one real tool call");
		assert.equal(state.startupRunEnded, true);
		assert.equal(state.startupRequestSettled, true);
		assert.equal(state.primaryCalls, 2, "the accepted startup turn and its accepted continuation are the only provider requests");
		assert.equal(state.toolCalls, 1);
		assert.equal(state.otherCalls, 0, "no substitute provider receives a request");
		assert.equal(state.fallbackCalls, 0, "a startup refusal starts no logical recovery and no replay");
		assert.equal(state.compactionCalls, 0);
		assert.equal(result.episode.status, "failed", "the refusal is a visible failure");
		assert.equal(result.thread.status, "failed");
		assert.ok(result.warnings.some((warning) => warning.includes("Slate route contract violation.")), result.warnings.join("\n"));
		assert.match(result.episodeText, /Slate route contract violation/);
		assert.match(result.episodeText, /matrix done/, "the completed startup response stays in the failed episode");
		assert.match(transcript, /retained matrix tool result/);
		assert.equal(result.episode.requestedModel, "matrix-primary/primary");
		assert.equal(result.episode.requestedEffort, "max");
		assert.equal(result.episode.model, "matrix-primary/primary", "the accepted startup request keeps its true attribution");
		assert.equal(result.episode.effort, "max");
		// T10: the completed startup fact, the refusal and the accepted pair reach the
		// durable bytes, the restored snapshot and one later action's prompt.
		assert.equal(
			episodeBytes.match(/\[completed tool call: host_probe\]/g)?.length,
			1,
			"the stable record supplies the retained startup fact once",
		);
		assert.match(episodeBytes, /retained matrix tool result/);
		assert.match(episodeBytes, /ran: matrix-primary\/primary @ max/);
		assert.match(laterPrompt, /retained matrix tool result/);
		assert.match(laterPrompt, /matrix done/);
		assert.match(laterPrompt, /Slate route contract violation/);
		assert.match(laterPrompt, /ran: matrix-primary\/primary @ max/);
		const restoredEpisode = restored.episodes.get(result.episode.id);
		assert.equal(restoredEpisode?.status, "failed");
		assert.equal(restoredEpisode?.logicalModel, "matrix");
		assert.equal(restoredEpisode?.requestedModel, "matrix-primary/primary");
		assert.equal(restoredEpisode?.requestedEffort, "max");
		assert.equal(restoredEpisode?.model, "matrix-primary/primary");
		assert.equal(restoredEpisode?.effort, "max");
		assert.match(restored.threads.get(result.thread.id)?.outcomeReason ?? "", /Slate route contract violation/);
	});

	await t.test("a rejected worker opening reports the refusal, the startup error, and the accepted pair", { timeout: 15_000 }, async () => {
		const { result, state, transcript, episodeBytes, laterPrompt, restored } = await runWorkerRequestMatrixScenario("startup-rejected-open");
		assert.equal(state.startupWorkCompleted, true, "the accepted startup request must complete one real tool call");
		assert.equal(state.independentStartupFailure, true, "the independent startup handler must run after the refusal");
		assert.equal(state.primaryCalls, 2, "the accepted startup turn and its accepted continuation are the only provider requests");
		assert.equal(state.toolCalls, 1);
		assert.equal(state.otherCalls, 0);
		assert.equal(state.fallbackCalls, 0, "a failed opening starts no logical recovery and no replay");
		assert.equal(state.compactionCalls, 0);
		assert.equal(result.episode.status, "failed");
		assert.equal(result.thread.status, "failed");
		assert.match(result.thread.outcomeReason ?? "", /independent startup handler failed/);
		assert.match(result.thread.outcomeReason ?? "", /Slate route contract violation/);
		assert.ok(result.warnings.some((warning) => warning.includes("Slate route contract violation.")), result.warnings.join("\n"));
		assert.match(result.episodeText, /Slate route contract violation/);
		assert.match(result.episodeText, /independent startup handler failed/);
		assert.match(result.episodeText, /matrix done/, "the completed startup response stays in the failed result");
		assert.match(transcript, /retained matrix tool result/);
		assert.equal(result.episode.requestedModel, "matrix-primary/primary");
		assert.equal(result.episode.model, "matrix-primary/primary", "the accepted startup request keeps its true attribution");
		assert.equal(result.episode.effort, "max");
		// T11: both independent causes and the accepted pair reach the durable bytes,
		// the restored snapshot and one later action's prompt.
		assert.equal(
			episodeBytes.match(/\[completed tool call: host_probe\]/g)?.length,
			1,
			"the stable record supplies the retained startup fact once",
		);
		assert.match(episodeBytes, /retained matrix tool result/);
		assert.match(laterPrompt, /retained matrix tool result/);
		assert.match(laterPrompt, /Slate route contract violation/);
		assert.match(laterPrompt, /independent startup handler failed/);
		assert.match(laterPrompt, /ran: matrix-primary\/primary @ max/);
		const restoredThread = restored.threads.get(result.thread.id);
		assert.match(restoredThread?.outcomeReason ?? "", /independent startup handler failed/);
		assert.match(restoredThread?.outcomeReason ?? "", /Slate route contract violation/);
		const restoredEpisode = restored.episodes.get(result.episode.id);
		assert.equal(restoredEpisode?.status, "failed");
		assert.equal(restoredEpisode?.logicalModel, "matrix");
		assert.equal(restoredEpisode?.requestedModel, "matrix-primary/primary");
		assert.equal(restoredEpisode?.model, "matrix-primary/primary");
		assert.equal(restoredEpisode?.effort, "max");
	});
});

for (const scenario of [
  "quit", "reload", "new", "resume", "fork", "partial reply", "double persistence failure",
  "provider name on quit", "provider name on reload", "shutdown handler on reload",
  "active quit", "active quit after retry", "active quit with save failure", "active quit with cleanup failure",
  "abort starting run", "abort later run", "active compaction", "late admission",
  "normal end", "idle abort", "idle compaction", "automatic compaction", "retry wait Escape",
] as const) {
  const providerName = scenario.startsWith("provider name");
  const handlerFailure = scenario === "shutdown handler on reload";
  const activeQuit = scenario.startsWith("active quit");
  const activeAbort = scenario === "abort starting run" || scenario === "abort later run" || scenario === "active compaction";
  const afterRetry = scenario === "active quit after retry";
  const lateAdmission = scenario === "late admission";
  const survives = scenario === "normal end" || scenario === "idle abort" || scenario === "idle compaction" ||
    scenario === "automatic compaction" || scenario === "retry wait Escape";
  const retryEscape = scenario === "retry wait Escape";
  const transition = scenario === "partial reply" || scenario === "double persistence failure" || scenario === "provider name on quit"
    ? "quit" : scenario === "provider name on reload" || scenario === "shutdown handler on reload" ? "reload" : scenario;
  test(`real Pi retires independent running and waiting actions on ${scenario}`, { timeout: 12_000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "slate-independent-host-"));
    const cwd = join(root, "project"), agentDir = join(root, "agent"), fixture = join(root, "fixture.ts");
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    mkdirSync(agentDir);
    const scope = globalThis as Record<symbol, unknown>;
    const state: { manager?: ThreadManager; ctx?: Parameters<ThreadManager["dispatchIndependent"]>[1] } = {};
    const slot = `slate-independent-host:${process.pid}:${transition}`;
    scope[Symbol.for(slot)] = state;
    const signals: AbortSignal[] = [], warnings: string[] = [], notices: string[] = [];
    const failedTool = "worker session disposal failed PROVIDER_MARK";
    const shutdownError = "WORKER_DIAG_01" + "x".repeat(1_000);
    const requested = deferred(), stopped = deferred(), workerExit = deferred();
    const closeEntered = deferred(), closeExit = deferred();
    const mainEntered = deferred(), mainExit = deferred();
    const executionSignals: AbortSignal[] = [];
    const mainSettlements: boolean[] = [];
    const compactionReasons: string[] = [];
    let mainCalls = 0;
    let mainRequest = false;
    let shutdown = false;
    const partial = scenario === "partial reply" || scenario === "double persistence failure";
    const previousAgent = process.env.PI_CODING_AGENT_DIR, previousOffline = process.env.PI_OFFLINE;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_OFFLINE = "1";
    t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { warnings.push(String(chunk)); return true; });
    t.after(() => {
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = previousOffline;
      delete scope[Symbol.for(slot)];
      rmSync(root, { recursive: true, force: true });
    });
    writeFileSync(join(cwd, ".pi", "slate.json"), JSON.stringify({ maxConcurrent: 1, workflow: { asyncThreadScheduling: true },
      router: { models: { include: [], add: [{ model: "fixture", capabilityRating: 50, costRating: 50, effort: "off",
        preferredProvider: "independent-host", providers: { "independent-host": "worker" }, guidelines: [], cautions: [] }] } } }));
    writeFileSync(fixture, `
import slate from ${JSON.stringify(resolve("extension/index.ts"))};
import { ThreadManager } from ${JSON.stringify(resolve("extension/threads.ts"))};
const state = (globalThis as any)[Symbol.for(${JSON.stringify(slot)})];
export default (pi: any) => {
  slate(pi);
  pi.on("session_start", (_event: any, ctx: any) => { state.ctx = ctx; });
  pi.on("agent_start", (_event: any, ctx: any) => state.execution?.(ctx.signal));
  pi.on("session_shutdown", () => state.shutdown?.());
  pi.on("agent_settled", event => state.settled(event.aborted));
  if (${lateAdmission}) pi.registerTool({ name: "late_admit", label: "Late admission", description: "Admit a worker after release.",
    parameters: { type: "object", properties: {} }, async execute() {
      await state.admit();
      return { content: [{ type: "text", text: "Worker admitted." }] };
    } });
  if (${scenario === "idle compaction" || scenario === "automatic compaction" || scenario === "active compaction"})
    pi.on("session_before_compact", event => {
      state.compaction(event.reason);
      return { compaction: { summary: "Fixture compaction", firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore } };
    });
  const original = ThreadManager.prototype.getConfig;
  ThreadManager.prototype.getConfig = function () {
    const value = original.call(this);
    if (value.workflow?.asyncThreadScheduling) state.manager = this;
    return value;
  };
};`);
    const model = { ...matrixModel("independent-host", "worker"), reasoning: false };
    Object.assign(state, {
      execution(signal: AbortSignal) { executionSignals.push(signal); },
      shutdown() { shutdown = true; },
      settled(aborted: boolean) { mainSettlements.push(aborted); },
      compaction(reason: string) { compactionReasons.push(reason); },
    });
    const stream: ProviderStreams["streamSimple"] = (selected, _context, options) => {
      if (mainRequest) {
        const request = ++mainCalls;
        const events = createAssistantMessageEventStream();
        const output = matrixMessage(selected, "text");
        if ((afterRetry || retryEscape) && request === 1) {
          output.stopReason = "error";
          output.errorMessage = "429 rate limit";
          events.push({ type: "error", reason: "error", error: output });
          events.end();
        } else if (lateAdmission) {
          output.stopReason = "toolUse";
          output.content = [{ type: "toolCall", id: "late-admission", name: "late_admit", arguments: {} }];
          events.push({ type: "done", reason: "toolUse", message: output });
          events.end();
        } else if (activeQuit) {
          output.stopReason = "toolUse";
          output.content = [{ type: "toolCall", id: "blocking-call", name: "thread",
            arguments: { timeLimitMinutes: 30, task: "Wait for the slot", description: "Wait for the slot", longDescription: "Run the fixture to verify the result.", model: "fixture", effort: "off", reason: "Check quit", type: "general" } }];
          events.push({ type: "done", reason: "toolUse", message: output });
          events.end();
        } else {
          mainEntered.resolve();
          if (scenario === "automatic compaction") output.usage.input = output.usage.totalTokens = 99_950;
          void mainExit.promise.then(() => {
            events.push({ type: "done", reason: "stop", message: output });
            events.end();
          });
        }
        return events;
      }
      assert.ok(options?.signal);
      signals.push(options.signal);
      options.signal.addEventListener("abort", () => stopped.resolve(), { once: true });
      const stream = createAssistantMessageEventStream();
      const output: AssistantMessage = {
        role: "assistant", content: [], api: selected.api, provider: selected.provider, model: selected.id,
        stopReason: "stop", timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      stream.push({ type: "start", partial: output });
      if (providerName && signals.length === 1) {
        output.stopReason = "toolUse";
        output.content = [{ type: "toolCall", id: "missing-tool", name: failedTool, arguments: {} }];
        stream.push({ type: "done", reason: "toolUse", message: output });
        stream.end();
        return stream;
      }
      if (partial) {
        const text = "unfinished reply retained";
        output.content = [{ type: "text", text: "" }];
        stream.push({ type: "text_start", contentIndex: 0, partial: output });
        output.content[0] = { type: "text", text };
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });
      }
      requested.resolve();
      void workerExit.promise.then(() => {
        if (partial) {
          output.stopReason = "aborted";
          stream.push({ type: "error", reason: "aborted", error: output });
        } else stream.push({ type: "done", reason: "stop", message: output });
        stream.end();
      });
      return stream;
    };
    const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
    modelRuntime.registerNativeProvider(createProvider({ id: model.provider, models: [model], api: { stream, streamSimple: stream }, auth: { apiKey: {
      name: model.provider, async check() { return { type: "api_key", source: "fixture" }; },
      async resolve() { return { auth: { apiKey: "offline" }, source: "fixture" }; },
    } } }));
    const factory: CreateAgentSessionRuntimeFactory = async (args) => {
      const services = await createAgentSessionServices({ cwd: args.cwd, agentDir, modelRuntime,
        settingsManager: SettingsManager.inMemory({ compaction: { enabled: scenario === "automatic compaction", keepRecentTokens: 8, reserveTokens: 100 }, retry: { enabled: afterRetry || retryEscape, maxRetries: 1, baseDelayMs: retryEscape ? 500 : 1 } }, { projectTrusted: true }),
        resourceLoaderOptions: { noExtensions: true, additionalExtensionPaths: [fixture] } });
      const result = await createAgentSessionFromServices({ ...args, services, model });
      await result.session.bindExtensions({ mode: "print" });
      return { ...result, services, diagnostics: services.diagnostics };
    };
    const outgoing = SessionManager.create(cwd, join(root, "sessions"));
    outgoing.appendMessage({ role: "user", content: "Persist the parent session.", timestamp: Date.now() });
    if (scenario === "idle compaction" || scenario === "automatic compaction" || scenario === "active compaction") {
      for (let i = 0; i < 3; i++) {
        outgoing.appendMessage(matrixMessage(model, "text"));
        outgoing.appendMessage({ role: "user", content: `Earlier question ${i}`, timestamp: Date.now() });
      }
    }
    const runtime = await createAgentSessionRuntime(factory, { cwd, agentDir, sessionManager: outgoing });
    let finished = false;
    let change: Promise<void> | undefined;
    let disposal: Promise<void> | undefined;
    let mainPrompt: Promise<void> | undefined;
    const disposeRuntime = () => disposal ??= runtime.dispose();
    try {
      assert.ok(state.manager && state.ctx, JSON.stringify(runtime.diagnostics));
      const owner = state.manager;
      const records = owner as unknown as { live: Map<string, unknown>; store: SlateStore; closeWorker(id: string, session: unknown): Promise<void> };
      if (handlerFailure) {
        const ext = join(root, "shutdown.mjs");
        writeFileSync(ext, `export default (pi) => {
  pi.on("session_shutdown", () => { throw new Error(${JSON.stringify(shutdownError)}); });
};`);
        Object.assign(owner, { resolveExtensions: () => ({ units: [], paths: [ext], toolNames: [] }) });
      }
      const opts = { timeLimitMinutes: 30, task: "hold worker", model: "fixture", effort: "off", reason: "offline fixture", type: "general" as const };
      const ctx = { ...state.ctx, hasUI: true, ui: { ...state.ctx.ui, notify(text: string) { notices.push(text); } } };
      if (scenario === "double persistence failure") {
        mkdirSync(join(cwd, ".pi", "slate", records.store.runtimeFolder, "episodes", "t1.e1.md"), { recursive: true });
        const save = records.store.save.bind(records.store);
        records.store.save = () => {
          if (records.store.threads.get("t1")?.status === "failed") throw new Error("quit terminal save fault");
          save();
        };
      }
      if (scenario === "quit") {
        const save = records.store.save.bind(records.store), close = records.closeWorker.bind(owner);
        records.store.save = () => {
          if (records.store.threads.get("t1")?.status === "cancelled") throw new Error("quit fixture save");
          save();
        };
        records.closeWorker = async (id, worker) => { await close(id, worker); throw new Error("quit fixture close"); };
      }
      const prompt = () => {
        mainRequest = true;
        mainPrompt = runtime.session.prompt("Run the main session fixture.");
        void mainPrompt.catch(() => {});
      };
      if (scenario === "abort starting run") {
        prompt();
        await within(mainEntered.promise, "main execution");
        mainRequest = false;
      }
      const running = await owner.dispatchIndependent(opts, ctx);
      await within(requested.promise, "independent provider handover");
      const worker = records.live.get(running.id) as typeof runtime.session;
      const realDispose = worker.dispose.bind(worker);
      const dispose = t.mock.method(worker, "dispose", () => {
        const result = realDispose();
        if (scenario === "quit") throw new Error("worker disposal fault");
        return result;
      });
      const emit = worker.extensionRunner.emit.bind(worker.extensionRunner);
      t.mock.method(worker.extensionRunner, "emit", async (event: Parameters<typeof emit>[0]) => {
        if (event.type === "session_shutdown") {
          if (scenario === "quit") throw new Error("worker shutdown callback fault");
          if (scenario === "new") { closeEntered.resolve(); await closeExit.promise; }
        }
        return emit(event);
      });
      if (lateAdmission) {
        const releaseTool = mainExit;
        let late: Awaited<ReturnType<ThreadManager["dispatchIndependent"]>> | undefined;
        Object.assign(state, { async admit() {
          mainEntered.resolve();
          await within(releaseTool.promise, "release the joined tool");
          late = await owner.dispatchIndependent(opts, ctx);
          assert.equal(records.store.threads.get(late.id)?.status, "queued");
        } });
        prompt();
        await within(mainEntered.promise, "the joined tool starts");
        change = runtime.session.abort();
        await within(stopped.promise, "initial stop reaches the slot holder");
        releaseTool.resolve();
        await within(change, "settlement joins the late admission");
        assert.ok(late);
        await assert.rejects(late.terminal, /cancelled because the main run was aborted/);
        assert.deepEqual(mainSettlements, [true]);
        workerExit.resolve();
        await assert.rejects(running.terminal, /cancelled because the main run was aborted/);
        return;
      }
      if (survives) {
        if (scenario === "idle abort") await runtime.session.abort();
        else if (scenario === "idle compaction") await runtime.session.compact();
        else {
          if (retryEscape) runtime.session.subscribe(event => {
            if (event.type === "auto_retry_start") queueMicrotask(() => runtime.session.abortRetry());
          });
          prompt();
          mainExit.resolve();
          await within(mainPrompt!, "the main run settles without an abort");
          assert.deepEqual(mainSettlements, [false]);
          assert.equal(mainCalls, 1);
        }
        assert.equal(signals[0]?.aborted, false);
        assert.equal(owner.occupancy().running.length, 1);
        assert.deepEqual(compactionReasons, scenario === "idle compaction" ? ["manual"] : scenario === "automatic compaction" ? ["threshold"] : []);
        return;
      }
      if (activeQuit || activeAbort) {
        if (scenario === "active quit with save failure") {
          const save = records.store.save.bind(records.store);
          records.store.save = () => {
            if (records.store.threads.get(running.id)?.status === "cancelled") throw new Error("active quit save fault");
            save();
          };
        }
        t.mock.method(worker.extensionRunner, "emit", async (event: Parameters<typeof emit>[0]) => {
          if (event.type === "session_shutdown") {
            closeEntered.resolve();
            await closeExit.promise;
            if (scenario === "active quit with cleanup failure") throw new Error("active quit cleanup fault");
          }
          return emit(event);
        });
        const waiting = activeAbort ? await owner.dispatchIndependent(opts, ctx) : undefined;
        if (scenario !== "abort starting run") prompt();
        if (activeQuit) {
          await waitUntil(() => owner.occupancy().waiting === 1, "blocking thread to wait for the only slot");
          assert.equal(mainCalls, afterRetry ? 2 : 1);
          assert.equal(new Set(executionSignals).size, afterRetry ? 2 : 1);
          change = disposeRuntime().then(() => { finished = true; });
        } else {
          await within(mainEntered.promise, "main execution");
          change = scenario === "active compaction"
            ? runtime.session.compact().then(() => assert.deepEqual(compactionReasons, ["manual"]))
            : runtime.session.abort();
        }
        await within(stopped.promise, "main abort to stop the independent worker before shutdown");
        assert.equal(shutdown, false);
        if (waiting) {
          await assert.rejects(waiting.terminal, /cancelled because the main run was aborted/);
          assert.equal(records.store.threads.get(waiting.id)?.outcomeReason, "cancelled because the main run was aborted");
        }
        workerExit.resolve();
        mainExit.resolve();
        await within(closeEntered.promise, "worker cleanup after main abort");
        assert.equal(finished, false);
        assert.equal(shutdown, false);
        closeExit.resolve();
        await within(change, "active quit or abort to finish");
        await assert.rejects(running.terminal, /cancelled because the main run was aborted/);
        assert.equal(records.store.threads.get(running.id)?.outcomeReason, "cancelled because the main run was aborted");
        if (activeQuit) assert.equal(shutdown, true);
        if (scenario === "active quit with save failure") assert.match(warnings.join(""), /save cancelled state failed: active quit save fault/);
        if (scenario === "active quit with cleanup failure") assert.match(warnings.join(""), /worker extension shutdown failed: active quit cleanup fault/);
        return;
      }
      const waiting = await owner.dispatchIndependent(opts, ctx);
      const path = outgoing.getSessionFile()!, leaf = outgoing.getLeafId()!;
      const parentStates = SessionManager.open(path).getBranch().filter((entry) => entry.type === "custom" && entry.customType === "slate-state");
      const operations = {
        quit: disposeRuntime, reload: () => runtime.session.reload(), new: () => runtime.newSession(),
        resume: () => runtime.switchSession(path), fork: () => runtime.fork(leaf, { position: "at" }),
      };
      assert.ok(transition in operations);
      change = operations[transition as keyof typeof operations]().then(() => { finished = true; });
      await within(stopped.promise, "owner stop at the provider");
      await assert.rejects(owner.dispatchIndependent(opts, ctx), /teardown/);
      await assert.rejects(waiting.terminal, /cancelled during session teardown/);
      assert.equal(await waiting.start, undefined);
      assert.equal(records.store.threads.get(waiting.id)?.status, "cancelled");
      assert.equal(finished, false);
      assert.equal(state.manager, owner);
      workerExit.resolve();
      if (scenario === "new") {
        await within(closeEntered.promise, "real worker shutdown");
        assert.equal(finished, false);
        assert.equal(dispose.mock.callCount(), 0);
        closeExit.resolve();
      }
      await within(change, "retirement and replacement");
      assert.equal(dispose.mock.callCount(), 1, "retirement disposes the real worker");
      if (scenario === "double persistence failure") {
        const disk = SessionManager.open(path).getBranch().filter((e) => e.type === "custom" && e.customType === "slate-state").at(-1);
        assert.ok(disk?.type === "custom");
        assert.equal((disk.data as { threads: { status: string }[] }).threads[0]?.status, "running");
        assert.match(records.store.threads.get(running.id)?.outcomeReason ?? "", /failure episode persistence failed/);
        assert.equal(notices.length, 0);
        assert.match(warnings.join("\n"), /thread t1: save terminal state failed: quit terminal save fault.*Unsaved state: failed.*failure episode persistence failed/);
        assert.deepEqual(warnings, [
          'Converted ratings for "fixture": capability 41, cost $32.16.\n',
          "slate: thread t1: save terminal state failed: quit terminal save fault. Unsaved state: failed. failure episode persistence failed: slate refused an artifact file because that path is not a regular file.\n",
        ]);
        return;
      }
      if (scenario === "partial reply") {
        const result = await running.terminal;
        assert.equal(result.thread.status, "failed");
        assert.ok(result.thread.episodeId);
        assert.match(readFileSync(result.episode.file, "utf8"), /final assistant text, stop reason=aborted[\s\S]*unfinished reply retained/);
        return;
      }
      if (providerName) {
        const result = await running.terminal;
        assert.equal(signals.length, 2);
        assert.equal(result.thread.status, "failed");
        assert.deepEqual(result.warnings.filter((text) => text.includes("PROVIDER_MARK")), [
          `slate: completed tool calls failed: ${failedTool} (1).`,
        ]);
        assert.deepEqual(warnings, transition === "quit" ? ['Converted ratings for "fixture": capability 41, cost $32.16.\n'] : ['Converted ratings for "fixture": capability 41, cost $32.16.\n', 'Converted ratings for "fixture": capability 41, cost $32.16.\n']);
        assert.deepEqual(notices, []);
        return;
      }
      await assert.rejects(running.terminal, transition === "quit" ? /quit fixture close/ : /cancelled during session teardown/);
      await assert.rejects(owner.dispatchIndependent(opts, ctx), /teardown/);
      assert.equal(records.live.size, 0);
      assert.equal(signals.length, 1);
      const disk = SessionManager.open(path).getBranch().filter((e) => e.type === "custom" && e.customType === "slate-state").at(-1);
      assert.ok(disk?.type === "custom");
      const states = (disk.data as { threads: { status: string; outcomeReason: string }[] }).threads;
      assert.partialDeepStrictEqual(states[1], { status: "cancelled", outcomeReason: "cancelled during session teardown" });
      assert.equal(states[0]?.status, transition === "quit" ? "running" : "cancelled");
      if (transition === "quit") {
        assert.equal(notices.length, 0);
        assert.ok(warnings.some((text) => /thread t1: save cancelled state failed: quit fixture save/.test(text)));
        assert.ok(warnings.some((text) => /thread t1: close worker failed: quit fixture close/.test(text)));
        assert.equal(warnings.filter((text) => text === "slate: thread t1: worker extension shutdown failed: worker shutdown callback fault.\n").length, 1);
        assert.equal(warnings.filter((text) => text === "slate: thread t1: worker session disposal failed: worker disposal fault.\n").length, 1);
        assert.deepEqual(warnings, [
          'Converted ratings for "fixture": capability 41, cost $32.16.\n',
          "slate: thread t1: save cancelled state failed: quit fixture save. Unsaved state: cancelled.\n",
          "slate: thread t1: worker extension shutdown failed: worker shutdown callback fault.\n",
          "slate: thread t1: worker session disposal failed: worker disposal fault.\n",
          "slate: thread t1: close worker failed: quit fixture close.\n",
        ]);
      } else {
        if (handlerFailure) {
          assert.deepEqual(notices, ["slate: thread t1: worker extension shutdown failed: WORKER_DIAG_01" + "x".repeat(186) + "…."]);
          assert.deepEqual(warnings, ['Converted ratings for "fixture": capability 41, cost $32.16.\n', 'Converted ratings for "fixture": capability 41, cost $32.16.\n']);
        }
        assert.notEqual(state.manager, owner);
        const successor = state.manager as unknown as typeof records;
        assert.equal(successor.live.size, 0);
        const restored = [...successor.store.threads.values()];
        assert.deepEqual(restored.map((thread) => thread.status), transition === "new" ? [] : transition === "reload" ? ["cancelled", "cancelled"] : ["failed", "failed"]);
        if (transition === "fork" || transition === "resume") assert.ok(restored.every((thread) => thread.outcomeReason === "the session ended before the action finished"));
        if (transition === "fork") {
          const forkFile = runtime.session.sessionManager.getSessionFile()!;
          assert.notEqual(forkFile, path);
          const copied = SessionManager.open(forkFile).getEntries().filter((entry) => entry.type === "custom" && entry.customType === "slate-state");
          assert.deepEqual(copied, parentStates, "the successor file contains only the copied Slate states");
        }
      }
    } finally {
      mainExit.resolve();
      workerExit.resolve();
      closeExit.resolve();
      try {
        if (change !== undefined) await within(change.catch(() => {}), "fixture transition");
        if (mainPrompt !== undefined) await within(mainPrompt.catch(() => {}), "main prompt");
      } finally {
        await within(disposeRuntime(), "fixture disposal");
      }
    }
  });
}

for (const terminalCase of ["original", "equivalent result without details", "manual abort", "hard screen", "normal screen", "overlap screen", "replacement screen"] as const)
test(terminalCase.endsWith("screen") ? `real Pi reset notice on the active screen: ${terminalCase}` :
	`real Pi hard handoff: ${terminalCase === "manual abort" ? "terminal /compact aborts an unstored reset" : `terminal queues input until the reset is stored${terminalCase === "original" ? "" : ` (${terminalCase})`}`}`, { timeout: 22_000 }, t => {
	const screen = terminalCase.endsWith("screen");
	const overlap = terminalCase === "overlap screen";
	const replacement = terminalCase === "replacement screen";
	const kind = terminalCase === "normal screen" || overlap ? "normal" : "hard";
	let tmux: string | undefined;
	if (screen) {
		if (process.platform !== "linux" && process.platform !== "darwin") { t.skip("tmux screen checks require Linux or macOS"); return; }
		for (const tool of ["tmux", "python3"]) {
			const lookup = spawnSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8", timeout: 2000 });
			if (lookup.status !== 0) {
				if (/^(true|1|yes|on)$/i.test(process.env.CI?.trim() ?? "")) assert.fail(`tmux screen checks require ${tool} in CI`);
				t.skip(`tmux screen checks require ${tool}`); return;
			}
			if (tool === "tmux") tmux = lookup.stdout.trim();
		}
	}
	const root = mkdtempSync(join(tmpdir(), "slate-reset-terminal-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agent = join(root, "agent");
	mkdirSync(agent);
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ compaction: { enabled: false, keepRecentTokens: 8 } }));
	writeFileSync(join(agent, "slate.json"), JSON.stringify({ orchestratorModeDefault: true }));
	const sm = SessionManager.create(root, join(root, "sessions"));
	const usage = { input: 100, output: 10, totalTokens: 110, cacheRead: 0, cacheWrite: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	for (let i = 0; i < 3; i++) {
		sm.appendMessage({ role: "user", content: `EARLIER_TERMINAL_${i}`, timestamp: Date.now() });
		sm.appendMessage({ role: "assistant", api: "queue-api", provider: "queue-test", model: "fixture",
			content: [{ type: "text", text: "Earlier reply" }], stopReason: "stop", timestamp: Date.now(), usage });
	}
	sm.appendCustomEntry("slate-state", { format: "single-action-v1", orchestratorMode: true, paused: true, pauseReason: "context-budget" });
	if (terminalCase === "manual abort") sm.appendCustomEntry("slate-handoff-purpose", { sessionId: sm.getSessionId(), purpose: "track-boundary" });
	const fixture = join(root, "queue.ts");
	writeFileSync(fixture, `
import { watch, appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createAssistantMessageEventStream } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
export default (pi) => {
  let overlapStarted;
  pi.registerProvider("queue-test", { baseUrl: "http://127.0.0.1:9", api: "queue-api", apiKey: "fixture",
    models: [{ id: "fixture", name: "Queue fixture", reasoning: false, input: ["text"], contextWindow: 100000,
      maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, ctx) {
      const input = JSON.stringify(ctx.messages.filter(m => m.role !== "system").map(m => m.content));
      appendFileSync("requests.jsonl", input + "\\n");
      const stream = createAssistantMessageEventStream();
      const overlapInput = ${overlap} && input.includes("TERMINAL_OVERLAP_INPUT");
      const brief = ${kind === "normal"} && !overlapInput && input.includes("The user requested a handoff") && !input.includes("fixture brief");
      const reply = { role: "assistant", provider: model.provider, model: model.id, api: model.api,
        content: brief ? [{ type: "toolCall", id: "fixture-handoff", name: "handoff", arguments: { brief: "fixture brief" } }]
          : [{ type: "text", text: overlapInput ? "Overlap reply" : "Terminal reply" }],
        stopReason: brief ? "toolUse" : "stop", timestamp: Date.now(), usage: ${JSON.stringify(usage)} };
      const send = () => { stream.push({ type: "done", reason: reply.stopReason, message: reply }); stream.end(); };
      if (overlapInput || (${screen && !overlap} && input.includes("The conversation history before this point was compacted"))) {
        const watcher = watch(".", (_kind, file) => {
          if (file === "reply") { watcher.close(); send(); }
        });
        writeFileSync("next-run", "");
        if (overlapInput) overlapStarted();
      } else queueMicrotask(send);
      return stream;
    }
  });
  pi.on("session_compact", event => {
    if (event.compactionEntry.summary === "Terminal ordinary compaction") process.stderr.write("ORDINARY_STORED\\n");
  });
  pi.on("session_before_compact", async (event, ctx) => {
    if (event.customInstructions === "Terminal ordinary compaction") {
      writeFileSync("before-ordinary.jsonl", readFileSync(ctx.sessionManager.getSessionFile()));
      return { compaction: { summary: event.customInstructions, firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
    }
    if (!event.customInstructions?.startsWith("slate-${kind}-handoff:")) return;
    event.signal.addEventListener("abort", () => process.stderr.write("RESET_ABORTED\\n"), { once: true });
    await new Promise(resolve => {
      const watcher = watch(".", (_kind, file) => {
        if (file === "release") { watcher.close(); resolve(); }
      });
      if (${screen}) writeFileSync("hold", "");
      else process.stderr.write("HOLD_FOR_QUEUE\\n");
    });
    if (${overlap}) {
      await new Promise(resolve => {
        overlapStarted = resolve;
        pi.sendMessage({ customType: "fixture-overlap", content: "TERMINAL_OVERLAP_INPUT", display: false }, { triggerTurn: true });
      });
    }
    if (${replacement}) return { compaction: {
      summary: "Terminal replacement compaction",
      firstKeptEntryId: null, tokensBefore: event.preparation.tokensBefore,
    } };
    if (${terminalCase === "hard screen"}) {
      const sm = ctx.sessionManager;
      const save = sm.appendCustomEntry;
      sm.appendCustomEntry = function (type, data) {
        if (type === "slate-state" && !data.paused) {
          sm.appendCustomEntry = save;
          throw new Error("SCREEN_SAVE_FAULT");
        }
        return save.call(this, type, data);
      };
    }
    if (${terminalCase === "equivalent result without details"}) return { compaction: {
      summary: "A hard handoff reset the conversation in this session. This is an abnormal situation.\\n\\nHandoff purpose: user-request.\\n\\nCheck your Slate records before continuing. The records may be incomplete.\\n\\n${resetLookup}\\n\\nHandoff brief:\\nEarlier reply",
      firstKeptEntryId: null, tokensBefore: event.preparation.tokensBefore,
    } };
  });
};`);
	const controller = String.raw`
import errno, fcntl, os, pathlib, pty, select, signal, struct, sys, termios, time
pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 160, 0, 0))
    os.execv(sys.argv[2], sys.argv[2:])
received = b""
deadline = time.monotonic() + 9
def await_output(marker):
    global received
    while marker not in received:
        left = deadline - time.monotonic()
        assert left > 0 and select.select([fd], [], [], left)[0], marker
        try:
            chunk = os.read(fd, 65536)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            chunk = b""
        assert chunk, marker
        received += chunk
        if b"\x1b[>q" in chunk:
            os.write(fd, b"\x1bP>|xterm\x1b\\")
try:
    await_output(b"PAUSED")
    os.write(fd, b"/slate handoff --hard\r")
    await_output(b"HOLD_FOR_QUEUE")
    if sys.argv[1] == "manual abort":
        os.write(fd, b"/compact Terminal ordinary compaction\r")
        await_output(b"RESET_ABORTED")
        assert not pathlib.Path("requests.jsonl").exists()
        pathlib.Path("release").touch()
        await_output(b"hard handoff compaction error: Error: Compaction cancelled")
        await_output(b"Retry compaction after it ends")
        os.write(fd, b"/compact Terminal ordinary compaction\r")
        await_output(b"ORDINARY_STORED")
        assert b"hard handoff reset complete" not in received
    else:
        os.write(fd, b"TERMINAL_QUEUE_INPUT\r")
        await_output(b"Queued message for after compaction")
        assert not pathlib.Path("requests.jsonl").exists()
        pathlib.Path("release").touch()
        await_output(b"Terminal reply")
except BaseException:
    sys.stderr.buffer.write(received[-16000:])
    raise
finally:
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    os.waitpid(pid, 0)
    os.close(fd)
`;
	const file = sm.getSessionFile()!;
	const before = readFileSync(file, "utf8");
	const piArgs = [process.execPath, resolve("node_modules/.bin/pi"), "--no-extensions", "-e", resolve("extension/index.ts"),
		"-e", fixture, "--model", "queue-test/fixture", "--session", file];
	const result = spawnSync("python3", [...(screen
		? [resolve("test/fixtures/reset-notice-screen.py"), tmux!, terminalCase]
		: ["-c", controller, terminalCase]), ...piArgs], {
		cwd: root, encoding: "utf8", timeout: 17_000,
		env: { ...(screen ? { PATH: process.env.PATH, LANG: "C.UTF-8" } : process.env),
			HOME: root, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", TERM: "xterm-256color" },
	});
	assert.equal(result.status, 0, `${result.error ?? ""} ${result.stderr}`);
	if (screen) {
		const rows = readFileSync(join(root, "requests.jsonl"), "utf8").trim().split("\n");
		if (overlap) {
			assert.match(rows[1]!, /TERMINAL_OVERLAP_INPUT/);
			assert.match(rows[1]!, /EARLIER_TERMINAL_/);
			assert.doesNotMatch(rows[1]!, /A normal handoff reset/);
		} else {
			assert.match(rows.at(-1)!, replacement ? /Terminal replacement compaction/ : new RegExp(`A ${kind} handoff reset`));
			assert.doesNotMatch(rows.at(-1)!, /EARLIER_TERMINAL_/);
			if (terminalCase === "hard screen") assert.match(rows.at(-1)!, /TERMINAL_QUEUE_INPUT/);
			if (replacement) {
				assert.equal(rows.length, 1);
				assert.match(rows[0]!, /TERMINAL_AFTER_REPLACEMENT/);
			}
		}
		return;
	}
	if (terminalCase === "manual abort") {
		const originalEntries = before.trim().split("\n").map(line => JSON.parse(line));
		const beforeOrdinary = readFileSync(join(root, "before-ordinary.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
		assert.deepEqual(beforeOrdinary.filter(entry => entry.type !== "thinking_level_change"), originalEntries);
		const compactions = SessionManager.open(file).getEntries().filter(entry => entry.type === "compaction");
		assert.deepEqual(compactions.map(entry => entry.summary), ["Terminal ordinary compaction"]);
		assert.equal(existsSync(join(root, "requests.jsonl")), false);
		return;
	}
	const requests = readFileSync(join(root, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
	assert.match(JSON.stringify(requests[0][0]), /The conversation history before this point was compacted.*A hard handoff reset/);
	assert.doesNotMatch(JSON.stringify(requests[0]), /EARLIER_TERMINAL_/);
	assert.match(JSON.stringify(requests[0].slice(1)), /TERMINAL_QUEUE_INPUT/);
	if (terminalCase === "equivalent result without details") {
		const stored = SessionManager.open(file).getEntries().find(entry => entry.type === "compaction");
		assert.ok(stored);
		assert.equal(stored.details, undefined);
		assert.equal(stored.firstKeptEntryId, stored.id);
	}
});

for (const scenario of ["user-request", "context-budget", "track-boundary", "post-check", "empty brief", "ordinary compaction", "small", "cancel", "abort", "write error", "plain result", "other summary", "kept message", "save error", "writes and run fail", "ordinary while reset waits for idle", "overflow while reset compacts", "threshold save fault before storage", "threshold save fault after storage", "threshold after verification", "own preparation fault", "tree moves before kickoff", "ordinary admitted before reset", "reminder", "recovery", "budget again", "tree return and fork", "commands released"] as const) {
	test(`real Pi hard handoff: ${scenario}`, { timeout: 12_000 }, async t => {
		const root = mkdtempSync(join(tmpdir(), "slate-hard-handoff-host-"));
		const agentDir = join(root, "agent");
		mkdirSync(agentDir);
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		t.after(() => {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
		});
		const usePause = scenario !== "user-request" && scenario !== "empty brief" && scenario !== "ordinary compaction" && scenario !== "threshold save fault before storage";
		const retry = { enabled: scenario === "recovery", maxRetries: 0, baseDelayMs: 0 };
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry }));
		writeFileSync(join(agentDir, "slate.json"), JSON.stringify({
			orchestratorModeDefault: true,
			contextBudget: { tokens: scenario === "budget again" ? 50_000 : 800_000 },
			...(scenario === "reminder" ? { writing: { remindTurns: 1, remindOnFinding: false } } : {}),
			...(scenario === "recovery" ? { router: { models: { include: [], add: [{
				model: "reset", capabilityRating: 73, costRating: 50, effort: "high", guidelines: [], cautions: [],
				preferredProvider: "reset-test", providers: { "reset-test": "fixture", "reset-fallback": "alternate" },
			}] } } } : {}),
		}));
		const entered = deferred();
		const allow = deferred();
		const notices: string[] = [];
		const statuses: string[] = [];
		const waitingOverlap = scenario === "ordinary while reset waits for idle";
		const compactingOverlap = scenario === "overflow while reset compacts";
		const thresholdBefore = scenario === "threshold save fault before storage";
		const thresholdAfter = scenario === "threshold save fault after storage" || scenario === "threshold after verification";
		const thresholdCase = thresholdBefore || thresholdAfter;
		const admitted = scenario === "ordinary admitted before reset";
		const overflowFinished = deferred();
		let thresholdEnd: { aborted: boolean; stored: boolean } | undefined;
		let pauseSaves = 0;
		let pauseMessages = 0;
		let ownCancelled = false;
		let moved: Promise<{ cancelled: boolean }> | undefined;
		let overflowCancelled = false;
		const plainIdleWait = deferred();
		const providerEntered = deferred();
		const fallbackEntered = deferred();
		const reply = deferred();
		const runDenied = deferred();
		const model = {
			provider: "reset-test", api: "reset-test-api", id: "fixture", name: "fixture", baseUrl: "http://127.0.0.1:9",
			reasoning: true, input: ["text"], contextWindow: 1_000_000, maxTokens: 1024,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		} satisfies Model<string>;
		const fallback = { ...model, provider: "reset-fallback", api: "reset-fallback-api", id: "alternate" };
		const requests: { messages: string[]; system: string; provider: string }[] = [];
		function answer(text: string): AssistantMessage {
			return {
				role: "assistant", api: model.api, provider: model.provider, model: model.id,
				content: text ? [{ type: "text", text }] : [], stopReason: "stop", timestamp: Date.now(),
				usage: { input: 100, output: 10, totalTokens: 110, cacheRead: 0, cacheWrite: 0,
					cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 } },
			};
		}
		const stream: ProviderStreams["stream"] = (selected, context) => {
			const text = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content)
				? content.map(block => block.text ?? "").join("\n") : "";
			requests.push({
				messages: context.messages.filter(m => m.role !== "system").map(m => text(m.content)),
				system: context.messages.filter(m => m.role === "system").map(m => text(m.content)).join("\n"),
				provider: selected.provider,
			});
			if (selected.provider === fallback.provider) fallbackEntered.resolve();
			const output = createAssistantMessageEventStream();
			const complete = () => {
				const message = { ...answer("Provider response"), provider: selected.provider, api: selected.api, model: selected.id };
				if (scenario === "budget again") {
					const input = requests.length === 1 ? 0 : 60_000;
					message.usage = { ...message.usage, input, output: 0, totalTokens: input };
				}
				if (scenario === "recovery" && requests.length === 1) {
					message.content = [];
					message.stopReason = "error";
					message.errorMessage = "503 service unavailable";
					output.push({ type: "error", reason: "error", error: message });
				} else output.push({ type: "done", reason: "stop", message });
				output.end();
			};
			if (armed && (scenario === "save error")) {
				providerEntered.resolve();
				void reply.promise.then(complete);
			} else queueMicrotask(complete);
			return output;
		};
		const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
		for (const route of [model, fallback]) modelRuntime.registerNativeProvider(createProvider({ id: route.provider, models: [route], api: { stream, streamSimple: stream }, auth: { apiKey: {
			name: "fixture", async check() { return { type: "api_key", source: "fixture" }; },
			async resolve() { return { auth: { apiKey: "fixture" }, source: "fixture" }; },
		} } }));
		let starts = 0;
		let shutdowns = 0;
		let armed = true;
		let kickoffRequests = 0;
		let admissionBeforeStorage: string | undefined;
		const fixture = resolve("extension/index.ts");
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd, agentDir, modelRuntime,
				settingsManager: SettingsManager.inMemory({ retry, compaction: {
					enabled: false, keepRecentTokens: scenario === "small" ? 20_000 : 8,
				} }, { projectTrusted: true }),
				resourceLoaderOptions: { noExtensions: true, additionalExtensionPaths: [fixture], extensionFactories: [{
					name: "observe-reset", factory(pi) {
						pi.on("session_start", () => { starts++; });
						pi.on("session_shutdown", () => { shutdowns++; });
						pi.on("message_start", event => {
							if (event.message.role === "custom" && event.message.customType === "slate-hard-handoff") kickoffRequests++;
						});
						pi.on("session_compact", async event => {
							if (!thresholdAfter || event.reason !== "manual") return;
							// Give Pi enough new messages to prepare another compaction.
							seed("AFTER_RESET_");
							await threshold();
						});
						pi.on("session_before_compact", async (event, ctx) => {
							if (!armed) return;
							if (admitted && event.customInstructions === "Already admitted") {
								entered.resolve();
								await within(allow.promise, "release admitted compaction");
								return { compaction: { summary: "Admitted ordinary summary", firstKeptEntryId: null as unknown as string, tokensBefore: event.preparation.tokensBefore } };
							}
							if (!event.customInstructions?.startsWith("slate-hard-handoff:")) return;
							if (compactingOverlap || thresholdBefore) {
								entered.resolve();
								await within(allow.promise, "release the reset compaction");
							}
							switch (scenario) {
								case "context-budget": {
									const input = await session.extensionRunner.emitInput("Probe prompt admission before storage", undefined, "interactive");
									admissionBeforeStorage = input.action;
									entered.resolve();
									await allow.promise;
									return;
								}
								case "cancel": return { cancel: true };
								case "abort": assert.equal(ctx.isIdle(), false); session.abortCompaction(); return;
								case "plain result": return {};
								case "other summary":
								case "kept message": {
									const { preparation } = event;
									const summary = scenario === "other summary" ? "Other summary" :
										"A hard handoff reset the conversation in this session. This is an abnormal situation.\n\nHandoff purpose: post-check.\n\nFocus: Inspect records\n\nCheck your Slate records before continuing. The records may be incomplete.\n\n" + resetLookup + "\n\nHandoff brief:\nLatest usable brief";
									return { compaction: { summary, firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } };
								}
							}
							return undefined;
						});
					},
				}] },
			});
			const created = await createAgentSessionFromServices({ services, model, sessionManager, sessionStartEvent, thinkingLevel: "high" });
			return { ...created, services, diagnostics: services.diagnostics };
		};
		const open = async (sm: SessionManager) => {
			const host = await createAgentSessionRuntime(createRuntime, { cwd: root, agentDir, sessionManager: sm });
			const unsupported = async (): Promise<never> => { throw new Error("unexpected session replacement"); };
			const bind = async (active: typeof host.session) => {
				assert.ok(active.extensionRunner);
				await active.bindExtensions({ mode: "tui", uiContext: {
					hasUI: true, notify: (text: string) => notices.push(text), setWidget() {}, setStatus: (_key: string, value?: string) => statuses.push(value ?? ""),
				} as unknown as Parameters<typeof active.bindExtensions>[0]["uiContext"], commandContextActions: {
					waitForIdle: () => {
						plainIdleWait.resolve();
						return waitingOverlap ? within(allow.promise, "release the hard handoff idle wait") : active.waitForIdle();
					},
					newSession: unsupported,
					fork: unsupported, switchSession: unsupported, reload: unsupported, navigateTree: unsupported,
				} });
			};
			host.setRebindSession(bind);
			await bind(host.session);
			return host;
		};
		const sm = SessionManager.create(root, join(root, "sessions"));
		const seed = (prefix = "EARLIER_") => {
			for (const [i, reply] of ["Old answer", "Latest usable brief", ""].entries()) {
				sm.appendMessage({ role: "user", content: prefix + i + (scenario === "empty brief" ? " word".repeat(32) : ""), timestamp: Date.now() });
				sm.appendMessage(answer(scenario === "empty brief" ? "" : reply));
			}
		};
		const episodeDir = join(root, ".pi", "slate", "episodes");
		mkdirSync(episodeDir, { recursive: true });
		const episodeFile = join(episodeDir, "t1.e1.md");
		writeFileSync(episodeFile, "record contents\n");
		const sessionId = sm.getSessionId();
		const currentChange = `change-20261220T122632Z-${"0".repeat(32)}`;
		if (scenario === "post-check") mkdirSync(join(root, "slate-changes", currentChange), { recursive: true });
		if (usePause) seed();
		if (usePause) {
			sm.appendCustomEntry("slate-state", { format: "single-action-v1", orchestratorMode: true, paused: true,
				pauseReason: "context-budget", threadSeq: 1, workerCostUsd: 22, carriedCostUsd: 11,
				...(scenario === "post-check" ? { currentChange, changeOwnerSessionId: sessionId } : {}),
				threads: [{ id: "t1", type: "general", status: "successful", name: "Retained thread", episodeId: "t1.e1", createdAt: 1, updatedAt: 1 }],
				episodes: [{ id: "t1.e1", threadId: "t1", file: episodeFile, task: "Retained episode", status: "ok", createdAt: 1 }] });
			const savedPurpose = scenario === "context-budget" ? scenario :
				["track-boundary", "ordinary admitted before reset", "small", "cancel", "abort", "write error", "plain result", "other summary", "kept message"].includes(scenario) ? "track-boundary" : "post-check";
			sm.appendCustomEntry("slate-handoff-purpose", { sessionId, purpose: savedPurpose });
		}
		const host = await open(sm);
		const session = host.session;
		if (!usePause) seed();
		const beforeResetSnapshot = sm.getBranch().findLast(e => e.type === "custom" && e.customType === "slate-state");
		if (scenario === "user-request") assert.equal(beforeResetSnapshot, undefined);
		if (scenario === "post-check") {
			const selected = sm.getBranch().filter(e => e.type === "message").at(-2)!;
			assert.equal((await session.navigateTree(selected.id)).cancelled, false);
			assert.ok(!sm.getBranch().some(e => e.type === "custom" && e.customType === "slate-state"));
			sm.appendCustomEntry("slate-handoff-purpose", { sessionId, purpose: "post-check" });
		}
		if (scenario === "ordinary compaction") {
			const ordinary = await session.compact("Ordinary compaction before reset");
			assert.match(ordinary.summary, /Provider response/);
			assert.ok(!ordinary.summary.includes("hard handoff"));
			seed();
			requests.length = 0;
		}
		const file = sm.getSessionFile()!;
		const before = readFileSync(file, "utf8");
		const state = () => sm.getBranch().findLast(e => e.type === "custom" && e.customType === "slate-state");
		const detailedState = () => (state() as { data?: import("../extension/state.ts").SlateSnapshot } | undefined)?.data;
		if (scenario === "context-budget") {
			const append = sm.appendCompaction.bind(sm);
			t.mock.method(sm, "appendCompaction", (...args: Parameters<typeof append>) => {
				assert.match(statuses.at(-1)!, /PAUSED/, "pause remains until pi stores the reset");
				return append(...args);
			});
		}
		if (scenario === "write error") t.mock.method(sm, "appendCompaction", () => { throw new Error("compaction write denied"); });
		if (scenario === "writes and run fail") {
			const send = session.sendCustomMessage.bind(session);
			t.mock.method(session, "sendCustomMessage", async (...args: Parameters<typeof send>) => {
				if (args[0].customType === "slate-hard-handoff") {
					runDenied.resolve();
					throw new Error("run setup denied");
				}
				return send(...args);
			});
		}
		if (scenario === "save error" || scenario === "writes and run fail") {
			const append = sm.appendCustomEntry.bind(sm);
			t.mock.method(sm, "appendCustomEntry", (type: string, data: unknown) => {
				if (type === "slate-state") throw new Error("state write denied");
				if (scenario === "writes and run fail" && type === "slate-handoff-purpose") throw new Error("purpose write denied");
				return append(type, data);
			});
		}
		const threshold = () => (session as unknown as {
			_runAutoCompaction(reason: "threshold", willRetry: false): Promise<boolean>;
		})._runAutoCompaction("threshold", false);
		if (thresholdCase) {
			const append = sm.appendCustomEntry.bind(sm);
			t.mock.method(sm, "appendCustomEntry", (type: string, data: unknown) => {
				if (type === "slate-state" && (data as { paused: boolean }).paused) {
					pauseSaves++;
					if (pauseSaves === 1 && scenario !== "threshold after verification") throw new Error("threshold pause write denied");
				}
				return append(type, data);
			});
			const send = session.sendCustomMessage.bind(session);
			t.mock.method(session, "sendCustomMessage", (...args: Parameters<typeof send>) => {
				if (args[0].customType === "slate-pause") pauseMessages++;
				return send(...args);
			});
		}
		let queued: Promise<void> | undefined;
		const unsub = session.subscribe(event => {
			if (event.type === "compaction_start" && event.reason === "manual" && scenario === "own preparation fault") {
				t.mock.method(sm, "getEntries", () => { throw new Error("entry count unavailable"); }, { times: 1 });
			}
			if (event.type === "compaction_end" && event.reason === "manual" && scenario === "own preparation fault") {
				ownCancelled = event.aborted && event.result === undefined;
			}
			if (event.type === "compaction_end" && event.reason === "threshold") {
				thresholdEnd = { aborted: event.aborted, stored: event.result !== undefined };
			}
			if (event.type === "compaction_end" && event.reason === "manual" && scenario === "tree moves before kickoff") {
				const target = sm.getBranch().find(entry => entry.type === "message" && entry.message.role === "assistant")!;
				moved = session.navigateTree(target.id);
			}
			if (compactingOverlap && event.type === "compaction_end" && event.reason === "overflow") {
				overflowCancelled = event.aborted && event.result === undefined;
				overflowFinished.resolve();
			}
			if (scenario === "context-budget" && event.type === "compaction_end") {
				queued = session.prompt("Queued terminal text", { streamingBehavior: "followUp" });
			}
		});
		const purpose = !usePause ? "user-request" :
			scenario === "context-budget" || scenario === "track-boundary" ? scenario : "post-check";
		const focus = scenario === "track-boundary" || !usePause ? "" : " Inspect records";
		try {
			if (admitted) {
				const ordinary = session.compact("Already admitted");
				await within(entered.promise, "Pi admits the ordinary compaction");
				const pending = session.prompt("/slate handoff --hard");
				try {
					await within(plainIdleWait.promise, "reset waits for ordinary compaction");
					assert.equal(sm.getEntries().filter(entry => entry.type === "compaction").length, 0);
				} finally {
					allow.resolve();
					await within(Promise.all([ordinary, pending]), "ordinary compaction and refused reset settle");
				}
				assert.deepEqual(sm.getEntries().flatMap(e => e.type === "compaction" ? [e.summary] : []), ["Admitted ordinary summary"]);
				assert.match(notices.join("\n"), /hard handoff compaction error: Error: Already compacted/);
				assert.doesNotMatch(notices.join("\n"), /replacement|reset complete/);
				assert.equal(kickoffRequests, 0);
				assert.equal(requests.length, 0);
				assert.equal(detailedState()?.paused, true);
				assert.match(statuses.at(-1)!, /PAUSED/);
				assert.deepEqual(sm.getEntries().flatMap(e => e.type === "custom" && e.customType === "slate-handoff-purpose" ? [e.data] : []), [{ sessionId, purpose: "track-boundary" }]);
				return;
			}
			const reset = session.prompt(`/slate handoff --hard${focus}`);
			if (thresholdCase) {
				if (thresholdBefore) {
					try {
						await within(entered.promise, "reset reaches its compaction hook");
						await within(threshold(), "threshold finishes before reset stores");
					} finally { allow.resolve(); await within(reset, "reset stores after threshold"); }
				} else await within(reset, "reset stores before threshold");
				await within(session.waitForIdle(), "reset run settles");
				const compactions = sm.getEntries().filter(e => e.type === "compaction");
				assert.deepEqual(compactions.map(e => e.summary.startsWith("A hard handoff reset")), [true], "only the reset entry is stored, in storage order");
				assert.deepEqual(thresholdEnd, { aborted: true, stored: false });
				assert.equal(pauseSaves, 0, "no pause snapshot write was attempted");
				assert.equal(pauseMessages, 0, "Slate sent no pause message");
				assert.match(notices.join("\n"), /reset is in progress\. Retry compaction/);
				assert.doesNotMatch(notices.join("\n"), /replacement compaction|auto-compaction intercepted/);
				assert.equal(detailedState()?.paused, false);
				assert.doesNotMatch(statuses.at(-1)!, /PAUSED/);
				assert.equal(kickoffRequests, 1);
				assert.equal(requests.length, 1);
				const text = `A hard handoff reset the conversation in this session. This is an abnormal situation.\n\nHandoff purpose: ${purpose}.${focus ? "\n\nFocus: Inspect records" : ""}\n\nCheck your Slate records before continuing. The records may be incomplete.\n\n${resetLookup}\n\nHandoff brief:\nLatest usable brief`;
				assert.equal(compactions[0]!.summary, text);
				assert.equal(requests[0]!.messages[0], `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${text}\n</summary>`);
				assert.doesNotMatch(requests[0]!.messages.slice(1).join("\n"), /EARLIER_/);
				assert.match(requests[0]!.system, /# Slate orchestrator mode/);
				assert.doesNotMatch(requests[0]!.system, /# PAUSED/);
				return;
			}
			if (scenario === "tree moves before kickoff") {
				await within(reset, "reset completes after tree move");
				assert.ok(moved, "Pi emitted compaction_end and started navigation");
				assert.equal((await within(moved, "tree move completes")).cancelled, false);
				await within(session.waitForIdle(), "session settles after tree move");
				assert.equal(sm.getBranch().some(e => e.type === "compaction"), false);
				assert.equal(sm.getEntries().filter(e => e.type === "compaction").length, 1);
				assert.match(notices.join("\n"), /the reset is no longer in effect on the current branch\. Slate did not request a run\./);
				assert.equal(kickoffRequests, 0);
				assert.equal(requests.length, 0);
				assert.doesNotMatch(statuses.at(-1)!, /PAUSED/);
				assert.ok(sm.getEntries().some(e => e.type === "custom" && e.customType === "slate-handoff-purpose" && (e.data as { consumed?: boolean }).consumed));
				return;
			}
			if (scenario === "own preparation fault") {
				await within(reset, "failed reset returns");
				await within(session.waitForIdle(), "session settles after failure");
				assert.equal(sm.getEntries().filter(e => e.type === "compaction").length, 0);
				assert.equal(requests.length, 0);
				assert.equal(kickoffRequests, 0);
				assert.equal(ownCancelled, true);
				assert.deepEqual(notices, ["slate: could not prepare the hard handoff: Error: entry count unavailable. Run /slate handoff to try again or /slate resume to continue without a handoff."]);
				assert.equal(readFileSync(file, "utf8"), before);
				assert.match(statuses.at(-1)!, /PAUSED/);
				unsub();
				await within(session.prompt("/slate handoff --hard"), "retry the failed reset");
				await within(session.waitForIdle(), "retry settles");
				assert.equal(sm.getEntries().filter(e => e.type === "compaction").length, 1);
				assert.equal(requests.length, 1);
				assert.equal(kickoffRequests, 1);
				assert.equal(detailedState()?.paused, false);
				return;
			}
			if (waitingOverlap || compactingOverlap) {
				// Start Pi's real overflow compaction without relying on a model error to schedule it.
				const overflow = () => (session as unknown as {
					_runAutoCompaction(reason: "overflow", willRetry: true): Promise<boolean>;
				})._runAutoCompaction("overflow", true);
				const ordinary = async () => waitingOverlap ? session.compact("Ordinary overlap") : overflow();
				try {
					await within(waitingOverlap ? plainIdleWait.promise : entered.promise, "reset reaches overlap point");
					const outcome = await within(ordinary().then(value => value, (error: unknown) => String(error)), "competing compaction ends");
					assert.match(notices.join("\n"), /hard handoff reset is in progress/);
					if (waitingOverlap) assert.match(String(outcome), /Compaction cancelled/);
					else {
						await within(overflowFinished.promise, "Pi reports overflow compaction end");
						assert.equal(outcome, false);
						assert.equal(overflowCancelled, true);
					}
					assert.equal(sm.getEntries().filter(entry => entry.type === "compaction").length, 0);
				} finally { allow.resolve(); await within(reset, "reset completes"); }
				await within(session.waitForIdle(), "overlap settles");
				assert.match(requests[0]?.messages[0] ?? "", /The conversation history before this point was compacted.*A hard handoff reset/s);
				assert.deepEqual(requests[0]!.messages.slice(1), ["Continue from the hard handoff message above.", [
					"Current models for Slate categories:",
					...(["auxiliary", "routine", "demanding", "critical"].map((category) => category + ": no usable variant")),
					"This message replaces earlier choices. A choice can change before an action starts. The thread result names the variant that started.",
				].join("\n")]);
				assert.doesNotMatch(requests[0]!.messages[0]!, /EARLIER_|Ordinary overlap|Provider response/);
				assert.equal(detailedState()?.paused, false);
				assert.equal(kickoffRequests, 1);
				assert.doesNotMatch(notices.join("\n"), /replacement compaction/);
				assert.equal(sm.getEntries().filter(entry => entry.type === "compaction").length, 1);
				await within(session.prompt("Add a turn for ordinary compaction"), "add post-reset turn");
				const retryResult = await within(ordinary(), "retry ordinary compaction");
				if (compactingOverlap) assert.equal(retryResult, true);
				assert.equal(sm.getEntries().filter(entry => entry.type === "compaction").length, 2);
				return;
			}
			if (scenario === "save error") {
				try {
					await within(providerEntered.promise, "first provider request after reset");
					assert.doesNotMatch(statuses.at(-1)!, /PAUSED/);
				} finally { reply.resolve(); await within(reset, "hard handoff command"); }
			}
			if (scenario === "writes and run fail") {
				await within(Promise.all([reset, runDenied.promise]), "pi refuses run setup");
				assert.doesNotMatch(statuses.at(-1)!, /PAUSED/);
				assert.match(notices.join("\n"), /could not save its state.*state write denied/);
				assert.match(notices.join("\n"), /could not mark the purpose.*purpose write denied/);
				assert.equal(requests.length, 0);
				assert.equal(detailedState()?.paused, true);
				assert.ok(sm.getBranch().some(entry => entry.type === "compaction"));
				await session.prompt("Live prompt after denied run");
				assert.equal(requests.length, 1);
				return;
			}
			if (scenario === "context-budget") {
				await within(entered.promise, "hard compaction hook");
				assert.equal(admissionBeforeStorage, "handled", "the context budget still blocks input before storage");
				for (const command of ["handoff --hard", "handoff", "resume", "off"]) await session.prompt(`/slate ${command}`);
				assert.equal(notices.filter(note => note.includes("in progress")).length, 4);
				allow.resolve();
			}
			await within(reset, "hard handoff command");
			if (queued) await within(queued, "queued prompt");
			await within(session.waitForIdle(), "hard handoff settles");
			if (scenario === "reminder") {
				await session.prompt("Read the writing reminder");
				assert.ok(requests.at(-1)!.messages.some(message => message.includes("Writing and conversation requirements")));
				assert.ok(sm.getBranch().some(entry => entry.type === "custom_message" && entry.customType === "slate-writing-reminder" && !entry.display));
				return;
			}
			if (scenario === "recovery") {
				await within(fallbackEntered.promise, "post-reset fallback request");
				await within(session.waitForIdle(), "post-reset recovery settles");
				assert.deepEqual(requests.map(request => request.provider), ["reset-test", "reset-fallback"]);
				assert.match(requests[1]!.messages[0]!, /A hard handoff reset the conversation/);
				assert.doesNotMatch(requests[1]!.messages.join("\n"), /EARLIER_/);
				return;
			}
			if (scenario === "budget again") {
				assert.equal(session.getContextUsage()?.tokens, null);
				assert.equal(detailedState()?.paused, false, "unknown usage does not pause Slate");
				await session.prompt("Cross the new context budget");
				await within(session.waitForIdle(), "new pause settles");
				assert.ok(requests[1]?.messages.includes("Cross the new context budget"));
				assert.equal(detailedState()?.paused, true);
				assert.match(statuses.at(-1)!, /PAUSED/);
				const count = requests.length;
				await session.prompt("Slate blocks this prompt");
				assert.equal(requests.length, count);
				return;
			}
			const compaction = sm.getBranch().findLast(e => e.type === "compaction");
			assert.equal(sm.getSessionId(), sessionId);
			assert.equal(sm.getSessionFile(), file);
			assert.equal(starts, 1);
			assert.equal(shutdowns, 0);
			assert.equal(session.model?.id, model.id);
			assert.equal(session.thinkingLevel, "high");
			if (scenario === "small" || scenario === "cancel" || scenario === "abort" || scenario === "write error") {
				assert.equal(readFileSync(file, "utf8"), before);
				assert.equal(compaction, undefined);
				assert.match(notices.join("\n"), /Nothing to compact|Compaction cancelled|compaction write denied/);
			} else if (scenario === "plain result" || scenario === "other summary" || scenario === "kept message") {
				assert.ok(compaction);
				if (scenario === "kept message") assert.match(compaction.summary, /A hard handoff reset the conversation/);
				assert.notEqual(compaction.firstKeptEntryId, compaction.id);
				assert.match(notices.join("\n"), /stored a replacement compaction/);
				assert.equal(requests.length, scenario === "plain result" ? 2 : 0);
			} else {
				assert.ok(compaction);
				assert.equal(compaction.id, compaction.firstKeptEntryId);
				assert.match(notices.join("\n"), new RegExp(`reset complete.*Purpose: ${purpose}`));
				assert.equal(kickoffRequests, 1);
				if (scenario !== "context-budget") assert.equal(requests.length, 1, "the reset itself does not call the provider");
				const request = requests[0]!;
				assert.ok(request.messages[0]?.startsWith("The conversation history before this point was compacted"));
				assert.ok(request.messages[0]?.includes(compaction.summary));
				assert.match(compaction.summary, /abnormal situation[\s\S]*records may be incomplete/);
				assert.match(compaction.summary, scenario === "empty brief" ? /No brief exists/ : /Latest usable brief/);
				if (scenario === "empty brief") assert.match(notices.join("\n"), /reset complete.*No brief exists/);
				assert.ok(!request.messages.join("\n").includes("EARLIER_"));
				assert.ok(!request.system.includes("# PAUSED"));
				assert.ok(!statuses.at(-1)?.includes("PAUSED"));
				if (scenario === "track-boundary") assert.match(statuses.at(-1)!, /total \$33\.0800/);
				assert.equal(detailedState()?.paused, scenario === "save error");
				assert.equal(detailedState()?.workerCostUsd, usePause ? 22 : 0);
				assert.equal(detailedState()?.carriedCostUsd, usePause ? 11 : 0);
				if (usePause) {
					assert.equal(detailedState()?.threads[0]?.episodeId, "t1.e1");
					assert.equal(detailedState()?.episodes[0]?.file, episodeFile);
				}
				assert.ok(readFileSync(file, "utf8").startsWith(before), "reset appends without deleting history");
				if (scenario === "context-budget") assert.ok(requests.some(value => value.messages.includes("Queued terminal text")));
				if (scenario === "save error") assert.match(notices.join("\n"), /reset is in effect.*state write denied/);
				if (scenario === "post-check") {
					assert.ok(beforeResetSnapshot?.type === "custom");
					const liveBefore = beforeResetSnapshot.data as import("../extension/state.ts").SlateSnapshot;
					assert.deepEqual(JSON.parse(JSON.stringify(detailedState())),
						JSON.parse(JSON.stringify({ ...liveBefore, paused: false, pauseReason: undefined, resetBoundaries: [[sessionId, 1]] })),
						"the reset persists the complete live snapshot after tree navigation");
				}
				if (scenario === "commands released") {
					await session.prompt("/slate resume");
					assert.match(notices.join("\n"), /pause cleared.*user prompts/);
					await session.prompt("/slate off");
					assert.equal(detailedState()?.orchestratorMode, false);
					await session.prompt("/slate on");
					seed();
					await session.prompt("/slate handoff --hard");
					await session.waitForIdle();
					assert.equal(kickoffRequests, 2);
					assert.doesNotMatch(notices.join("\n"), /in progress/);
					return;
				}
				if (scenario === "tree return and fork") {
					const afterSnapshot = sm.getLeafId()!;
					const old = sm.getEntries().find(entry => entry.type === "message" && entry.message.role === "assistant")!;
					assert.equal((await session.navigateTree(old.id)).cancelled, false);
					await session.prompt("Continue before the reset");
					assert.ok(requests.at(-1)!.messages.includes("EARLIER_0"));
					assert.ok(requests.at(-1)!.messages.includes("Continue before the reset"));
					assert.match(statuses.at(-1) ?? "", /slate: orchestrator/);
					assert.match(requests.at(-1)!.system, /# Slate orchestrator mode/);
					assert.equal((await host.fork(old.id, { position: "at" })).cancelled, false);
					assert.notEqual(host.session.sessionManager.getSessionFile(), file);
					await host.session.prompt("Continue in the fork");
					assert.ok(requests.at(-1)!.messages.includes("Continue in the fork"));
					assert.ok(requests.at(-1)!.messages.includes("EARLIER_0"));
					assert.ok(!requests.at(-1)!.messages.some(message => message.includes("A hard handoff reset")));
					assert.equal(statuses.at(-1), "");
					assert.equal(requests.at(-1)!.system, "");
					const original = await within(open(SessionManager.open(file)), "reopen original session");
					try {
						assert.equal((await within(original.fork(afterSnapshot, { position: "at" }), "fork after snapshot")).cancelled, false);
						await within(original.session.prompt("Continue after the saved reset"), "prompt in restored fork");
						assert.match(statuses.at(-1) ?? "", /slate: orchestrator/);
						assert.match(requests.at(-1)!.system, /# Slate orchestrator mode/);
						assert.match(requests.at(-1)!.messages[0]!, /A hard handoff reset/);
					} finally { await within(original.dispose(), "close restored fork"); }
					return;
				}
			}
			if (!notices.some(text => text.includes("reset complete"))) {
				assert.equal(kickoffRequests, 0);
				assert.equal(detailedState()?.paused, true);
				assert.deepEqual((sm.getBranch().findLast(e => e.type === "custom" && e.customType === "slate-handoff-purpose") as any)?.data, { sessionId, purpose: "track-boundary" });
			}
		} finally {
			allow.resolve();
			reply.resolve();
			unsub();
			await host.dispose();
		}
		armed = false;
		const lastRequestCount = requests.length;
		const reopenedManager = SessionManager.open(file);
		if (scenario === "user-request") writeFileSync(join(agentDir, "slate.json"), JSON.stringify({ orchestratorModeDefault: false }));
		const restarted = await open(reopenedManager);
		const reopened = restarted.session;
		try {
			if (scenario === "user-request" || scenario === "post-check") assert.match(statuses.at(-1)!, /slate: orchestrator/);
			if (scenario === "save error") {
				await reopened.prompt("Blocked before resume");
				assert.equal(requests.length, lastRequestCount);
				await reopened.prompt("/slate resume");
			}
			await reopened.prompt("After reopening");
			if (notices.some(text => text.includes("reset complete"))) {
				assert.equal(requests.length, lastRequestCount + 1);
				assert.match(requests.at(-1)!.messages[0]!, /A hard handoff reset the conversation/);
				assert.ok(!requests.at(-1)!.messages.join("\n").includes("EARLIER_"));
				await reopened.prompt("/slate on");
				const snapshot = reopenedManager.getBranch().findLast(e => e.type === "custom" && e.customType === "slate-state");
				const data = (snapshot as { data: import("../extension/state.ts").SlateSnapshot }).data;
				assert.equal(data.orchestratorMode, true);
				assert.equal(data.paused, false);
				assert.equal(data.workerCostUsd, usePause ? 22 : 0);
				assert.equal(data.carriedCostUsd, usePause ? 11 : 0);
				if (scenario === "track-boundary") assert.match(statuses.at(-1)!, /total \$33\.1000/);
				assert.equal(data.episodes[0]?.file, usePause ? episodeFile : undefined);
				if (scenario === "post-check" || scenario === "user-request") assert.deepEqual(data, detailedState());
				if (scenario === "ordinary compaction") {
					await reopened.prompt("New text ".repeat(20));
					const ordinary = await reopened.compact("Ordinary compaction after reset");
					assert.match(ordinary.summary, /Provider response/);
					assert.ok(!ordinary.summary.includes("hard handoff"));
				}
			} else assert.equal(requests.length, lastRequestCount, "reopen keeps the old pause");
		} finally {
			await restarted.dispose();
		}
	});
}

for (const scenario of [
	"single", "batch", "latest brief", "context budget", "paused explicit", "maximum brief", "oversize brief", "blank brief",
	"deferred prompt", "run before reset", "branch move", "abort", "steer", "follow-up", "extension input", "hidden input",
	"queued during compaction", "blocked commands", "short history", "short history paused", "short history waiting prompt", "short history early prompt", "replaced summary", "newer compaction", "save failures", "purpose refusal", "tool lifetime",
	"replacement after acceptance", "recovery ownership", "preparation fault", "unverified entry", "no model",
	"retry stopped", "retry exhausted", "retry success", "retry disabled", "overflow omitted",
	"numbered command", "early deferred rejection", "continuation rejection", "reload before reset",
	"retry stopped with queued input", "retry stopped then continued", "retry completed with queued input",
	"null brief", "numeric brief", "invalid second call", "slow input", "run during compaction",
	"state save alone", "purpose write alone", "second normal reset", "second hard reset", "counted resets", "counted resets with executing worker",
	"early deferred no auth", "quit during compaction", "replace during compaction", "foreign worker tool", "cancelled purpose reused",
	"marker consumed", "queued commands", "late registrations", "consumed input", "rejected input",
	"redacted marker after abort", "redacted marker on success", "reload without workflow", "direct disposal",
	"retry stopped with steer", "retry stopped with follow-up", "retry stopped with extension then abort", "retry live delay", "live retry disabled foreign edit",
	"run before summary", "run from storage hook", "start spans storage", "held overlap settlement",
	"reload after storage", "startup retires owner", "shutdown retires owner", "second call after input", "input after second call",
	"request idle explicit", "request idle bare", "request text explicit", "request text bare",
	"request tool explicit", "request tool bare", "request overlaps call", "request ignored", "request reload", "request startup",
] as const) {
	test(`real Pi normal handoff: ${scenario}`, { timeout: 12_000 }, async t => {
		const root = mkdtempSync(join(tmpdir(), "slate-normal-handoff-"));
		const agentDir = join(root, "agent");
		mkdirSync(agentDir);
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		t.after(() => {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			rmSync(root, { recursive: true, force: true });
		});
		const shortHistory = scenario.startsWith("short history");
		const repeatRefusal = scenario === "short history waiting prompt";
		const requested = scenario.startsWith("request ");
		const requestDuringTool = scenario.startsWith("request tool");
		const requestDuringText = scenario.startsWith("request text");
		const requestOverlap = scenario === "request overlaps call";
		const requestActive = requestDuringText || requestDuringTool || requestOverlap;
		const requestReset = scenario === "request reload" || scenario === "request startup";
		const requestFocus = scenario.endsWith("bare") ? undefined : "Inspect records";
		const requestCommand = "/slate handoff" + (requestFocus ? " " + requestFocus : "");
		const recovery = scenario === "recovery ownership";
		const stopped = scenario.startsWith("retry stopped");
		const extensionRetry = scenario === "retry stopped with queued input" || scenario === "retry stopped with extension then abort";
		const queuedRetry = extensionRetry || scenario === "retry completed with queued input";
		const userRetry = scenario === "retry stopped with steer" || scenario === "retry stopped with follow-up";
		const retries = stopped || queuedRetry || scenario === "retry exhausted" || scenario === "retry success" || scenario === "retry live delay";
		const saveFailure = scenario === "save failures" || scenario === "state save alone" || scenario === "purpose write alone";
		const executing = scenario === "counted resets with executing worker";
		const counted = scenario === "counted resets" || executing;
		const secondReset = scenario === "second normal reset" || scenario === "second hard reset" || scenario === "run from storage hook" || scenario === "start spans storage";
		const workerRelease = [deferred(), deferred()];
		const workerEntered = [deferred(), deferred()];
		const closeEntered = deferred(), closeRelease = deferred();
		type IndependentAction = Awaited<ReturnType<ThreadManager["dispatchIndependent"]>>;
		const workerResults: IndependentAction[] = [];
		let stoppedWaiter: IndependentAction | undefined;
		let waitingAtReset: number | undefined;
		const countedState: { manager?: ThreadManager; ctx?: ExtensionToolContext; tools: Map<string, ToolDefinition> } = { tools: new Map() };
		const key = Symbol.for("slate-counted-resets");
		const capture = join(root, "capture.ts");
		if (counted) {
			const scope = globalThis as Record<symbol, unknown>;
			scope[key] = countedState;
			t.after(() => {
				for (const release of workerRelease) release.resolve();
				closeRelease.resolve();
				delete scope[key];
			});
			writeFileSync(capture, `
import slate from ${JSON.stringify(resolve("extension/index.ts"))};
import { ThreadManager } from ${JSON.stringify(resolve("extension/threads.ts"))};
const state = (globalThis as any)[Symbol.for("slate-counted-resets")];
export default (pi: any) => {
  const getConfig = ThreadManager.prototype.getConfig;
  ThreadManager.prototype.getConfig = function () {
    const config = getConfig.call(this);
    if (config.workflow?.asyncThreadScheduling) state.manager = this;
    return config;
  };
  slate({ ...pi, registerTool(tool: any) {
    state.tools.set(tool.name, tool);
    pi.registerTool(tool);
  } });
  pi.on("session_start", (_event: any, ctx: any) => { state.ctx = ctx; });
};`);
		}
		const replaceBrief = scenario === "second call after input" || scenario === "input after second call";
		const beforeSummary = scenario === "run before summary";
		const overlap = scenario === "run during compaction" || scenario === "held overlap settlement";
		const teardown = scenario === "quit during compaction" || scenario === "replace during compaction";
		const earlyRejection = scenario === "early deferred rejection" || scenario === "early deferred no auth";
		const redactMarker = scenario.startsWith("redacted marker");
		const redactor = join(root, "redact-marker.mjs");
		if (redactMarker) writeFileSync(redactor, `export default pi => pi.on("input", event => {
			if (event.source === "extension") return {
				action: "transform", text: event.text.replace(/[0-9a-f-]{36}/g, "[redacted]"),
			};
		});`);
		const foreign = join(root, "foreign-handoff.mjs");
		if (scenario === "foreign worker tool") writeFileSync(foreign, `export default pi => pi.registerTool({
			name: "handoff", label: "Foreign handoff", description: "The foreign extension handoff.",
			parameters: { type: "object", properties: {} },
			async execute() { return { content: [{ type: "text", text: "FOREIGN HANDOFF" }], details: {} }; },
		});`);
		const overflow = scenario === "overflow omitted";
		const failedAttempt = retries || overflow || scenario === "retry disabled" || scenario === "live retry disabled foreign edit";
		const retry = { enabled: recovery || retries || overflow, maxRetries: recovery ? 0 : 1, baseDelayMs: stopped && !extensionRetry && !userRetry && scenario !== "retry stopped then continued" ? 500 : queuedRetry || userRetry ? 30 : 1 };
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: scenario === "retry live delay" ? { ...retry, baseDelayMs: 500 } : scenario === "live retry disabled foreign edit" ? { ...retry, enabled: true } : retry }));
		writeFileSync(join(agentDir, "slate.json"), JSON.stringify({
			...(counted ? { workflow: { asyncThreadScheduling: true } } : {}),
			...(counted ? { maxConcurrent: executing ? 1 : 2, router: { models: { include: [], add: [{
				model: "counted-worker", capabilityRating: 50, costRating: 50, effort: "off", guidelines: [], cautions: [],
				preferredProvider: "counted-worker", providers: { "counted-worker": "worker" },
			}] } } } : {}),
			...(scenario === "foreign worker tool" ? { workerExtensions: ["foreign-handoff"] } : {}),
			...(recovery || failedAttempt ? { router: { models: { include: [], add: [{
				model: "reset", capabilityRating: 73, costRating: 50, effort: "high", guidelines: [], cautions: [],
				preferredProvider: "handoff-fixture", providers: { "handoff-fixture": "fixture", "handoff-alternate": "alternate" },
			}] } } } : {}),
		}));
		const brief = scenario === "blank brief" ? " \n " : scenario === "maximum brief" ? "🪵".repeat(6000)
			: scenario === "oversize brief" ? "🪵".repeat(6001) : " \nExact brief: 🪵\n ";
		const paused = scenario === "short history paused" || scenario === "context budget" || scenario === "paused explicit" || saveFailure || scenario === "replaced summary" || scenario === "cancelled purpose reused";
		const notices: string[] = [];
		const requests: string[][] = [];
		const providers: string[] = [];
		const signals: (AbortSignal | undefined)[] = [];
		let slowInput: Promise<void> | undefined;
		let competingRun: Promise<void> | undefined;
		let continuedAfterStop = false;
		let queuedRejection: Promise<void> | undefined;
		let workerExtensions: ReturnType<ReturnType<typeof createWorkerExtensionResolver>> | undefined;
		let markers = 0;
		let foreignCalls = 0;
		let undeliveredObserved = false;
		let continuationRequests = 0;
		const settlementAborts: boolean[] = [];
		const settleRelease = deferred();
		const settleHeld = deferred();
		const compactAborted = deferred();
		const held = deferred();
		const release = deferred();
		const sessionManager = SessionManager.create(root, join(root, "sessions"));
		const sessionId = sessionManager.getSessionId();
		const model = {
			provider: "handoff-fixture", api: "handoff-fixture", id: "fixture", name: "Fixture", baseUrl: "http://127.0.0.1:9",
			reasoning: true, input: ["text"], contextWindow: 1_000_000, maxTokens: 1024,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		} satisfies Model<string>;
		const answer = (content: AssistantMessage["content"]): AssistantMessage => ({
			role: "assistant", api: model.api, provider: model.provider, model: model.id, content,
			stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop", timestamp: Date.now(),
			usage: { input: 100, output: 10, totalTokens: 110, cacheRead: 0, cacheWrite: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		});
		if (!shortHistory) {
			for (let index = 0; index < 3; index++) {
				sessionManager.appendMessage({ role: "user", content: `old user ${index}`, timestamp: Date.now() });
				sessionManager.appendMessage(answer([{ type: "text", text: `old answer ${index}` }]));
			}
		}
		const oldEntry = sessionManager.getBranch().find(entry => entry.type === "message");
		sessionManager.appendCustomEntry("slate-state", { format: "single-action-v1", orchestratorMode: true, paused, ...(paused ? { pauseReason: "context-budget" } : {}) });
		const stream: ProviderStreams["stream"] = (selected, context, options) => {
			signals.push(options?.signal);
			providers.push(selected.provider);
			requests.push(context.messages.filter(message => message.role !== "system").map(message => JSON.stringify(message.content)));
			const output = createAssistantMessageEventStream();
			const acceptingIndex = (requestActive && !requestOverlap) || requestReset ? 2 : 1;
			const content: AssistantMessage["content"] = requestDuringTool && requests.length === 1
				? [{ type: "toolCall", id: "read-held", name: "read", arguments: {} }]
				: requests.length === acceptingIndex && scenario !== "request ignored" ? [
				{ type: "toolCall", id: "handoff-one", name: "handoff", arguments: scenario === "latest brief" ? { brief: "first", purpose: "post-check" }
					: replaceBrief ? { brief: "first brief before user input" }
					: scenario === "paused explicit" ? { brief, purpose: "post-check" } : scenario === "null brief" ? { brief: null }
					: scenario === "numeric brief" ? { brief: 42 } : scenario === "cancelled purpose reused" ? { brief, purpose: "post-check" } : { brief } },
				...(scenario === "latest brief" || scenario === "invalid second call" ? [{ type: "toolCall" as const, id: "handoff-two", name: "handoff", arguments: { brief: scenario === "invalid second call" ? null : brief, purpose: "track-boundary" } }] : []),
				...(scenario === "batch" || recovery || failedAttempt ? [{ type: "toolCall" as const, id: "read-one", name: "read", arguments: { path: "note.txt" } }] : []),
			] : replaceBrief && requests.length === 2
				? [{ type: "toolCall", id: "handoff-replaces", name: "handoff", arguments: { brief } }]
				: (repeatRefusal || (secondReset && scenario !== "second hard reset")) && requests.length === 2
					? [{ type: "toolCall", id: "handoff-again", name: "handoff", arguments: { brief: "second reset brief" } }]
					: [{ type: "text", text: overlap && requests.length === 2 ? "overlapping reply" : "fixture reply" }];
			const fail = ((recovery || failedAttempt) && requests.length === 2) ||
				((recovery || scenario === "retry exhausted") && requests.length === 3);
			const message = { ...answer(fail ? [] : content), provider: selected.provider, api: selected.api, model: selected.id };
			const complete = () => {
				if (fail) output.push({ type: "error", reason: "error", error: { ...message, stopReason: "error",
					errorMessage: overflow ? "503 service unavailable: context_length_exceeded" : "503 service unavailable" } });
				else output.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
				output.end();
			};
			if ((requestDuringText || requestOverlap) && requests.length === 1) {
				output.push({ type: "start", partial: { ...message, content: [], stopReason: "pending" } });
				const block = content[0]!;
				if (block.type === "text") {
					output.push({ type: "text_delta", contentIndex: 0, delta: block.text, partial: message });
				} else {
					assert.equal(block.type, "toolCall");
					output.push({ type: "toolcall_end", contentIndex: 0, toolCall: block, partial: message });
				}
				void release.promise.then(complete);
			} else if ((scenario === "run before reset" || overlap) && requests.length === 2) void release.promise.then(complete);
			else queueMicrotask(complete);
			return output;
		};
		writeFileSync(join(root, "note.txt"), "batch read result\n");
		const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
		const alternate = { ...model, provider: "handoff-alternate", api: "handoff-alternate", id: "alternate" };
		const worker = { ...model, provider: "counted-worker", api: "counted-worker", id: "worker", reasoning: false };
		let workerCalls = 0;
		const workerStream: ProviderStreams["streamSimple"] = selected => {
			const index = workerCalls++;
			const output = createAssistantMessageEventStream();
			workerEntered[index]?.resolve();
			void (workerRelease[index]?.promise ?? Promise.resolve()).then(() => {
				output.push({ type: "done", reason: "stop", message: matrixMessage(selected, "text", "Worker finished after admission.") });
				output.end();
			});
			return output;
		};
		for (const route of counted ? [model, alternate, worker] : [model, alternate]) {
			const selectedStream = route === worker ? workerStream : stream;
			modelRuntime.registerNativeProvider(createProvider({ id: route.provider, models: [route], api: { stream: selectedStream, streamSimple: selectedStream }, auth: { apiKey: {
				name: "fixture", async check() { return { type: "api_key", source: "fixture" }; },
				async resolve() { return { auth: { apiKey: "fixture" }, source: "fixture" }; },
			} } }));
		}
		const makeServices = () => createAgentSessionServices({
			cwd: root, agentDir, modelRuntime,
			settingsManager: SettingsManager.inMemory({ retry, compaction: { enabled: overflow, keepRecentTokens: shortHistory ? 20_000 : 8 } }, { projectTrusted: true }),
			resourceLoaderOptions: { noExtensions: true, additionalExtensionPaths: [
				...(scenario === "foreign worker tool" ? [foreign] : []), ...(redactMarker ? [redactor] : []), counted ? capture : resolve("extension/index.ts"),
			], extensionFactories: [{
				name: "observe-normal-reset", factory(pi) {
					if (requestDuringTool) pi.registerTool({ name: "read", label: "Held read", description: "Wait for the request.", parameters: Type.Object({}), async execute() {
						held.resolve();
						await within(release.promise, "release the read tool");
						return { content: [{ type: "text", text: "held read result" }], details: {} };
					} });
					if (scenario === "foreign worker tool") pi.on("session_start", (_event, ctx) => {
						const config = loadConfig(ctx.cwd, true, assert.fail);
						workerExtensions = createWorkerExtensionResolver(pi, () => config.workerExtensions ?? [], assert.fail)();
					});
					if (scenario === "numbered command") pi.registerCommand("slate", { handler() { assert.fail("foreign slate command"); } });
					pi.on("input", async event => {
						if (scenario === "consumed input" && event.text === "undelivered prompt") {
							undeliveredObserved = true;
							return { action: "handled" };
						}
						if (scenario === "slow input" && event.text === "slow new input") {
							held.resolve();
							await within(release.promise, "release slow input");
						}
						return undefined;
					});
					pi.on("agent_before_settle", async () => {
						if (scenario === "live retry disabled foreign edit") {
							const error = sessionManager.getBranch().at(-1);
							if (error?.type === "message" && error.message.role === "assistant" && error.message.stopReason === "error") {
								return { entries: [{ type: "context_edit" as const, targetId: error.id, replacement: null }] };
							}
						}
						if (scenario === "retry stopped then continued" && stoppedWait && !continuedAfterStop) {
							continuedAfterStop = true;
							await new Promise(resolve => setTimeout(resolve, 50));
							return { continue: true };
						}
						return undefined;
					});
					pi.on("tool_result", async (event, ctx) => {
						if (event.toolName !== "handoff" || event.isError) return;
						if (counted && !executing) {
							workerRelease[0]!.resolve();
							await within(workerResults[0]!.terminal, "worker completes after acceptance and before storage");
						}
						if (scenario === "consumed input") await session.prompt("undelivered prompt");
						if (scenario === "rejected input") {
							await assert.rejects(session.prompt("undelivered prompt"), /already processing/i);
							undeliveredObserved = true;
						}
						if ((replaceBrief && requests.length === 1) || (scenario === "input after second call" && requests.length === 2)) {
							assert.equal(await session.steer(`user input after call ${requests.length}`), "queued");
						}
						if (scenario === "abort" || scenario === "redacted marker after abort" || scenario === "cancelled purpose reused") ctx.abort();
						if (scenario === "steer") assert.equal(await session.steer("delivered steer", undefined, { source: "rpc" }), "queued");
						if (scenario === "follow-up") assert.equal(await session.followUp("delivered follow-up"), "queued");
						if (scenario === "extension input") await session.sendUserMessage("delivered extension input", { deliverAs: "steer" });
						if (scenario === "hidden input") pi.sendMessage({ customType: "fixture", content: "fixture hidden input", display: false });
						if (scenario === "blocked commands") {
							for (const command of ["handoff", "handoff --hard", "resume", "off"]) {
								const before = notices.length;
								await session.prompt(`/slate ${command}`);
								assert.match(notices.slice(before).join("\n"), /a normal handoff reset is in progress/, command);
							}
						}
						if (scenario === "slow input") {
							slowInput = session.prompt("slow new input");
							await within(held.promise, "slow input enters processing");
						}
					});
					pi.on("agent_settled", async () => {
						if (scenario === "held overlap settlement" && requests.length === 2) {
							await session.prompt("unrelated later prompt");
							settleHeld.resolve();
							await within(settleRelease.promise, "release overlapping settlement");
						}
						if (requests.length !== 1) return;
						if (scenario === "late registrations") {
							pi.registerCommand("slate", { async handler() { foreignCalls++; } });
							pi.registerTool({ name: "handoff", label: "Foreign handoff", description: "Foreign fixture", parameters: Type.Object({}), async execute() {
								foreignCalls++;
								return { content: [], details: {} };
							} });
						}
						if (scenario === "reload without workflow") {
							writeFileSync(join(agentDir, "slate.json"), JSON.stringify({}));
						}
						if (scenario === "reload before reset" || scenario === "reload without workflow") await session.reload();
						if (scenario === "second normal reset" || scenario === "second hard reset" || repeatRefusal) await session.prompt("prompt behind reset");
						if (scenario === "no model") Object.defineProperty(session, "model", { value: undefined, configurable: true });
						if (scenario === "replacement after acceptance") assert.equal((await host.newSession()).cancelled, false);
						if (scenario === "branch move") {
							assert.ok(oldEntry);
							sessionManager.branch(oldEntry.id);
						}
						if (scenario === "deferred prompt") {
							held.resolve();
							await within(release.promise, "release settlement");
						}
					});
					pi.on("turn_end", async () => {
						if (scenario === "second hard reset" && requests.length === 2 && !competingRun) {
							for (let i = 0; i < 3; i++) {
								sessionManager.appendMessage({ role: "user", content: `history for hard reset ${i}`, timestamp: Date.now() });
							}
							competingRun = session.prompt("/slate handoff --hard");
						}
					});
					pi.on("session_compact", async event => {
						if (event.reason === "manual" && requests.length === 1) {
							if (scenario === "start spans storage") {
								release.resolve();
								await within(competingRun!, "run prepared across storage");
							}
						}
						if (scenario === "newer compaction" && event.reason === "manual") {
							sessionManager.appendCompaction("Newer compaction", null, 100);
						}
					});
					pi.on("session_before_compact", async event => {
						if (teardown && event.reason === "manual" && event.customInstructions?.startsWith("slate-normal-handoff:")) {
							event.signal.addEventListener("abort", () => compactAborted.resolve(), { once: true });
							held.resolve();
							await within(release.promise, "let the cancelled compaction return");
						}
						if (scenario === "start spans storage" && requests.length === 1 && event.reason === "manual") {
							competingRun = session.sendCustomMessage({ customType: "fixture", content: "run prepared across storage", display: false }, { triggerTurn: true });
							await within(held.promise, "run begins preparation");
						}
						if (overlap && event.reason === "manual") {
							competingRun = session.sendCustomMessage({ customType: "fixture", content: "overlapping input", display: false }, { triggerTurn: true });
							await waitUntil(() => requests.length === 2, "overlapping run starts before storage");
						}
						if (scenario === "queued during compaction" && event.reason === "manual") {
							assert.equal(await session.followUp("input queued during compaction", undefined, { source: "rpc" }), "queued");
						}
						if (scenario === "replaced summary" && event.reason === "manual") {
							return { compaction: { summary: "Foreign summary", firstKeptEntryId: null as unknown as string, tokensBefore: event.preparation.tokensBefore } };
						}
						return undefined;
					});
				},
			}] },
		});
		const createRuntime: CreateAgentSessionRuntimeFactory = async args => {
			const services = await makeServices();
			return { ...await createAgentSessionFromServices({ ...args, services, model, thinkingLevel: "high" }), services, diagnostics: services.diagnostics };
		};
		const host = await createAgentSessionRuntime(createRuntime, { cwd: root, agentDir, sessionManager });
		const { session } = host;
		const errors: string[] = [];
		let disposedDirectly = false;
		t.after(() => {
			release.resolve();
			settleRelease.resolve();
			if (!disposedDirectly) host.session.dispose();
			assert.deepEqual(errors, scenario === "continuation rejection" ? ["send_message: continuation preflight denied"] : []);
		});
		const bind = async (active: typeof session) => active.bindExtensions({ mode: "tui", onError: e => errors.push(e.event + ": " + e.error), uiContext: {
			hasUI: true, notify: (text: string) => notices.push(text), setWidget() {}, setStatus() {},
		} as unknown as Parameters<typeof session.bindExtensions>[0]["uiContext"], commandContextActions: {
			waitForIdle: () => active.waitForIdle(),
			newSession: options => host.newSession(options),
			fork: id => host.fork(id),
			navigateTree: (id, options) => active.navigateTree(id, options),
			switchSession: path => host.switchSession(path),
			reload: () => active.reload(),
		} });
		host.setRebindSession(bind);
		await bind(session);
		if (counted) {
			const { manager, ctx } = countedState;
			assert.ok(manager && ctx);
			for (let index = 0; index < (executing ? 1 : 2); index++) {
				workerResults.push(await manager.dispatchIndependent({ timeLimitMinutes: 30, task: "Continue through the reset", model: "counted-worker", effort: "off", reason: "Check the live count", type: "general" }, ctx));
				await within(workerEntered[index]!.promise, "independent worker starts");
			}
			const waiter = await manager.dispatchIndependent({ timeLimitMinutes: 30, task: "Wait for a slot", model: "counted-worker", effort: "off", reason: "Check the live count", type: "general" }, ctx);
			assert.equal(manager.occupancy().waiting, 1);
			if (executing) {
				stoppedWaiter = waiter;
				const occupancy = manager.occupancy.bind(manager);
				const { slotWaiters } = manager as unknown as { slotWaiters: Map<string, AbortSignal> };
				t.mock.method(manager, "occupancy", () => {
					if (waitingAtReset !== undefined) return occupancy();
					manager.stopIndependent(waiter.id);
					assert.equal(slotWaiters.get(waiter.id)?.aborted, true, "the stopped waiter is still registered");
					const count = occupancy();
					waitingAtReset = count.waiting;
					return count;
				});
			} else {
				manager.stopIndependent(waiter.id);
				await assert.rejects(waiter.terminal, /cancelled by the session owner/);
				const owned = manager as unknown as { closeWorker(id: string, worker: unknown): Promise<void> };
				const close = owned.closeWorker.bind(manager);
				t.mock.method(owned, "closeWorker", async (id: string, worker: unknown) => {
					if (id === workerResults[1]!.id) {
						closeEntered.resolve();
						await closeRelease.promise;
					}
					await close(id, worker);
				});
			}
		}
		assert.equal(session.getActiveToolNames().includes("handoff"), scenario !== "foreign worker tool");
		if (scenario === "tool lifetime") {
			await session.prompt("/slate off");
			assert.equal(session.getActiveToolNames().includes("handoff"), false);
			await session.prompt("/slate on");
			assert.equal(session.getActiveToolNames().includes("handoff"), true);
			await session.reload();
			assert.equal(session.getActiveToolNames().includes("handoff"), true);
			assert.equal(host.session.sessionManager.getSessionId(), sessionId);
			assert.equal(requests.length, 0);
			return;
		}
		let retryStarts = 0;
		let stoppedWait = false;
		let competingAborts = 0;
		if (beforeSummary) {
			const abort = session.abort.bind(session);
			t.mock.method(session, "abort", () => {
				if (competingRun) competingAborts++;
				return abort();
			});
		}
		if (scenario === "single" || scenario === "direct disposal" || scenario === "redacted marker after abort") {
			const live = new Set<ReturnType<typeof setInterval>>();
			let armed = 0;
			const { setInterval, clearInterval } = globalThis;
			t.mock.method(globalThis, "setInterval", (callback: () => void, delay?: number) => {
				const timer = setInterval(callback, delay);
				if (delay === 1000) {
					live.add(timer);
					armed++;
				}
				return timer;
			});
			t.mock.method(globalThis, "clearInterval", (timer: ReturnType<typeof setInterval>) => {
				live.delete(timer);
				clearInterval(timer);
			});
			t.after(() => {
				for (const timer of live) clearInterval(timer);
				assert.equal(live.size, 0);
				if (scenario === "redacted marker after abort") assert.equal(armed, 0, "cancellation arms no timer");
			});
		}
		const sendUser = session.sendUserMessage.bind(session);
		if (scenario === "redacted marker after abort" || scenario === "reload without workflow") {
			t.mock.method(session, "sendUserMessage", (...args: Parameters<typeof sendUser>) => {
				if (typeof args[0] === "string" && args[0].startsWith("slate-normal-handoff:")) markers++;
				return sendUser(...args);
			});
		}
		let intervalTick: (() => void) | undefined;
		if (scenario === "marker consumed") {
			const interval = globalThis.setInterval;
			t.mock.method(globalThis, "setInterval", (callback: () => void, delay?: number) => {
				if (delay !== 1000) return interval(callback, delay);
				intervalTick = callback;
				return interval(() => {}, 60_000);
			});
		}
		const runner = session.extensionRunner;
		const emitEvent = runner.emit.bind(runner);
		if (scenario === "marker consumed" || scenario === "late registrations") {
			const input = runner.emitInput.bind(runner);
			t.mock.method(runner, "emitInput", async (...args: Parameters<typeof input>) => {
				if (args[2] === "extension" && args[0].includes("slate-normal-handoff:")) {
					markers++;
					if (scenario === "marker consumed") return { action: "handled" as const };
					args[0] = "fixture prefix " + args[0];
				}
				return input(...args);
			});
		}
		if (scenario === "short history early prompt") session.subscribe(event => {
			if (event.type === "compaction_end" && event.reason === "manual" && !event.result && !competingRun) {
				competingRun = session.prompt("prompt after compaction ends");
			}
		});
		let reload: Promise<void> | undefined;
		if (scenario === "reload after storage") session.subscribe(event => {
			if (event.type === "compaction_end" && event.result) reload = session.reload();
		});
		const sendCustom = session.sendCustomMessage.bind(session);
		t.mock.method(session, "sendCustomMessage", (...args: Parameters<typeof sendCustom>) => {
			if (args[0].customType === "slate-normal-handoff") continuationRequests++;
			return sendCustom(...args);
		});
		session.subscribe(event => {
			if (event.type === "agent_settled") settlementAborts.push(event.aborted);
		});
		if (scenario === "queued commands" || scenario === "startup retires owner" || scenario === "shutdown retires owner" || scenario === "run from storage hook" || beforeSummary) {
			t.mock.method(runner, "emit", async (...args: Parameters<typeof emitEvent>) => {
				if (scenario === "queued commands" && args[0].type === "agent_settled" && requests.length === 1) {
					for (const name of ["off", "resume", "handoff --hard", "model"]) await session.prompt(`/slate ${name}`);
				}
				if (beforeSummary && args[0].type === "session_before_compact" && args[0].reason === "manual") {
					competingRun = session.sendCustomMessage({ customType: "fixture", content: "run before Slate supplies the summary", display: false }, { triggerTurn: true });
					await waitUntil(() => requests.length === 2, "run starts before Slate supplies the summary");
				}
				if (scenario === "run from storage hook" && args[0].type === "session_compact" && args[0].reason === "manual" && requests.length === 1) {
					for (let i = 0; i < 3; i++) sessionManager.appendMessage({ role: "user", content: `history for second reset ${i}`, timestamp: Date.now() });
					await within(session.sendCustomMessage({ customType: "fixture", content: "run from stored brief", display: false }, { triggerTurn: true }), "run inside storage hook");
				}
				const result = await emitEvent(...args);
				if (args[0].type === "agent_settled" && requests.length === 1) {
					if (scenario === "startup retires owner") await emitEvent({ type: "session_start", reason: "startup" });
					if (scenario === "shutdown retires owner") await emitEvent({ type: "session_shutdown", reason: "reload" });
				}
				return result;
			});
		}
		if (scenario === "start spans storage") {
			const start = runner.emitBeforeAgentStart.bind(runner);
			t.mock.method(runner, "emitBeforeAgentStart", async (...args: Parameters<typeof start>) => {
				const result = await start(...args);
				if (args[0].messageType === "custom" && args[0].message.content === "run prepared across storage") {
					held.resolve();
					await within(release.promise, "preflight waits for storage");
				}
				return result;
			});
		}
		const retryErrors: (string | undefined)[] = [];
		const overflowEnds: boolean[] = [];
		if (earlyRejection) {
			const runner = session.extensionRunner;
			const emit = runner.emit.bind(runner);
			t.mock.method(runner, "emit", async (...args: Parameters<typeof emit>) => {
				if (args[0].type === "agent_settled" && requests.length === 1) {
					queuedRejection = session.prompt("earlier deferred prompt");
					await queuedRejection;
					if (scenario === "early deferred no auth") {
						t.mock.method(modelRuntime, "hasConfiguredAuth", () => false);
						t.mock.method(modelRuntime, "checkAuth", async () => undefined);
					} else Object.defineProperty(session, "model", { value: undefined, configurable: true });
				}
				return emit(...args);
			});
		}
		if (scenario === "continuation rejection") {
			const runner = session.extensionRunner;
			const emit = runner.emitBeforeAgentStart.bind(runner);
			t.mock.method(runner, "emitBeforeAgentStart", (...args: Parameters<typeof emit>) => {
				const trigger = args[0];
				if (trigger.messageType === "custom" && trigger.message.customType === "slate-normal-handoff") {
					return Promise.reject(new Error("continuation preflight denied"));
				}
				return emit(...args);
			});
		}
		if (failedAttempt) session.subscribe(event => {
			if (scenario === "retry stopped with extension then abort" && event.type === "message_start" && event.message.role === "custom" && event.message.customType === "fixture" && event.message.content === "queued retry input") void session.abort();
			if (event.type === "auto_retry_start") retryStarts++;
			if (event.type === "auto_retry_end" && !event.success) retryErrors.push(event.finalError);
			if (event.type === "compaction_end" && event.reason === "overflow") overflowEnds.push(event.aborted && event.result === undefined);
			if ((stopped || queuedRetry) && event.type === "entry_appended" && event.entry.type === "context_edit" && event.entry.replacement === null) {
				queueMicrotask(() => {
					stoppedWait = session.isRetrying;
					void (async () => {
						if (queuedRetry) await session.sendCustomMessage({ customType: "fixture", content: "queued retry input", display: false }, { triggerTurn: true });
						if (scenario === "retry stopped with steer") await session.steer("user steer during retry");
						if (scenario === "retry stopped with follow-up") await session.followUp("user follow-up during retry");
						if (stopped) session.abortRetry();
					})();
				});
			}
		});
		if (scenario === "preparation fault") {
			const readEntries = sessionManager.getEntries.bind(sessionManager);
			let fail = false;
			session.subscribe(event => { if (event.type === "compaction_start" && event.reason === "manual") fail = true; });
			t.mock.method(sessionManager, "getEntries", () => {
				if (fail) { fail = false; throw new Error("entry count denied"); }
				return readEntries();
			});
		}
		if (scenario === "unverified entry") t.mock.method(sessionManager, "appendCompaction", () => "missing-entry");
		if (saveFailure || scenario === "purpose refusal") {
			const append = sessionManager.appendCustomEntry.bind(sessionManager);
			t.mock.method(sessionManager, "appendCustomEntry", (type: string, data: unknown) => {
				if (type === "slate-handoff-purpose" && (scenario === "purpose refusal" || (scenario !== "state save alone" && (data as { consumed?: boolean }).consumed))) throw new Error("purpose write denied");
				if (saveFailure && scenario !== "purpose write alone" && type === "slate-state") throw new Error("state write denied");
				return append(type, data);
			});
		}
		if (scenario === "run before reset") {
			const runner = session.extensionRunner;
			const emit = runner.emit.bind(runner);
			t.mock.method(runner, "emit", async (...args: Parameters<typeof emit>) => {
				if (args[0].type === "agent_settled" && requests.length === 1) await session.prompt("new run before reset");
				return emit(...args);
			});
		}
		if (scenario === "foreign worker tool") {
			const config = loadConfig(root, true, assert.fail);
			const ctx = { cwd: root, hasUI: false, isProjectTrusted: () => true, model, modelRegistry: new ModelRegistry(modelRuntime) };
			assert.ok(workerExtensions);
			const noForeign = await openWorkerSession({ ctx: ctx as unknown as import("@earendil-works/pi-coding-agent").ExtensionContext, config });
			t.after(() => noForeign.shutdownWorker());
			assert.equal(noForeign.getAllTools().some(tool => tool.name === "handoff"), false);
			assert.deepEqual(workerExtensions.paths, [foreign]);
			assert.deepEqual(workerExtensions.toolNames, ["handoff"]);
			const withForeign = await openWorkerSession({ ctx: ctx as unknown as import("@earendil-works/pi-coding-agent").ExtensionContext,
				config, extensionPaths: workerExtensions.paths, extensionToolNames: workerExtensions.toolNames });
			t.after(() => withForeign.shutdownWorker());
			assert.equal(withForeign.getAllTools().find(tool => tool.name === "handoff")?.sourceInfo.path, foreign);
			assert.equal(withForeign.getActiveToolNames().includes("handoff"), true);
			return;
		}
		if (requested) {
			if (requestDuringText || requestOverlap) session.subscribe(event => {
				if (event.type === "message_update" && event.assistantMessageEvent.type === (requestOverlap ? "toolcall_end" : "text_delta")) held.resolve();
			});
			const running = requestActive ? session.prompt("input before the handoff request") : undefined;
			try {
				if (requestActive) await within(held.promise, "request while the run is active");
				await within(session.prompt(requestCommand), "command returns before the run completes");
			} finally { release.resolve(); }
			await running;
			if (scenario === "request ignored" || requestReset) {
				await waitUntil(() => settlementAborts.length === 1, "the request run settles without a reset");
				assert.equal(sessionManager.getEntries().filter(entry => entry.type === "compaction").length, 0);
				if (scenario === "request reload") await session.reload();
				if (scenario === "request startup") await runner.emit({ type: "session_start", reason: "startup" });
				await session.prompt("a later user prompt");
				assert.match(requests[1]!.join("\n"), /a later user prompt/);
				if (scenario === "request ignored") await session.prompt("/slate handoff --hard");
			}
			const accepting = requestActive || requestReset || scenario === "request ignored" ? 1 : 0;
			await waitUntil(() => settlementAborts.length === (requestActive ? 2 : accepting + 2), "the reset continuation settles");
			assert.ok(settlementAborts.every(aborted => !aborted));
			assert.ok(signals.every(signal => signal?.aborted === false));
			assert.equal(requests.length, (requestActive || accepting) ? 3 : 2);
			assert.strictEqual(host.session, session);
			assert.equal(host.session.sessionManager.getSessionId(), sessionId);
			const sent = sessionManager.getEntries().filter(entry => entry.type === "custom_message" && entry.customType === "slate-handoff-request");
			assert.equal(sent.length, 1);
			const entry = sent[0]!;
			assert.ok(entry.type === "custom_message");
			assert.equal(entry.display, false);
			assert.equal(entry.content, [
				"[slate] The user requested a handoff in this session. Purpose: user-request.",
				...(requestFocus ? ["Handoff focus: Inspect records"] : []),
				"Start no other user work. The owning orchestrator can use slate_log.",
				"Save and verify typed handoff entries in order: active subtree log if present, then root log. Name any required subtree entry in the root entry.",
				"Brief after verified saves. On failed or unverified save, give a failure brief and write no further handoff entry.",
				"Report failed or incomplete preparation. Say 'not written' only for proved no-write. If unknown, say the write could not be verified.",
				"Put the recovery stop and pending repair steps first in the brief. Keep the brief concise. Give the goal, thread states with episode ids, and next actions.",
				"Do not wait for workers. Call handoff now with the brief and purpose user-request.",
			].join("\n"));
			assert.equal(String(entry.content).includes("Handoff focus: Inspect records"), !!requestFocus);
			const delivery = requestActive ? 1 : 0;
			assert.equal(requests[delivery]!.filter(message => message.includes("The user requested a handoff")).length, 1);
			if (requestActive) assert.doesNotMatch(requests[0]!.join("\n"), /The user requested a handoff/);
			const compactions = sessionManager.getEntries().filter(row => row.type === "compaction");
			assert.equal(compactions.length, 1);
			const next = requests.at(-1)!;
			assert.doesNotMatch(next.join("\n"), /The user requested a handoff|old user|handoff-one/);
			assert.equal(notices.filter(notice => notice === "slate: Slate asked the orchestrator to hand off in this session.").length, 1);
			if (scenario === "request ignored") assert.match(next[0]!, /A hard handoff reset.*Handoff purpose: user-request/);
			else {
				const focus = requestFocus && !requestReset ? `\n\nHandoff focus: ${requestFocus}` : "";
				const summary = `A normal handoff reset the conversation in this same session.\n\nHandoff purpose: user-request.${focus}\n\n${resetLookup}\n\nHandoff brief:\n${brief}`;
				assert.equal(compactions[0]?.summary, summary);
				assert.ok(next[0]?.includes(JSON.stringify(summary).slice(1, -1)));
			}
			return;
		}
		const run = paused || scenario === "purpose refusal"
			? session.sendCustomMessage({ customType: "fixture", content: "accepting user prompt", display: false }, { triggerTurn: true })
			: session.prompt("accepting user prompt");
		if (scenario === "deferred prompt") {
			await within(held.promise, "hold the accepting settlement");
			try {
				await session.prompt("deferred user prompt");
				assert.equal(notices.some(text => text.includes("normal handoff reset complete")), false);
			} finally { release.resolve(); }
		}
		if (scenario === "run before reset") {
			try {
				await waitUntil(() => requests.length === 2 && notices.some(text => text.includes("another run started")), "failure while the new run is active");
				assert.equal(signals[1]?.aborted, false);
			} finally { release.resolve(); }
		}
		if (earlyRejection) {
			await assert.rejects(run, scenario === "early deferred no auth" ? /No API key/i : /No model/i);
			assert.ok(queuedRejection);
			if (scenario === "early deferred no auth") t.mock.restoreAll();
			else assert.equal(Reflect.deleteProperty(session, "model"), true);
			await waitUntil(() => requests.length === 2, "lost marker heals without user activity");
			await within(session.waitForIdle(), "healed reset settles");
			assert.match(requests[1]![0]!, /A normal handoff reset/);
			assert.doesNotMatch(requests[1]!.join("\n"), /old user|earlier deferred prompt/);
			assert.equal(sessionManager.getEntries().filter(entry => entry.type === "compaction").length, 1);
			assert.equal(sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "slate-handoff-failure").length, 0);
			return;
		}
		if (teardown) {
			await within(held.promise, "compaction is pending");
			const closing = scenario === "quit during compaction" ? host.dispose() : host.newSession();
			try { await within(compactAborted.promise, "Pi cancels the compaction for shutdown"); }
			finally { release.resolve(); }
			await within(closing.then(() => undefined), "finish real host shutdown");
			await within(run, "the late callback finishes");
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.equal(requests.length, 1);
			assert.equal(sessionManager.getEntries().some(entry => entry.type === "compaction" || (entry.type === "custom_message" && entry.customType.startsWith("slate-handoff"))), false);
			assert.deepEqual(notices, []);
			if (scenario === "replace during compaction") {
				assert.notEqual(host.session.sessionManager.getSessionId(), sessionId);
				await host.session.prompt("successor input only");
				assert.deepEqual(requests[1], [JSON.stringify([{ type: "text", text: "successor input only" }])]);
			}
			return;
		}
		if (overlap || beforeSummary) {
			try {
				if (overlap) await waitUntil(() => sessionManager.getEntries().some(entry => entry.type === "compaction"), "storage while the competing run is held");
				else await waitUntil(() => notices.some(text => text.includes("another run started")), "refusal before summary");
				assert.equal(signals[1]?.aborted, false);
				if (scenario === "held overlap settlement") {
					await session.sendCustomMessage({ customType: "fixture", content: "unrelated later message", display: false }, { triggerTurn: false });
				}
			} finally { release.resolve(); }
			if (scenario === "held overlap settlement") {
				try {
					await within(settleHeld.promise, "hold overlapping settlement open");
					await new Promise(resolve => setTimeout(resolve, 1100));
					assert.equal(continuationRequests, 0);
					assert.doesNotMatch(notices.join("\n"), /could not start the next run/);
				} finally { settleRelease.resolve(); }
			}
			await within(competingRun!, "overlap run settles");
		}
		if (scenario === "numbered command") {
			await run;
			await waitUntil(() => requests.length >= 2, "numbered command continues");
			assert.doesNotMatch(requests[1]!.join("\n"), /slate-normal-handoff:/);
		}
		await within(run, "accepting run settles");
		if (scenario === "direct disposal") {
			assert.equal(sessionManager.getEntries().filter(entry => entry.type === "compaction").length, 1);
			disposedDirectly = true;
			session.dispose();
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.equal(continuationRequests, 0);
			assert.equal(requests.length, 1);
			return;
		}
		if (scenario === "reload without workflow") {
			assert.equal(session.getActiveToolNames().includes("handoff"), true);
			assert.equal(markers, 1);
		}
		if (scenario === "marker consumed") {
			assert.ok(intervalTick);
			for (let second = 1; second < 30; second++) {
				intervalTick();
				await new Promise<void>(resolve => setImmediate(resolve));
			}
			assert.equal(markers, 30);
			assert.deepEqual(notices, []);
			intervalTick();
			assert.match(notices.join("\n"), /idle limit/);
			assert.equal(requests.length, 1);
			assert.equal(continuationRequests, 0);
			assert.equal(sessionManager.getEntries().filter(entry => entry.type === "custom_message" && entry.customType === "slate-handoff-failure" && !entry.display).length, 1);
			await session.prompt("/slate off");
			assert.equal(session.getActiveToolNames().includes("handoff"), false);
			return;
		}
		if (scenario === "startup retires owner" || scenario === "shutdown retires owner") {
			await session.prompt("/slate off");
			assert.doesNotMatch(notices.join("\n"), /reset is in progress/);
			assert.equal(sessionManager.getEntries().filter(entry => entry.type === "compaction").length, 0);
			assert.equal(requests.length, 1);
			if (scenario === "shutdown retires owner") assert.match(notices.join("\n"), /cancelled.*reload/i);
			return;
		}
		if (scenario === "reload after storage") {
			assert.ok(reload);
			await within(reload, "reload after verified storage");
			assert.match(notices.join("\n"), /reset is in effect.*reload stopped the request/);
			assert.doesNotMatch(notices.join("\n"), /cancelled the normal handoff/);
			const file = sessionManager.getSessionFile();
			assert.ok(file);
			const branch = SessionManager.open(file).getBranch();
			assert.equal(branch.filter(entry => entry.type === "custom_message" && entry.customType === "slate-handoff-failure" && !entry.display).length, 1);
			const purpose = branch.findLast(entry => entry.type === "custom" && entry.customType === "slate-handoff-purpose");
			assert.ok(purpose?.type === "custom");
			assert.deepEqual(purpose.data, { sessionId, purpose: "user-request", consumed: true });
			assert.equal(continuationRequests, 0);
			assert.equal(requests.length, 1);
			return;
		}
		if (scenario === "slow input") {
			try { assert.ok(sessionManager.getEntries().some(entry => entry.type === "compaction")); }
			finally { release.resolve(); }
			await within(slowInput!, "prompt exits preflight");
			assert.equal(requests.length, 2);
			assert.match(requests[1]![0]!, /A normal handoff reset/);
			assert.match(requests[1]!.join("\n"), /slow new input/);
			assert.equal(continuationRequests, 0);
			assert.doesNotMatch(notices.join("\n"), /cancelled/);
			return;
		}
		if (counted) {
			await waitUntil(() => requests.length === 2, "the normal reset continues");
			await within(session.waitForIdle(), "the normal reset continuation settles");
			if (executing) {
				assert.equal(waitingAtReset, 0, "the reset count excludes a stopped waiter before its finalizer");
				await assert.rejects(stoppedWaiter!.terminal, /cancelled by the session owner/);
			} else {
				workerRelease[1]!.resolve();
				await within(closeEntered.promise, "the finished worker still holds a slot");
			}
			for (let i = 0; i < 3; i++) {
				sessionManager.appendMessage({ role: "user", content: `history for hard reset ${i}`, timestamp: Date.now() });
			}
			await within(session.prompt("/slate handoff --hard"), "hard reset command");
			await waitUntil(() => requests.length >= 3, "the hard reset continues");
			await within(session.waitForIdle(), "the hard reset continuation settles");
			const stored = sessionManager.getEntries().filter(entry => entry.type === "compaction");
			assert.equal(stored.length, 2);
			for (const [index, kind] of ["normal", "hard"].entries()) {
				assert.match(stored[index]!.summary, new RegExp(`A ${kind} handoff reset.*\\n\\nThreads still in progress: 1\\.`));
				assert.ok(requests[index + 1]![0]?.includes(JSON.stringify(stored[index]!.summary).slice(1, -1)));
			}
			assert.equal(countedState.manager!.occupancy().running.length, 1);
			if (executing) {
				const pending = workerResults[0]!;
				assert.equal(countedState.manager!.inspectionThread(pending.id)?.status, "running");
				workerRelease[0]!.resolve();
				const result = await within(pending.terminal, "executing worker completes after hard reset");
				assert.equal(result.thread.status, "successful");
				assert.match(result.episodeText, /Worker finished after admission/);
				return;
			}
			const pending = workerResults[1]!;
			const record = countedState.manager!.inspectionThread(pending.id);
			assert.equal(record?.status, "successful");
			const { tools, ctx } = countedState;
			assert.ok(ctx);
			const resultTool = tools.get("thread_result")!;
			const list = await tools.get("threads")!.execute("list", {}, undefined, undefined, ctx);
			assert.match(extractContextText({ messages: [list] }), /Threads: 3\. Queued: 0\. Running: 0\. Successful: 2\. Failed: 0\. Cancelled: 1\./);
			const pendingResult = await resultTool.execute("pending", { id: pending.id }, undefined, undefined, ctx);
			assert.partialDeepStrictEqual(pendingResult.details, { status: "successful", complete: false });
			closeRelease.resolve();
			await within(pending.terminal, "worker finishes after both resets");
			const result = await resultTool.execute("finished", { id: pending.id }, undefined, undefined, ctx);
			assert.partialDeepStrictEqual(result.details, { status: "successful", complete: true });
			assert.match(extractContextText({ messages: [result] }), /Worker finished after admission/);
			return;
		}
		if (secondReset) {
			await waitUntil(() => requests.length >= 3, "continuation from the second reset");
			await competingRun;
			assert.match(requests[1]![0]!, /A normal handoff reset/);
			assert.match(requests[2]![0]!, scenario === "second hard reset" ? /A hard handoff reset/ : /second reset brief/);
			assert.equal(requests.length, 3);
			assert.equal(continuationRequests, scenario === "second hard reset" ? 0 : 1);
			assert.doesNotMatch(notices.join("\n"), /a normal handoff reset is in progress|could not start the next run/);
			return;
		}
		if (failedAttempt) {
			assert.match(requests[1]!.join("\n"), /batch read result/);
			assert.equal(retryStarts, retries ? 1 : 0);
			assert.deepEqual(retryErrors, stopped ? ["Retry cancelled"] : scenario === "retry exhausted" ? ["503 service unavailable"] : []);
			assert.deepEqual(overflowEnds, overflow ? [true] : []);
			const entries = sessionManager.getEntries();
			const errors = entries.filter(entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error");
			assert.equal(errors.length, scenario === "retry exhausted" ? 2 : 1);
			for (const [index, entry] of errors.entries()) {
				assert.ok(entry.type === "message" && entry.message.role === "assistant");
				assert.equal(isRetryableAssistantError(entry.message), true);
				assert.equal(isContextOverflow(entry.message, model.contextWindow), overflow);
				assert.equal(entries.some(edit => edit.type === "context_edit" && edit.targetId === entry.id && edit.replacement === null),
					index === 0 && (retries || overflow || scenario === "live retry disabled foreign edit"));
			}
		}
		if (stopped && scenario !== "retry stopped with queued input") {
			const cancellation = userRetry ? /received new user input/ : /accepting run stopped/;
			assert.equal(stoppedWait, true, "Pi entered the automatic retry wait");
			await waitUntil(() => notices.some(text => cancellation.test(text) || text.includes("normal handoff reset complete")), "retry stop outcome");
			assert.match(notices.join("\n"), cancellation);
			assert.doesNotMatch(notices.join("\n"), /main recovery did not start/);
			const acceptingRequests = scenario === "retry stopped with follow-up" ? 4 : scenario === "retry stopped" || scenario === "retry stopped with extension then abort" ? 2 : 3;
			assert.equal(requests.length, acceptingRequests, "cancellation starts no model request");
			assert.deepEqual(providers, Array(acceptingRequests).fill(model.provider));
			const branch = sessionManager.getBranch();
			assert.equal(branch.some(entry => entry.type === "compaction"), false);
			const intent = branch.findLast(entry => entry.type === "custom" && entry.customType === "slate-handoff-purpose");
			assert.ok(intent?.type === "custom");
			assert.deepEqual(intent.data, { sessionId, purpose: "user-request" });
			const report = branch.findLast(entry => entry.type === "custom_message" && entry.customType === "slate-handoff-failure");
			assert.ok(report?.type === "custom_message");
			assert.equal(report.display, false);
			assert.match(String(report.content), cancellation);
			await session.prompt("next user prompt");
			assert.deepEqual(providers, Array(acceptingRequests + 1).fill(model.provider));
			const input = requests[acceptingRequests]!.join("\n");
			assert.match(input, /old user 0/);
			assert.match(input, /accepting user prompt/);
			assert.match(input, cancellation);
			assert.match(input, /next user prompt/);
			assert.doesNotMatch(input, /A normal handoff reset/);
			return;
		}
		if (scenario === "replacement after acceptance") {
			assert.notEqual(host.session.sessionManager.getSessionId(), sessionId);
			assert.equal(sessionManager.getEntries().some(entry => entry.type === "compaction"), false);
			await host.session.prompt("replacement session input");
			assert.equal(requests.length, 2);
			assert.match(requests[1]!.join("\n"), /replacement session input/);
			assert.doesNotMatch(requests[1]!.join("\n"), /handoff|old user|old answer/);
			return;
		}
		if (scenario === "cancelled purpose reused") {
			await waitUntil(() => notices.some(text => /accepting run stopped/.test(text)), "the normal cancellation is reported");
			assert.match(notices.find(text => /accepting run stopped/.test(text))!, /Run \/slate handoff .* or \/slate resume/);
			await session.prompt("/slate handoff --hard");
			await session.waitForIdle();
			assert.match(notices.join("\n"), /hard handoff reset complete. Purpose: post-check/);
			assert.match(requests[1]![0]!, /Handoff purpose: post-check/);
			return;
		}
		const rejection = scenario === "blank brief" ? /nonblank text/ : scenario === "oversize brief" ? /6001 Unicode code points.*6000/ :
			scenario === "purpose refusal" ? /purpose write denied/ : scenario === "null brief" || scenario === "numeric brief" ? /brief.*text/i : undefined;
		if (rejection) {
			assert.equal(requests.length, 2);
			assert.ok(requests[1]?.some(text => rejection.test(text)));
			assert.equal(sessionManager.getEntries().some(entry => entry.type === "compaction" || (entry.type === "custom" && entry.customType === "slate-handoff-purpose")), false);
			return;
		}
		if (shortHistory) {
			const early = scenario === "short history early prompt";
			const refusal = /Pi refused the handoff reset because the history is short/;
			const notice = (text: string) => paused ? /Nothing to compact.*Run \/slate handoff .* or \/slate resume/.test(text)
				: text === "slate: Pi refused the handoff reset because the history is short. The conversation stays unchanged. The orchestrator should tell the user and continue with the next step without another handoff.";
			const expectedRuns = paused ? 1 : repeatRefusal ? 3 : 2;
			await waitUntil(() => notices.some(notice), "short history refusal notice");
			await waitUntil(() => settlementAborts.length >= expectedRuns, "short history runs settle");
			await within(competingRun ?? Promise.resolve(), "early prompt settles");
			for (let turn = 0; turn < 3; turn++) await new Promise<void>(resolve => setImmediate(resolve));
			await within(session.waitForIdle(), "short history is idle");
			assert.equal(settlementAborts.length, expectedRuns);
			assert.equal(continuationRequests, paused || early ? 0 : 1);
			assert.equal(requests.length, expectedRuns);
			assert.equal(sessionManager.getSessionId(), sessionId);
			const entries = sessionManager.getBranch();
			assert.equal(entries.some(entry => entry.type === "compaction"), false);
			const reports = entries.filter(entry => entry.type === "custom_message" && entry.customType === "slate-handoff-failure");
			assert.equal(reports.length, repeatRefusal ? 2 : 1);
			assert.ok(reports.every(entry => entry.type === "custom_message" && !entry.display && notice(String(entry.content))));
			if (paused) {
				const saved = entries.findLast(entry => entry.type === "custom" && entry.customType === "slate-state");
				assert.ok(saved?.type === "custom" && (saved.data as { paused: boolean }).paused);
				await session.prompt("prompt blocked by pause");
				assert.equal(requests.length, 1);
			} else {
				const nextInput = requests[1]!.join("\n");
				assert.match(nextInput, /accepting user prompt/);
				if (early) {
					assert.match(nextInput, /prompt after compaction ends/);
				} else assert.match(nextInput, refusal);
				if (repeatRefusal) {
					assert.match(nextInput, /prompt behind reset/);
					assert.match(requests[2]!.join("\n"), /second reset brief/);
					assert.equal(requests[2]!.filter(text => refusal.test(text)).length, 3);
				}
			}
			if (early) {
				await within(session.prompt("prompt after short history refusal"), "prompt after short history refusal settles");
				await within(session.waitForIdle(), "short history is idle after the later prompt");
				assert.equal(requests.length, expectedRuns + 1);
				const laterInput = requests[expectedRuns]!.join("\n");
				assert.match(laterInput, refusal);
				assert.match(laterInput, /accepting user prompt/);
			}
			return;
		}
		const failure = {
			"replaced summary": /could not verify the stored compaction/,
			"state save alone": /could not save its state/, "purpose write alone": /could not mark the purpose as used/,
			"continuation rejection": /could not start the next run/, "reload before reset": /cancelled.*reload/i,
			"redacted marker after abort": /accepting run stopped/, "reload without workflow": /cancelled.*reload/i,
			"run before reset": /another run started/, "branch move": /not on the current branch/,
			abort: /accepting run stopped/, steer: /received new user input/, "follow-up": /received new user input/,
			"extension input": /received new user input/, "input after second call": /received new user input/, "run before summary": /another run started/, "newer compaction": /no longer in effect/, "save failures": /could not mark the purpose as used/,
			"preparation fault": /could not prepare the normal handoff:.*entry count denied/, "unverified entry": /could not verify a stored reset/, "no model": /No model/i,
		} as Partial<Record<typeof scenario, RegExp>>;
		const expected = failure[scenario];
		if (expected) {
			const count = scenario === "input after second call" ? 3 : scenario === "run before reset" || beforeSummary || scenario === "steer" || scenario === "follow-up" || scenario === "extension input" ? 2 : 1;
			await waitUntil(() => notices.some(text => expected.test(text)), "failure notice");
			// A marker and its continuation each wait for a separate event loop turn.
			for (let turn = 0; turn < 3; turn++) await new Promise<void>(resolve => setImmediate(resolve));
			await within(session.waitForIdle(), "failure settles");
			assert.equal(continuationRequests, scenario === "continuation rejection" ? 1 : 0);
			assert.equal(requests.length, count, "failure requests no run");
			if (scenario === "redacted marker after abort") assert.equal(markers, 0);
			if (redactMarker || scenario === "reload without workflow") {
				assert.ok(requests.every(input => !input.join("\n").includes("slate-normal-handoff:")));
				assert.doesNotMatch(notices.join("\n"), /main recovery did not start/);
			}
			const reports = sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "slate-handoff-failure");
			assert.equal(reports.length, scenario === "save failures" ? 2 : 1);
			assert.ok(reports.every(entry => entry.type === "custom_message" && entry.display === false));
			if (scenario === "run before reset" || beforeSummary) {
				assert.equal(signals[1]?.aborted, false);
				assert.equal(competingAborts, 0);
				assert.ok(settlementAborts.length >= 2);
				assert.ok(settlementAborts.every(aborted => !aborted), JSON.stringify(settlementAborts));
				assert.equal(notices.filter(text => expected.test(text)).length, 1);
			}
			if (saveFailure || scenario === "replaced summary") {
				if (scenario === "save failures") assert.match(notices.join("\n"), /could not save its state/);
				const path = sessionManager.getSessionFile();
				assert.ok(path);
				const branch = SessionManager.open(path).getBranch();
				const savedPause = branch.findLast(entry => entry.type === "custom" && entry.customType === "slate-state");
				const savedPurpose = branch.findLast(entry => entry.type === "custom" && entry.customType === "slate-handoff-purpose");
				assert.ok(savedPause?.type === "custom");
				assert.equal((savedPause.data as { paused: boolean }).paused, scenario !== "purpose write alone");
				assert.ok(savedPurpose?.type === "custom");
				assert.deepEqual(savedPurpose.data, { sessionId, purpose: "context-budget", ...(scenario === "state save alone" ? { consumed: true } : {}) });
			}
			if (scenario === "no model") assert.equal(Reflect.deleteProperty(session, "model"), true);
			if (scenario === "replaced summary") await session.prompt("/slate resume");
			await session.prompt("next user prompt");
			assert.ok(requests[count]?.some(text => expected.test(text)));
			return;
		}
		const beforeReset = scenario === "retry exhausted" || scenario === "retry success" || scenario === "retry live delay" || queuedRetry ? 3
			: scenario === "batch" || scenario === "hidden input" || scenario === "invalid second call" || overlap || replaceBrief || recovery || failedAttempt ? 2 : 1;
		await waitUntil(() => requests.length >= beforeReset + (recovery ? 2 : 1), "model input after reset");
		await session.waitForIdle();
		assert.equal(sessionManager.getSessionId(), sessionId);
		assert.equal(requests.length, beforeReset + (scenario === "queued during compaction" || recovery ? 2 : 1));
		if (failedAttempt) assert.ok(providers.every(provider => provider === model.provider));
		if (recovery) {
			assert.deepEqual(providers, [model.provider, model.provider, model.provider, alternate.provider]);
			assert.match(requests[3]![0]!, /A normal handoff reset/);
			assert.doesNotMatch(requests[3]!.join("\n"), /old user|batch read result/);
		}
		if (scenario === "blocked commands") {
			assert.equal(notices.filter(text => text.includes("a normal handoff reset is in progress")).length, 4);
			await session.prompt("/slate off");
			assert.equal(session.getActiveToolNames().includes("handoff"), false);
			assert.equal(session.getAllTools().find(tool => tool.name === "handoff")?.exposure, "hidden");
		}
		if (scenario === "queued during compaction") assert.ok(requests.at(-1)?.some(text => text.includes("input queued during compaction")));
		if (scenario === "batch") assert.ok(requests[1]?.some(text => text.includes("batch read result")));
		if (scenario === "invalid second call") assert.ok(requests[1]?.some(text => text.includes("Provide the brief as text.")));
		const stored = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		assert.ok(stored?.type === "compaction");
		const purpose = scenario === "latest brief" ? "track-boundary" : scenario === "context budget" ? "context-budget" : scenario === "paused explicit" ? "post-check" : "user-request";
		const intent = sessionManager.getBranch().findLast(entry => entry.type === "custom" && entry.customType === "slate-handoff-purpose");
		assert.ok(intent?.type === "custom");
		assert.deepEqual(intent.data, { sessionId, purpose, consumed: true });
		assert.equal(stored.summary, `A normal handoff reset the conversation in this same session.\n\nHandoff purpose: ${purpose}.\n\n${resetLookup}\n\nHandoff brief:\n${brief}`);
		assert.equal(stored.firstKeptEntryId, stored.id);
		assert.ok(notices.includes(`slate: normal handoff reset complete. Purpose: ${purpose}.`));
		const continuation = sessionManager.getBranch().find(entry => entry.type === "custom_message" && entry.customType === "slate-normal-handoff");
		if (continuation?.type === "custom_message") assert.equal(continuation.display, false);
		if (overlap) {
			assert.match(requests[1]!.join("\n"), /overlapping input/);
			assert.doesNotMatch(requests[2]!.join("\n"), /overlapping input/);
			assert.match(requests[2]!.join("\n"), /overlapping reply/);
			const serializedHistory = JSON.stringify(sessionManager.getEntries());
			assert.match(serializedHistory, /overlapping input/);
			assert.match(serializedHistory, /overlapping reply/);
			assert.match(notices.join("\n"), /Messages saved after the reset stay in model input/);
			assert.ok(requests[2]!.some(text => /Messages saved after the reset stay in model input/.test(text)));
		}
		if (scenario === "held overlap settlement") {
			assert.match(requests[2]!.join("\n"), /unrelated later message/);
			assert.match(requests[2]!.join("\n"), /unrelated later prompt/);
			assert.equal(continuationRequests, 0);
		}
		if (scenario === "queued commands") {
			assert.equal(notices.filter(text => /a normal handoff reset is in progress/.test(text)).length, 3);
			assert.match(notices.join("\n"), /Project key:.*No stored model/);
		}
		if (scenario === "late registrations") {
			assert.equal(foreignCalls, 0);
			assert.ok(markers >= 2);
			assert.ok(requests.every(input => !input.join("\n").includes("slate-normal-handoff:")));
		}
		if (scenario === "redacted marker on success") {
			assert.equal(continuationRequests, 1);
			assert.ok(requests.every(input => !input.join("\n").includes("slate-normal-handoff:")));
		}
		if (replaceBrief) {
			assert.match(requests[1]!.join("\n"), /user input after call 1/);
			assert.doesNotMatch(requests[2]!.join("\n"), /first brief before user input/);
		}
		if (scenario === "consumed input" || scenario === "rejected input") {
			assert.equal(undeliveredObserved, true);
			assert.ok(requests.every(input => !input.join("\n").includes("undelivered prompt")));
		}
		const input = requests[beforeReset]!;
		assert.ok(input[0]?.includes(JSON.stringify(stored.summary).slice(1, -1)));
		assert.doesNotMatch(input.join("\n"), /accepting user prompt|old (user|answer)|handoff-one|batch read result/);
		if (scenario === "run during compaction") assert.ok(input.some(text => text.includes("Continue from the normal handoff message above.")));
		else if (scenario !== "held overlap settlement") assert.ok(input[1]?.includes(scenario === "deferred prompt" ? "deferred user prompt" : "Continue from the normal handoff message above."));
		assert.equal(sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "slate-normal-handoff").length, scenario === "deferred prompt" || scenario === "held overlap settlement" ? 0 : 1);
		if (scenario === "paused explicit") {
			const file = sessionManager.getSessionFile();
			assert.ok(file);
			const reopened = SessionManager.open(file);
			const branch = reopened.getBranch();
			const savedPause = branch.findLast(entry => entry.type === "custom" && entry.customType === "slate-state");
			const savedPurpose = branch.findLast(entry => entry.type === "custom" && entry.customType === "slate-handoff-purpose");
			assert.ok(savedPause?.type === "custom");
			assert.equal((savedPause.data as { paused: boolean }).paused, false);
			assert.ok(savedPurpose?.type === "custom");
			assert.deepEqual(savedPurpose.data, { sessionId, purpose: "post-check", consumed: true });
			for (let i = 0; i < 3; i++) reopened.appendMessage({ role: "user", content: `later hard history ${i}`, timestamp: Date.now() });
			const restart = await createAgentSessionRuntime(createRuntime, { cwd: root, agentDir, sessionManager: reopened });
			t.after(() => restart.dispose());
			await bind(restart.session);
			await restart.session.prompt("/slate handoff --hard");
			await restart.session.waitForIdle();
			assert.match(notices.join("\n"), /hard handoff reset complete. Purpose: user-request/);
			assert.match(requests.at(-1)![0]!, /Handoff purpose: user-request/);
		}
	});
}
