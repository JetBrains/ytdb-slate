import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "../extension/index.ts";
import { createChangeFolder } from "../extension/artifact-names.ts";
import { createChangeDirectory } from "../extension/slate-files.ts";
import { createSlateStatus } from "../extension/slate-status.ts";
import { SlateStore } from "../extension/state.ts";

const initial = Buffer.from([0xff, 13, 10, 0x41]);
const request = { content: "Pending\n" };
const fromStatus = (f: { path: string }) => readFileSync(f.path);

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}

function fixture(t: test.TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "slate-status-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const folder = createChangeFolder();
	const dir = createChangeDirectory(cwd, folder);
	rmSync(join(dir, "research-log.md"));
	const path = join(dir, "status.md");
	const store = new SlateStore({} as ExtensionAPI);
	Object.assign(store, { currentChange: folder, changeOwnerSessionId: "owner", orchestratorMode: true });
	const ctx = { cwd, sessionManager: { getSessionId: () => "owner" }, isProjectTrusted: () => false };
	const call = (content = request.content, options?: Parameters<typeof createSlateStatus>[1], signal?: AbortSignal) =>
		createSlateStatus(store, options)("id", { content }, signal, undefined, ctx);
	return { cwd, folder, dir, path, store, ctx, call };
}

test("status preserves exact content on create and replacement", async t => {
	const f = fixture(t);
	const log = join(f.dir, "research-log.md");
	writeFileSync(log, initial);
	for (const content of ["é🌱\r\nPending\0", "\uFEFF\nTail\r\n", "", "No final line feed"]) {
		const result = await f.call(content);
		assert.deepEqual(result.details, { name: "status.md" });
		assert.deepEqual(fromStatus(f), Buffer.from(content));
		assert.deepEqual(readFileSync(log), initial);
		assert.deepEqual(readdirSync(f.dir).sort(), ["research-log.md", "status.md"]);
	}
});

test("status checks inclusive byte limits and only splits lines at line feeds", async t => {
	const f = fixture(t);
	const line = "é".repeat(2048);
	const full = (line + "\n").repeat(63) + line.slice(32) + "x";
	assert.equal(Buffer.byteLength(full), 262144);
	for (const content of [line, `x\n${line}`, full]) {
		await f.call(content);
		assert.deepEqual(fromStatus(f), Buffer.from(content));
	}
	for (const [content, reason] of [
		[full + "x", /status exceeds 256 KiB.*no-write/],
		[line + "x", /status line exceeds 4 KiB.*no-write/],
		[`x\n${line}x\nEnd`, /status line exceeds 4 KiB.*no-write/],
		[`x\n${line}x`, /status line exceeds 4 KiB.*no-write/],
		["\r".repeat(4097), /status line exceeds 4 KiB.*no-write/],
		["\ud800", /invalid status text.*no-write/],
		[123 as never, /invalid status text.*no-write/],
	] as const) {
		await assert.rejects(f.call(content), reason);
		assert.deepEqual(fromStatus(f), Buffer.from(full));
		assert.deepEqual(readdirSync(f.dir), ["status.md"]);
	}
});

test("status waits in call-start order and continues after a no-write refusal", { timeout: 1000 }, async t => {
	const f = fixture(t);
	writeFileSync(f.path, initial);
	const gate = deferred();
	const entered = deferred();
	const starts: string[] = [];
	const first = f.call("First", { before: () => { starts.push("First"); entered.resolve(); return gate.promise; } });
	const abort = new AbortController();
	const refused = assert.rejects(f.call("Stopped", { checkpoint(point) {
		if (point !== "status-stage-ready") return;
		starts.push("Stopped");
		abort.abort();
	} }, abort.signal), /cancelled.*no-write/);
	const last = f.call("Last", { before() {
		starts.push("Last");
		assert.deepEqual(fromStatus(f), Buffer.from("First"));
	} });
	try {
		await entered.promise;
		assert.deepEqual(starts, ["First"]);
		assert.deepEqual(fromStatus(f), initial);
	} finally { gate.resolve(); await Promise.all([first, refused, last]); }
	assert.deepEqual(starts, ["First", "Stopped", "Last"]);
	assert.deepEqual(fromStatus(f), Buffer.from("Last"));
	assert.deepEqual(readdirSync(f.dir), ["status.md"]);
});

test("status verifies every final byte and refuses all waiters after an unknown replacement", { timeout: 1000 }, async t => {
	const f = fixture(t);
	writeFileSync(f.path, initial);
	const attempted = "Private replacement!";
	const altered = "Private replacement?";
	let changed = false;
	const first = assert.rejects(f.call(attempted, { checkpoint(point) {
		if (point !== "replace-visible") return;
		writeFileSync(f.path, altered);
		changed = true;
	} }), { message: "slate record: replacement could not be verified. Write state: unknown." });
	const waiting = ["Second", "Third", "Fourth"].map(content =>
		assert.rejects(f.call(content), /earlier write is unknown.*no-write/));
	await Promise.all([first, ...waiting]);
	assert.equal(changed, true);
	assert.deepEqual(fromStatus(f), Buffer.from(altered));
});

test("status checks final creation bytes and file identity", async t => {
	const f = fixture(t);
	let changed = false;
	await assert.rejects(f.call("Right!", { checkpoint(point) {
		if (point !== "create-visible") return;
		writeFileSync(f.path, "Right?");
		changed = true;
	} }), /creation could not be verified.*unknown/);
	assert.equal(changed, true);
	assert.deepEqual(fromStatus(f), Buffer.from("Right?"));
	let swapped = false;
	await assert.rejects(f.call("Next", { checkpoint(point) {
		if (point !== "replace-visible") return;
		renameSync(f.path, join(f.dir, "saved"));
		writeFileSync(f.path, "Next");
		swapped = true;
	} }), /replacement could not be verified.*unknown/);
	assert.equal(swapped, true);
	assert.deepEqual(fromStatus(f), Buffer.from("Next"));
});

test("status refuses symbolic links, wrong kinds and changed paths", async t => {
	const f = fixture(t);
	const outside = join(f.cwd, "outside");
	writeFileSync(outside, initial);
	symlinkSync(outside, f.path);
	await assert.rejects(f.call(), /unsafe record file.*no-write/);
	assert.deepEqual(readFileSync(outside), initial);
	rmSync(f.path);
	mkdirSync(f.path);
	await assert.rejects(f.call(), /unsafe record file.*no-write/);
	assert.ok(fs.lstatSync(f.path).isDirectory());
	rmSync(f.path, { recursive: true });
	writeFileSync(f.path, initial);
	let swapped = false;
	await assert.rejects(f.call("Next", { checkpoint(point) {
		if (point !== "replace-ready") return;
		renameSync(f.path, join(f.dir, "saved"));
		writeFileSync(f.path, initial);
		swapped = true;
	} }), /record file changed.*no-write/);
	assert.equal(swapped, true);
	assert.deepEqual(fromStatus(f), initial);
	assert.deepEqual(readFileSync(join(f.dir, "saved")), initial);

	const moved = join(f.cwd, "moved");
	let movedFolder = false;
	await assert.rejects(f.call("Next", { checkpoint(point) {
		if (point !== "replace-ready") return;
		renameSync(f.dir, moved);
		symlinkSync(moved, f.dir, "dir");
		movedFolder = true;
	} }), /record folder changed.*no-write.*temporary file remains/);
	assert.equal(movedFolder, true);
	assert.deepEqual(readFileSync(join(moved, "status.md")), initial);
	assert.deepEqual(fromStatus(f), initial);
});

test("status keeps the primary failure when temporary cleanup fails", async t => {
	const f = fixture(t);
	const abort = new AbortController();
	const unlink = fs.unlinkSync;
	let cleanup = 0;
	const mock = t.mock.method(fs, "unlinkSync", (name: string) => {
		if (!name.endsWith(".tmp")) return unlink(name);
		cleanup++;
		throw new Error("private system message");
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(f.call("Private status", { checkpoint(point) {
			if (point === "create-ready") abort.abort();
		} }, abort.signal), { message: "slate record: cancelled. Write state: no-write. A temporary file remains." });
	} finally { mock.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(cleanup, 1);
	assert.equal(existsSync(f.path), false);
	assert.equal(readdirSync(f.dir).length, 1);
});

test("staging write failures leave status unchanged and do not stop waiters", { timeout: 1000 }, async t => {
	const write = fs.writeSync;
	for (const partial of [false, true]) {
		const f = fixture(t);
		writeFileSync(f.path, initial);
		let calls = 0;
		const mock = t.mock.method(fs, "writeSync", (fd: number, bytes: Buffer, offset: number, length: number) => {
			calls++;
			if (!partial) return 0;
			if (calls === 1) return write(fd, bytes, offset, Math.min(1, length));
			throw new Error("private system message");
		});
		syncBuiltinESMExports();
		const restore = () => { mock.mock.restore(); syncBuiltinESMExports(); };
		const first = assert.rejects(f.call(), partial
			? { message: "slate record: record check failed. Write state: no-write." }
			: { message: "slate record: write made no progress. Write state: no-write." });
		const waiting = f.call("Waiting", { before() {
			restore();
			assert.equal(calls, partial ? 2 : 1);
			assert.deepEqual(fromStatus(f), initial);
			assert.deepEqual(readdirSync(f.dir), ["status.md"]);
		} });
		try {
			for (const result of await Promise.allSettled([first, waiting])) {
				if (result.status === "rejected") throw result.reason;
			}
		} finally { restore(); }
		assert.deepEqual(fromStatus(f), Buffer.from("Waiting"));
		assert.deepEqual(readdirSync(f.dir), ["status.md"]);
	}
});

test("status reports a temporary file left without a verified identity", async t => {
	const f = fixture(t);
	writeFileSync(f.path, initial);
	const inspect = t.mock.method(fs, "fstatSync", () => { throw new Error("private system message"); });
	syncBuiltinESMExports();
	try {
		await assert.rejects(f.call(), {
			message: "slate record: record check failed. Write state: no-write. A temporary file remains.",
		});
	} finally { inspect.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(inspect.mock.callCount(), 1);
	const names = readdirSync(f.dir).sort();
	assert.equal(names.length, 2);
	assert.match(names[0]!, /^\.slate-log-status\.md-.*\.tmp$/u);
	assert.deepEqual(readFileSync(join(f.dir, names[0]!)), Buffer.alloc(0));
	assert.deepEqual(fromStatus(f), initial);
});

function interruptedStatus(t: test.TestContext) {
	const f = fixture(t);
	writeFileSync(f.path, initial);
	const stage = join(f.dir, ".slate-log-status.md-12345678-1234-4234-8234-123456789abc.tmp");
	fs.linkSync(f.path, stage);
	const checkRecovered = () => {
		assert.equal(fs.lstatSync(f.path).nlink, 1);
		assert.deepEqual(fromStatus(f), initial);
		assert.equal(existsSync(stage), false);
	};
	return { ...f, stage, checkRecovered };
}

test("cancellation after verified status recovery reports no-write and admits the waiter", { timeout: 1000 }, async t => {
	const f = interruptedStatus(t);
	const abort = new AbortController();
	const first = assert.rejects(f.call("New", { checkpoint(point) {
		if (point === "replace-ready") abort.abort();
	} }, abort.signal), { message: "slate record: cancelled. Write state: no-write." });
	const waiting = f.call("Waiting", { before() {
		f.checkRecovered();
		assert.deepEqual(readdirSync(f.dir), ["status.md"]);
	} });
	for (const result of await Promise.allSettled([first, waiting])) {
		if (result.status === "rejected") throw result.reason;
	}
	assert.deepEqual(fromStatus(f), Buffer.from("Waiting"));
	assert.deepEqual(readdirSync(f.dir), ["status.md"]);
});

test("a failed staging check after verified status recovery reports no-write and admits the waiter", { timeout: 1000 }, async t => {
	const f = interruptedStatus(t);
	const first = assert.rejects(f.call("New", { checkpoint(point) {
		if (point !== "replace-ready") return;
		f.checkRecovered();
		const stage = readdirSync(f.dir).find(name => name.endsWith(".tmp"));
		assert.ok(stage);
		writeFileSync(join(f.dir, stage), "Now");
	} }), { message: "slate record: replacement staging check failed. Write state: no-write." });
	const waiting = f.call("Waiting", { before() {
		f.checkRecovered();
		assert.deepEqual(readdirSync(f.dir), ["status.md"]);
	} });
	await Promise.all([first, waiting]);
	assert.deepEqual(fromStatus(f), Buffer.from("Waiting"));
});

test("exclusive link refusal after verified status recovery reports no-write", async t => {
	const f = interruptedStatus(t);
	const { lstatSync, unlinkSync } = fs;
	let recoveredLookups = 0;
	const lookup = t.mock.method(fs, "lstatSync", (name: string, options?: { bigint?: boolean }) => {
		// The fifth lookup follows the four lookups that verify the recovered file.
		if (name === f.path && !existsSync(f.stage) && ++recoveredLookups === 5) {
			assert.deepEqual(fromStatus(f), initial);
			unlinkSync(f.path);
		}
		return lstatSync(name, options);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(f.call("New", { checkpoint(point) {
			if (point === "create-ready") writeFileSync(f.path, "Occupant", { flag: "wx" });
		} }), { message: "slate record: record already exists. Write state: no-write." });
	} finally { lookup.mock.restore(); syncBuiltinESMExports(); }
	assert.deepEqual(fromStatus(f), Buffer.from("Occupant"));
	assert.deepEqual(readdirSync(f.dir), ["status.md"]);
});

test("failed status recovery removal reports unknown and refuses all waiters", { timeout: 1000 }, async t => {
	const f = interruptedStatus(t);
	const unlink = t.mock.method(fs, "unlinkSync", () => { throw new Error("private system message"); });
	syncBuiltinESMExports();
	try {
		const first = assert.rejects(f.call("New"),
			{ message: "slate record: status recovery could not be verified. Write state: unknown." });
		const waiting = ["Second", "Third"].map(content =>
			assert.rejects(f.call(content), /earlier write is unknown.*no-write/));
		await Promise.all([first, ...waiting]);
		assert.equal(unlink.mock.callCount(), 1);
		assert.deepEqual(unlink.mock.calls[0]?.arguments, [f.stage]);
	} finally { unlink.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(fs.lstatSync(f.path).nlink, 2);
	assert.deepEqual(fromStatus(f), initial);
	assert.deepEqual(readFileSync(f.stage), initial);
});

test("publication failures after verified status recovery report unknown and refuse all waiters", { timeout: 1000 }, async t => {
	for (const failure of ["rename", "final comparison"]) {
		const f = interruptedStatus(t);
		let injected = false;
		const rename = fs.renameSync;
		const mock = t.mock.method(fs, "renameSync", (stage: string, target: string) => {
			assert.equal(target, f.path);
			f.checkRecovered();
			assert.deepEqual(readFileSync(stage), Buffer.from("New!"));
			if (failure === "rename") {
				injected = true;
				throw new Error("private system message");
			}
			return rename(stage, target);
		});
		syncBuiltinESMExports();
		try {
			const first = assert.rejects(f.call("New!", { checkpoint(point) {
				if (point !== "replace-visible") return;
				writeFileSync(f.path, "New?");
				injected = true;
			} }), { message: "slate record: replacement could not be verified. Write state: unknown." });
			const waiting = ["Second", "Third"].map(content =>
				assert.rejects(f.call(content), /earlier write is unknown.*no-write/));
			await Promise.all([first, ...waiting]);
		} finally { mock.mock.restore(); syncBuiltinESMExports(); }
		assert.equal(injected, true);
		assert.equal(existsSync(f.stage), false);
		assert.deepEqual(fromStatus(f), failure === "rename" ? initial : Buffer.from("New?"));
	}
});

test("status detects staging interference before publication", async t => {
	const f = fixture(t);
	let changed = false;
	await assert.rejects(f.call("New", { checkpoint(point) {
		if (point !== "create-ready") return;
		const [stage] = readdirSync(f.dir);
		assert.ok(stage && stage.endsWith(".tmp"));
		writeFileSync(join(f.dir, stage), "Now");
		changed = true;
	} }), /creation staging check failed.*no-write/);
	assert.equal(changed, true);
	assert.deepEqual(readdirSync(f.dir), []);
});

test("status hides unexpected errors before publication", async t => {
	const f = fixture(t);
	await assert.rejects(f.call("Private text", { before() { throw new Error("Private system text"); } }),
		{ message: "slate record: record check failed. Write state: no-write." });
	assert.deepEqual(readdirSync(f.dir), []);
});

test("status requires mode and current ownership without a project trust check", async t => {
	const f = fixture(t);
	f.store.orchestratorMode = false;
	await assert.rejects(f.call(), /orchestrator mode.*no-write/);
	f.store.orchestratorMode = true;
	f.store.currentChange = undefined;
	await assert.rejects(f.call(), /open owned change.*no-write/);
	f.store.currentChange = f.folder;
	f.store.changeOwnerSessionId = "another owner";
	await assert.rejects(f.call(), /open owned change.*no-write/);
	f.store.changeOwnerSessionId = "owner";
	for (const field of ["currentChange", "changeOwnerSessionId"] as const) {
		const saved = f.store[field];
		await assert.rejects(f.call("New", { before() { f.store[field] = createChangeFolder(); } }),
			/ownership changed.*no-write/);
		f.store[field] = saved;
	}
	assert.equal(existsSync(f.path), false);
	await f.call();
	assert.deepEqual(fromStatus(f), Buffer.from(request.content));
});

test("status refuses when mode ends after admission", async t => {
	const f = fixture(t);
	writeFileSync(f.path, initial);
	const names = readdirSync(f.dir);
	await assert.rejects(f.call("New", { before() { f.store.orchestratorMode = false; } }),
		/ownership changed.*no-write/);
	assert.deepEqual(fromStatus(f), initial);
	assert.deepEqual(readdirSync(f.dir), names);
});

test("real close, fork and successor adoption refuse during an admitted write", { timeout: 3000 }, async t => {
	const f = fixture(t);
	const handlers: Array<(event: object, ctx: ExtensionContext) => unknown> = [];
	const tools = new Map<string, { name: string; execute: (...args: unknown[]) => Promise<unknown> }>();
	const notices: string[] = [];
	const pi = { on: (name: string, fn: typeof handlers[number]) => { if (name === "session_start") handlers.push(fn); },
		registerTool: (tool: typeof tools extends Map<string, infer V> ? V : never) => tools.set(tool.name, tool),
		registerCommand() {}, registerToolRenderer() {}, getAllTools: () => [], getActiveTools: () => [], setActiveTools() {}, appendEntry() {} };
	const ctx = { ...f.ctx, hasUI: true, mode: "rpc", ui: { notify: (message: string) => notices.push(message), setStatus() {} },
		sessionManager: { ...f.ctx.sessionManager, getBranch: () => [], getEntries: () => [], getSessionFile: () => undefined } } as unknown as ExtensionContext;
	let live!: SlateStore;
	const original = SlateStore.prototype.restore;
	const spy = t.mock.method(SlateStore.prototype, "restore", function (this: SlateStore, context: ExtensionContext) {
		live = this;
		return original.call(this, context);
	});
	extension(pi as unknown as ExtensionAPI);
	await handlers[0]!({}, ctx);
	spy.mock.restore();
	Object.assign(live, { currentChange: f.folder, changeOwnerSessionId: "owner", orchestratorMode: true });
	assert.equal(tools.has("slate_status"), true);
	writeFileSync(f.path, initial);
	const start = deferred();
	const gate = deferred();
	const write = createSlateStatus(live, { before: () => { start.resolve(); return gate.promise; } })("id", request, undefined, undefined, ctx);
	await start.promise;
	try {
		await assert.rejects(tools.get("slate_change")!.execute("id", { action: "close" }, undefined, undefined, ctx), /record operation/);
		const fork = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => "fork" } } as ExtensionContext;
		assert.throws(() => handlers[2]!({}, fork), /record operation/);
		const successor = { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => "successor",
			getBranch: () => [{ type: "custom", customType: "slate-handoff", data: { sessionId: "successor", snapshot: live.snapshot() } }],
		} } as unknown as ExtensionContext;
		await handlers[1]!({}, successor);
		assert.match(notices.join("\n"), /could not adopt successor handoff.*record operation/);
		assert.equal(live.changeOwnerSessionId, "owner");
		assert.equal(live.currentChange, f.folder);
		assert.deepEqual(fromStatus(f), initial);
	} finally { gate.resolve(); await write; }
	assert.deepEqual(fromStatus(f), Buffer.from(request.content));
	await tools.get("slate_change")!.execute("id", { action: "close" }, undefined, undefined, ctx);
	assert.equal(live.currentChange, undefined);
});
