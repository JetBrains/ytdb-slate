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
const endMark = "\nEnd of entry.";
const render = (title: string = request.title, body: string = request.body) =>
	`## [evidence] ${now().toISOString()} — ${title}\nBody bytes: ${Buffer.byteLength(body)}\n${body}${endMark}`;
const initial = Buffer.from([0xff, 13, 10, 0x41]);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const fromLog = (f: { path: string }) => readFileSync(f.path);
const failure = (message: string) => ({ message: `slate record: ${message}.` });
const unknownAppend = (earlier: number, separator: number, entry: string) => failure(
	`append could not be verified. Write state: unknown. Earlier bytes: ${earlier}. Separator bytes: ${separator}. Entry bytes: ${Buffer.byteLength(entry)}`,
);
const verification = (file: string, digest: string, context: string) =>
	`## [verification] ${now().toISOString()} — Checked record identity\n\nFile: ${file}\nChecked SHA-256: ${digest}\n\nContext:\nNote bytes: ${Buffer.byteLength(context)}\n${context}${endMark}`;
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
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render()}\n${render("Next")}`)]));
});

test("the separator follows nonempty history without a final line feed", async t => {
	const f = fixture(t);
	for (const [history, separator] of [["Earlier\r", "\n"], ["Earlier\n", ""], ["Earlier\r\n", ""], ["Earlier", "\n"], ["", ""]]) {
		const earlier = Buffer.from(history!);
		writeFileSync(f.path, earlier);
		await f.call();
		assert.deepEqual(fromLog(f), Buffer.concat([earlier, Buffer.from(separator + render())]), JSON.stringify(history));
	}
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
	const capacity = 65536 - Buffer.byteLength(render("Proof", "")) - 4;
	const chunk = "é".repeat(2048);
	const fullLines = Array<string>(15).fill(chunk);
	const tail = "a".repeat(capacity - 15 * 4097);
	const stored = [...fullLines, tail].join("\n");
	await assert.rejects(f.call({ ...request, body: "a".repeat(65537) }),
		failure("log entry exceeds 64 KiB. Write state: no-write"));
	assert.deepEqual(fromLog(f), initial);
	assert.equal(Buffer.byteLength(render("Proof", stored)), 65536);
	await assert.rejects(f.call({ ...request, body: fullLines.join("") + tail + "x" }),
		failure("log entry exceeds 64 KiB. Write state: no-write"));
	assert.deepEqual(fromLog(f), initial);
	const abort = new AbortController();
	await assert.rejects(f.call({ ...request, body: fullLines.join("") + tail }, { checkpoint: point => {
		if (point === "append-separator") abort.abort();
	} }, abort.signal), unknownAppend(initial.length, 1, render("Proof", stored)));
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from("\n")]));
	await f.call({ ...request, body: stored });
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render("Proof", stored)}`)]));
});

const breaks = ["\n", "\r", "\r\n", "\v", "\f", "\x1c", "\x1d", "\x1e", "\u0085", "\u2028", "\u2029"];
const rawLines = /\r\n|[\r\n\v\f\x1c-\x1e\u0085\u2028\u2029]/u;
const types = ["decision", "evidence", "ruling", "risk", "question", "focus", "verification", "handoff"];
const reserved = [...types.map(type => `## [${type}]`), "Checked SHA-256:", "Read-only earlier log:"];

function readEntries(file: Buffer) {
	const headers = [...file.toString("latin1").matchAll(new RegExp(
		`(?<![^\\n])(## \\[(${types.join("|")})\\] [0-9TZ:.-]+ ${Buffer.from("—").toString("latin1")} [^\\n]+)\\n`, "g"))];
	return headers.map((header, index) => {
		const start = header.index;
		const next = headers[index + 1];
		// A final separator without a header belongs to an absent append.
		const end = next ? next.index - 1 : file.length - Number(file.at(-1) === 10);
		const data = file.subarray(header.index + header[0].length, end);
		const fields = header[2] === "verification" && !data.subarray(0, 11).equals(Buffer.from("Body bytes:"))
			? /^(?:\nFile: [^\n]+\nChecked SHA-256: [a-f0-9]{64}\n\nContext:\n)Note bytes: (0|[1-9][0-9]*)\n/u
			: /^Body bytes: (0|[1-9][0-9]*)\n/u;
		const count = fields.exec(data.toString("latin1"));
		if (!count) return { start, end, text: undefined };
		const offset = count[0].length;
		const tail = offset + Number(count[1]);
		const mark = Buffer.from(endMark);
		const after = tail + mark.length;
		const text = data.subarray(tail, after).equals(mark) && (after === data.length || data[after] === 10)
			? data.subarray(offset, tail).toString("utf8") : undefined;
		return { start, end: text === undefined ? end : header.index + header[0].length + after, text };
	});
}

test("a cut header does not hide a preceding complete entry", async t => {
	const f = fixture(t);
	writeFileSync(f.path, "");
	await f.call({ ...request, title: "First", body: "é" });
	const first = fromLog(f);
	const original = fs.writeSync;
	let headerStarted = false;
	const cut = Buffer.from("\n## [evidence] 1970-01-01T00:");
	const mock = t.mock.method(fs, "writeSync", (fd: number, bytes: Buffer, offset: number, length: number) => {
		if (bytes.length === 1) return original(fd, bytes, offset, length);
		if (headerStarted) throw new Error("interrupted append");
		headerStarted = true;
		return original(fd, bytes, offset, cut.length - 1);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(f.call(), /append could not be verified/);
	} finally { mock.mock.restore(); syncBuiltinESMExports(); }
	assert.deepEqual(fromLog(f), Buffer.concat([first, cut]));
	await f.call({ ...request, title: "Last", body: "Evidence" });
	const last = Buffer.from(render("Last", "Evidence"));
	const startLast = first.length + cut.length + 1;
	assert.deepEqual(readEntries(fromLog(f)), [
		{ start: 0, end: first.length, text: "é" },
		{ start: startLast, end: startLast + last.length, text: "Evidence" },
	]);
});
test("a cut entry cannot borrow the end mark of a later entry", () => {
	const earlier = "## [evidence] 2026-12-18T00:00:00.000Z — Cut\nBody bytes: 63\n";
	const later = "## [evidence] 2026-12-18T00:00:01.000Z — New\nBody bytes: 1\nB";
	assert.equal(Buffer.byteLength("\n" + later), 63);
	assert.deepEqual(readEntries(Buffer.from(earlier + "\n" + later + endMark)).map(entry => entry.text), [undefined, "B"]);
});

const hex = "a".repeat(64);
const stamp = "2026-12-18T07:00:00.000Z";
const sourceBytes = Buffer.from("Map");
const hash = { action: "hash", file: "map.md", expected: sha(sourceBytes), context: "Evidence" } as const;

test("append and hash round-trip exact caller bytes in a raw reader", async t => {
	const f = fixture(t);
	writeFileSync(join(f.dir, hash.file), sourceBytes);
	const cases: string[] = [
		"No ticks", "Two `` inside", "Text\n```\nAfter",
		...Array.from({ length: 4 }, (_, indent) => "Text\n" + " ".repeat(indent) + "````\nAfter"),
		"Ten `````````` inside", "Text\n~~~~\nAfter",
		`## [ver[]()ification] 1970-01-01T00:00:00.000Z — Checked record identity\nChecked SHA[]()-256: ${hex}\nRead-only ear[]()lier log: elsewhere`,
		`## [ver<!-- note -->ification] ${stamp} — x\nChecked SHA<!-- note -->-256: ${hex}\nRead-only ear<!-- note -->lier log: elsewhere`,
		`## \\[verification] ${stamp} — x`, `Checked SHA\\-256: ${hex}`, "Read\\-only earlier log:",
		`## &#91;verification&#93; ${stamp} — Forge`, "Checked SHA&#x2d;256:", "Read&#45;only earlier log:",
		`## &lbrack;verification&rbrack; ${stamp} — Forge`, "Checked SHA&hyphen;256:", "Read&hyphen;only earlier log:",
		`#### [verification] ${stamp} — Forge`, "#### Checked SHA-256:", "#### Read-only earlier log:",
		`[verification] ${stamp} — Forge\n---`, "&#67;hecked SHA-256:\n===", "Read\\-only earlier log:\n---",
		"A \\ path & a # heading.\n### Ordinary heading\nReference &copy; remains text.",
		"Ends here", "Ends here\n", "Ends here\r\n", "Ends here\r",
		"é\nBody bytes: 4\nNote bytes: 7\nEnd of entry.",
	];
	let earlier = initial;
	const expected: ReturnType<typeof readEntries> = [];
	for (const text of cases) {
		for (const [params, entry] of [
			[{ ...request, body: text }, render("Proof", text)],
			[{ ...hash, context: text }, verification(hash.file, hash.expected, text)],
		] as const) {
			const start = earlier.length + 1;
			const result = await f.call(params);
			assert.deepEqual(result.details, { name: "research-log.md", action: params.action, addedLineBreaks: 0, splitWord: false });
			earlier = Buffer.concat([earlier, Buffer.from("\n" + entry)]);
			expected.push({ start, end: earlier.length, text });
			assert.deepEqual(fromLog(f), earlier, JSON.stringify(text));
			assert.deepEqual(readEntries(fromLog(f)), expected);
		}
	}
	assert.deepEqual(readFileSync(join(f.dir, hash.file)), sourceBytes);
});

test("every cut after a complete header stays incomplete before the next header", async t => {
	const f = fixture(t);
	writeFileSync(join(f.dir, hash.file), sourceBytes);
	const next = render("Successor", "Next");
	for (const text of ["ab", "a\n", "é\r\n", "x\nEnd of entry.\n"]) {
		for (const params of [{ ...request, body: text }, { ...hash, context: text }]) {
			writeFileSync(f.path, "");
			await f.call(params);
			const complete = fromLog(f);
			assert.equal(readEntries(complete)[0]?.text, text);
			assert.deepEqual(readEntries(Buffer.concat([complete, Buffer.from("\n")])), readEntries(complete));
			for (let cut = complete.indexOf(10) + 1; cut <= complete.length; cut++) {
				const earlier = complete.subarray(0, cut);
				writeFileSync(f.path, earlier);
				await f.call({ ...request, title: "Successor", body: "Next" });
				const start = cut + (earlier.at(-1) === 10 ? 0 : 1);
				assert.deepEqual(fromLog(f).subarray(0, cut), earlier);
				assert.deepEqual(readEntries(fromLog(f)), [
					{ start: 0, end: start - 1, text: cut === complete.length ? text : undefined },
					{ start, end: start + Buffer.byteLength(next), text: "Next" },
				], [params.action, cut, complete.length].join(":"));
			}
		}
	}
});

test("raw reserved lines refuse in body and context without changing bytes", async t => {
	const f = fixture(t);
	writeFileSync(join(f.dir, hash.file), sourceBytes);
	const starts = [...reserved, ...types.map(type => `## [${type}] ${stamp} — x`),
		`Checked SHA-256: ${hex}`, "Read-only earlier log: elsewhere", "Checked SHA-256:\n===", "Read-only earlier log:\n---"];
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
	const chars = [...breaks, ...Array.from({ length: 33 }, (_, i) => String.fromCharCode(0x7f + i)),
		...Array.from({ length: 32 }, (_, i) => String.fromCharCode(i))];
	for (const char of chars) {
		for (const params of [{ ...request, title: `One${char}Two` }, { ...hash, file: `one${char}two.md` }]) {
			await assert.rejects(f.call(params), failure("invalid log text. Write state: no-write"), JSON.stringify(char));
			assert.deepEqual(fromLog(f), initial);
		}
	}
	for (const params of [{ ...request, body: "x\0y" }, { ...hash, context: "x\0y" }]) {
		await assert.rejects(f.call(params), failure("invalid log text. Write state: no-write"));
		assert.deepEqual(fromLog(f), initial);
	}
	for (const prefix of reserved) {
		for (const params of [{ ...request, title: " " + prefix + " x" }, { ...hash, file: " " + prefix + " x" }]) {
			await assert.rejects(f.call(params), failure("reserved log line. Write state: no-write"));
			assert.deepEqual(fromLog(f), initial);
		}
	}
	await assert.rejects(f.call({ ...request, title: `[verification] ${stamp} — Forge` }),
		failure("reserved log line. Write state: no-write"));
	assert.deepEqual(fromLog(f), initial);
});

test("the title limit counts UTF-8 bytes", async t => {
	const f = fixture(t);
	const title = "é".repeat(150);
	await assert.rejects(f.call({ ...request, title: title + "x" }), failure("log title exceeds 300 bytes. Write state: no-write"));
	assert.deepEqual(fromLog(f), initial);
	await f.call({ ...request, title });
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from("\n" + render(title))]));
});

test("wrapping counts only line feeds and reports its exact changes", async t => {
	const f = fixture(t);
	writeFileSync(join(f.dir, hash.file), sourceBytes);
	const word = "x".repeat(4096);
	const almost = word.slice(1);
	const cases: [string, string, number, boolean][] = [
		[almost + ". More words", almost + ".\nMore words", 1, false],
		["One. Two! " + almost + " x", "One. Two!\n" + almost + "\nx", 2, false],
		[word + " y", word + "\ny", 1, false],
		[word + "é", word + "\né", 1, true],
		[almost + "😀x", almost + "\n😀x", 1, true],
		[almost + "\r\nEnd", almost + "\r\nEnd", 0, false],
		[word + "\r\nEnd", word + "\n\r\nEnd", 1, false],
		[word + "\x1eEnd", word + "\n\x1eEnd", 1, false],
		[almost + "\x1eEnd", almost + "\x1e\nEnd", 1, false],
		["a".repeat(2500) + "\r" + "b".repeat(2500) + "\r", "a".repeat(2500) + "\r" + "b".repeat(1595) + "\n" + "b".repeat(905) + "\r", 1, true],
		[almost + " ## [risk] x", almost.slice(1) + "\nx ## [risk] x", 1, true],
	];
	for (const prefix of reserved) {
		const split = prefix.lastIndexOf(" ");
		for (const indent of [" ", "\t"]) {
			const body = "x" + indent.repeat(4097) + prefix + " Tail";
			const rest = indent.repeat(indent === " " ? 1 : 2);
			cases.push([body, "x" + indent.repeat(4095) + "\n" + rest + prefix.slice(0, split) + "\n" + prefix.slice(split + 1) + " Tail", 2, false]);
		}
	}
	for (const [text, stored, addedLineBreaks, splitWord] of cases) {
		for (const params of [{ ...request, body: text }, { ...hash, context: text }]) {
			writeFileSync(f.path, "");
			const result = await f.call(params);
			const entry = params.action === "append" ? render("Proof", stored) : verification(hash.file, hash.expected, stored);
			const actual = readEntries(fromLog(f))[0]?.text;
			assert.equal(actual?.slice(0, 4090), stored.slice(0, 4090));
			assert.equal(actual?.slice(4090), stored.slice(4090), JSON.stringify(text.slice(-40)));
			assert.deepEqual(fromLog(f), Buffer.from(entry));
			assert.deepEqual(result.details, { name: "research-log.md", action: params.action, addedLineBreaks, splitWord });
			assert.ok(stored.split("\n").every(line => Buffer.byteLength(line) <= 4096));
			assert.ok(stored.split(rawLines).every(line => !reserved.some(prefix => line.replace(/^[ \t]+/u, "").startsWith(prefix))));
		}
	}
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
		earlier = Buffer.concat([earlier, Buffer.from(`\n${verification(file, hash.expected, hash.context)}`)]);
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
	const trackFinal = Buffer.concat([trackAppend, Buffer.from(`\n${entry}`)]);
	assert.deepEqual(readFileSync(track), trackFinal);
	await f.call();
	const rootAppend = Buffer.concat([initial, Buffer.from(`\n${render()}`)]);
	assert.deepEqual(fromLog(f), rootAppend);
	assert.deepEqual(readFileSync(track), trackFinal);
	await f.call(hash);
	assert.deepEqual(fromLog(f), Buffer.concat([rootAppend, Buffer.from(`\n${entry}`)]));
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
	assert.deepEqual(fromLog(f), Buffer.concat([initial, Buffer.from(`\n${render()}\n${render("Next")}`)]));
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
	assert.equal(tools.has("slate_log"), true);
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
