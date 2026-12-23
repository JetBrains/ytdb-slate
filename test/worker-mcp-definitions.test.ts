import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { prepareWorkerMcpDefinitions, prepareWorkerMcpPermissions, selectWorkerMcpDefinitions, type WorkerMcpDefinitions } from "../extension/worker-mcp-definitions.ts";

import { hasBuiltinMcp, readWorkerMcpList, type WorkerMcpList } from "../extension/worker-mcp.ts";

const secret = "fabricated-secret-value";
const broken = { command: secret, enabled: secret };
const good = { command: "local", args: ["global"] };
const names = ["one", "two", "same-name", "same_name", "missing"];
const config = (mcpServers: object, autoEnableCodemode?: unknown) => ({ mcpServers, autoEnableCodemode });
const issue = (server?: string) => server ? { category: "configuration problem", server } : { category: "configuration problem" };

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "slate-mcp-definitions-"));
	const user = join(root, "agent");
	const cwd = join(root, "project");
	const paths = [join(user, "mcp.json"), join(cwd, ".pi", "mcp.json")] as const;
	mkdirSync(user);
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	const env = { HOME: root, PI_CODING_AGENT_DIR: user, PI_OFFLINE: "1" };
	const previous = { ...process.env };
	Object.assign(process.env, env);
	t.after(() => {
		for (const key of Object.keys(env)) {
			if (previous[key] === undefined) delete process.env[key];
			else process.env[key] = previous[key];
		}
		rmSync(root, { recursive: true, force: true });
	});
	async function prepare(request = ["one"], permit = names) {
		if (!request.length) return (): WorkerMcpDefinitions => ({ status: "ready", config: { servers: [], errors: [] }, outcomes: [] });
		const check = await prepareWorkerMcpDefinitions(cwd);
		return (ctx: Parameters<typeof check>[0]) =>
			selectWorkerMcpDefinitions(check(ctx), request.filter(name => permit.includes(name)), entry => entry);
	}
	function file(index: 0 | 1, value: unknown) {
		writeFileSync(paths[index], typeof value === "string" ? value : JSON.stringify(value));
	}
	const context = (trusted = true) => ({ cwd, isProjectTrusted: () => trusted });
	return { root, paths, prepare, file, context };
}

function ready(outcome: WorkerMcpDefinitions) {
	assert.equal(outcome.status, "ready");
	assert.ok(!JSON.stringify(outcome.outcomes).includes(secret));
	assert.deepEqual(outcome.config.errors, []);
	return outcome;
}

test("worker MCP detects the built-in command by provenance, not its name", () => {
	const active = (name: string, path: string) => hasBuiltinMcp({
		getCommands: () => [{ name, source: "extension", sourceInfo: { path, source: "builtin", scope: "temporary", origin: "top-level" } }],
	});
	assert.equal(active("mcp:1", "builtin:mcp"), true);
	assert.equal(active("mcp", "/fixture/adapter.ts"), false);
	assert.equal(hasBuiltinMcp({ getCommands: () => [] }), false);
});

test("worker MCP applies both lists without requiring a common tool match", async t => {
	const f = fixture(t);
	const long = "z".repeat(65);
	f.file(0, config({ one: good, two: good, three: good, four: good, disabled: { ...good, enabled: false }, [long]: good }));
	f.file(1, config({ project: good }));
	const warn = (message: string) => warnings.push(message);
	const warnings: string[] = [];
	const list = (entries: object) => readWorkerMcpList(entries, assert.fail);
	const home = list({ one: ["read*"], two: ["get"], three: ["*"] });
	const project = list({ one: ["read_issue"], two: ["check"], four: ["*"] });
	const resolve = (active: boolean, h?: WorkerMcpList, p?: WorkerMcpList) =>
		prepareWorkerMcpPermissions(f.context(), active, h, p, warn);
	assert.deepEqual((await resolve(true)).serverNames, ["one", "two", "three", "four", "project"]);
	assert.match(warnings.at(-1)!, /longer than 64 characters/);
	assert.deepEqual((await resolve(false, home)).serverNames, ["one", "two", "three"]);
	assert.deepEqual((await resolve(false, undefined, project)).serverNames, []);
	for (const closed of [null, list({})]) {
		assert.deepEqual((await resolve(true, closed, project)).serverNames, []);
		assert.deepEqual((await resolve(true, home, closed)).serverNames, []);
		assert.deepEqual((await resolve(false, closed, project)).serverNames, []);
	}
	const permission = await resolve(true, home, project);
	assert.deepEqual(permission.serverNames, ["one", "two"]);
	assert.equal(permission.grantFor("one")?.allowsTool("read_issue"), true);
	assert.equal(permission.grantFor("one")?.allowsTool("read_other"), false);
	assert.equal(permission.grantFor("two")?.allowsTool("get"), false);
	assert.equal(permission.grantFor("two")?.allowsTool("check"), false);
});

test("worker MCP ignores untrusted project definitions and warns about permitted source problems", async t => {
	const f = fixture(t);
	const warnings: string[] = [];
	const warn = (message: string) => warnings.push(message);
	f.file(0, config({ one: good, two: broken, three: broken }));
	f.file(1, config({ one: { enabled: false }, project: good }));
	const check = (trusted: boolean, builtin: boolean, home?: WorkerMcpList) =>
		prepareWorkerMcpPermissions(f.context(trusted), builtin, home, undefined, warn);
	assert.deepEqual((await check(false, true)).serverNames, ["one"]);
	assert.deepEqual((await check(true, true)).serverNames, ["project"]);
	assert.deepEqual(warnings, []);
	f.file(1, "{" + secret);
	const home = readWorkerMcpList({ one: ["*"], two: ["*"] }, assert.fail);
	assert.deepEqual((await check(true, false, home)).serverNames, ["one"]);
	assert.deepEqual(warnings, [
		"slate: Rejected a worker MCP definition for a server in a permission list at session start.",
		"slate: Skipped a worker MCP server file at session start.",
	]);
	assert.deepEqual((await check(true, true, home)).serverNames, ["one"]);
	assert.equal(warnings.length, 2);
	assert.deepEqual((await prepareWorkerMcpPermissions(f.context(), false, home, null, warn)).serverNames, []);
	assert.equal(warnings.length, 4, "a closed project setting does not hide composition warnings");
	const failed = await prepareWorkerMcpPermissions({
		cwd: f.context().cwd, isProjectTrusted: () => { throw Error(secret); },
	}, true, home, undefined, warn);
	assert.deepEqual(failed.serverNames, []);
	assert.equal(warnings.at(-1), "slate: Could not prepare worker MCP definitions at session start. Worker MCP access is closed.");
});

const rows = [
	{ name: "missing files", count: 0, outcomes: [{ category: "not defined", server: "one" }] },
	{ name: "malformed user file", user: '{"' + secret, project: config({ one: good }), fromProject: true, outcomes: [issue()] },
	{ name: "wrong file shape", user: [], project: { mcpServers: [] }, count: 0, outcomes: [issue(), issue(), { category: "not defined", server: "one" }] },
	{ name: "byte order mark", user: "\uFEFF" + JSON.stringify(config({ one: good })) },
	{ name: "malformed project leaves user definition", user: config({ one: good }), project: '{"' + secret, outcomes: [issue()] },
	{ name: "untrusted project", user: config({ one: good }), project: config({ one: broken }), trusted: false },
	{ name: "trusted replacement drops omitted fields", user: config({ one: good }), project: config({ one: { command: "local" } }), fromProject: true, config: { command: "local" } },
	{ name: "invalid later definition preserves base", user: config({ one: good }), project: config({ one: broken }), outcomes: [issue("one")] },
	{ name: "invalid override preserves base", user: config({ one: good }), project: config({ one: { enabled: secret } }), outcomes: [issue("one")] },
	{ name: "override cannot change timeout", user: config({ one: good }), project: config({ one: { timeout: 5 } }), outcomes: [issue("one")] },
	{ name: "override needs a base", project: config({ one: {} }), count: 0, outcomes: [issue("one")] },
	{ name: "requested exact rejection only", user: config({ one: broken, ONE: broken }), count: 0, outcomes: [issue("one")] },
	{ name: "each rejected entry reports", user: config({ one: broken }), project: config({ one: broken }), count: 0, outcomes: [issue("one"), issue("one")] },
	{ name: "project disables", user: config({ one: good }), project: config({ one: { enabled: false } }), count: 0, outcomes: [{ category: "disabled", server: "one" }] },
	{ name: "project enables and replaces tool visibility", user: config({ one: { ...good, enabled: false, toolExposure: { old: "direct" } } }),
		project: config({ one: { enabled: true, exposure: "direct", toolExposure: { next: "codemode-deferred" } } }),
		config: { ...good, enabled: true, exposure: "direct", toolExposure: { next: "codemode" } }, override: true },
	{ name: "invalid automatic setting keeps last valid value", user: config({ one: good }, false), project: config({}, secret), auto: false },
	{ name: "omitted automatic setting keeps last valid value", user: config({ one: good }, false), project: {}, auto: false },
	{ name: "trusted automatic setting replaces global value", user: config({ one: good }, false), project: config({}, true), auto: true },
	{ name: "local authentication field is accepted", project: config({ one: { ...good, auth: { provider: "dummy" } } }), config: { ...good, auth: { provider: "dummy" } } },
	{ name: "URL presence rejects authentication even with stdio type", user: config({ one: good }),
		project: config({ one: { ...good, type: "stdio", url: null, auth: { provider: "dummy" } } }), outcomes: [issue("one")] },
];

for (const row of rows) test(row.name, { timeout: 3000 }, async t => {
	const f = fixture(t);
	if (row.user !== undefined) f.file(0, row.user);
	if (row.project !== undefined) f.file(1, row.project);
	const value = ready((await f.prepare())(f.context(row.trusted)));
	assert.deepEqual(value.outcomes, row.outcomes ?? []);
	assert.equal(value.config.autoEnableCodemode, row.auto);
	assert.equal(value.config.servers.length, row.count ?? 1);
	assert.equal(value.config.projectConfig, row.trusted === false ? undefined : f.paths[1]);
	if (row.count !== 0) {
		const project = row.user === undefined || row.fromProject;
		assert.deepEqual(value.config.servers[0], {
			name: "one", config: row.config ?? good, scope: project ? "project" : "global",
			source: f.paths[project ? 1 : 0], ...(row.override ? { override: f.paths[1] } : {}),
		});
	}
});

for (const first of ["same-name", "same_name"]) test(`disabled ${first} reserves its name`, { timeout: 3000 }, async t => {
	const f = fixture(t);
	const other = first === "same-name" ? "same_name" : "same-name";
	f.file(0, config({ [first]: { ...good, enabled: false }, [other]: good }));
	const result = ready((await f.prepare([other]))(f.context()));
	assert.deepEqual(result.config.servers, []);
	assert.deepEqual(result.outcomes, [issue(other)]);
});

test("unpermitted entry reserves its name", { timeout: 3000 }, async t => {
	const f = fixture(t);
	f.file(0, config({ "same-name": good }));
	f.file(1, config({ same_name: good }));
	const value = ready((await f.prepare(["same_name"], ["same_name"]))(f.context()));
	assert.deepEqual(value.outcomes, [issue("same_name")]);
	assert.deepEqual(value.config.servers, []);
});

test("unreadable project file leaves global definition", { timeout: 3000 }, async t => {
	const f = fixture(t);
	f.file(0, config({ one: good }));
	mkdirSync(f.paths[1]);
	const value = ready((await f.prepare())(f.context()));
	assert.deepEqual(value.outcomes, [issue()]);
	assert.deepEqual(value.config.servers.map(e => e.config), [good]);
});

test("Inaccessible project link leaves the user definition and reports a problem", { timeout: 3000 }, async t => {
	const f = fixture(t);
	f.file(0, config({ one: good }));
	const locked = join(f.root, "locked");
	mkdirSync(locked);
	const target = join(locked, "mcp.json");
	writeFileSync(target, JSON.stringify(config({ one: { enabled: false } })));
	symlinkSync(target, f.paths[1]);
	chmodSync(locked, 0o600);
	try {
		try {
			readFileSync(f.paths[1]);
			t.skip("Directory permissions do not restrict this test process");
			return;
		} catch (error) {
			assert.equal((error as NodeJS.ErrnoException).code, "EACCES");
		}
		const value = ready((await f.prepare())(f.context()));
		assert.deepEqual(value.outcomes, [issue()]);
		assert.deepEqual(value.config.servers.map(e => e.config), [good]);
	} finally {
		chmodSync(locked, 0o700);
	}
});

test("Project link cycle leaves the user definition and reports a problem", { timeout: 3000 }, async t => {
	const f = fixture(t);
	f.file(0, config({ one: good }));
	symlinkSync(f.paths[1], f.paths[1]);
	const value = ready((await f.prepare())(f.context()));
	assert.deepEqual(value.outcomes, [issue()]);
	assert.deepEqual(value.config.servers.map(e => e.config), [good]);
});

test("A path through a regular file counts as missing", { timeout: 3000 }, async t => {
	const f = fixture(t);
	f.file(0, config({ one: good }));
	const projectConfigDir = dirname(f.paths[1]);
	rmSync(projectConfigDir, { recursive: true });
	writeFileSync(projectConfigDir, "");
	const value = ready((await f.prepare())(f.context()));
	assert.deepEqual(value.outcomes, []);
	assert.deepEqual(value.config.servers.map(e => e.config), [good]);
});

test("unexpected failure discards accepted definitions and error text", { timeout: 3000 }, async t => {
	const f = fixture(t);
	f.file(0, config({ one: good }));
	const prepared = await f.prepare();
	assert.deepEqual(prepared({ ...f.context(), isProjectTrusted: () => { throw Error(secret); } }),
		{ status: "failed", outcomes: [{ category: "failed" }] });
	assert.equal(ready((await f.prepare())(f.context())).config.servers.length, 1);
	assert.equal(prepared(f.context()).status, "failed");
});

test("preparation failure is fixed and empty request needs no loader", { timeout: 3000 }, async t => {
	const f = fixture(t);
	const reload = t.mock.method(DefaultResourceLoader.prototype, "reload", async () => { throw Error(secret); });
	assert.deepEqual((await f.prepare())(f.context()), { status: "failed", outcomes: [{ category: "failed" }] });
	assert.deepEqual(ready((await f.prepare([]))(f.context())).config, { servers: [], errors: [] });
	assert.equal(reload.mock.callCount(), 1);
});

test("Entry check preparation does not read project resources", { timeout: 3000 }, async t => {
	const f = fixture(t);
	const ctx = f.context(false);
	f.file(0, config({ one: good, two: broken }));
	f.file(1, config({ one: broken }));
	for (const [name, content] of Object.entries({
		".pi/SYSTEM.md": "Project system prompt",
		".pi/APPEND_SYSTEM.md": "Project prompt addition",
		".pi/settings.json": '{"packages":["./package"]}',
		".pi/skills/example/SKILL.md": "---\nname: example\ndescription: Project skill\n---\n",
		".pi/prompts/example.md": "Project prompt template",
		".pi/extensions/example.ts": "export default function () {}",
		".pi/themes/example.json": "{}",
		"package/package.json": '{"name":"example"}',
		"AGENTS.md": "Project context",
	})) {
		const path = join(ctx.cwd, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	}

	const paths = new Set<string>();
	function observe(input: unknown) {
		const path = input instanceof URL ? fileURLToPath(input) : Buffer.isBuffer(input) ? input.toString() : input;
		if (typeof path !== "string") return;
		const inside = relative(ctx.cwd, path);
		if (!isAbsolute(inside) && inside !== ".." && !inside.startsWith(`..${sep}`)) paths.add(inside || ".");
	}
	const sync = ["readFileSync", "readdirSync", "opendirSync", "openSync", "existsSync", "statSync", "realpathSync"] as const;
	const asyncMethods = ["readFile", "readdir", "opendir", "open", "stat", "realpath"] as const;
	const glob = fs.globSync;
	const globMock = t.mock.method(fs, "globSync", (...args: Parameters<typeof glob>) => {
		observe(args[1]?.cwd ?? process.cwd());
		return Reflect.apply(glob, fs, args);
	});
	const mocks = [...sync, ...asyncMethods].map(name => {
		const original = fs[name];
		return t.mock.method(fs, name, (...args: unknown[]) => {
			observe(args[0]);
			return Reflect.apply(original, fs, args);
		});
	});
	const promiseMocks = asyncMethods.map(name => {
		const original = fs.promises[name];
		return t.mock.method(fs.promises, name, (...args: unknown[]) => {
			observe(args[0]);
			return Reflect.apply(original, fs.promises, args);
		});
	});
	syncBuiltinESMExports();
	const prepared = await f.prepare(["one", "two"]).finally(() => {
		for (const mock of [globMock, ...mocks, ...promiseMocks]) mock.mock.restore();
		syncBuiltinESMExports();
	});
	assert.deepEqual([...paths].sort(), [], "Preparation must not access the project directory");
	const value = ready(prepared(ctx));
	assert.deepEqual(value.config.servers.map(entry => entry.config), [good]);
	assert.deepEqual(value.outcomes, [issue("two")]);
});

test("Entry check preparation preserves loaded extension modules", { timeout: 5000 }, async t => {
	const f = fixture(t);
	const ctx = f.context(false);
	const extensionPath = join(ctx.cwd, "example.ts");
	const counter = join(f.root, "evaluations");
	writeFileSync(counter, "0");
	writeFileSync(extensionPath, `
		import { readFileSync, writeFileSync } from "node:fs";
		const counter = ${JSON.stringify(counter)};
		const count = Number(readFileSync(counter, "utf8")) + 1;
		writeFileSync(counter, String(count));
		export default function (pi: { registerTool: (tool: object) => void }) {
			pi.registerTool({
				name: "example_" + count,
				label: "Example",
				description: "Example tool",
				parameters: { type: "object", properties: {} },
				execute: async () => ({ content: [], details: null }),
			});
		}
	`);
	const load = async () => {
		const loader = new DefaultResourceLoader({
			cwd: ctx.cwd, agentDir: dirname(f.paths[0]),
			additionalExtensionPaths: [extensionPath],
			systemPrompt: "", appendSystemPrompt: [],
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		});
		await loader.reload();
		const { errors, extensions } = loader.getExtensions();
		assert.deepEqual(errors, []);
		return { count: readFileSync(counter, "utf8"), tools: extensions.flatMap(extension => [...extension.tools.keys()]) };
	};
	const expected = { count: "1", tools: ["example_1"] };
	assert.deepEqual(await load(), expected);
	assert.deepEqual(await load(), expected);
	f.file(0, config({ one: good }));
	assert.deepEqual(ready((await f.prepare())(ctx)).config.servers.map(entry => entry.config), [good]);
	assert.deepEqual(await load(), expected);
});

test("prepared checks have independent name state in both orders", { timeout: 3000 }, async t => {
	const f = fixture(t);
	const order = ["same-name", "same_name"];
	for (const sequence of [order, [...order].reverse()]) {
		const checks = await Promise.all(order.map(() => f.prepare(order)));
		for (const name of sequence) {
			f.file(0, config({ [name]: good }));
			const value = ready(checks[order.indexOf(name)]!(f.context()));
			assert.deepEqual(value.config.servers.map(e => e.name), [name]);
		}
	}
});

test("selection intersects exact names without resolving credentials", { timeout: 3000 }, async t => {
	const f = fixture(t);
	const marker = join(f.root, "credential-effect");
	const env = { TOKEN: `!echo fixed > "${marker}"`, OTHER: "${UNSET_FIXTURE_VARIABLE}" };
	f.file(0, config({ one: { ...good, env }, two: good, "same-name": good, missing: good }));
	const selected = ready((await f.prepare(["one", "two", "same_name"], ["one", "same_name", "missing"]))(f.context()));
	assert.deepEqual(selected.config.servers.map(e => e.name), ["one"]);
	assert.deepEqual(selected.config.servers[0]?.config, { ...good, env });
	assert.deepEqual(selected.outcomes, [{ category: "not defined", server: "same_name" }]);
	assert.equal(existsSync(marker), false);
});

test("project override keeps provider authentication but replacement cannot set it", { timeout: 3000 }, async t => {
	const f = fixture(t);
	const http = { url: "http://127.0.0.1:1/", auth: { provider: "fixture" } };
	f.file(0, config({ one: http }));
	f.file(1, config({ one: { exposure: "direct" } }));
	const apply = async () => ready((await f.prepare())(f.context()));
	assert.deepEqual((await apply()).config.servers[0]?.config, { ...http, exposure: "direct" });
	f.file(1, config({ one: { ...http, auth: { provider: secret } } }));
	const rejected = await apply();
	assert.deepEqual(rejected.outcomes, [issue("one")]);
	assert.deepEqual(rejected.config.servers[0]?.config, http);
});
