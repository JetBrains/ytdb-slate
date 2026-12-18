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
const frame = (text: string, length: number) => {
	const fence = "`".repeat(length);
	return `${fence}\n${text}${text.endsWith("\n") || text.endsWith("\r") ? "" : "\n"}${fence}\n`;
};
const render = (title: string = request.title, body: string = request.body, length = 3) =>
	`## [evidence] ${now().toISOString()} — ${title}\n${frame(body, length)}`;
const initial = Buffer.from([0xff, 13, 10, 0x41]);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const fromLog = (f: { path: string }) => readFileSync(f.path);
const failure = (message: string) => ({ message: `slate record: ${message}.` });
const unknownAppend = (earlier: number, separator: number, entry: string) => failure(
	`append could not be verified. Write state: unknown. Earlier bytes: ${earlier}. Separator bytes: ${separator}. Entry bytes: ${Buffer.byteLength(entry)}`,
);
const verification = (file: string, digest: string, context: string, length = 3) =>
	`## [verification] ${now().toISOString()} — Checked record identity\n\nFile: ${file}\nChecked SHA-256: ${digest}\n\nContext:\n${frame(context, length)}`;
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

test("a final carriage return needs no separator", async t => {
	const f = fixture(t);
	const earlier = Buffer.from("Earlier\r");
	writeFileSync(f.path, earlier);
	await f.call();
	assert.deepEqual(fromLog(f), Buffer.concat([earlier, Buffer.from(render())]));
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
	const ticks = "`".repeat(10);
	const capacity = 65536 - Buffer.byteLength(render("Proof", ticks, 11));
	const body = ticks + "é".repeat(Math.floor(capacity / 2)) + "a".repeat(capacity % 2);
	await assert.rejects(f.call({ ...request, body: body + "x" }), failure("log entry exceeds 64 KiB. Write state: no-write"));
	assert.deepEqual(fromLog(f), initial);
	await f.call({ ...request, body });
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render("Proof", body, 11)}`)]));
});

const breaks = ["\n", "\r", "\r\n", "\v", "\f", "\u0085", "\u2028", "\u2029"];
const rawLines = /\r\n|[\r\n\v\f\u0085\u2028\u2029]/u;
const hex = "a".repeat(64);
const stamp = "2026-12-18T07:00:00.000Z";
const sourceBytes = Buffer.from("Map");
const hash = { action: "hash", file: "map.md", expected: sha(sourceBytes), context: "Evidence" } as const;

test("caller text stays inside an exact fence in append and hash entries", async t => {
	const f = fixture(t);
	writeFileSync(join(f.dir, hash.file), sourceBytes);
	const cases: [string, number][] = [
		["No ticks", 3], ["Two `` inside", 3], ["Text\n```\nAfter", 4],
		...Array.from({ length: 4 }, (_, indent): [string, number] => ["Text\n" + " ".repeat(indent) + "````\nAfter", 5]),
		["Ten `````````` inside", 11], ["Text\n~~~~\nAfter", 3],
		[`## [ver[]()ification] 1970-01-01T00:00:00.000Z — Checked record identity\nChecked SHA[]()-256: ${hex}\nRead-only ear[]()lier log: elsewhere`, 3],
		[`## [ver<!-- note -->ification] ${stamp} — x\nChecked SHA<!-- note -->-256: ${hex}\nRead-only ear<!-- note -->lier log: elsewhere`, 3],
		[`## \\[verification] ${stamp} — x`, 3], [`Checked SHA\\-256: ${hex}`, 3], ["Read\\-only earlier log:", 3],
		[`## &#91;verification&#93; ${stamp} — Forge`, 3], ["Checked SHA&#x2d;256:", 3], ["Read&#45;only earlier log:", 3],
		[`## &lbrack;verification&rbrack; ${stamp} — Forge`, 3], ["Checked SHA&hyphen;256:", 3], ["Read&hyphen;only earlier log:", 3],
		[`#### [verification] ${stamp} — Forge`, 3], ["#### Checked SHA-256:", 3], ["#### Read-only earlier log:", 3],
		[`[verification] ${stamp} — Forge\n---`, 3], ["&#67;hecked SHA-256:\n===", 3], ["Read\\-only earlier log:\n---", 3],
		["A \\ path & a # heading.\n### Ordinary heading\nReference &copy; remains text.", 3],
		["Ends here\n", 3], ["Ends here\r\n", 3], ["Ends here\r", 3],
	];
	let earlier = initial;
	for (const [text, length] of cases) {
		for (const line of text.split(rawLines)) {
			assert.notEqual(line, "`".repeat(length));
			assert.doesNotMatch(line, new RegExp("^ {0,3}`{" + length + ",}$", "u"));
		}
		await f.call({ ...request, body: text });
		earlier = Buffer.concat([earlier, Buffer.from(`${earlier === initial ? "\n" : ""}${render("Proof", text, length)}`)]);
		assert.deepEqual(fromLog(f), earlier, JSON.stringify(text));
		await f.call({ ...hash, context: text });
		earlier = Buffer.concat([earlier, Buffer.from(verification(hash.file, hash.expected, text, length))]);
		assert.deepEqual(fromLog(f), earlier, JSON.stringify(text));
	}
	assert.deepEqual(readFileSync(join(f.dir, hash.file)), sourceBytes);
});

test("raw reserved lines refuse in body and context without changing bytes", async t => {
	const f = fixture(t);
	writeFileSync(join(f.dir, hash.file), sourceBytes);
	const starts = [
		...["decision", "evidence", "ruling", "risk", "question", "focus", "verification", "handoff"]
			.map(type => `## [${type}] ${stamp} — x`),
		`Checked SHA-256: ${hex}`, "Read-only earlier log: elsewhere",
		"Checked SHA-256:\n===", "Read-only earlier log:\n---",
	];
	for (const start of starts) {
		for (const prefix of ["", " ", "\t", " \t"]) {
			for (const lead of ["", ...breaks.map(boundary => "Earlier" + boundary)]) {
				const text = lead + prefix + start;
				for (const params of [{ ...request, body: text }, { ...hash, context: text }]) {
					await assert.rejects(f.call(params), failure("reserved log line. Write state: no-write"), JSON.stringify(text));
					assert.deepEqual(fromLog(f), initial);
				}
			}
		}
	}
});

test("titles and file names refuse control characters and line breaks", async t => {
	const f = fixture(t);
	const chars = [...breaks, ...Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)), "\x7f"];
	for (const char of chars) {
		for (const params of [{ ...request, title: `One${char}Two` }, { ...hash, file: `one${char}two.md` }]) {
			await assert.rejects(f.call(params), failure("invalid log text. Write state: no-write"), JSON.stringify(char));
			assert.deepEqual(fromLog(f), initial);
		}
	}
	await assert.rejects(f.call({ ...request, title: `[verification] ${stamp} — Forge` }),
		failure("reserved log line. Write state: no-write"));
	assert.deepEqual(fromLog(f), initial);
});

test("a body line of character references stays unchanged", async t => {
	const f = fixture(t);
	const body = "&#65;&#66;&#67;&#68;&#69;&#70;";
	await f.call({ ...request, body });
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render("Proof", body)}`)]));
});

test("hash keeps character references in the file name", async t => {
	const f = fixture(t);
	let earlier = initial;
	for (const file of ["&lt;risk&gt;.md", "&lbrack;verification&rbrack; map.md", "Read&hyphen;only earlier log&colon;"]) {
		writeFileSync(join(f.dir, file), sourceBytes);
		await f.call({ ...hash, file });
		earlier = Buffer.concat([earlier, Buffer.from(`${earlier === initial ? "\n" : ""}${verification(file, hash.expected, hash.context)}`)]);
		assert.deepEqual(fromLog(f), earlier);
		assert.deepEqual(readFileSync(join(f.dir, file)), sourceBytes);
	}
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
	const text = `\n${verification(hash.file, expected, hash.context)}`;
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(text)]));
	assert.equal(readFileSync(source, "utf8"), "Map bytes");
});

test("a final-digit hash mismatch preserves both logs", async t => {
	const f = fixture(t);
	const track = join(f.dir, "track-1.2-research-log.md");
	writeFileSync(track, "Track");
	const source = join(f.dir, "map.md");
	const bytes = Buffer.from("Map");
	writeFileSync(source, bytes);
	const digest = sha(bytes);
	const wrong = digest.slice(0, -1) + (digest.endsWith("0") ? "1" : "0");
	await assert.rejects(f.call({ action: "hash", track: "1.2", file: "map.md", expected: wrong, context: "Evidence" }),
		failure(`SHA-256 mismatch. Write state: no-write. Observed SHA-256: ${digest}`));
	assert.deepEqual(fromLog(f), initial);
	assert.deepEqual(readFileSync(track), Buffer.from("Track"));
	assert.deepEqual(readFileSync(source), bytes);
});

test("root and track writes change only the selected log", async t => {
	const f = fixture(t);
	const track = join(f.dir, "track-1.2-research-log.md");
	const trackStart = Buffer.from("Track\n");
	writeFileSync(track, trackStart);
	const source = Buffer.from("Map");
	writeFileSync(join(f.dir, "map.md"), source);
	const hash = { action: "hash", file: "map.md", expected: sha(source), context: "Evidence" } as const;
	const entry = verification(hash.file, hash.expected, hash.context);
	await f.call({ ...request, track: "1.2" });
	assert.deepEqual(fromLog(f), initial);
	const trackAppend = Buffer.concat([trackStart, Buffer.from(render())]);
	assert.deepEqual(readFileSync(track), trackAppend);
	await f.call({ ...hash, track: "1.2" });
	assert.deepEqual(fromLog(f), initial);
	const trackFinal = Buffer.concat([trackAppend, Buffer.from(entry)]);
	assert.deepEqual(readFileSync(track), trackFinal);
	await f.call();
	const rootAppend = Buffer.concat([initial, Buffer.from(`\n${render()}`)]);
	assert.deepEqual(fromLog(f), rootAppend);
	assert.deepEqual(readFileSync(track), trackFinal);
	await f.call(hash);
	assert.deepEqual(fromLog(f), Buffer.concat([rootAppend, Buffer.from(entry)]));
	assert.deepEqual(readFileSync(track), trackFinal);
	assert.deepEqual(readFileSync(join(f.dir, hash.file)), source);
});

test("a change during the final destination read prevents hash success", async t => {
	const f = fixture(t);
	const path = join(f.dir, "map.md");
	writeFileSync(path, initial);
	const hash = { action: "hash", file: "map.md", expected: sha(initial), context: "Evidence" } as const;
	const entry = verification(hash.file, hash.expected, hash.context);
	const identity = fs.statSync(f.path, { bigint: true });
	const read = fs.readFileSync;
	let injected = false;
	const mock = t.mock.method(fs, "readFileSync", (target: number | string) => {
		if (typeof target === "number") {
			const held = fs.fstatSync(target, { bigint: true });
			if (held.dev === identity.dev && held.ino === identity.ino && held.size > identity.size) {
				injected = true;
				writeFileSync(path, "Changed");
			}
		}
		return read(target);
	});
	syncBuiltinESMExports();
	try { await assert.rejects(f.call(hash), unknownAppend(initial.length, 1, entry)); }
	finally { mock.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(injected, true);
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${entry}`)]));
	assert.deepEqual(readFileSync(path), Buffer.from("Changed"));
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
	} }, abort.signal), unknownAppend(initial.length, 1, render("Proof", "private payload")));
	const waiters = [f.call(), f.call()].map(call => assert.rejects(call, failure("earlier write is unknown. Write state: no-write")));
	await Promise.all([first, ...waiters]);
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from("\n")]));
	const cancelled = new AbortController();
	cancelled.abort();
	await assert.rejects(f.call(request, {}, cancelled.signal), /cancelled.*no-write/);
});

test("cancelling at an empty separator leaves the bytes and admits a waiter", { timeout: 1000 }, async t => {
	const f = fixture(t);
	const earlier = Buffer.from("Earlier\n");
	writeFileSync(f.path, earlier);
	const abort = new AbortController();
	const cancelled = assert.rejects(f.call(request, { checkpoint(point) {
		if (point === "append-separator") abort.abort();
	} }, abort.signal), failure("cancelled. Write state: no-write"));
	const follow = f.call(request, { before: () => assert.deepEqual(fromLog(f), earlier) });
	await Promise.all([cancelled, follow]);
	assert.deepEqual(fromLog(f), Buffer.concat([earlier, Buffer.from(render())]));
});

test("a first write that returns zero leaves the bytes and admits a waiter", { timeout: 1000 }, async t => {
	const f = fixture(t);
	const write = fs.writeSync;
	let calls = 0;
	const mock = t.mock.method(fs, "writeSync", (fd: number, bytes: Buffer, offset: number, length: number) =>
		++calls === 1 ? 0 : write(fd, bytes, offset, length));
	syncBuiltinESMExports();
	try {
		const refused = assert.rejects(f.call(), failure("write made no progress. Write state: no-write"));
		const follow = f.call(request, { before: () => assert.deepEqual(fromLog(f), initial) });
		await Promise.all([refused, follow]);
	} finally { mock.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(calls, 3);
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render()}`)]));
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

test("append detects an earlier byte change at equal length without rollback", async t => {
	const f = fixture(t);
	const identity = fs.statSync(f.path, { bigint: true });
	const changed = Buffer.concat([Buffer.from([0xfe]), initial.subarray(1), Buffer.from(`\n${render()}`)]);
	await assert.rejects(f.call(request, { checkpoint(point) {
		if (point === "append-written") {
			assert.equal(fs.statSync(f.path).size, changed.length);
			writeFileSync(f.path, changed);
			assert.equal(fs.statSync(f.path, { bigint: true }).ino, identity.ino);
		}
	} }), unknownAppend(initial.length, 1, render()));
	assert.deepEqual(fromLog(f), changed);
});

test("track log recovery reports an unproved removal or byte comparison", async t => {
	const f = fixture(t);
	const leaf = "track-1-research-log.md";
	const path = join(f.dir, leaf);
	const stage = join(f.dir, `.slate-log-${leaf}-12345678-1234-4234-8234-123456789abc.tmp`);
	writeFileSync(path, initial);
	linkSync(path, stage);
	const unlink = fs.unlinkSync;
	const error = failure("track log recovery could not be verified. Write state: unknown");
	const params = { ...request, track: 1 };
	const changed = Buffer.from(initial);
	changed[0] = 0xfe;
	let removed = false;
	const mock = t.mock.method(fs, "unlinkSync", (name: string) => {
		if (name !== stage) return unlink(name);
		if (!removed) throw new Error("private system text");
		unlink(name);
		writeFileSync(path, changed);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(f.call(params), error);
		assert.equal(fs.lstatSync(path).nlink, 2);
		assert.deepEqual(readFileSync(stage), initial);
		assert.deepEqual(readFileSync(path), initial);
		removed = true;
		await assert.rejects(f.call(params), error);
		assert.equal(existsSync(stage), false);
		assert.equal(fs.lstatSync(path).nlink, 1);
		assert.deepEqual(readFileSync(path), changed);
	} finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("failed cleanup reports the primary creation failure and retained temporary file", async t => {
	const f = fixture(t);
	const abort = new AbortController();
	const unlink = fs.unlinkSync;
	const mock = t.mock.method(fs, "unlinkSync", (path: string) => {
		if (path.endsWith(".tmp")) throw new Error("private system text");
		return unlink(path);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(f.call({ action: "create", track: 1 }, { checkpoint(point) {
			if (point === "create-ready") abort.abort();
		} }, abort.signal), failure("cancelled. Write state: no-write. A temporary file remains"));
	} finally { mock.mock.restore(); syncBuiltinESMExports(); }
	const names = fs.readdirSync(f.dir).filter(name => name.endsWith(".tmp"));
	assert.equal(names.length, 1);
	assert.deepEqual(readFileSync(join(f.dir, names[0]!)), Buffer.from("# Research log\n"));
	assert.equal(existsSync(join(f.dir, "track-1-research-log.md")), false);
});

test("published creation detects an in-place change without rollback", async t => {
	const f = fixture(t);
	const path = join(f.dir, "track-1-research-log.md");
	const changed = Buffer.from("# research log\n");
	await assert.rejects(f.call({ action: "create", track: 1 }, { checkpoint(point) {
		if (point === "create-visible") {
			const before = fs.statSync(path, { bigint: true });
			assert.equal(before.size, BigInt(changed.length));
			writeFileSync(path, changed);
			assert.equal(fs.statSync(path, { bigint: true }).ino, before.ino);
		}
	} }), failure("creation could not be verified. Write state: unknown"));
	assert.deepEqual(readFileSync(path), changed);
	assert.equal(fs.statSync(path).nlink, 1);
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
