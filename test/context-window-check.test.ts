import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIRMED_OPENAI_MODELS } from "../extension/context-window-check.ts";
import slateExtension from "../extension/index.ts";
import { SHIPPED_LOGICAL_MODELS } from "../extension/logical-model-definitions.ts";
import { SLATE_STATE_FORMAT } from "../extension/state.ts";
import { writeProjectModel } from "../extension/startup-summary.ts";

const sol = "gpt-6.2-sol";
const luna = "gpt-6-luna";
const astra = "gpt-6-astra";
const model = (id = sol, contextWindow = 272_000, provider = "openai", baseUrl = "https://api.openai.com/v1") =>
	({ provider, id, contextWindow, baseUrl });

function fixture(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "slate-window-"));
	const agent = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agent);
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	const oldAgent = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	t.after(() => {
		if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldAgent;
		rmSync(root, { recursive: true, force: true });
	});
	type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
	const handlers = new Map<string, Handler[]>();
	const notices: string[] = [];
	const messages: unknown[] = [];
	const workers = new Map<string, ReturnType<typeof model>>();
	const authenticated = new Set<string>();
	const setConfig = (values: object, home = false) =>
		writeFileSync(join(home ? agent : join(cwd, ".pi"), "slate.json"), JSON.stringify(values));
	setConfig({ orchestratorModeDefault: true });
	let active: string[] = [];
	let command: (arg: string, ctx: ExtensionContext) => Promise<void>;
	const ctx = {
		cwd, mode: "tui", hasUI: true, model: model(), isProjectTrusted: () => true, isIdle: () => true,
		sessionManager: { getBranch: () => [], getEntries: () => [], getSessionFile: () => undefined },
		getContextUsage: () => undefined,
		modelRegistry: {
			find: (provider: string, id: string) => workers.get(`${provider}/${id}`),
			hasConfiguredAuth: (candidate: ReturnType<typeof model>) => authenticated.has(candidate.id),
		},
		ui: {
			notify: (message: string, level: string) => { if (level === "warning") notices.push(message); },
			setStatus() {}, setWidget() {},
		},
	};
	const emit = async (name: string, event: unknown) => {
		const results = [];
		for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx as unknown as ExtensionContext));
		return results;
	};
	const select = async (next: ReturnType<typeof model>) => {
		const previousModel = ctx.model;
		ctx.model = next;
		await emit("model_select", { type: "model_select", source: "set", model: next, previousModel });
	};
	slateExtension({
		on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		registerCommand(name: string, entry: { handler: typeof command }) { if (name === "slate") command = entry.handler; },
		registerTool() {}, registerToolRenderer() {}, appendEntry() {},
		getAllTools: () => [], getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; },
		getThinkingLevel: () => "low",
		setModel: async (next: ReturnType<typeof model>) => { await select(next); return true; },
		sendMessage: (message: unknown) => messages.push(message),
	} as unknown as ExtensionAPI);
	return {
		ctx, agent, cwd, notices, messages, setConfig, emit, select,
		start: () => emit("session_start", { type: "session_start", reason: "startup" }),
		command: (arg: string) => command(arg, ctx as unknown as ExtensionContext),
		addWorker(candidate: ReturnType<typeof model>, auth = true) {
			workers.set(`${candidate.provider}/${candidate.id}`, candidate);
			if (auth) authenticated.add(candidate.id);
		},
		windows: () => notices.filter(message => message.startsWith("slate: Pi registers")),
	};
}

test("startup checks the exact limit, provider, model and public HTTPS address", { timeout: 10000 }, async t => {
	const f = fixture(t);
	for (const candidate of [
		model(sol, 921_999), model(sol, 922_000), model(sol, 922_001),
		model(sol, 272_000, "openai-codex"), model(sol, 272_000, "azure"),
		model("older-model"), model(sol, 272_000, "openai", "https://api.openai.com.example.test/v1"),
		model(sol, 272_000, "openai", "http://api.openai.com/v1"), model(sol, 272_000, "openai", "not a URL"),
	]) {
		f.ctx.model = candidate;
		f.notices.length = 0;
		await f.start();
		assert.equal(f.windows().length, candidate.contextWindow === 921_999 ? 1 : 0, JSON.stringify(candidate));
	}
});

test("home switch, trusted project override, invalid switch and untrusted project", { timeout: 10000 }, async t => {
	const f = fixture(t);
	f.setConfig({ contextWindowCheck: false, orchestratorModeDefault: true }, true);
	await f.start();
	assert.deepEqual(f.windows(), []);
	f.setConfig({ contextWindowCheck: true });
	f.ctx.isProjectTrusted = () => false;
	await f.start();
	assert.deepEqual(f.windows(), []);
	f.ctx.isProjectTrusted = () => true;
	await f.start();
	assert.equal(f.windows().length, 1);
	f.setConfig({ contextWindowCheck: "false" });
	await f.start();
	assert.equal(f.windows().length, 2);
	assert.ok(f.notices.some(msg => /ignoring contextWindowCheck.*expected a boolean.*Using true/.test(msg)));
});

test("an invalid switch warns once even if string conversion throws", { timeout: 10000 }, async t => {
	const f = fixture(t);
	f.setConfig({}, false);
	f.setConfig({ orchestratorModeDefault: true, contextWindowCheck: { toString: false } }, true);
	await f.start();
	assert.deepEqual(f.notices.filter(msg => msg.includes("ignoring contextWindowCheck")), [
		'slate: ignoring contextWindowCheck {"toString":false} — expected a boolean. Using true.',
	]);
	assert.equal(f.windows().length, 1);
});

test("mode activation checks the main and worker models once", { timeout: 10000 }, async t => {
	const f = fixture(t);
	f.setConfig({});
	f.addWorker(model(luna));
	await f.start();
	assert.deepEqual(f.windows(), []);
	await f.select(model());
	assert.deepEqual(f.windows(), []);
	await f.command("on");
	assert.equal(f.windows().length, 1);
	assert.match(f.windows()[0]!, /gpt-6-luna/);
	assert.match(f.windows()[0]!, /gpt-6\.2-sol/);
	await f.command("on");
	await f.command("");
	await f.command("");
	assert.equal(f.windows().length, 1);
});

for (const arg of ["on", ""]) {
	test(`mode activation with ${JSON.stringify(arg)} checks a main model with no worker models`, { timeout: 10000 }, async t => {
		const f = fixture(t);
		f.setConfig({});
		await f.start();
		assert.deepEqual(f.windows(), []);
		await f.command(arg);
		assert.equal(f.windows().length, 1);
		assert.ok(f.windows()[0]!.includes(`openai/${sol}`));
	});
}

test("a restored context budget pause does not suppress the notice", { timeout: 10000 }, async t => {
	const f = fixture(t);
	const branch = [{
		type: "custom", customType: "slate-state",
		data: { format: SLATE_STATE_FORMAT, orchestratorMode: true, paused: true, pauseReason: "context-budget", threads: [], episodes: [] },
	}];
	Object.assign(f.ctx.sessionManager, { getBranch: () => branch });
	await f.start();
	assert.equal(f.windows().length, 1);
	await f.select(model(luna));
	assert.equal(f.windows().length, 2);
	assert.ok(f.windows()[1]!.includes(`openai/${luna}`));
	await f.emit("input", { type: "input", source: "interactive", text: "hello" });
	assert.ok(f.notices.some(msg => msg.includes("paused for handoff")));
	assert.deepEqual(f.messages, []);
});

test("scripted mode stays silent even when the command enables orchestrator mode", { timeout: 10000 }, async t => {
	const f = fixture(t);
	f.ctx.mode = "rpc";
	await f.start();
	await f.command("on");
	await f.select(model(luna));
	assert.deepEqual(f.windows(), []);

	f.ctx.mode = "tui";
	await f.start();
	assert.equal(f.windows().length, 1);
	f.ctx.mode = "rpc";
	await f.select(model());
	assert.equal(f.windows().length, 1);
});

test("startup combines eligible routes in one warning with one valid JSON block", { timeout: 10000 }, async t => {
	const f = fixture(t);
	f.setConfig({
		orchestratorModeDefault: true,
		router: { models: { include: ["sol-6.2", "luna-6", "gpt-6-astra"] }, compressor: { models: [{ model: "astra-6.3", effort: "low" }] } },
	});
	f.addWorker(model(sol, 300_000));
	f.addWorker(model(luna, 500_000));
	f.addWorker(model(astra), false);
	f.addWorker(model("gpt-6.3-astra"));
	await f.start();
	assert.equal(f.windows().length, 1);
	assert.ok(!f.notices.some(msg => msg.includes("logical model policy blocked")), f.notices.join("\n"));
	const text = f.windows()[0]!;
	assert.match(text, /272,000 tokens for openai\/gpt-6\.2-sol\. OpenAI accepts 922,000 input tokens/);
	assert.match(text, /500,000 tokens for openai\/gpt-6-luna\. OpenAI accepts 922,000 input tokens/);
	assert.equal(text.split("\n").filter(line => line.startsWith("slate: Pi registers")).length, 2);
	const blocks = text.split("\n").filter(line => line.startsWith("{"));
	assert.equal(blocks.length, 1);
	assert.deepEqual(JSON.parse(blocks[0]!), {
		providers: { openai: { modelOverrides: { [sol]: { contextWindow: 922000 }, [luna]: { contextWindow: 922000 } } } },
	});
	assert.ok(text.includes(join(f.agent, "models.json")));
	assert.match(text, /Merge it into the file if it exists/);
	assert.ok(text.includes("With the low value, Pi summarizes older worker messages earlier, and Slate can pause the main session earlier."));
	assert.ok(text.includes("Then restart Pi. You can also open /model, wait for the list to refresh and select the model again."));
	assert.match(text, /272,000 input tokens.*2 times the input rate.*1\.5 times the output rate.*whole request/);
	assert.ok(text.includes(`To stop this notice, set "contextWindowCheck": false in ${join(f.agent, "slate.json")}, or in .pi/slate.json of a trusted project. Then start a new session.`));
});

test("a blocked policy still checks the main model, but not workers", { timeout: 10000 }, async t => {
	const f = fixture(t);
	f.setConfig({ orchestratorModeDefault: true, router: { models: { include: ["unknown-logical-model"] } } });
	f.addWorker(model(luna));
	await f.start();
	assert.ok(f.notices.some(msg => msg.includes("logical model policy blocked")));
	assert.equal(f.windows().length, 1);
	assert.match(f.windows()[0]!, /gpt-6\.2-sol/);
	assert.doesNotMatch(f.windows()[0]!, /gpt-6-luna/);
});

test("selection checks only the new model and startup clears the listed models", { timeout: 10000 }, async t => {
	const f = fixture(t);
	await f.start();
	assert.equal(f.windows().length, 1);
	f.addWorker(model(astra));
	await f.select(model(luna));
	assert.equal(f.windows().length, 2);
	assert.match(f.windows()[1]!, /gpt-6-luna/);
	assert.doesNotMatch(f.windows()[1]!, /gpt-6-astra/);
	await f.select(model(sol, 922_000));
	await f.select(model());
	await f.select(model(luna));
	assert.equal(f.windows().length, 2);
	await f.start();
	assert.equal(f.windows().length, 3);
	assert.match(f.windows()[2]!, /gpt-6-luna/);
});

test("private project model selection during startup joins the final combined warning", { timeout: 10000 }, async t => {
	const f = fixture(t);
	f.ctx.model = model("first-model");
	await f.start();
	assert.deepEqual(f.windows(), []);
	f.addWorker(model(luna));
	f.addWorker(model("gpt-6.3-astra"));
	writeProjectModel(f.cwd, { model: `openai/${luna}`, thinkingLevel: "low" });
	await f.start();
	assert.equal(f.ctx.model.id, luna);
	assert.equal(f.windows().length, 1);
	assert.match(f.windows()[0]!, /gpt-6-luna/);
	assert.match(f.windows()[0]!, /gpt-6\.3-astra/);
});

test("advice does not send a message, alter the system prompt or write settings", { timeout: 10000 }, async t => {
	const f = fixture(t);
	const models = join(f.agent, "models.json");
	writeFileSync(models, "{}\n");
	const event = { systemPrompt: "BASE", prompt: "Test prompt" };
	await f.start();
	assert.equal(f.windows().length, 1);
	const withCheck = await f.emit("before_agent_start", event);
	assert.ok(withCheck.some(reply => typeof (reply as { systemPrompt?: string } | undefined)?.systemPrompt === "string"));
	f.setConfig({ orchestratorModeDefault: true, contextWindowCheck: false });
	await f.start();
	const withoutCheck = await f.emit("before_agent_start", event);
	assert.equal(f.windows().length, 1);
	assert.deepEqual(withCheck, withoutCheck);
	assert.deepEqual(f.messages, []);
	assert.equal(readFileSync(models, "utf8"), "{}\n");
});

test("a notice failure does not stop startup or mode activation", { timeout: 10000 }, async t => {
	const f = fixture(t);
	const notify = f.ctx.ui.notify;
	const failure = "slate: Could not show the context window notice.";
	f.ctx.ui.notify = (message, level) => {
		if (message.startsWith("slate: Pi registers")) throw new Error("delivery failed");
		notify(message, level);
	};
	await f.start();
	assert.deepEqual(f.notices, [failure]);
	await f.command("off");
	f.ctx.modelRegistry.find = () => { throw new Error("lookup failed"); };
	f.ctx.ui.notify = (message, level) => {
		if (message === failure) throw new Error("warning failed");
		notify(message, level);
	};
	const fallback = t.mock.method(console, "warn", () => undefined);
	await f.command("on");
	assert.deepEqual(fallback.mock.calls.map(call => call.arguments), [[failure]]);
});

test("every shipped OpenAI route has a confirmed limit or a recorded exception", () => {
	const noConfirmedLimit: ReadonlySet<string> = new Set();
	for (const logical of SHIPPED_LOGICAL_MODELS) {
		const id = logical.providers.openai;
		if (id) assert.ok(CONFIRMED_OPENAI_MODELS.has(id) || noConfirmedLimit.has(id), id);
	}
});
