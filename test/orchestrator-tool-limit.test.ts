import assert from "node:assert/strict";
import test from "node:test";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { registerSlateMode } from "../extension/mode.ts";
import { sanitizeWorkflowConfig, SlateStore } from "../extension/state.ts";
import { EMPTY_WORKER_EXTENSION_SET } from "../extension/worker-extensions.ts";

const LIMITED = ["read", "grep", "find", "ls", "thread", "threads", "episode", "slate_change", "slate_log", "slate_status"];

function harness(initial: string[], options: { seedDefault?: boolean; registered?: string[]; asyncThreadScheduling?: true } = {}) {
	const events = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
	let active = [...initial];
	let sets = 0;
	const registrations = new Map<string, unknown>();
	const api = {
		on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			events.set(name, [...(events.get(name) ?? []), handler]);
		},
		registerTool(tool: { name: string; parameters: unknown }) { registrations.set(tool.name, tool.parameters); },
		registerCommand(name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
			commands.set(name, command.handler);
		},
		getActiveTools: () => [...active],
		setActiveTools(names: string[]) { active = [...names]; sets++; },
		getAllTools: () => (options.registered ?? ["read", "bash", "mcp", "edit", "slate_change", "slate_log", "slate_status"])
			.map((name) => ({ name, parameters: registrations.get(name) })),
		appendEntry() {},
	};
	const ctx = {
		cwd: process.cwd(), mode: options.seedDefault ? "tui" : "print", hasUI: false,
		ui: { setWidget() {} },
		isProjectTrusted: () => false,
		sessionManager: { getBranch: () => [], getEntries: () => [] },
	} as unknown as ExtensionContext;
	const store = new SlateStore(api as unknown as ExtensionAPI);
	registerSlateMode(
		api as unknown as ExtensionAPI, store,
		{ startHandoff: async () => {}, effectiveContextBudget: () => undefined },
		() => ({ orchestratorModeDefault: options.seedDefault, workflow: sanitizeWorkflowConfig(options, assert.fail) }),
		() => EMPTY_WORKER_EXTENSION_SET,
	);
	const emit = async (name: string, event: unknown = {}) => {
		const results: unknown[] = [];
		for (const handler of events.get(name) ?? []) results.push(await handler(event, ctx));
		return results;
	};
	return {
		store,
		active: () => active,
		sets: () => sets,
		set: (names: string[]) => api.setActiveTools(names),
		on: api.on,
		emit,
		command: (args: string) => commands.get("slate")!(args, ctx),
		call: (toolName: string, input: Record<string, unknown> = {}) =>
			emit("tool_call", { type: "tool_call", toolCallId: "id", toolName, input }),
	};
}

const prompt = { systemPrompt: "Base prompt" };

test("real official codemode stays outside the orchestrator tool limit", { timeout: 10000 }, async () => {
	const root = mkdtempSync(join(tmpdir(), "slate-orchestrator-codemode-"));
	const settingsManager = SettingsManager.inMemory();
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	try {
		const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
			extensionFactories: [
				{ name: "official-codemode", factory: createCodemodeExtension({ mode: "on", models: false }) },
				{ name: "orchestrator", factory(pi) {
					const store = new SlateStore(pi);
					store.orchestratorMode = true;
					registerSlateMode(pi, store, { startHandoff: async () => {}, effectiveContextBudget: () => undefined },
						() => ({}), () => EMPTY_WORKER_EXTENSION_SET);
				} },
			] });
		await loader.reload();
		({ session } = await createAgentSession({ cwd: root, agentDir: root, resourceLoader: loader,
			settingsManager, sessionManager: SessionManager.inMemory(), tools: ["read", "codemode"] }));
		assert.equal(session.getAllTools().find(tool => tool.name === "codemode")?.sourceInfo.path, "<inline:official-codemode>");
		assert.ok(session.getActiveToolNames().includes("codemode"));
		await session.bindExtensions({ mode: "print" });
		assert.equal(session.getActiveToolNames().includes("codemode"), false);
		const blocked = await session.extensionRunner.emitToolCall({ type: "tool_call", toolCallId: "real-script",
			toolName: "codemode", input: { code: "return 1;" } });
		assert.deepEqual(blocked, { block: true, reason: "slate: orchestrator mode does not allow this tool." });
	} finally { session?.dispose(); rmSync(root, { recursive: true, force: true }); }
});

test("record tool collisions report a diagnostic and keep the first registration", { timeout: 10000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "slate-record-collision-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const settingsManager = SettingsManager.inMemory();
	const slate = { name: "slate", factory(pi: ExtensionAPI) {
		const store = new SlateStore(pi);
		store.orchestratorMode = true;
		registerSlateMode(pi, store, { startHandoff: async () => {}, effectiveContextBudget: () => undefined },
			() => ({}), () => EMPTY_WORKER_EXTENSION_SET);
	} };
	const other = { name: "other", factory(pi: ExtensionAPI) {
		for (const name of ["slate_log", "slate_status"]) {
			pi.registerTool({ name, label: name, description: "Fabricated test tool", parameters: Type.Object({}),
				async execute() { return { content: [], details: {} }; } });
		}
	} };
	for (const factories of [[slate, other], [other, slate]]) {
		const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: factories });
		await loader.reload();
		const loaded = loader.getExtensions();
		assert.equal(loaded.errors.length, 2);
		const { session } = await createAgentSession({ cwd: root, agentDir: root, settingsManager,
			resourceLoader: loader, sessionManager: SessionManager.inMemory() });
		try {
			await session.bindExtensions({ mode: "print" });
			for (const name of ["slate_log", "slate_status"]) {
				assert.ok(loaded.errors.some(error => error.error.includes(`Tool "${name}" conflicts`)));
				assert.equal(session.getAllTools().find(tool => tool.name === name)?.sourceInfo.path, `<inline:${factories[0]!.name}>`);
				assert.equal(session.getActiveToolNames().includes(name), factories[0] === slate, name);
				const blocked = await session.extensionRunner.emitToolCall({
					type: "tool_call", toolCallId: "record", toolName: name, input: { content: "private test text" },
				});
				assert.deepEqual(blocked, factories[0] === slate ? undefined : {
					block: true, reason: "slate record: record tool registration unavailable. Write state: no-write.",
				});
				if (factories[0] !== slate) {
					session.setActiveToolsByName([...session.getActiveToolNames(), name]);
					const tool = session.agent.state.tools.find(tool => tool.name === name);
					assert.ok(tool);
					assert.equal((await session.extensionRunner.emitToolCall({
						type: "tool_call", toolCallId: "reactivated", toolName: name, input: {},
					}))?.block, true);
				}
			}
		} finally { session.dispose(); }
	}
});

for (const asyncThreadScheduling of [undefined, true] as const) test(
	`later extension tools stay limited and return when orchestrator mode ends: async scheduling ${asyncThreadScheduling}`,
	{ timeout: 1000 }, async () => {
	const f = harness(["read", "bash", "slate_change"], { asyncThreadScheduling });
	await f.command("on");
	assert.deepEqual(f.active(), LIMITED);
	f.on("session_start", () => { f.set([...f.active(), "mcp"]); });
	await f.emit("session_start", { reason: "startup" });
	assert.deepEqual(f.active(), [...LIMITED, "mcp"], "later handler runs after Slate");
	await f.emit("before_agent_start", prompt);
	assert.deepEqual(f.active(), LIMITED, "run start restores the limited set");
	assert.deepEqual(await f.call("mcp", { secret: "do not repeat" }), [
		{ block: true, reason: "slate: orchestrator mode does not allow this tool." },
	]);
	assert.deepEqual(await f.call("read"), [undefined]);
	for (const name of ["slate_log", "slate_status"]) assert.deepEqual(await f.call(name), [undefined]);
	f.set([...f.active(), "mcp"]);
	assert.deepEqual(await f.call("mcp"), [
		{ block: true, reason: "slate: orchestrator mode does not allow this tool." },
	], "a mid-run activation still cannot execute");
	await f.command("off");
	assert.deepEqual(f.active(), ["read", "bash", "mcp"]);
	assert.deepEqual(await f.call("mcp"), [undefined]);
	for (const name of ["slate_log", "slate_status"]) assert.deepEqual(await f.call(name), [
		{ block: true, reason: "slate record: orchestrator mode required. Write state: no-write." },
	]);
});

test("mode-off startup removes both record tools", async () => {
	const f = harness(["read", "slate_log", "slate_status"]);
	await f.emit("session_start", { reason: "startup" });
	assert.deepEqual(f.active(), ["read"]);
});

test("off keeps an extra activated without another run start", { timeout: 1000 }, async () => {
	const f = harness(["read", "bash"]);
	await f.command("on");
	f.set([...LIMITED, "mcp"]);
	await f.command("off");
	assert.deepEqual(f.active(), ["read", "bash", "mcp"]);
});

test("run-start capture keeps an extra after enforcement removes it", { timeout: 1000 }, async () => {
	const f = harness(["read", "bash"]);
	await f.command("on");
	f.set([...LIMITED, "mcp"]);
	await f.emit("before_agent_start", prompt);
	assert.deepEqual(f.active(), LIMITED);
	await f.command("off");
	assert.deepEqual(f.active(), ["read", "bash", "mcp"]);
});

test("fresh default-on session restores only its startup tools", { timeout: 1000 }, async () => {
	const f = harness(LIMITED, {
		seedDefault: true,
		registered: [...LIMITED, "bash", "edit", "write"],
	});
	await f.emit("session_start", { reason: "startup" });
	assert.equal(f.store.orchestratorMode, true);
	await f.command("off");
	assert.deepEqual(f.active(), LIMITED.filter((name) => !["slate_change", "slate_log", "slate_status"].includes(name)));
});

test("restored mode with a non-restricted active set saves that set", { timeout: 1000 }, async () => {
	const f = harness(["read", "bash", "slate_change"]);
	f.store.orchestratorMode = true;
	await f.emit("session_start", { reason: "reload" });
	assert.deepEqual(f.active(), LIMITED);
	await f.command("off");
	assert.deepEqual(f.active(), ["read", "bash"]);
});

test("mode restored without a saved baseline restores all registered tools", { timeout: 1000 }, async () => {
	const f = harness([...LIMITED, "mcp"]);
	f.store.orchestratorMode = true;
	await f.emit("session_start", { reason: "reload" });
	assert.deepEqual(f.active(), LIMITED);
	await f.command("off");
	assert.deepEqual(f.active(), ["read", "bash", "mcp", "edit"]);
});

test("an equal active tool set does not rebuild the prompt", { timeout: 1000 }, async () => {
	const f = harness(["read", "bash"]);
	await f.command("on");
	const initialSets = f.sets();
	await f.emit("session_start", { reason: "startup" });
	await f.emit("before_agent_start", prompt);
	assert.equal(f.sets(), initialSets);
	f.set([...LIMITED].reverse());
	const reorderedSets = f.sets();
	await f.emit("before_agent_start", prompt);
	assert.equal(f.sets(), reorderedSets, "order alone does not require an update");
});
