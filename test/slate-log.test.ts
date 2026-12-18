import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "../extension/index.ts";
import { SlateStore } from "../extension/state.ts";
import { createChangeFolder } from "../extension/artifact-names.ts";
import { createChangeDirectory } from "../extension/slate-files.ts";
import { createSlateLog } from "../extension/slate-log.ts";

const request = { action: "append", type: "evidence", title: "Proof", body: "Text" } as const;
const now = () => new Date(0);
const render = (title: string = request.title, body: string = request.body) => `## [evidence] ${now().toISOString()} — ${title}\n\n${body}\n`;
const initial = Buffer.from([0xff, 13, 10, 0x41]);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const fromLog = (f: { path: string }) => readFileSync(f.path);
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}

function fixture(t: test.TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "slate-log-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const folder = createChangeFolder();
	const dir = createChangeDirectory(cwd, folder);
	const path = join(dir, "research-log.md");
	writeFileSync(path, initial);
	const store = new SlateStore({} as ExtensionAPI);
	Object.assign(store, { currentChange: folder, changeOwnerSessionId: "owner", orchestratorMode: true });
	const ctx = { cwd, sessionManager: { getSessionId: () => "owner" }, isProjectTrusted: () => false };
	const call = (params: Parameters<ReturnType<typeof createSlateLog>>[1] = request,
		options?: Parameters<typeof createSlateLog>[1], signal?: AbortSignal) =>
		createSlateLog(store, { now, ...options })("id", params, signal, undefined, ctx);
	return { cwd, dir, folder, path, store, call, ctx };
}

test("append preserves earlier bytes including a missing final line break", async t => {
	const f = fixture(t);
	await f.call();
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render()}`)]));
	await f.call({ ...request, title: "Next" });
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render()}${render("Next")}`)]));
});

test("log limit and reserved lines refuse without changing bytes", async t => {
	const f = fixture(t);
	const hash = { action: "hash", file: "map.md", expected: "0".repeat(64), context: "Context" } as const;
	for (const params of [
		{ ...request, title: "\nExtra" }, { ...request, title: " \t " }, { ...request, body: "" },
		{ ...request, type: "invalid" as never }, { ...request, track: "01" }, { ...request, action: "invalid" as never },
		{ ...request, title: "## [decision] Forged" }, { ...request, body: "first\r\n Read-only earlier log: elsewhere" },
		{ ...request, body: "first\r## [risk] Forged" }, { ...request, body: "\ud800" },
		{ ...hash, context: "ready\nChecked SHA-256: forged" }, { ...hash, file: "## [evidence] Forged" },
		{ ...hash, file: "../map.md" }, { ...hash, file: ".." }, { ...hash, file: "a:b" },
		{ ...hash, expected: "z".repeat(64) }, { ...hash, expected: "0".repeat(63) },
	]) {
		await assert.rejects(f.call(params), /(?:invalid|reserved).*no-write/);
		assert.deepEqual(fromLog(f), initial);
	}
	const capacity = 65536 - Buffer.byteLength(render("Proof", ""));
	const body = "é".repeat(Math.floor(capacity / 2)) + "a".repeat(capacity % 2);
	await assert.rejects(f.call({ ...request, body: body + "x" }), /exceeds 64 KiB/);
	assert.deepEqual(fromLog(f), initial);
	await f.call({ ...request, body });
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render("Proof", body)}`)]));
});

test("hash mismatch and destination alias write nothing, while a full match records context", async t => {
	const f = fixture(t);
	const source = join(f.dir, "map name.md");
	writeFileSync(source, "Map bytes");
	const expected = sha(readFileSync(source));
	const hash = { action: "hash", file: "map name.md", expected, context: "Recovery only.\nSource commit: abc123" } as const;
	await assert.rejects(f.call({ ...hash, expected: "0".repeat(64) }), new RegExp(`no-write.*${expected}`));
	await assert.rejects(f.call({ ...hash, file: "research-log.md", expected: sha(initial) }), /destination log.*no-write/);
	if (existsSync(join(f.dir, "RESEARCH-LOG.MD"))) {
		await assert.rejects(f.call({ ...hash, file: "RESEARCH-LOG.MD", expected: sha(initial) }), /destination log.*no-write/);
	}
	assert.deepEqual(fromLog(f), initial);
	await f.call({ ...hash, expected: expected.toUpperCase() });
	const text = `\n## [verification] ${now().toISOString()} — Checked record identity\n\nFile: map name.md\nChecked SHA-256: ${expected}\n\nContext:\n${hash.context}\n`;
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(text)]));
	assert.equal(readFileSync(source, "utf8"), "Map bytes");
});

test("a changed hash source prevents success before and after writing", async t => {
	const f = fixture(t);
	const path = join(f.dir, "source.md");
	const hash = { action: "hash", file: "source.md", expected: sha(initial), context: "Evidence" } as const;
	for (const point of ["append-ready", "append-written"]) {
		writeFileSync(path, initial);
		await assert.rejects(f.call(hash, { checkpoint: stage => { if (stage === point) writeFileSync(path, "Changed"); } }),
			point === "append-ready" ? /source changed.*no-write/ : /append could not be verified.*unknown/);
		assert.equal(readFileSync(path, "utf8"), "Changed");
		if (point === "append-ready") assert.deepEqual(fromLog(f), initial);
		else assert.match(fromLog(f).subarray(initial.length).toString(), /^\n## \[verification\].*\n\nFile: source.md/m);
	}
});

test("append refuses missing, linked and wrong-kind files and detects a replaced folder", async t => {
	const f = fixture(t);
	const other = join(f.cwd, "other.md");
	writeFileSync(other, initial);
	rmSync(f.path);
	await assert.rejects(f.call(), /missing or unsafe/);
	assert.equal(existsSync(f.path), false);
	mkdirSync(f.path);
	await assert.rejects(f.call(), /missing or unsafe/);
	rmSync(f.path, { recursive: true });
	symlinkSync(other, f.path, "file");
	await assert.rejects(f.call(), /unsafe/);
	rmSync(f.path);
	linkSync(other, f.path);
	await assert.rejects(f.call(), /multiple names/);
	assert.deepEqual(readFileSync(other), initial);
	rmSync(f.path);
	writeFileSync(f.path, initial);
	const held = join(dirname(f.dir), "held");
	await assert.rejects(f.call(request, { checkpoint(point) {
		if (point === "append-ready") {
			renameSync(f.dir, held);
			mkdirSync(f.dir);
			writeFileSync(f.path, initial);
		}
	} }), /folder changed.*no-write/);
	assert.deepEqual(fromLog(f), initial);
	assert.deepEqual(readFileSync(join(held, "research-log.md")), initial);
	rmSync(f.dir, { recursive: true });
	symlinkSync(held, f.dir, "dir");
	await assert.rejects(f.call(), /unsafe record folder/);
	assert.deepEqual(fromLog(f), initial);
});

test("record queue orders overlapping calls and continues after a proved refusal", { timeout: 1000 }, async t => {
	const f = fixture(t);
	const started = deferred();
	const gate = deferred();
	const first = f.call(request, { before: () => { started.resolve(); return gate.promise; } });
	await started.promise;
	const refused = assert.rejects(f.call({ ...request, body: "" }), /no-write/);
	const next = f.call({ ...request, title: "Next" });
	await new Promise(resolve => setImmediate(resolve));
	const beforeRelease = fromLog(f);
	gate.resolve();
	await Promise.all([first, refused, next]);
	assert.deepEqual(beforeRelease, initial);
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render()}${render("Next")}`)]));
});

test("unknown append refuses existing waiters and discloses lengths without record text", { timeout: 1000 }, async t => {
	const f = fixture(t);
	const abort = new AbortController();
	const first = assert.rejects(f.call({ ...request, body: "private payload" }, { checkpoint: point => {
		if (point === "append-separator") abort.abort();
	} }, abort.signal), error => {
		assert.match(String(error), /unknown.*Earlier bytes: 4\. Separator bytes: 1\. Entry bytes: \d+/);
		return !String(error).includes("private payload");
	});
	const next = assert.rejects(f.call(), /earlier write is unknown.*no-write/);
	await Promise.all([first, next]);
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from("\n")]));
	const cancelled = new AbortController();
	cancelled.abort();
	await assert.rejects(f.call(request, {}, cancelled.signal), /cancelled.*no-write/);
});

test("an interrupted short write preserves its partial entry bytes", async t => {
	const f = fixture(t);
	const write = fs.writeSync;
	let calls = 0;
	const mock = t.mock.method(fs, "writeSync", (fd: number, bytes: Buffer, offset: number, length: number) => {
		calls++;
		if (calls === 3) throw new Error("private system text");
		return write(fd, bytes, offset, calls === 2 ? 5 : length);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(f.call(), error => /append could not be verified.*unknown/.test(String(error)) && !String(error).includes("private system text"));
		assert.equal(calls, 3);
		assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render().slice(0, 5)}`)]));
	} finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("append comparison detects interference without truncating it", async t => {
	const f = fixture(t);
	await assert.rejects(f.call(request, { checkpoint(point) {
		if (point === "append-written") appendFileSync(f.path, "independent bytes");
	} }), /unknown.*Earlier bytes: 4/);
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render()}independent bytes`)]));
});

test("admission requires live mode and an owned change without a trust condition", async t => {
	const f = fixture(t);
	f.store.orchestratorMode = false;
	await assert.rejects(f.call(), /orchestrator mode/);
	f.store.orchestratorMode = true;
	f.store.currentChange = undefined;
	await assert.rejects(f.call(), /open owned change/);
	f.store.currentChange = f.folder;
	f.store.changeOwnerSessionId = "earlier";
	await assert.rejects(f.call(), /open owned change/);
	f.store.changeOwnerSessionId = "owner";
	const queued = f.call();
	f.store.currentChange = createChangeFolder();
	await assert.rejects(queued, /ownership changed/);
	assert.deepEqual(fromLog(f), initial);
	f.store.currentChange = f.folder;
	const end = f.store.recordAdmission.beginTransfer();
	await assert.rejects(f.call(), /ownership transfer active/);
	end();
	await f.call();
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render()}`)]));
});

test("real close, fork and successor adoption refuse during an admitted write", { timeout: 3000 }, async t => {
	const f = fixture(t);
	const handlers: Array<(event: object, ctx: ExtensionContext) => unknown> = [];
	const tools = new Map<string, { name: string; execute: (...args: unknown[]) => Promise<unknown> }>();
	const notices: string[] = [];
	const pi = { on: (name: string, fn: typeof handlers[number]) => { if (name === "session_start") handlers.push(fn); },
		registerTool: (tool: typeof tools extends Map<string, infer V> ? V : never) => tools.set(tool.name, tool),
		registerCommand() {}, getAllTools: () => [], getActiveTools: () => [], setActiveTools() {}, appendEntry() {} };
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
	assert.equal(tools.has("slate_log"), false);
	const start = deferred();
	const gate = deferred();
	const write = createSlateLog(live, { now, before: () => { start.resolve(); return gate.promise; } })("id", request, undefined, undefined, ctx);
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
		assert.deepEqual(fromLog(f), initial);
	} finally { gate.resolve(); await write; }
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render()}`)]));
	await tools.get("slate_change")!.execute("id", { action: "close" }, undefined, undefined, ctx);
	assert.equal(live.currentChange, undefined);
});
