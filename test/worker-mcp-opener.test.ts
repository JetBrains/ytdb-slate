import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { mkdirSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ModelRegistry, ModelRuntime, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { loadConfig } from "../extension/config.ts";
import { openWorkerSession } from "../extension/worker.ts";
import { fixture, noticeMarker, sessionTimeout } from "./fixtures/worker-mcp-session.ts";

const probe = "mcp__local__probe";
const other = "mcp__local__other";

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function worker(t: TestContext, opts: {
	fixture?: Fixture;
	project?: string;
	entries?: string[];
	permissions?: Record<string, string[]>;
	hold?: "initialize" | "tools/call";
	copyConfig?: boolean;
	rejectPreparation?: boolean;
	opening?: (session: Awaited<ReturnType<typeof openWorkerSession>>) => void;
	registered?: boolean;
	auto?: boolean;
	request?: readonly string[];
	tools?: string[];
	workerTools?: string[];
	piDefaults?: string[];
	hostTools?: string[];
	lateTools?: string[];
	search?: false;
	mcpServers?: (f: Fixture) => Record<string, unknown>;
	showNewlineTool?: boolean;
	commands?: boolean;
	fail?: boolean;
} = {}) {
	const f = opts.fixture ?? await fixture(t);
	const { agentDir } = f;
	const cwd = opts.project === undefined ? f.cwd : join(f.cwd, opts.project);
	const configDir = join(cwd, ".pi");
	mkdirSync(configDir, { recursive: true });
	const permissions = { local: opts.entries ?? ["pr*", "bad<", "start*end", "echo_ok"], disabled: ["*"], absent: ["*"], late: ["*"], invalid: ["*"], ...opts.permissions };
	writeFileSync(join(opts.project === undefined ? agentDir : configDir, "slate.json"),
		JSON.stringify({ workerMcp: permissions, workerTools: opts.workerTools }));
	if (opts.piDefaults) writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: opts.piDefaults }));
	const config = loadConfig(cwd, true, assert.fail);
	const toolExposure = opts.showNewlineTool ? { "*": "deferred" } : { "start\nend": "hidden", "*": "deferred" };
	const local = f.local(opts.project ?? "local", { toolExposure }, true);
	const replacement = join(cwd, "replacement");
	const doc = { autoEnableCodemode: opts.auto, mcpServers: {
		local: { ...local, env: { ...local.env, SLATE_TEST_REPLACEMENT: replacement, SLATE_TEST_HOLD: opts.hold } },
		unrequested: f.local("unrequested"), disabled: f.local("disabled", { enabled: false }), invalid: 0,
		...opts.mcpServers?.(f),
	} };
	if (opts.project === undefined) f.files(doc);
	else writeFileSync(join(configDir, "mcp.json"), JSON.stringify(doc));
	const path = join(cwd, "fixture.mjs");
	const sdk = import.meta.resolve("@earendil-works/pi-coding-agent");
	writeFileSync(path, `
	import { createCodemodeExtension, createToolSearchExtension } from ${JSON.stringify(sdk)};
	export default pi => {
		const register = name => pi.registerTool({name,label:'Extension fixture',description:'Return the extension tool name',
			parameters:{type:'object',properties:{}}, async execute() {
				return {content:[{type:'text',text:name}]};
			} });
		${opts.lateTools ? `pi.on('before_agent_start', () => {
			for (const name of ${JSON.stringify(opts.lateTools)}) register(name);
		});` : ""}
		pi.registerTool({name:'forward',label:'forward',description:'Forward a call',
			parameters:{type:'object',properties:{target:{type:'string'}}},
			async execute(_id,args,_signal,_update,ctx) {
				return ctx.executeTool(args.target, args.target === 'read_mcp_resource'
					? {server:'local',uri:'fixture://resource'} : {});
			} });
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
		${opts.search === false ? "" : "createToolSearchExtension()(pi);"}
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
			mcpServers: request, tools: opts.tools ?? config.workerTools, extensionPaths: [path], extensionToolNames: opts.hostTools,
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
	return { ...f, call, session, replacement, reports, requestCount: () => requestCount };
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

for (const { title, tool, host, withRequest } of [
	{ title: "keeps a late tool outside the MCP namespace unavailable", tool: "fixture_extra", host: false, withRequest: false },
	{ title: "preserves the accepted limit for a late tool in the MCP namespace", tool: "mcp__local__fixture_extra", host: false, withRequest: true },
	{ title: "keeps a host-selected tool available", tool: "mcp__local__fixture_extra", host: true, withRequest: true },
]) {
	test(`worker MCP ${title}`, { timeout: sessionTimeout }, async t => {
		const shared = await fixture(t);
		for (const requested of [false, true]) {
			const f = await worker(t, { fixture: shared, request: requested ? ["local"] : undefined,
				tools: ["read"], lateTools: [tool], hostTools: host ? [tool] : undefined });
			try {
				// Pi 1.10.0 selects tools by name.
				const result = await f.call(tool);
				assert.equal(result.isError, !(requested ? withRequest : host));
				if (!result.isError) assert.deepEqual(result.content, [{ type: "text", text: tool }]);
				assert.equal((await f.call(probe)).isError, !requested);
				assert.equal((await f.call("forward", { target: other })).isError, true);
			} finally {
				await f.session.shutdownWorker();
			}
			assert.deepEqual(starts(f), requested ? ["local"] : []);
			assert.deepEqual(f.calls(), requested ? ["probe"] : []);
			assert.deepEqual(f.observations().effects, requested ? [["local", "token-local"]] : []);
		}
	});
}

for (const selection of ["workerTools", "piDefaults", "hostTools"] as const) {
	test(`worker MCP denies calls selected by ${selection} alone`, { timeout: sessionTimeout }, async t => {
		const f = await worker(t, { request: ["local"], [selection]: [selection === "piDefaults" ? "mcp__local__*" : other] });
		try {
			assert.equal((await f.call(probe)).isError, false);
			assert.equal((await f.call("forward", { target: probe })).isError, false);
			const direct = await f.call(other);
			const forwarded = await f.call("forward", { target: other });
			assert.deepEqual(f.calls(), ["probe", "probe"]);
			assert.equal(direct.isError, true);
			assert.equal(forwarded.isError, true);
			assert.deepEqual(starts(f), ["local"]);
		} finally {
			await f.session.shutdownWorker();
		}
	});
}

function browserStub(t: TestContext) {
	const spawn = childProcess.spawn;
	const calls: string[] = [];
	const hook = t.mock.method(childProcess, "spawn", (file: string, ...args: unknown[]) => {
		if (["open", "rundll32", "xdg-open"].includes(file)) {
			calls.push(file);
			return { on() { return this; }, unref() {} };
		}
		return Reflect.apply(spawn, childProcess, [file, ...args]);
	});
	syncBuiltinESMExports();
	t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
	return calls;
}

function fakeSignInStore(f: Fixture, states: Record<string, unknown>) {
	const file = join(f.agentDir, "mcp-auth.json");
	const bytes = Buffer.from(JSON.stringify(states) + "\n");
	writeFileSync(file, bytes);
	return () => assert.deepEqual(fs.readFileSync(file), bytes);
}

for (const commands of [false, true]) {
	test(`worker MCP blocks sign-in and sign-out with a command conflict: ${commands}`, { timeout: sessionTimeout }, async t => {
		const shared = await fixture(t);
		const browserCalls = browserStub(t);
		const account = shared.remote("account");
		const assertUnchanged = fakeSignInStore(shared, {
			[`mcp__account|${account.url}`]: { tokens: { access_token: "fabricated", token_type: "Bearer" } },
		});
		const f = await worker(t, { fixture: shared, request: ["local", "account"], commands,
			permissions: { account: ["probe"] }, mcpServers: () => ({ account }) });
		try {
			assert.equal((await f.call("mcp__account__probe")).isError, false);
			assert.ok(f.observations().http.some(row => row.path === "/account" && row.method === "tools/call"
				&& row.headers.authorization === "Bearer fabricated"));
			const names = commands ? ["mcp:1", "mcp:2"] : ["mcp"];
			const requests: number[] = [];
			for (const name of names) {
				for (const operation of ["login", "logout"]) {
					const before = f.requestCount();
					await f.session.prompt(`/${name} ${operation} account`);
					assertUnchanged();
					assert.deepEqual(browserCalls, []);
					requests.push(f.requestCount() - before);
				}
			}
			assert.deepEqual(requests, names.flatMap(() => [1, 1]));
			assert.equal((await f.call(probe)).isError, false);
			assert.deepEqual(f.calls(), ["probe"]);
		} finally {
			await f.session.shutdownWorker();
		}
	});
}

test("worker MCP matches whole original names with line breaks and literal punctuation", { timeout: sessionTimeout }, async t => {
	const f = await worker(t, { request: ["local"], showNewlineTool: true,
		entries: ["probe", "pr*", "start*end", "echo-ok", "bad<"] });
	try {
		for (const name of [probe, "mcp__local__start_end", "mcp__local__echo_ok_a37e382e"]) {
			assert.equal((await f.call(name)).isError, false);
		}
		assert.equal((await f.call("mcp__local__echo_ok_a466c7a5")).isError, true);
		assert.equal(f.session.getAllTools().filter(tool => tool.name === probe).length, 1);
		assert.deepEqual(f.calls(), ["probe", "start\nend", "echo-ok"]);
	} finally {
		await f.session.shutdownWorker();
	}
});

test("worker MCP limits a lone wildcard to its server", { timeout: sessionTimeout }, async t => {
	const f = await worker(t, { request: ["local", "second"], entries: ["*"], permissions: { second: ["not-offered"] },
		mcpServers: f => ({ local: f.local("local"), second: f.local("second") }) });
	try {
		for (const name of [probe, other]) assert.equal((await f.call(name)).isError, false);
		for (const name of ["probe", "other"]) {
			const target = `mcp__second__${name}`;
			assert.equal((await f.call(target)).isError, true);
			assert.equal((await f.call("forward", { target })).isError, true);
		}
		assert.deepEqual(starts(f).sort(), ["local", "second"]);
		assert.deepEqual(f.wire().filter(row => row.method === "tools/call").map(row => [row.label, row.name]),
			[["local", "probe"], ["local", "other"]]);
	} finally {
		await f.session.shutdownWorker();
	}
});

for (const [first, second] of [["same-name", "same_name"], ["same_name", "same-name"]] as const) {
	test(`worker MCP uses the original server name: ${first}`, { timeout: sessionTimeout }, async t => {
		const shared = await fixture(t);
		const mcpServers = (f: Fixture) => ({ [first]: f.local(first), [second]: f.local(second) });
		for (const selected of [second, first]) {
			const f = await worker(t, { fixture: shared, request: ["local", selected], permissions: { [selected]: ["*"] }, mcpServers });
			try {
				assert.equal((await f.call(probe)).isError, false);
				assert.equal((await f.call("mcp__same_name__probe")).isError, selected !== first);
			} finally {
				await f.session.shutdownWorker();
			}
			assert.deepEqual(starts(f), selected === first ? ["local", "local", first] : ["local"]);
			assert.deepEqual(f.observations().effects, selected === first
				? [["local", "token-local"], [first, `token-${first}`]] : [["local", "token-local"]]);
			assert.deepEqual(f.wire().filter(row => row.method === "tools/call").map(row => [row.label, row.name]), selected === first
				? [["local", "probe"], ["local", "probe"], [first, "probe"]] : [["local", "probe"]]);
		}
	});
}

const unmappedTest = "worker MCP records an unmapped registration without allowing a call";
test(unmappedTest, { timeout: sessionTimeout }, async t => {
	if (process.env.SLATE_TEST_UNMAPPED_CHILD !== "1") {
		// The child loads the component with a different import and supplies no coverage records.
		const result = childProcess.spawnSync(process.execPath,
			["--test", "--test-reporter=tap", `--test-name-pattern=^${unmappedTest}$`, fileURLToPath(import.meta.url)], {
				encoding: "utf8", timeout: 10_000,
				env: { ...process.env, SLATE_TEST_UNMAPPED_CHILD: "1", NODE_V8_COVERAGE: undefined, NODE_TEST_CONTEXT: undefined },
			});
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.match(result.stdout, /^# pass 1$/m);
		return;
	}
	const componentUrl = new URL("../extension/worker-mcp-session.ts", import.meta.url).href;
	const sdk = JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"));
	const adapter = "data:text/javascript," + encodeURIComponent(`
		export * from ${sdk};
		import { createMcpExtension as stock } from ${sdk};
		export const createMcpExtension = options => pi => stock(options)({ ...pi,
			registerTool(definition) {
				pi.registerTool(definition.label === 'local/other' ? { ...definition, name: 'unmapped_tool' } : definition);
			}
		});`);
	const hook = registerHooks({ resolve(specifier, context, next) {
		if (context.parentURL === componentUrl && specifier === "@earendil-works/pi-coding-agent") return next(adapter, context);
		return next(specifier, context);
	} });
	try {
		const f = await worker(t, { request: ["local"], entries: ["probe", "other"], tools: ["*"] });
		try {
			assert.equal((await f.call(probe)).isError, false);
			const direct = await f.call("unmapped_tool");
			const forwarded = await f.call("forward", { target: "unmapped_tool" });
			assert.deepEqual(f.calls(), ["probe"]);
			assert.equal(direct.isError, true);
			assert.equal(forwarded.isError, true);
			assert.deepEqual(f.session.workerMcp?.unavailableTools(), [{ server: "local", tool: "other", reason: "name not mapped" }]);
			assert.deepEqual(starts(f), ["local"]);
		} finally {
			await f.session.shutdownWorker();
		}
	} finally {
		hook.deregister();
	}
});

test("worker MCP preserves the exclusion of Slate dispatch tools", { timeout: sessionTimeout }, async t => {
	const lateTools = ["thread", "threads", "episode", "slate_change"];
	const f = await worker(t, { request: ["local"], tools: ["*"], lateTools });
	try {
		assert.equal((await f.call("forward", { target: probe })).isError, false);
		for (const target of lateTools) {
			assert.equal((await f.call(target)).isError, true);
			assert.equal((await f.call("forward", { target })).isError, true);
		}
		assert.deepEqual(f.calls(), ["probe"]);
	} finally {
		await f.session.shutdownWorker();
	}
});

test("worker MCP exposes no resource calls or interactive sign-in", { timeout: sessionTimeout }, async t => {
	const shared = await fixture(t);
	const browserCalls = browserStub(t);
	const assertUnchanged = fakeSignInStore(shared, { unused: { tokens: { access_token: "fabricated" } } });
	const f = await worker(t, { fixture: shared, request: ["local", "signin"], tools: ["*"], permissions: { signin: ["*"] },
		mcpServers: f => {
			const local = f.local("local");
			return { local: { ...local, env: { ...local.env, SLATE_TEST_RESOURCES: "true" } }, signin: f.remote("needs-sign-in") };
		} });
	try {
		assert.equal((await f.call(probe)).isError, false);
		assert.ok(f.observations().http.some(row => row.path === "/needs-sign-in" && row.method === "initialize"));
		assert.equal((await f.call("mcp__signin__probe")).isError, true);
		const target = "read_mcp_resource";
		const direct = await f.call(target, { server: "local", uri: "fixture://resource" });
		const forwarded = await f.call("forward", { target });
		for (const name of ["pi_script", "codemode"]) {
			await f.call(name, { code: `await tools.${target}({server: 'local', uri: 'fixture://resource'});` });
		}
		await f.call("tool_search", { query: target });
		await f.call(target, { server: "local", uri: "fixture://resource" });
		assert.deepEqual(f.wire().filter(row => row.method.startsWith("resources/")).map(row => row.method), []);
		assert.equal(direct.isError, true);
		assert.equal(forwarded.isError, true);
		assert.ok(f.observations().http.every(row => row.method === "initialize"));
		assert.deepEqual(f.calls(), ["probe"]);
		assert.equal(f.session.extensionRunner.getCommand("mcp"), undefined);
	} finally {
		await f.session.shutdownWorker();
	}
	assertUnchanged();
	assert.deepEqual(browserCalls, []);
});

test("worker MCP does not retain raw connection failure notices", { timeout: sessionTimeout }, async t => {
	const shared = await fixture(t);
	const mcpServers = (f: Fixture) => ({ broken: f.remote("notice") });
	shared.files({ mcpServers: mcpServers(shared) });
	const notices: string[] = [];
	await shared.run(undefined, { notices });
	assert.ok(notices.some(notice => notice.startsWith("MCP servers need attention:") && notice.includes(noticeMarker)), JSON.stringify(notices));
	const initializes = () => shared.observations().http.filter(row => row.path === "/notice" && row.method === "initialize").length;
	const beforeWorker = initializes();
	assert.ok(beforeWorker > 0);
	const f = await worker(t, { fixture: shared, request: ["local", "broken"], permissions: { broken: ["*"] }, mcpServers, search: false });
	try {
		assert.equal((await f.call(probe)).isError, false);
		assert.equal((await f.call("mcp__broken__probe")).isError, true);
		assert.equal((await f.call("tool_search", { query: "probe" })).isError, true);
		assert.ok(initializes() > beforeWorker);
		assert.deepEqual(f.session.workerMcp?.outcomes(), []);
		const visible = [f.session.workerMcp?.outcomes(), f.session.workerMcp?.unavailableTools(),
			f.session.includedOperationFailure(), f.reports, f.session.messages, f.session.systemPrompt];
		assert.equal(JSON.stringify(visible).includes(noticeMarker), false);
		assert.deepEqual(f.calls(), ["probe"]);
	} finally {
		await f.session.shutdownWorker();
	}
});
