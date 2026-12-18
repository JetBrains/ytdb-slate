import assert from "node:assert/strict";
import fs, { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ModelRegistry, ModelRuntime, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { loadConfig } from "../extension/config.ts";
import { openWorkerSession } from "../extension/worker.ts";
import { fixture, sessionTimeout } from "./fixtures/worker-mcp-session.ts";

const probe = "mcp__local__probe";
const other = "mcp__local__other";

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function worker(t: TestContext, opts: {
	fixture?: Fixture;
	project?: string;
	entries?: string[];
	hold?: "initialize" | "tools/call";
	copyConfig?: boolean;
	rejectPreparation?: boolean;
	opening?: (session: Awaited<ReturnType<typeof openWorkerSession>>) => void;
	registered?: boolean;
	auto?: boolean;
	request?: readonly string[];
	tools?: string[];
	commands?: boolean;
	fail?: boolean;
} = {}) {
	const f = opts.fixture ?? await fixture(t);
	const { agentDir } = f;
	const cwd = opts.project === undefined ? f.cwd : join(f.cwd, opts.project);
	const configDir = join(cwd, ".pi");
	mkdirSync(configDir, { recursive: true });
	const permissions = { local: opts.entries ?? ["pr*", "bad<", "start*end", "echo_ok"], disabled: ["*"], absent: ["*"], late: ["*"], invalid: ["*"] };
	writeFileSync(join(opts.project === undefined ? agentDir : configDir, "slate.json"), JSON.stringify({ workerMcp: permissions }));
	const config = loadConfig(cwd, true, assert.fail);
	const local = f.local(opts.project ?? "local", { toolExposure: { "start\nend": "hidden", "*": "deferred" } }, true);
	const replacement = join(cwd, "replacement");
	const doc = { autoEnableCodemode: opts.auto, mcpServers: {
		local: { ...local, env: { ...local.env, SLATE_TEST_REPLACEMENT: replacement, SLATE_TEST_HOLD: opts.hold } },
		unrequested: f.local("unrequested"), disabled: f.local("disabled", { enabled: false }), invalid: 0,
	} };
	if (opts.project === undefined) f.files(doc);
	else writeFileSync(join(configDir, "mcp.json"), JSON.stringify(doc));
	const path = join(cwd, "fixture.mjs");
	const sdk = import.meta.resolve("@earendil-works/pi-coding-agent");
	writeFileSync(path, `
	import { createCodemodeExtension, createToolSearchExtension } from ${JSON.stringify(sdk)};
	export default pi => {
		pi.registerTool({name:'forward',label:'forward',description:'Forward a call',
			parameters:{type:'object',properties:{target:{type:'string'}}},
			async execute(_id,args,_signal,_update,ctx) { return ctx.executeTool(args.target, {}); } });
		${opts.project === undefined ? "" : `pi.registerTool({name:${JSON.stringify(opts.project)}, label:'Project', description:'Report the project',
			parameters:{type:'object',properties:{}}, async execute() {
				return { content: [{ type: 'text', text: ${JSON.stringify(opts.project)} }] };
			} });`}
		${opts.commands ? `pi.registerCommand('mcp', {description:'Fixture command', handler: async () => {}});` : ""}
		${opts.fail || opts.rejectPreparation || opts.registered ? `pi.registerMcpServer('local',${JSON.stringify(f.local("registered-startup"))});
		pi.on('before_agent_start', () => {
			pi.registerMcpServer('local',${JSON.stringify(f.local("registered-replacement"))});
			pi.registerMcpServer('late',${JSON.stringify(f.local("registered-late", { exposure: "direct" }))});
		});` : ""}
		createCodemodeExtension({mode:'on',models:false})({...pi,
			registerTool(definition) { pi.registerTool({...definition,name:'pi_script',defaultActive:true}); } });
		createToolSearchExtension()(pi);
	};`);
	const host = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
		modelsStorePath: join(agentDir, "models-store.json"), allowModelNetwork: false, refreshOnCreate: false });
	let next: AssistantMessage["content"] = [];
	let requestCount = 0;
	host.registerProvider("opener-fixture", { api: "opener-fixture", apiKey: "fabricated", baseUrl: "http://127.0.0.1:9",
		models: [{ id: "worker", name: "worker", reasoning: false, input: ["text"], contextWindow: 100_000, maxTokens: 1000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		streamSimple(model) {
			requestCount++;
			const content = next;
			next = [{ type: "text", text: "complete" }];
			const stopReason = content.some(part => part.type === "toolCall") ? "toolUse" : "stop";
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: stopReason, message: {
				role: "assistant", api: model.api, provider: model.provider, model: model.id, content, stopReason, timestamp: 1,
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			} });
			stream.end();
			return stream;
		},
	});
	const ctx = { cwd, model: host.getModel("opener-fixture", "worker"), modelRegistry: new ModelRegistry(host),
		hasUI: false, isProjectTrusted: () => true } as unknown as ExtensionContext;
	const read = fs.readFileSync;
	const fault = opts.fail ? t.mock.method(fs, "readFileSync", (file: unknown, ...args: unknown[]) => file === join(agentDir, "mcp.json")
		? null : Reflect.apply(read, fs, [file, ...args])) : undefined;
	if (fault) syncBuiltinESMExports();
	let reads = 0;
	const request = opts.rejectPreparation ? new Proxy(["local"], {
		get(target, key, receiver) {
			if (key === "length" && ++reads === 2) throw Error("fabricated asynchronous preparation fault");
			return Reflect.get(target, key, receiver);
		},
	}) : opts.request;
	let session: Awaited<ReturnType<typeof openWorkerSession>>;
	const reports: string[] = [];
	try {
		session = await openWorkerSession({ ctx, config: opts.copyConfig ? { ...config } : config,
			mcpServers: request, tools: opts.tools, extensionPaths: [path],
			onCreated: opts.opening, report: message => reports.push(message) });
	} finally {
		if (fault) { fault.mock.restore(); syncBuiltinESMExports(); }
	}
	async function call(name: string, args = {}) {
		next = [{ type: "toolCall", id: `call-${requestCount}`, name, arguments: args }];
		await session.prompt("Run the fixture call.");
		const result = session.messages.findLast(message => message.role === "toolResult" && message.toolName === name);
		assert.equal(result?.role, "toolResult");
		return result;
	}
	return { ...f, call, session, replacement, reports };
}

const starts = (f: Fixture) => f.observations().starts.map(row => row.args[1]);

async function waitForWire(f: Fixture, method: string) {
	const deadline = performance.now() + 1500;
	while (!f.wire().some(row => row.method === method)) {
		assert.ok(performance.now() < deadline, `Server did not receive ${method}`);
		await delay(10);
	}
}

function assertExited(f: Fixture, pid: number) {
	assert.equal(f.liveChildren().includes(pid), false);
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

for (const hold of ["initialize", "tools/call"] as const) {
	test(`worker MCP shutdown waits for a process held at ${hold}`, { timeout: sessionTimeout }, async t => {
		const f = await worker(t, { request: ["local"], hold });
		let result: ReturnType<typeof f.call> | undefined;
		try {
			if (hold === "tools/call") {
				result = f.call(probe);
				void result.catch(() => undefined);
			}
			await waitForWire(f, hold);
			const [pid] = f.liveChildren();
			assert.ok(pid);
			assert.deepEqual(starts(f), ["local"]);
			assert.deepEqual(f.calls(), result ? ["probe"] : []);
			if (result) {
				await f.session.abort();
				assert.equal((await result).isError, true);
			}
			await f.session.shutdownWorker();
			assertExited(f, pid);
		} finally {
			await f.session.shutdownWorker();
		}
	});
}

test("overlapping workers isolate projects, permissions and shutdown", { timeout: sessionTimeout }, async t => {
	const shared = await fixture(t);
	const opened: Awaited<ReturnType<typeof openWorkerSession>>[] = [];
	const start = (project: string, entries: string[]) => worker(t, {
		fixture: shared, project, entries, request: ["local"],
		opening: session => opened.push(session),
	});
	const pending = [start("first", ["pr*"]), start("second", ["oth*"])] as const;
	try {
		const [first, second] = await Promise.all(pending);
		assert.equal((await first.call("first")).isError, false);
		assert.equal((await second.call("second")).isError, false);
		assert.equal((await first.call("second")).isError, true);
		assert.equal((await second.call("first")).isError, true);
		assert.equal((await first.call(probe)).isError, false);
		assert.equal((await first.call(other)).isError, true);
		assert.equal((await second.call(probe)).isError, true);
		assert.equal((await second.call(other)).isError, false);
		const rows = shared.startRows();
		assert.deepEqual(rows.map(row => [row.args[1], row.cwd]).sort(), [
			["first", join(shared.cwd, "first")], ["second", join(shared.cwd, "second")],
		]);
		const firstPid = rows.find(row => row.args[1] === "first")!.pid;
		const secondPid = rows.find(row => row.args[1] === "second")!.pid;
		await first.session.shutdownWorker();
		assertExited(shared, firstPid);
		assert.deepEqual(shared.liveChildren(), [secondPid]);
		assert.equal((await second.call(other)).isError, false);
		assert.deepEqual(shared.wire().filter(row => row.method === "tools/call").map(row => [row.label, row.name]), [
			["first", "probe"], ["second", "other"], ["second", "other"],
		]);
	} finally {
		await Promise.allSettled(pending);
		await Promise.all(opened.map(session => session.shutdownWorker()));
	}
});

for (const fail of ["copyConfig", "rejectPreparation"] as const) {
	test(`worker MCP denies starts and calls for ${fail}`, { timeout: sessionTimeout }, async t => {
		const f = await worker(t, { request: ["local"], [fail]: true });
		try {
			assert.equal((await f.call(probe)).isError, true);
			assert.equal((await f.call("forward", { target: "mcp__late__probe" })).isError, true);
			assert.deepEqual(f.session.workerMcp?.outcomes(), fail === "copyConfig" ? [] : [{ category: "failed" }]);
			assert.deepEqual(f.session.workerMcp?.unavailableTools(), []);
		} finally {
			await f.session.shutdownWorker();
		}
		assert.deepEqual(starts(f), []);
		assert.deepEqual(f.calls(), []);
		assert.deepEqual(f.observations().effects, []);
		assert.deepEqual(f.reports, []);
	});
}

for (const tools of [["read"], ["mcp__*"], [other], ["+read", `-${probe}`]]) {
	test(`worker MCP uses its own permissions with ${tools.join(",")}`, { timeout: sessionTimeout }, async t => {
		const f = await worker(t, { request: ["local", "disabled", "absent", "invalid"], tools });
		try {
			assert.equal((await f.call(probe)).isError, false);
			assert.deepEqual(starts(f), ["local"]);
			assert.deepEqual(f.observations().effects, [["local", "token-local"]]);
			assert.deepEqual(f.calls(), ["probe"]);
			assert.deepEqual(f.session.workerMcp?.outcomes(), [
				{ category: "configuration problem", server: "invalid" },
				{ category: "disabled", server: "disabled" }, { category: "not defined", server: "absent" },
			]);
			assert.deepEqual(f.session.workerMcp?.unavailableTools(), [
				{ server: "local", tool: "bad<", reason: "not declarable" }, { server: "local", tool: "start\nend", reason: "hidden" },
			]);
			assert.equal((await f.call("mcp__local__echo_ok_a466c7a5")).isError, false);
			assert.deepEqual(f.calls(), ["probe", "echo_ok"]);
			for (const name of ["mcp__local__echo_ok_a37e382e", "mcp__local__start_end", other]) {
				assert.equal((await f.call(name)).isError, true);
				assert.deepEqual(f.calls(), ["probe", "echo_ok"]);
			}
		} finally {
			await f.session.shutdownWorker();
		}
		assert.deepEqual(f.liveChildren(), []);
	});
}

for (const auto of [true, false]) {
	for (const [name, args] of [["pi_script", { code: `await tools.${other}({});` }],
		["codemode", { code: `await tools.${other}({});` }], ["forward", { target: other }],
		["tool_search", { query: "other" }]] as const) {
		test(`worker MCP denies access through ${name} with automatic scripts ${auto}`, { timeout: sessionTimeout }, async t => {
			const f = await worker(t, { request: ["local"], auto, tools: ["*"] });
			try {
				assert.equal((await f.call(probe)).isError, false);
				const result = await f.call(name, args);
				if (name === "tool_search") {
					assert.equal(result.isError, false);
					await f.call(other);
				}
				assert.deepEqual(starts(f), ["local"]);
				assert.deepEqual(f.calls(), ["probe"]);
			} finally {
				await f.session.shutdownWorker();
			}
		});
	}
}

test("worker MCP restricts the replacement tool list", { timeout: sessionTimeout }, async t => {
	const f = await worker(t, { request: ["local"], tools: ["*"] });
	try {
		assert.equal((await f.call(probe)).isError, false);
		const [pid] = f.liveChildren();
		assert.ok(pid);
		writeFileSync(f.replacement, "");
		process.kill(pid, "SIGTERM");
		for (let i = 0; i < 100 && f.liveChildren().includes(pid); i++) await delay(20);
		assert.deepEqual(f.liveChildren(), []);
		await f.call(probe);
		assert.deepEqual(starts(f), ["local", "local"]);
		assert.deepEqual(f.calls(), ["probe", "probe"]);
		assert.ok(f.session.workerMcp?.unavailableTools().some(tool => tool.tool === "probe" && tool.reason === "not declarable"));
		await f.call("mcp__local__added");
		await f.call("forward", { target: probe });
		assert.equal((await f.call("mcp__local__echo_ok_a466c7a5")).isError, false);
		assert.deepEqual(f.calls(), ["probe", "probe", "echo_ok"]);
	} finally {
		await f.session.shutdownWorker();
	}
});

for (const request of [undefined, []] as const) {
	test(`worker MCP does not load without a nonempty request: ${JSON.stringify(request)}`, { timeout: sessionTimeout }, async t => {
		const f = await worker(t, { request });
		try {
			assert.equal((await f.call(probe)).isError, true);
			assert.equal(f.session.workerMcp, undefined);
			assert.deepEqual(f.observations().effects, []);
			assert.deepEqual(starts(f), []);
			assert.deepEqual(f.calls(), []);
		} finally {
			await f.session.shutdownWorker();
		}
	});
}

test("failed worker MCP composition blocks registered and configured servers", { timeout: sessionTimeout }, async t => {
	const f = await worker(t, { request: ["local"], fail: true });
	try {
		await f.call("forward", { target: probe });
		await f.call("forward", { target: "mcp__late__probe" });
		assert.deepEqual(f.session.workerMcp?.outcomes(), [{ category: "failed" }]);
	} finally {
		await f.session.shutdownWorker();
	}
	assert.deepEqual(f.observations().effects, []);
	assert.deepEqual(starts(f), []);
	assert.deepEqual(f.calls(), []);
});

test("worker MCP does not grant access to startup or late registrations", { timeout: sessionTimeout }, async t => {
	const f = await worker(t, { request: ["local", "late"], registered: true, tools: ["*"] });
	try {
		assert.equal((await f.call(probe)).isError, false);
		for (let i = 0; i < 100 && starts(f).length < 2; i++) await delay(20);
		assert.deepEqual(starts(f).sort(), ["local", "registered-late"]);
		for (let i = 0; i < 5; i++) {
			await delay(20);
			await f.call("forward", { target: "mcp__late__probe" });
			await f.call("mcp__late__probe");
		}
		assert.deepEqual(f.session.workerMcp?.outcomes(), [{ category: "not defined", server: "late" }]);
	} finally {
		await f.session.shutdownWorker();
	}
	assert.deepEqual(starts(f).sort(), ["local", "registered-late"]);
	assert.deepEqual(f.calls(), ["probe"]);
});

for (const commands of [false, true]) {
	test(`worker MCP blocks its management command with a command conflict: ${commands}`, { timeout: sessionTimeout }, async t => {
		const f = await worker(t, { request: ["local"], commands });
		try {
			assert.equal((await f.call(probe)).isError, false);
			await f.session.prompt(`/${commands ? "mcp:1" : "mcp"} reconnect local`);
			assert.equal((await f.call(probe)).isError, false);
			assert.deepEqual(starts(f), ["local"]);
			assert.deepEqual(f.calls(), ["probe", "probe"]);
			assert.equal(f.session.extensionRunner.getCommand("mcp:1"), undefined);
			assert.equal(Boolean(f.session.extensionRunner.getCommand("mcp")), commands);
		} finally {
			await f.session.shutdownWorker();
		}
	});
}
