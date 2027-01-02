import { Check } from "typebox/value";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as immediate, setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters as strip } from "node:util";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { createBashToolDefinition, createEditToolDefinition, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition, initTheme, SessionManager, SettingsManager, ToolExecutionComponent, Theme, type ExtensionAPI, type ExtensionCommandContext, type ExtensionToolContext, type ThemeBg, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { getKeybindings, KeybindingsManager, setCapabilityOverrides, setKeybindings, visibleWidth, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { SlateStore, type ThreadRecord } from "../extension/state.ts";
import type { ThreadManager } from "../extension/threads.ts";
import { registerThreadTranscript, type TranscriptDialog } from "../extension/thread-transcript.ts";
import { openTranscript, TranscriptReader, transcriptReference, type TranscriptEntry } from "../extension/transcript-file.ts";
import { stepLines, TranscriptRow, TranscriptRows, transcriptText } from "../extension/transcript-rows.ts";

import { createWorkerStep } from "../extension/worker-step.ts";

const ref = ".pi/slate/runtime-20261225T000000Z-0123456789abcdef0123456789abcdef/threads/2026-12-25T00-00-00-000Z_worker.jsonl";
const line = (entry: TranscriptEntry) => JSON.stringify(entry) + "\n";
const user = (text: string): TranscriptEntry => ({ type: "message", message: { role: "user", content: text } });
const hiddenNote = () => line({ type: "custom_message", customType: "start", content: "Begin", display: false });
function fixture(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "slate-transcript-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const file = join(cwd, ref);
	mkdirSync(dirname(file), { recursive: true });
	return { cwd, file };
}

test("reader uses the supported project path and retains the final incomplete record", (t) => {
	const { cwd, file } = fixture(t);
	assert.equal(transcriptReference(cwd, file), ref);
	assert.equal(transcriptReference(cwd, join(cwd, "other", "transcript.jsonl")), undefined);
	assert.equal(transcriptReference(cwd, undefined), undefined);
	assert.throws(() => openTranscript(cwd, "../test.jsonl"), /Invalid transcript/);
	const reader = new TranscriptReader();
	const entries: unknown[] = [];
	const append = (entry: unknown) => entries.push(entry);
	const pending = line(user("second"));
	writeFileSync(file, line(user("first")) + "{broken}\nnull\n" + pending.slice(0, -4));
	reader.read(cwd, ref, append, false);
	assert.deepEqual(entries, [user("first")]);
	assert.equal(reader.damaged, true);
	appendFileSync(file, pending.slice(-4) + line(user("third")));
	reader.read(cwd, ref, append, true);
	reader.read(cwd, ref, append, true);
	assert.deepEqual(entries, [user("first"), user("second"), user("third")]);
	assert.equal(reader.pendingFinalRead, false);
	renameSync(file, file + ".old");
	writeFileSync(file, line(user("replacement")));
	assert.throws(() => reader.read(cwd, ref, append, true), /replaced or shortened/);
});

test("reader refuses non-files, a linked file, and a linked parent", { timeout: 2000 }, (t) => {
	const { cwd, file } = fixture(t);
	mkdirSync(file);
	assert.throws(() => openTranscript(cwd, ref), /Unsafe transcript file/);
	rmSync(file, { recursive: true });
	if (process.platform === "win32") return;
	execFileSync("mkfifo", [file], { timeout: 500 });
	assert.throws(() => openTranscript(cwd, ref), /Unsafe transcript file/);
	rmSync(file);
	const target = join(cwd, "outside.jsonl");
	writeFileSync(target, "{}");
	symlinkSync(target, file);
	assert.throws(() => openTranscript(cwd, ref), /Unsafe transcript file/);
	rmSync(file);
	renameSync(dirname(file), dirname(file) + "-moved");
	symlinkSync(dirname(file) + "-moved", dirname(file));
	assert.throws(() => openTranscript(cwd, ref), /Unsafe transcript directory/);
});

test("control strings are removed before isolated controls and message tabs survive", () => {
	const raw = "A\x1b]52;c;CLIPBOARD\x07\x9dTITLE\x9c\x1bPPRIVATE\x1b\\\x1b[31m\u202e\tB\nC\r\x00\ud800";
	assert.equal(transcriptText(raw), "A\tB\nC�");
	assert.equal(transcriptText(raw, true), "A B C �");
});

const completeControls = [
	"\x1b]52;drop\x07", "\x9d8;;drop\x9c", "\x1bPdrop\x1b\\", "\x90drop\x9c",
	"\x1b_drop\x1b\\", "\x9fdrop\x9c", "\x1b^drop\x1b\\", "\x9edrop\x9c",
	"\x1bXdrop\x1b\\", "\x98drop\x9c", "\x1b[31m", "\x9b31m", "\x00", "\u202e",
];

test("every control class is removed from rendered messages and tool data", (t) => {
	const f = renderer(t);
	for (const [index, control] of completeControls.entries()) {
		const marker = `left${index}${control}right${index}`;
		f.rows.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: marker }] } });
		f.call("foreign", String(index), { value: marker }, false);
		f.result(String(index), marker + "\n\tindented");
	}
	const view = f.render(true, 180);
	for (const index of completeControls.keys()) assert.equal(view.match(new RegExp(`left${index}right${index}\\b`, "g"))?.length, 3);
	assert.doesNotMatch(view, /drop|\u202e|\x00/);
	assert.equal(strip(view).match(/^ {4}indented {168}$/gm)?.length, completeControls.length);
});

test("owned Pi tool rows remove every recorded control class from arguments", async (t) => {
	for (const [name, args, reply, details, markers] of [
		["read", (text: string) => ({ path: `file-${text}.txt` }), "read output", undefined, ["file-"]],
		["write", (text: string) => ({ path: `file-${text}.txt`, content: `body${text}` }), "Successfully wrote the file", undefined, ["file-", "body"]],
		["edit", (text: string) => ({ path: `file-${text}.txt`, edits: [{ oldText: "before", newText: "after" }] }),
			"Successfully replaced text", { diff: "-1 before\n+1 after" }, ["file-"]],
		["bash", (text: string) => ({ command: `echo ${text}` }), "shell output", undefined, [""]],
		["codemode", (text: string) => ({ code: `return "${text}";` }), "script output", { calls: [] }, [""]],
	] as const) {
		await t.test(name, (toolTest) => {
			const f = renderer(toolTest);
			const output = name === "codemode" ? ["Script completed\nWall time 1.0 seconds\nOutput:\n", reply] : [reply];
			const result = { content: output.map(text => ({ type: "text", text })), details, isError: false };
			for (const [i, control] of completeControls.entries()) {
				const id = String(i);
				f.call(name, id, args(`left${i}${control}right${i}`));
				f.record(id, result);
				const raw = f.rows.last!.lines({ width: 180, expanded: true, thinking: true, version: 1 }).join("\n");
				const label = `${name} control ${i}`;
				assert(!raw.includes(`${name} {"`), label);
				for (const prefix of markers) assert(raw.includes(`${prefix}left${i}right${i}`), label);
				assert(!raw.includes(control), label);
				assert(!raw.includes("drop"), label);
			}
		});
	}
});

test("each message and tool source removes its own recorded controls", (t) => {
	const f = renderer(t);
	const payload = (name: string) => `${name}A\x1b]52;${name}DROP\x07\x85\u2066${name}Z`;
	f.rows.append(user(payload("user")));
	f.rows.append({ type: "message", message: { role: "assistant", stopReason: "error", errorMessage: payload("error"), content: [
		{ type: "text", text: payload("answer") }, { type: "thinking", thinking: payload("thinking") },
	] } });
	f.rows.append({ type: "custom_message", customType: payload("label"), content: payload("custom") });
	f.rows.append({ type: "compaction", summary: payload("compaction") });
	f.rows.append({ type: "branch_summary", summary: payload("branch") });
	f.call("foreign", "sources", { value: payload("input") }, false);
	f.record("sources", { content: [{ type: "text", text: payload("result") }], details: { value: payload("details") } });
	const view = f.render(true, 180);
	for (const name of ["user", "error", "answer", "thinking", "label", "custom", "compaction", "branch", "input", "result", "details"]) {
		assert.match(view, new RegExp(`${name}A${name}Z`), name);
	}
	assert.doesNotMatch(view, /DROP|[\x85\u2066]/u);
});

for (const [name, controls] of [["isolated C1", "\x80\x85\x8f\x91\x9a"], ["direction isolates", "\u2066\u2067\u2068\u2069"]] as const) {
	test(`${name} alone cannot reach rendered lines`, (t) => {
		const f = renderer(t);
		f.rows.append(user(Array.from(controls, (control, i) => `lead${i}${control}end${i}`).join(" ")));
		const view = f.render();
		for (const [i, control] of [...controls].entries()) {
			assert(!view.includes(control), name);
			assert.match(view, new RegExp(`lead${i}end${i}`));
		}
	});
}

test("step reports span the width and keep every wrapped part", () => {
	const lines = stepLines("Check the count tests", 12, text => "\x1b[32m" + text + "\x1b[0m");
	assert.equal(lines.length, 4);
	assert(lines.every(line => visibleWidth(line) === 12 && line.startsWith("\x1b[32m")));
	assert.equal(lines.map(line => strip(line).replaceAll("─", "").trim()).join(" "), "Check the count tests");
});

const stateAnsi = { toolPendingBg: "100", toolSuccessBg: "42", toolErrorBg: "41" };
const testTheme = (same = false) => ({
	fg: (color: string, text: string) => color === "muted" ? "\x1b[90m" + text + "\x1b[39m" : text,
	bg: (color: ThemeBg, text: string) => "\x1b[" + (same ? "49" : stateAnsi[color as keyof typeof stateAnsi]) + "m" + text + "\x1b[49m",
	bold: (text: string) => "\x1b[1m" + text + "\x1b[22m",
}) as Theme;

function renderer(t: TestContext, same = false, pad: 0 | 1 = 1) {
	const { cwd } = fixture(t);
	initTheme("dark", false);
	const colors = testTheme(same);
	const tui = { requestRender() {} } as unknown as TUI;
	const settings = SettingsManager.inMemory();
	settings.setOutputPad(pad);
	const rows = new TranscriptRows(tui, colors, cwd, settings, "assigned task");
	const render = (expanded = false, width = 88) => {
		const output: string[] = [];
		for (let row = rows.first; row; row = row.next) output.push(...row.lines({ width, thinking: true, expanded, version: Number(expanded) }));
		return output.join("\n");
	};
	const call = (name: string, id: string, args: object, own = true) => {
		rows.append({ type: "message", message: { role: "assistant", model: "actual", provider: "provider", content: [
			{ type: "toolCall", name, id, arguments: args },
		] } });
		if (own) rows.append({ type: "custom", customType: "slate-transcript-tool", data: { toolName: name, toolCallId: id } });
	};
	const record = (id: string, result: { content: unknown; details?: unknown; isError?: boolean; durationMs?: number }) => rows.append({
		type: "message", message: { role: "toolResult", toolCallId: id, ...result },
	});
	const result = (id: string, text: string, isError = false) => record(id, { content: [{ type: "text", text }], isError });
	return { rows, render, call, result, record, cwd, colors };
}


function assertPaint(lines: string[], color: string, width: number, padding = true) {
	assert(lines.length > 0);
	for (const raw of lines) {
		assert(raw.startsWith("\x1b[" + color + "m"), JSON.stringify(raw));
		assert(raw.endsWith("\x1b[49m"), JSON.stringify(raw));
		// The opening background must remain active for every cell, including padding.
		assert.doesNotMatch(raw.slice(color.length + 3, -5), /(?:\x1b\[|\x9b)(?:0*(?:;0*)*|4\d|10[0-7]|48[;:][0-9;:]*)m/u, JSON.stringify(raw));
		assert.equal(visibleWidth(raw), width);
	}
	if (padding) {
		assert.equal(strip(lines[0]!), " ".repeat(width));
		assert.equal(strip(lines.at(-1)!), " ".repeat(width));
	}
}

test("Pi and plain tool state paints every line including padding and hints", t => {
	const f = renderer(t);
	t.mock.method(Theme.prototype, "bold", testTheme().bold);
	// Pi disables its inverse formatter when the test runner has no terminal.
	t.mock.method(Theme.prototype, "inverse", (word: string) => `\x1b[7m${word}\x1b[27m`);
	const width = 88;
	const show = (expanded = false) => f.rows.last!.lines({ width, expanded, thinking: true, version: Number(expanded) });
	f.call("bash", "shell", { command: "echo saved" });
	assertPaint(show(), "100", width);
	assert.match(show().join("\n"), /\x1b\[1m\$ echo saved\x1b\[22m/);
	assert.doesNotMatch(strip(show().join("\n")), /Elapsed|\{"command"/);
	f.result("shell", "saved");
	assertPaint(show(), "42", width);
	f.result("shell", "failed", true);
	assertPaint(show(), "41", width);
	assert.match(strip(show().join("\n")), /failed/);

	f.call("read", "read", { path: "README.md" });
	f.result("read", "recorded read");
	assertPaint(show(), "42", width);
	assert(show().at(-2)!.startsWith("\x1b[42m \x1b[90mMore output. Press o to show it."));
	assert.equal(show().filter(raw => raw.includes("More output. Press o to show it.")).length, 1);
	assert.doesNotMatch(strip(show().join("\n")), /recorded read/);
	assertPaint(show(true), "42", width);
	assert.match(strip(show(true).join("\n")), /recorded read/);

	f.call("edit", "edit", { path: "saved.txt", edits: [{ oldText: "before", newText: "after" }] });
	assertPaint(show(), "100", width);
	f.result("edit", "saved edit failed", true);
	assertPaint(show(), "41", width);
	assert.match(strip(show().join("\n")), / edit saved\.txt +\n {88}\n {88}\n saved edit failed/);
	assert.equal(strip(show().at(-2)!).trimEnd(), " saved edit failed");
	f.result("edit", "saved success without difference");
	assertPaint(show(), "42", width);
	assert.match(show().join("\n"), /\x1b\[1medit\x1b\[22m \{"path"/);
	assert.match(strip(show().join("\n")), /Result: saved success without difference/);

	f.record("edit", { content: [{ type: "text", text: "saved edit" }], details: { diff: "-1 keep OLD word\n+1 keep NEW word" } });
	assertPaint(show(true), "42", width);
	for (const word of ["OLD", "NEW"]) assert(show(true).some(raw => raw.includes(`\x1b[7m${word}\x1b[27m`)), word);

	f.call("bash", "invalid", { command: 7 });
	f.result("invalid", "saved invalid input", true);
	assertPaint(show(), "41", width);
	assert.match(strip(show().join("\n")), /bash \{"command":7\} +\n Error: saved invalid input/);
	f.call("codemode", "large", { code: "x".repeat(12_000) });
	assertPaint(show(), "100", width);
	assert.match(strip(show().join("\n")), /codemode\s+\{"code":"x+[\s\S]*Large part shown as plain text/);
	f.result("large", "saved large result");
	assertPaint(show(), "42", width);
	assert.match(strip(show().join("\n")), /Result: saved large result[\s\S]*Large part shown as plain text/);
});

test("shortened Pi previews keep the state background through the ellipsis", t => {
	const codemode = { width: 12, thinking: true, expanded: false, version: 0 };
	for (const pad of [0, 1] as const) {
		const f = renderer(t, false, pad);
		f.call("codemode", "code", { code: "foo()\n".repeat(14).trimEnd() });
		const pending = f.rows.last!.lines(codemode);
		assert(pending.some(raw => strip(raw).includes("...")));
		assertPaint(pending, "100", codemode.width);
		f.call("bash", "shell", { command: "pwd" });
		f.result("shell", "saved output\n".repeat(100).trimEnd());
		for (const width of [12, 41]) {
			const done = f.rows.last!.lines({ ...codemode, width });
			assert(done.some(raw => strip(raw).includes("...")));
			assertPaint(done, "42", width);
		}
	}
});

test("settlement redraws every unresolved call even when saved identifiers repeat", t => {
	const f = renderer(t);
	const paints = t.mock.method(f.colors, "bg");
	f.call("read", "same", { path: "first.txt" });
	const first = f.rows.last!;
	f.call("read", "same", { path: "second.txt" });
	const second = f.rows.last!;
	f.call("read", "same", { path: "third.txt" });
	const third = f.rows.last!;
	f.result("same", "saved result");
	const style = { width: 60, thinking: true, expanded: false, version: 0 };
	for (const row of [first, second]) assertPaint(row.lines(style).slice(0, -1), "100", 60);
	assertPaint(third.lines(style), "42", 60);
	const draws = paints.mock.callCount();
	f.render(false, 60);
	assert.equal(paints.mock.callCount(), draws, "unchanged rows must reuse their drawings");
	f.rows.setSettled(true);
	third.lines(style);
	assert.equal(paints.mock.callCount(), draws, "settlement must not redraw a saved result");
	for (const row of [first, second]) {
		const lines = row.lines(style).slice(0, -1);
		assertPaint(lines, "41", 60);
		assert.match(strip(lines.join("\n")), /No result recorded/);
	}
});

test("Pi tool notes use the output padding and wrap before the right padding", t => {
	for (const pad of [0, 1] as const) {
		const f = renderer(t, false, pad);
		const width = 18;
		const style = { width, thinking: true, expanded: false, version: 0 };
		const showNote = (color: string, content: string[]) => {
			const lines = f.rows.last!.lines(style);
			assertPaint(lines, color, width);
			assert.deepEqual(lines.slice(-content.length - 1, -1).map(raw => strip(raw).trimEnd()),
				content.map(text => " ".repeat(pad) + text));
			assert.notEqual(strip(lines.at(-content.length - 2)!).trim(), "");
		};
		f.call("read", "read", { path: "a.txt" });
		f.result("read", "saved");
		showNote("42", pad ? ["More output.", "Press o to show", "it."] : ["More output. Press", "o to show it."]);
		f.call("bash", "missing", { command: "pwd" });
		f.rows.setSettled(true);
		showNote("41", pad ? ["No result", "recorded"] : ["No result recorded"]);
	}
});

test("ordered pairs of visible rows have one gap across modes and hidden rows", t => {
	const build = () => {
		const f = renderer(t);
		const add = (entry: TranscriptEntry) => f.rows.append(entry);
		const message = (type: "text" | "thinking", text: string) =>
			add({ type: "message", message: { role: "assistant", content: [{ type, [type]: text }] } });
		const tool = (name: string, args: object, reply?: string, isError = false, own = true) => {
			const id = String(++idCounter);
			f.call(name, id, args, own);
			if (reply) f.result(id, reply, isError);
		};
		let idCounter = 0;
		const kinds = {
			task: () => add(user("assigned task")),
			user: () => add(user("another message")),
			assistant: () => message("text", "answer text"),
			largeUser: () => add(user("\n\n" + "*a ".repeat(2_000) + "\n\n")),
			largeAssistant: () => message("text", "\n\n" + "*a ".repeat(2_000) + "\n\n"),
			thinking: () => message("thinking", "thinking text"),
			piTool: () => tool("read", { path: "file.txt" }, "saved read"),
			plainTool: () => tool("foreign", { input: "input" }, "reply", false, false),
			failedEdit: () => tool("edit", { path: "file.txt", edits: [{ oldText: "old", newText: "new" }] }, "saved error", true),
			step: () => tool("slate_step", { label: "first stage" }),
			failedStep: () => tool("slate_step", { label: "second stage" }, "saved problem", true),
			unmatched: () => f.result("absent", "unmatched reply"),
			custom: () => add({ type: "custom_message", customType: "custom", content: "extra text" }),
			compaction: () => add(compacted),
			branch: () => add({ type: "branch_summary", summary: "branch text" }),
			model: () => add({ type: "model_change", provider: "provider", modelId: "model" }),
			effort: () => add({ type: "thinking_level_change", thinkingLevel: "high" }),
		};
		return Object.entries(kinds).map(([name, make]) => {
			make();
			return { name, row: f.rows.last! };
		});
	};
	const left = build(), right = build();
	const hidden = new TranscriptRow(() => ["hidden"]);
	hidden.hide();
	let version = 0;
	for (const width of [60, 100]) for (const thinking of [false, true]) for (const expanded of [false, true]) {
		const style = { width, thinking, expanded, version: ++version };
		const standalone = ({ name, row }: typeof left[number]) => {
			row.next = undefined;
			const lines = row.lines(style);
			assert(lines.length > 0 && lines[0] !== "" && lines.at(-1) !== "", name);
			if (name.startsWith("large")) {
				assert.match(strip(lines[0]!), /\S/u, name);
				assert.match(strip(lines.join("\n")), /Large part shown as plain text/, name);
			}
			if (["assistant", "model", "effort"].includes(name)) {
				assert.doesNotMatch(lines.join("\n"), /\x1b\[(?:4\d|10[0-7]|48[;:][0-9;:]*)m/u, name);
			}
			return { name, row, lines };
		};
		const first = left.map(standalone), last = right.map(standalone);
		for (const a of first) for (const b of last) for (const between of [undefined, hidden]) {
			a.row.next = between ?? b.row;
			hidden.next = b.row;
			const label = JSON.stringify({ a: a.name, b: b.name, hidden: !!between, width, thinking, expanded });
			assert.deepEqual(a.row.lines(style), [...a.lines, ""], label);
			assert.deepEqual(hidden.lines(style), [], label);
			assert.deepEqual(b.row.lines(style), b.lines, label);
		}
	}
});

test("plain input and result have independent five-line limits", t => {
	const f = renderer(t);
	const width = 60;
	const input = Array.from({ length: 7 }, (_, i) => "input " + i).join("\n");
	const result = Array.from({ length: 7 }, (_, i) => "reply " + i).join("\n");
	f.call("foreign", "long", { input }, false);
	let lines = f.render(false, width).split("\n");
	assertPaint(lines, "100", width);
	assert.equal(lines.filter(raw => raw.includes("\x1b[90mMore output")).length, 1);
	f.result("long", result, true);
	lines = f.render(false, width).split("\n");
	assertPaint(lines, "41", width);
	assert.deepEqual(lines.map(raw => strip(raw).trim()), [
		"", 'foreign {"input":"input 0', "input 1", "input 2", "input 3", "input 4",
		"Error: reply 0", "reply 1", "reply 2", "reply 3", "reply 4", "More output. Press o to show it.", "",
	]);
	const full = f.render(true, width);
	assert.doesNotMatch(full, /More output/);
	assert.match(strip(full), /input 6[\s\S]*reply 6/);
});

test("a step report and a summary keep uncolored gaps beside colored padding", t => {
	const f = renderer(t, true);
	const width = 60;
	f.rows.append(user("start"));
	f.call("slate_step", "quiet", { label: "Quiet report" });
	const quiet = f.rows.last!;
	f.call("slate_step", "error", { label: "Reported issue" });
	const error = f.rows.last!;
	f.result("error", "saved report error", true);
	f.rows.append(compacted);
	const summary = f.rows.last!;
	f.call("external", "unanswered", {}, false);
	const unanswered = f.rows.last!;
	f.call("read", "terminal-default", { path: "saved.txt" });
	const read = f.rows.last!;
	f.result("terminal-default", "saved output");
	f.rows.append(user("after read"));
	f.rows.setSettled(true);
	for (const thinking of [true, false]) for (const expanded of [true, false]) {
		const style = { width, thinking, expanded, version: Number(thinking) * 2 + Number(expanded) };
		const quietLines = quiet.lines(style);
		assert.deepEqual(quietLines, [stepLines("Quiet report", width, text => text)[0], ""]);
		const errorLines = error.lines(style);
		assert.equal(errorLines[0], stepLines("Reported issue", width, text => text)[0]);
		assertPaint(errorLines.slice(1, -1), "49", width);
		assert.match(strip(errorLines[2]!), /Error: saved report error/);
		assert.equal(errorLines.at(-1), "");
		assert.equal(strip(summary.lines(style)[0]!), " ".repeat(width));
		assert.equal(strip(summary.lines(style)[1]!).trim(), "[compaction]");
		assert.equal(summary.lines(style).at(-1), "");
		assertPaint(unanswered.lines(style).slice(0, -1), "49", width);
		assert.match(strip(unanswered.lines(style).join("\n")), /No result recorded/);
		assert.equal(read.lines(style).at(-1), "");
		assertPaint(read.lines(style).slice(0, -1), "49", width);
		assert.match(strip(read.lines(style)[1]!), /read saved\.txt/);
	}
});

type TestTool = ToolDefinition<any, any, any>;

function execute(tool: TestTool, id: string, input: ToolCall["arguments"], cwd: string) {
	const args = tool.prepareArguments ? tool.prepareArguments(structuredClone(input)) : input;
	return tool.execute(id, validateToolArguments(tool, { type: "toolCall", name: tool.name, id, arguments: args as ToolCall["arguments"] }),
		undefined, undefined, { cwd, sessionManager: SessionManager.inMemory(cwd) } as unknown as ExtensionToolContext);
}

function stepTool(): ToolDefinition {
	let tool: ToolDefinition | undefined;
	createWorkerStep().extension({ registerTool(definition: ToolDefinition) { tool = definition; } } as ExtensionAPI);
	return tool!;
}

test("only the exact successful Slate step reply is hidden", { timeout: 2000 }, async t => {
	const f = renderer(t);
	const fixed = { ...await execute(stepTool(), "fixed", { label: "Activity", longDescription: "" }, f.cwd), isError: false };
	const [block] = fixed.content;
	for (const [id, expected, result, owned] of [
		["real", undefined, fixed, true],
		["absent", undefined, { ...fixed, details: undefined }, true],
		["foreign", "Result: Step received.", fixed, false],
		["failure", "Error: Step received.", { ...fixed, isError: true }, true],
		["missing-status", "Reply: Step received.", { ...fixed, isError: undefined }, true],
		["second-block", "second text", { ...fixed, content: [block, { type: "text", text: "second text" }] }, true],
		["different-type", "Reply: Step received.", { ...fixed, content: [{ ...block, type: "unknown" }] }, true],
		["cleaned-text", "Reply: Step received.", { ...fixed, content: [{ ...block, text: "Step\u202e received." }] }, true],
		["extra-detail", '"note":"details stay"', { ...fixed, details: { note: "details stay" } }, true],
		["array-detail", "[]", { ...fixed, details: [] }, true],
		["null-detail", "null", { ...fixed, details: null }, true],
	] as const) {
		f.call("slate_step", id, { label: "Activity " + id }, owned);
		f.record(id, result);
		const display = strip(f.rows.last!.lines({ width: 100, expanded: true, thinking: true, version: 1 }).join("\n"));
		if (expected) assert(display.includes(expected), `${id}: ${display}`);
		else assert.doesNotMatch(display, /Step received/, id);
	}
});

test("Pi execution can coerce required null and nested values but transcript rendering does not", { timeout: 2000 }, async t => {
	const f = renderer(t);
	writeFileSync(join(f.cwd, "null"), "contents of null path");
	writeFileSync(join(f.cwd, "edit.txt"), "12");
	for (const [tool, input, shown, executed] of [
		[createReadToolDefinition(f.cwd), { path: null }, /read \{"path":null\}/, /contents of null path/],
		[createWriteToolDefinition(f.cwd), { path: "write.txt", content: null }, /"content":null/, /Successfully wrote/],
		[createEditToolDefinition(f.cwd), { path: "edit.txt", edits: [{ oldText: 12, newText: "replacement" }] }, /"oldText":12/, /replacement/],
	] as const) {
		f.call(tool.name, tool.name, input);
		const result = await execute(tool, tool.name, input, f.cwd);
		assert.match(JSON.stringify(result), executed);
		f.record(tool.name, result);
		assert.match(strip(f.render(true)), shown);
	}
	assert.equal(readFileSync(join(f.cwd, "write.txt"), "utf8"), "null");
	assert.equal(readFileSync(join(f.cwd, "edit.txt"), "utf8"), "replacement");
});

test("recorded aliases and ranges must agree with the Pi call display", { timeout: 2000 }, async t => {
	const f = renderer(t);
	writeFileSync(join(f.cwd, "null"), "first\nsecond\nthird");
	writeFileSync(join(f.cwd, "elsewhere.txt"), "wrong file");
	const tool = createReadToolDefinition(f.cwd);
	for (const [id, args, displayed] of [
		["alias", { path: null, file_path: "elsewhere.txt" }, /"path":null,"file_path":"elsewhere\.txt"/],
		["conflict", { path: "null", file_path: "elsewhere.txt" }, /"path":"null","file_path":"elsewhere\.txt"/],
		["zero", { path: "null", offset: 0, limit: 2 }, /"offset":0,"limit":2/],
		["fraction", { path: "null", limit: 1.5 }, /"limit":1\.5/],
		["unsafe", { path: "null", limit: 9007199254740992 }, /"limit":9007199254740992/],
	] as const) {
		f.call("read", id, args);
		const result = await execute(tool, id, args, f.cwd);
		assert.match(JSON.stringify(result), /first/);
		assert.doesNotMatch(JSON.stringify(result), /wrong file/);
		f.record(id, result);
		assert.match(strip(f.rows.last!.lines({ width: 100, expanded: true, thinking: true, version: 1 }).join("\n")), displayed, id);
	}
});

test("Pi display omits optional nulls and uses successful edit preparation", { timeout: 2000 }, async t => {
	const f = renderer(t);
	const ls = createLsToolDefinition(f.cwd);
	const input = { limit: null };
	f.call("ls", "ls", input);
	f.record("ls", await execute(ls, "ls", input, f.cwd));
	writeFileSync(join(f.cwd, "edit.txt"), "before");
	const edit = { path: "edit.txt", edits: { oldText: "before", newText: "after" } };
	const tool = createEditToolDefinition(f.cwd);
	f.call("edit", "edit", edit);
	f.record("edit", await execute(tool, "edit", edit, f.cwd));
	const display = strip(f.render(true));
	assert.match(display, /ls \./);
	assert.doesNotMatch(display, /limit null|"limit"/);
	assert.match(display, /edit edit\.txt[\s\S]*after/);
});

test("a throwing Pi preparation leaves the recorded edit visible", { timeout: 2000 }, async t => {
	const f = renderer(t);
	writeFileSync(join(f.cwd, "edit.txt"), "before");
	const edit = { path: "edit.txt", edits: { oldText: "before", newText: "after" } };
	f.call("edit", "edit", edit);
	f.record("edit", await execute(createEditToolDefinition(f.cwd), "edit", edit, f.cwd));
	const clone = structuredClone;
	const mock = t.mock.method(globalThis, "structuredClone", (value: unknown) => Object.freeze(clone(value)));
	const display = strip(f.render(true));
	assert.equal(mock.mock.callCount(), 1);
	assert.match(display, /edit \{"path":"edit\.txt","edits":\{/);
	assert.match(display, /after/);
	assert.doesNotMatch(display, /could not be drawn/);
});

for (const [ext, prefix, suffix] of [
	["css", "body{background:url(data:image/png;base64,", ")}"],
	["md", "![img](data:image/png;base64,", ")"],
	["xml", "<png>data:image/png;base64,", "</png>"],
	["yaml", "png: data:image/png;base64,", ""],
]) {
	test(`expanded Pi read keeps the form for embedded PNG data in ${ext}`, { timeout: 2000 }, async t => {
		const f = renderer(t);
		const path = `data.${ext}`;
		writeFileSync(join(f.cwd, path), prefix + "a+/b".repeat(4_600) + suffix + "\nretained end");
		const args = { path };
		f.call("read", "asset", args);
		f.record("asset", await execute(createReadToolDefinition(f.cwd), "asset", args, f.cwd));
		const display = strip(f.render(true));
		assert.match(display, /retained end/);
		assert.match(display, new RegExp(`read data\\.${ext}`));
		assert.doesNotMatch(display, /Large part shown/);
	});
}

test("relative Markdown links are inert with and without an existing file", (t) => {
	setCapabilityOverrides({ hyperlinks: true });
	t.after(() => setCapabilityOverrides({}));
	const f = renderer(t);
	const markdown = "[Relative report](report.txt) [report.txt](report.txt) [Web report](https://example.invalid) [Email](mailto:a@example.invalid)";
	f.rows.append(user(markdown));
	const before = f.render(false, 140);
	writeFileSync(join(f.cwd, "report.txt"), "not part of the transcript");
	f.rows.append(user(markdown));
	const after = f.render(false, 140);
	assert.equal(after.trim().split("Relative report").length, 3);
	assert.match(strip(before), /Relative report \(report\.txt\) report\.txt Web report Email/);
	assert.doesNotMatch(after, /file:\/\//);
	assert.match(after, /\x1b\]8;;https:\/\/example\.invalid/);
	assert.match(after, /\x1b\]8;;mailto:a@example\.invalid/);
});

test("tool rows use recorded input and output only", { timeout: 2500 }, async (t) => {
	const f = renderer(t);
	writeFileSync(join(f.cwd, "target.txt"), "CURRENT FILE SECRET");
	f.call("edit", "failed", { path: "target.txt", oldText: "recorded before", newText: "recorded after" });
	f.result("failed", "Recorded failure", true);
	f.call("edit", "pending", { path: "pending.txt", oldText: "missing result input", newText: "not read" });
	f.call("read", "foreign", { path: "foreign input" }, false);
	f.result("foreign", "foreign output");
	const step = stepTool();
	for (const [id, label, own] of [["foreign-step", "foreign report", false], ["slate-step", "recorded report", true]] as const) {
		f.call("slate_step", id, { label }, own);
		f.record(id, { ...await execute(step, id, { label, longDescription: "" }, f.cwd), isError: false });
	}
	f.call("slate_step", "other-reply", { label: "second report" });
	f.result("other-reply", "other reply");
	const read = { path: "target.txt" };
	f.call("read", "builtin", read);
	writeFileSync(join(f.cwd, read.path), "recorded read output");
	f.record("builtin", await execute(createReadToolDefinition(f.cwd), "builtin", read, f.cwd));
	writeFileSync(join(f.cwd, read.path), "CURRENT FILE SECRET");
	const short = strip(f.render());
	const full = strip(f.render(true));
	assert.match(short, /More output\. Press o/);
	assert.doesNotMatch(short, /recorded read output/);
	assert.match(full, /recorded read output/);
	assert.match(full, / edit target\.txt +\n {88}\n {88}\n Recorded failure +\n {88}\n\n {88}\n edit pending\.txt/);
	assert.doesNotMatch(full, /recorded before|recorded after|missing result input/);
	assert.match(full, /read \{"path":"foreign input"\}\s+Result: foreign output/);
	assert.match(full, /slate_step \{"label":"foreign report"\}\s+Result: Step received\./);
	assert.match(full, /── recorded report ─/);
	assert.match(full, /Reply: other reply/);
	assert.equal(full.match(/Step received\./g)?.length, 1);
	assert.doesNotMatch(full, /CURRENT FILE SECRET/);
});

test("failed, pending and completed edit rows never touch the live target", { timeout: 2000 }, async (t) => {
	const f = renderer(t);
	const path = join(f.cwd, "target.txt");
	writeFileSync(path, "before");
	const args = { path: "target.txt", edits: [{ oldText: "before", newText: "after" }] };
	const done = await execute(createEditToolDefinition(f.cwd), "done", args, f.cwd);
	writeFileSync(path, "before");
	const accesses: string[] = [];
	const original = fs.readFile;
	const restore = t.mock.method(fs, "readFile", (...args: Parameters<typeof fs.readFile>) => {
		if (args[0] === path) accesses.push("read");
		return original(...args);
	});
	syncBuiltinESMExports();
	t.after(() => { restore.mock.restore(); syncBuiltinESMExports(); });
	f.call("edit", "failed", args);
	f.result("failed", "recorded failure", true);
	f.call("edit", "pending", args);
	f.call("edit", "done", args);
	f.record("done", done);
	const timer = t.mock.method(globalThis, "setInterval");
	const painted = f.render(true);
	assert.equal(timer.mock.callCount(), 0);
	timer.mock.restore();
	assert.match(strip(painted), /recorded failure/);
	await immediate();
	assert.deepEqual(accesses, []);
	const component = new ToolExecutionComponent("edit", "positive", args, {}, createEditToolDefinition(f.cwd),
		{ requestRender() {} } as unknown as TUI, f.cwd);
	component.setArgsComplete();
	component.render(88);
	await until(() => accesses.length > 0);
	await immediate();
	assert.deepEqual(accesses, ["read"]);
});

test("initial choices update transcript state without rows across split reads", (t) => {
	const { rows, render } = renderer(t);
	const { cwd, file } = fixture(t);
	const reader = new TranscriptReader();
	const read = () => reader.read(cwd, ref, entry => rows.append(entry), false);
	writeFileSync(file, '{"type":"model_change","provider":"initial",');
	read();
	assert.equal(rows.model, "");
	assert.equal(render(), "");
	appendFileSync(file, '"modelId":"worker"}\n{"type":"thinking_level_change","thinkingLevel":"low"}\n');
	read();
	assert.equal(rows.model, "initial/worker");
	assert.equal(rows.effort, "low");
	assert.equal(render(), "");
	appendFileSync(file, JSON.stringify(user("assigned task")) + "\n");
	appendFileSync(file, '{"type":"model_change","provider":"later","modelId":"worker"}\n{"type":"thinking_level_change","thinkingLevel":"high"}\n');
	read();
	assert.match(strip(render()), /assigned task[\s\S]*Model: later\/worker\n\nEffort: high/u);
	assert.doesNotMatch(render(), /initial\/worker|Effort: low/u);
});

const choice = {
	model: (modelId: string) => ({ type: "model_change", provider: "provider", modelId }),
	effort: (thinkingLevel: string) => ({ type: "thinking_level_change", thinkingLevel }),
};
const notice = (display: boolean) => ({ type: "custom_message", customType: "note", content: "Notice", display });
const systemMessage = { type: "message", message: { role: "system", content: "system" } };
const metadata = { type: "custom", customType: "metadata" };
const emptyAssistant = { type: "message", message: { role: "assistant", content: [] } };
const toolMessage = { type: "message", message: { role: "toolResult", toolName: "read", content: "result" } };
const compacted = { type: "compaction", summary: "Earlier summary" };
const branched = { type: "branch_summary", summary: "Other summary", fromId: "branch" };

test("only a recorded conversation message ends startup", (t) => {
	const { rows, render } = renderer(t);
	for (const record of [choice.model("startup"), choice.effort("xhigh"), notice(false), choice.effort("high"), metadata,
		notice(true), choice.model("ready"), systemMessage, choice.effort("low"), compacted, choice.effort("minimal"),
		branched, choice.model("final-startup"), user("assigned task")]) rows.append(record);
	assert.match(strip(render()), /Notice[\s\S]*assigned task/u);
	assert.doesNotMatch(render(), /^(Model|Effort):/mu);
	assert.equal(rows.model, "provider/final-startup");
	assert.equal(rows.effort, "minimal");
	for (const first of [emptyAssistant, toolMessage]) {
		const { rows, render } = renderer(t);
		rows.append(first);
		rows.append(choice.effort("high"));
		assert.match(render(), /^Effort: high$/mu);
	}
});

test("model and effort groups preserve effective choices across every file split", (t) => {
	const entries = [
		choice.model("startup"), choice.effort("xhigh"), notice(false), choice.effort("high"), metadata, notice(true),
		choice.effort("startup-policy"), user("assigned task"),
		choice.effort("default-1"), choice.effort("policy-1"), emptyAssistant, choice.effort("after-empty"),
		{ type: "message", message: { role: "assistant", content: [
			{ type: "toolCall", id: "read-policy", name: "read", arguments: { path: "policy.txt" } },
		] } },
		choice.effort("default-2"), notice(false), systemMessage, metadata, choice.effort("policy-2"),
		{ ...toolMessage, message: { ...toolMessage.message, toolCallId: "read-policy", content: "matched output" } },
		choice.effort("after-tool"), choice.model("unused"), choice.model("used"), notice(true), choice.model("next"),
		choice.effort("policy-3"), choice.model("latest"), compacted, choice.model("after-summary"),
		branched, choice.model("after-branch"), user("next user message"), choice.model("final"), toolMessage, choice.model("final"),
	].map(line);
	const bytes = entries.join("");
	const { cwd, file } = fixture(t);
	const readAt = (split: number) => {
		const { rows, render } = renderer(t);
		const reader = new TranscriptReader();
		const read = () => reader.read(cwd, ref, entry => rows.append(entry), false);
		writeFileSync(file, bytes.slice(0, split));
		read();
		render();
		appendFileSync(file, bytes.slice(split));
		read();
		return { text: strip(render()), model: rows.model, effort: rows.effort };
	};
	const whole = readAt(bytes.length);
	const choices = whole.text.split("\n").filter(line => /^(Model|Effort):/u.test(line));
	assert.deepEqual(choices, [
		"Effort: policy-1", "Effort: after-empty", "Effort: policy-2", "Effort: after-tool", "Model: provider/used",
		"Effort: policy-3", "Model: provider/latest", "Model: provider/after-summary", "Model: provider/after-branch",
		"Model: provider/final", "Model: provider/final",
	]);
	assert.equal(whole.model, "provider/final");
	assert.equal(whole.effort, "policy-3");
	assert.match(whole.text, /matched output[\s\S]*Effort: policy-2[\s\S]*Effort: after-tool\n\nModel: provider\/used[\s\S]*Notice[\s\S]*Effort: policy-3/u);
	assert.match(whole.text, /Model: provider\/final\n\n {88}\n read {83}\n Result: result {73}\n {88}\n\nModel: provider\/final/u);
	let boundary = 0;
	for (const entry of entries) {
		assert.deepEqual(readAt(boundary), whole, "split at " + boundary);
		boundary += entry.length;
	}
	assert.deepEqual(readAt(11), whole, "split inside a record");
});

test("recorded context, summaries, model changes and malformed parts stay ordered", (t) => {
	const f = renderer(t);
	f.rows.append({ type: "message", message: { role: "system", content: "hidden instructions" } });
	f.rows.append({ type: "model_change", provider: "recorded", modelId: "before" });
	f.rows.append({ type: "thinking_level_change", thinkingLevel: "low" });
	f.rows.append(user("## Context from prior episodes (loaded by Slate)\n\nPrior result.\n\n## Action\n\nassigned task"));
	assert.equal(f.rows.append({ type: "custom_message", customType: "slate-worker-reminder", content: "Recorded reminder", display: false }), false);
	assert.equal(f.rows.damaged, false);
	f.rows.append({ type: "custom_message", customType: "visible-note", content: "Recorded note", display: true });
	f.rows.append({ type: "compaction", summary: "Recorded compaction summary", tokensBefore: 100, timestamp: "2026-12-25" });
	f.rows.append({ type: "branch_summary", summary: "Recorded branch summary", fromId: "old", timestamp: "2026-12-25" });
	f.rows.append({ type: "message", message: { role: "user", content: [{ type: "image", data: "opaque" }, { type: "text", text: "Recorded after" }] } });
	f.rows.append({ type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: 1 }] } });
	f.rows.append({ type: "message", message: { role: "assistant", content: [{ type: "toolCall" }] } });
	f.rows.append({ type: "custom", customType: "other" });
	f.rows.append({ type: "custom", customType: "slate-transcript-tool", data: {} });
	f.result("orphaned", "Recorded unpaired result");
	f.rows.append({ type: "model_change", provider: "recorded", modelId: "after" });
	assert.match(strip(f.render()), /Compacted from 100 tokens/);
	const out = strip(f.render(true));
	assert.match(out, /Prior result\.[\s\S]*assigned task[\s\S]*\[visible-note\][\s\S]*Recorded note[\s\S]*Recorded compaction summary[\s\S]*Recorded branch summary[\s\S]*Image not shown[\s\S]*Recorded after[\s\S]*could not be drawn[\s\S]*Recorded unpaired result[\s\S]*Model: recorded\/after/);
	assert.doesNotMatch(out, /hidden instructions|opaque|slate-worker-reminder|Recorded reminder|Model: recorded\/before|Effort: low/);
	assert.equal(f.rows.damaged, true);
	assert.equal(f.rows.model, "recorded/after");
	assert.equal(f.rows.effort, "low");
});

test("large parts remain complete without rich rendering", { timeout: 1500 }, (t) => {
	const f = renderer(t);
	f.rows.append(user("start " + "_a".repeat(25_000) + " finish"));
	f.call("edit", "large", { path: "target.txt", oldText: "Ж".repeat(50_000), newText: "other side" });
	f.record("large", { content: [{ type: "text", text: "Recorded diff result" }], details: {
		diff: `-1 ${"a ".repeat(3_900)}\n+1 ${"b ".repeat(3_900)}`,
	} });
	const full = strip(f.render(true));
	assert.equal(full.match(/_a/g)?.length, 25_000);
	assert.equal(full.match(/Ж/g)?.length, 50_000);
	assert.equal(full.match(/Large part shown as plain text/g)?.length, 2);
	assert.match(full, /finish/);
	assert.match(full, /other(?: |\s*\n +)side/);
});

for (const form of ["\x1b]", "\x9d", "\x1bP", "\x90", "\x1b_", "\x9f", "\x1b^", "\x9e", "\x1bX", "\x98", "\x1b[", "\x9b"]) {
	test(`incomplete control ${JSON.stringify(form)} stays visible and takes bounded time`, () => {
		const unit = form + (form.endsWith("[") || form === "\x9b" ? "123" : "tail");
		const visible = unit.slice(form.startsWith("\x1b") ? 1 : form.length);
		assert.equal(transcriptText(unit + "\u202e"), visible);
		const repetitions = Math.ceil(1_000_000 / unit.length);
		const started = performance.now();
		assert.equal(transcriptText(unit.repeat(repetitions)), visible.repeat(repetitions));
		assert(performance.now() - started < 750);
	});
}

test("mixed complete and incomplete controls keep only unfinished text", () => {
	assert.equal(transcriptText("A\x1b]8;;unfinished\x1bPdrop\x1b\\B\x9d52;c;drop\x07C\x9b31mD"), "A]8;;unfinishedBCD");
	assert.equal(transcriptText("A\x1b]8;;unfinished"), "A]8;;unfinished");
	assert.equal(transcriptText("\x1b[\x1b[31mred"), "[red");
	assert.equal(transcriptText("\x1b[3\x1b[0m1mred"), "[31mred");
	assert.equal(transcriptText("\x1b\x1b[31mred"), "red");
});

test("tool data keeps original keys and treats image labels as data", (t) => {
	const f = renderer(t);
	for (const [id, input] of [
		["first", '{"command":"keep first","c\\u202eommand":"also first"}'],
		["second", '{"c\\u202eommand":"also second","command":"keep second"}'],
	] as const) {
		f.call("bash", id, { ...JSON.parse(input), nested: JSON.parse('{"__proto__":{"type":"image","folder":"keep nested"}}') });
		f.record(id, { content: [{ type: "image", data: "opaque-image", mimeType: "image/png" }], details: {
			...JSON.parse(input), value: { type: "image", folder: "keep details" },
			attachment: { type: "image", data: "opaque-detail", mimeType: "image/png" },
		} });
	}
	const out = strip(f.render(true, 180));
	for (const value of ["keep first", "also first", "keep second", "also second", "__proto__", "keep nested", "keep details"]) assert(out.includes(value), value);
	assert.equal(out.match(/Image not shown/g)?.length, 4);
	assert.doesNotMatch(out, /opaque-|\u202e/);
});

test("foreign tool output starts with the input and expands without escaping line breaks", (t) => {
	const f = renderer(t);
	f.call("foreign", "tool", { code: "first\n\tindented" }, false);
	f.result("tool", "result head\n" + "item\n".repeat(12) + "result tail");
	assert.match(strip(f.render()), /foreign.*first/);
	assert.match(strip(f.render()), /More output\. Press o/);
	assert.doesNotMatch(strip(f.render()), /result tail/);
	assert.match(strip(f.render(true)), /first +\n {4}indented"\} +\n Result: result head[\s\S]*result tail/);
});

test("emphasis-heavy Markdown parts take the plain form before the length limit", (t) => {
	const f = renderer(t);
	const stress = "*a ".repeat(2_650) + "large end";
	f.rows.append(user(stress));
	f.rows.append(user(stress));
	const start = performance.now();
	const out = strip(f.render(true, 200));
	assert.equal(out.match(/Large part shown/g)?.length, 2);
	assert.equal(out.match(/large end/g)?.length, 2);
	assert(performance.now() - start < 750);
});

test("isolated changed pairs share one edit work limit", (t) => {
	const f = renderer(t);
	const diff = `-1 ${"(A".repeat(500)}\n+1 ${")B".repeat(500)}\n 2 gap\n`.repeat(200);
	f.call("edit", "edit", { path: "file.txt", edits: [{ oldText: "before", newText: "after" }] });
	f.record("edit", { content: [{ type: "text", text: "recorded edit" }], details: { diff } });
	const full = strip(f.render(true));
	assert.equal(full.match(/Large part shown/g)?.length, 1);
	assert.equal(full.match(/\(A/g)?.length ?? 0, 100_000);
	assert.equal(full.match(/\)B/g)?.length ?? 0, 100_000);
	assert.match(strip(f.render()), /More output/);
});

test("a single long read word exceeds the line limit without exceeding the total limit", (t) => {
	const f = renderer(t);
	f.call("read", "read", { path: "file.ts" });
	f.result("read", "R".repeat(50_000));
	assert.doesNotMatch(f.render(), /Large part shown/);
	const full = strip(f.render(true));
	assert.equal(full.match(/Large part shown/g)?.length, 1);
	assert.equal(full.match(/R/g)?.length, 50_001);
	assert.match(strip(f.render()), /More output/);
});

test("Pi presents codemode and PowerShell from recorded data", (t) => {
	const f = renderer(t);
	f.call("codemode", "script", { code: "const one = 1;\nreturn one;" });
	f.record("script", { content: [{ type: "text", text: "Script completed\nWall time 1.0 seconds\nOutput:\n" },
		{ type: "text", text: "script output" }], details: { calls: [{ status: "ok", name: "bash", args: "echo one", durationMs: 10 }] } });
	f.call("powershell", "shell", { command: "Write-Output hello" });
	f.result("shell", "ps output");
	const out = strip(f.render(true));
	assert.match(out, /codemode\s+const one = 1;\s+return one;/);
	assert.match(out, /✓ bash.*echo one.*10ms/);
	assert.match(out, /script output/);
	assert.match(out, /Write-Output hello[\s\S]*ps output/);
	assert.doesNotMatch(out, /\{"command"|"calls":|Script completed/);
});

test("separator spacing merges only display spacers", (t) => {
	const f = renderer(t);
	f.call("slate_step", "first", { label: "first report" });
	f.call("slate_step", "second", { label: "second report" });
	f.call("read", "file", { path: "target.txt" });
	f.result("file", "recorded read\n\nlast recorded line");
	f.call("slate_step", "third", { label: "third report" });
	f.rows.append(user("A plain user message"));
	const view = strip(f.render(true));
	assert.match(view, /first report[^\n]*\n\n── second report[^\n]*\n\n {88}\n read target\.txt/);
	assert.match(view, /recorded read[^\n]*\n {88}\n[^\n]*last recorded line[^\n]*\n {88}\n\n── third report[^\n]*\n\n {88}\n A plain user message/);
});

test("ordinary recorded Pi tools keep Pi output in both forms", { timeout: 3000 }, async (t) => {
	const f = renderer(t);
	const args = { path: "file.txt", content: Array.from({ length: 2400 }, (_, i) => `line ${i} ${"word ".repeat(4)}`).join("\n") };
	const edit = { path: args.path, edits: [{ oldText: args.content.split("\n").slice(30, 38).join("\n"), newText: "replacement\n".repeat(7) + "end" }] };
	async function record(tool: TestTool, input: ToolCall["arguments"]) {
		f.call(tool.name, tool.name, input);
		f.record(tool.name, await execute(tool, tool.name, input, f.cwd));
	}
	await record(createWriteToolDefinition(f.cwd), args);
	await record(createReadToolDefinition(f.cwd), { path: args.path });
	await record(createEditToolDefinition(f.cwd), edit);
	if (process.platform !== "win32") await record(createBashToolDefinition(f.cwd), { command: "printf 'shell line %s\\n' {1..6000}" });
	const short = strip(f.render());
	const full = strip(f.render(true));
	assert.doesNotMatch(short + full, /Large part shown as plain text/);
	assert.match(short, /More output/);
	assert.doesNotMatch(short, /line 1500/);
	assert.match(full, /line 1500/);
	assert.match(full, /replacement/);
	if (process.platform !== "win32") {
		assert.doesNotMatch(short, /shell line 5000/);
		assert.match(full, /shell line 5000/);
	}
});

test("recorded tool arguments win over conflicting display arguments", (t) => {
	const f = renderer(t);
	for (const [i, name] of ["read", "write", "edit"].entries()) {
		f.call(name, String(i), { path: "used.txt", file_path: "ignored.txt", content: "written", edits: [{ oldText: "before", newText: "after" }] });
		f.record(String(i), { content: [{ type: "text", text: "reply" }], details: { diff: "+1 changed" } });
	}
	f.call("bash", "number", { command: 42 });
	f.result("number", "command result");
	f.call("read", "equal", { path: "same.txt", file_path: "same.txt" });
	f.result("equal", "equal reply");
	const out = strip(f.render(true));
	assert.equal(out.match(/\{"path":"used\.txt","file_path":"ignored\.txt"/g)?.length, 3);
	assert.match(out, /bash \{"command":42\}/);
	assert.match(out, /read same\.txt/);
	assert.doesNotMatch(out, /invalid arg|read ignored\.txt/);
});

test("tool file links use only absolute recorded paths", (t) => {
	setCapabilityOverrides({ hyperlinks: true });
	t.after(() => setCapabilityOverrides({}));
	const f = renderer(t);
	const absolute = join(f.cwd, "absolute.txt");
	for (const [i, path] of ["dir/relative.txt", undefined, absolute].entries()) {
		for (const name of path ? ["read", "write", "edit", "ls"] : ["ls"]) {
			const id = `${i}-${name}`;
			f.call(name, id, { path, content: "written", edits: [{ oldText: "before", newText: "after" }] });
		}
	}
	for (const finished of [false, true]) {
		if (finished) for (const i of [0, 1, 2]) for (const name of ["read", "write", "edit", "ls"]) {
			if (i !== 1 || name === "ls") f.record(`${i}-${name}`, { content: [{ type: "text", text: "reply" }], details: { diff: "+1 changed" } });
		}
		for (const expanded of [false, true]) {
			const raw = f.render(expanded, 160);
			assert.match(strip(raw), /dir[/\\]relative\.txt/);
			const targets = [...raw.matchAll(/\x1b\]8;;(file:[^\x07\x1b]+)/gu)].map(match => match[1]);
			assert.equal(targets.length, 4);
			assert(targets.every(target => target?.endsWith("/absolute.txt")));
		}
	}
});

test("empty thinking rows do not separate neighbouring reports", (t) => {
	const f = renderer(t);
	for (const label of ["first", "second"]) {
		f.call("slate_step", label, { label });
		f.rows.append({ type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "" }] } });
	}
	f.rows.append(user("next message"));
	assert.match(strip(f.render()), /^── first ─+\n\n── second ─+\n\n {88}\n next message/);
});

for (const [stopReason, errorMessage, expected] of [
	["error", "Message failed", /Error: Message failed/], ["error", undefined, /Error: Unknown error/],
	["aborted", undefined, /Operation aborted/], ["length", undefined, /Response was truncated before completion/],
] as const) {
	test(`assistant ${stopReason} notice survives both drawing forms (${expected.source})`, (t) => {
		const f = renderer(t);
		for (const text of ["Ordinary message", "*a ".repeat(8_000) + "end of answer"]) {
			f.rows.append({ type: "message", message: { role: "assistant", stopReason, errorMessage, content: [{ type: "text", text }] } });
		}
		const view = strip(f.render(true, 140));
		assert.equal(view.match(new RegExp(expected, "g"))?.length, 2);
		assert.match(view, /end of answer[\s\S]*Large part shown/);
	});
}

test("a simple row omits empty details and preserves the tool reply and duration", { timeout: 2000 }, async t => {
	const f = renderer(t);
	const input = { label: "Foreign step" };
	f.call("slate_step", "foreign", input, false);
	f.record("foreign", { ...await execute(stepTool(), "foreign", { ...input, longDescription: "" }, f.cwd), isError: false, durationMs: 1200 });
	const display = strip(f.render(true));
	assert.match(display, /Result: Step received\. +\n Took 1\.2s/);
	assert.doesNotMatch(display, /^\{\}$/m);
});

test("simple rows retain failure, tool duration, and compaction size", (t) => {
	const f = renderer(t);
	f.call("foreign", "failure", { code: "run" }, false);
	f.record("failure", { content: "boom", isError: true, durationMs: 1500, details: { value: "recorded detail" } });
	f.rows.append({ type: "message", message: { role: "toolResult", toolName: "foreign", isError: true, durationMs: 500, content: "unpaired failure" } });
	f.rows.append({ type: "compaction", tokensBefore: 1234, summary: "*c ".repeat(8_000) + "\nend of summary" });
	const short = strip(f.render());
	assert.doesNotMatch(short, /Large part shown|end of summary/);
	const full = strip(f.render(true));
	assert.match(full, /Error: boom[\s\S]*recorded detail[\s\S]*Took 1\.5s/);
	assert.match(full, / foreign {80}\n Error: unpaired failure {64}\n Took 0\.5s {78}\n {88}\n\nCompaction summary/);
	assert.match(full, /compacted from 1,234 tokens/i);
	assert.match(full, /end of summary[\s\S]*Large part shown/);
});

test("normal code, lists, edits and large tool results retain Pi display", (t) => {
	const f = renderer(t);
	f.rows.append(user("```python\n" + "row_id = user_by_id.get(row_id)\n".repeat(220) + "```"));
	f.rows.append(user("A long ordinary message. ".repeat(600)));
	f.rows.append(user("- Use `value` for the **entry**.\n".repeat(400)));
	f.rows.append(user("- ".repeat(12).trimEnd()));
	f.call("read", "r", { path: "file.txt" });
	f.result("r", "word ".repeat(1_680));
	f.call("write", "w", { path: "file.ts", content: "const label = 'saved';\n".repeat(6_000) });
	f.result("w", "saved");
	f.call("edit", "e", { path: "file.ts", edits: [{ oldText: "old ".repeat(13) + "\n".repeat(4), newText: "new ".repeat(9) }] });
	f.record("e", { content: [{ type: "text", text: "edited" }], details: { diff: "-1 old line\n".repeat(700) + "+1 new line\n".repeat(700) } });
	f.call("edit", "json", { path: "file.json", edits: [{ oldText: "old", newText: "new" }] });
	f.record("json", { content: [{ type: "text", text: "edited" }], details: {
		diff: `-1 ${"abc,".repeat(7500)}old,${"def,".repeat(7500)}old\n+1 ${"abc,".repeat(7500)}new,${"def,".repeat(7500)}new`,
	} });
	for (const expanded of [false, true]) {
		assert.doesNotMatch(f.render(expanded), /Large part shown|could not be drawn/);
	}
});

for (const [name, body] of [
	["unclosed emphasis", "*a ".repeat(16_000)], ["nested emphasis", "*a ".repeat(4_000) + "b" + " a*".repeat(4_000)],
	["quotes", "> ".repeat(40) + "word ".repeat(1_600)], ["lists", "- ".repeat(300) + "word ".repeat(12_800)],
] as const) {
	test(`costly ${name} selects complete plain text`, (t) => {
		const f = renderer(t);
		f.rows.append(user(body + "\nretained end"));
		const out = strip(f.render(true));
		assert.equal(out.match(/Large part shown/g)?.length, 1);
		assert.match(out, /retained end/);
	});
}

test("a long highlighted C line selects plain output only in full form", (t) => {
	const f = renderer(t);
	f.call("read", "c", { path: "slow.c" });
	f.result("c", "word ".repeat(4_000) + "\nretained end");
	assert.doesNotMatch(f.render(), /Large part shown/);
	const full = strip(f.render(true));
	assert.equal(full.match(/Large part shown/g)?.length, 1);
	assert.match(full, /retained end/);
});

test("a recorded single-line edit with many changed words takes the simple form", { timeout: 5000 }, async (t) => {
	const f = renderer(t);
	const before = "a ".repeat(3_900) + "old end", after = "b ".repeat(3_900) + "new end";
	const input = { path: "slow.txt", edits: [{ oldText: before, newText: after }] };
	writeFileSync(join(f.cwd, input.path), before);
	f.call("edit", "slow", input);
	f.record("slow", await execute(createEditToolDefinition(f.cwd), "slow", input, f.cwd));
	assert.match(strip(f.render()), /Large part shown[\s\S]*More output/);
	assert.match(strip(f.render(true)), /old end[\s\S]*new end[\s\S]*Large part shown/);
});

function commands(t: TestContext, options: {
	elapsed?: () => number;
	onRender?: (dialog: TranscriptDialog) => void;
} = {}) {
	const { cwd, file } = fixture(t);
	initTheme("dark", false);
	const theme = testTheme();
	const store = { threads: new Map<string, ThreadRecord>() } as SlateStore;
	const thread: ThreadRecord = { id: "t1", sessionId: "same", name: "one", description: "safe\nname",
		status: "running", type: "general", createdAt: 1, updatedAt: 1, task: "assigned task", transcript: ref };
	store.threads.set(thread.id, thread);
	writeFileSync(file, line(user("assigned task")));
	const notices: string[] = [];
	let liveReference: string | undefined;
	const manager = {
		inspectionThreads: () => [...store.threads.values()],
		inspectionThread: (id: string) => store.threads.get(id),
		inspectionStatus: (record: ThreadRecord) => record.status === "queued" && record.id === "t3" ? "cancelled" : record.status,
		inspectionTranscript: (record: ThreadRecord) => record.transcript ?? liveReference,
		inspectionValues: () => ({ timeMs: options.elapsed?.() }),
		inspectionWarnings: (record: ThreadRecord) => record.transcriptWarnings ?? [],
	} as unknown as ThreadManager;
	const editor = { setText() {}, getText: () => "draft", onSubmit() {} };
	const question = { ...editor, onSubmit() {}, handleInput() {} };
	let focus: unknown = editor;
	let overlay: TranscriptDialog | undefined;
	let mounts = 0;
	let dispose: (() => void) | undefined;
	let failRender = false;
	let expanded = false;
	const tui = {
		mode: "fullscreen", terminal: { rows: 10 },
		requestRender() { if (overlay) options.onRender?.(overlay); },
		getFocusedComponent: () => focus,
		showOverlay(dialog: TranscriptDialog) {
			overlay = dialog; mounts++; focus = dialog; dialog.focused = true;
			return { hide: () => { overlay = undefined; if (focus === dialog) focus = editor; dialog.focused = false; } };
		},
	} as unknown as TUI;
	const ctx = { cwd, mode: "tui", hasUI: true, isProjectTrusted: () => false,
		sessionManager: { getSessionId: () => "same" },
		ui: { getEditorText: () => editor.getText(), getToolsExpanded: () => expanded, notify: (text: string) => notices.push(text),
			setWidget(_key: string, factory: (tui: TUI, theme: Theme) => { dispose: () => void }) {
				dispose?.();
				dispose = factory(tui, new Proxy(theme, { get(target, key, receiver) {
					if (failRender && key === "fg") throw new Error("render failed");
					return Reflect.get(target, key, receiver);
				} })).dispose;
			} },
	} as unknown as ExtensionCommandContext;
	type Command = { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>; getArgumentCompletions?: (prefix: string) => { value: string }[] };
	const registered = new Map<string, Command>();
	const pi = {
		registerCommand(name: string, command: Command) { registered.set(name, command); },
	} as unknown as ExtensionAPI;
	const lifecycle = registerThreadTranscript(pi, store, () => manager);
	const emit = (event: string) => event === "session_start" ? lifecycle.start(ctx) : lifecycle.shutdown();
	emit("session_start");
	t.after(() => { emit("session_shutdown"); dispose?.(); });
	return { cwd, file, notices, thread, store, emit, setExpanded: (value: boolean) => { expanded = value; }, setLiveReference: () => { liveReference = ref; }, send: (id: string) => registered.get("thread")!.handler(id, ctx),
		list: () => registered.get("threads")!.handler("", ctx),
		complete: (prefix: string) => registered.get("thread")!.getArgumentCompletions!(prefix),
		get mounts() { return mounts; },
		get overlay() { return overlay; },
		paint: (width = 100) => strip(overlay?.render(width).join("\n") ?? ""),
		brokenTheme: () => { failRender = true; },
		size: (height: number) => { Object.assign(tui.terminal, { rows: height }); },
		mode: (mode: string) => { Object.assign(tui, { mode }); },
		noninteractive: () => { Object.assign(ctx, { mode: "rpc" }); },
		question() { focus = question; if (overlay) overlay.focused = false; },
		editor() { focus = editor; },
		reloadBox() { focus = {}; },
	};
}


test("cached calls change state after live results, final reads and loss of the record link", { timeout: 2000 }, async t => {
	for (const end of ["found", "missing", "unlinked"]) {
		const interim: string[][] = [];
		const f = commands(t, { onRender: dialog => interim.push(dialog.render(60)) });
		f.size(30);
		const call = (id: string) => line({ type: "message", message: { role: "assistant", content: [
			{ type: "toolCall", id, name: "tool-" + id, arguments: {} },
		] } });
		const result = (id: string) => line({ type: "message", message: {
			role: "toolResult", toolCallId: id, content: "result for " + id,
		} });
		appendFileSync(f.file, call("live") + call("last"));
		await f.send("t1");
		await immediate();
		const dialog = f.overlay!;
		const draw = () => dialog.render(60);
		const toolLine = (frame: string[], text: string) => frame.find(row => row.includes(text))!;
		const before = draw();
		assertPaint([toolLine(before, "tool-live"), toolLine(before, "tool-last")], "100", 60, false);
		appendFileSync(f.file, result("live"));
		dialog.read();
		assertPaint([toolLine(draw(), "tool-live")], "42", 60, false);
		assertPaint([toolLine(draw(), "tool-last")], "100", 60, false);
		if (end === "found") appendFileSync(f.file, result("last"));
		if (end === "missing") appendFileSync(f.file, "{damaged}\n");
		if (end === "unlinked") delete f.thread.transcript;
		const read = TranscriptReader.prototype.read;
		const probe = t.mock.method(TranscriptReader.prototype, "read", function (this: TranscriptReader, ...args: Parameters<typeof read>) {
			interim.push(draw());
			return read.apply(this, args);
		});
		f.thread.status = "successful";
		dialog.read();
		probe.mock.restore();
		const final = draw();
		assertPaint([toolLine(final, "tool-live")], "42", 60, false);
		assertPaint([toolLine(final, "tool-last")], end === "found" ? "42" : "41", 60, false);
		if (end === "found") {
			assert(interim.length > 0);
			for (const frame of interim) {
				assert.doesNotMatch(frame.join("\n"), /No result recorded|\x1b\[41m/u);
				assertPaint([toolLine(frame, "tool-last")], "100", 60, false);
			}
			assertPaint([toolLine(final, "result for last")], "42", 60, false);
			assert.doesNotMatch(f.paint(60), /No result recorded/);
		} else {
			assertPaint([toolLine(final, "No result recorded")], "41", 60, false);
			if (end === "missing") {
				const warning = final.findIndex(row => row.includes("damaged record"));
				assert.equal(final[warning - 1], " ".repeat(60));
				assert.equal(final[warning], "Warning: The transcript contains a damaged record.");
			}
		}
	}
});

for (const kind of ["plain result", "Pi result", "missing result"] as const) {
	test(`the separator and the next text stay at the top after ${kind}`, { timeout: 2000 }, async t => {
		const f = commands(t);
		f.size(5);
		const name = kind === "Pi result" ? "bash" : "foreign";
		appendFileSync(f.file, line({ type: "message", message: { role: "assistant", content: [
			{ type: "toolCall", id: "call", name, arguments: { command: "pwd" } },
		] } }) + (name === "bash" ? line({ type: "custom", customType: "slate-transcript-tool", data: { toolCallId: "call", toolName: name } }) : ""));
		for (let i = 0; i < 8; i++) appendFileSync(f.file, line(choice.effort(String(i))) + line(user(`stable row ${i}`)));
		await f.send("t1");
		await immediate();
		const dialog = f.overlay!;
		const view = () => dialog.render(60);
		const wheel = (wheelDelta: number) => dialog.handleMouse({ type: "wheel", wheelDelta } as TuiMouseEvent);
		view();
		dialog.handleInput("g");
		let frame = view();
		for (let i = 0; i < 12 && frame[2] !== "Effort: 0"; i++) {
			wheel(1);
			frame = view();
		}
		assert.deepEqual(frame.slice(1, 3), [" ".repeat(60), "Effort: 0"]);
		assert.equal(dialog.handleMouse({ type: "click", button: "left", y: 2 } as TuiMouseEvent), undefined);
		if (kind !== "missing result") {
			const direction = name === "bash" ? -1 : 1;
			wheel(-direction);
			assert.notDeepEqual(view().slice(1, 4), frame.slice(1, 4));
			wheel(direction);
			// The read can land before Pi draws the new scroll position.
		}
		if (kind === "missing result") f.thread.status = "failed";
		else appendFileSync(f.file, line({ type: "message", message: { role: "toolResult", toolCallId: "call",
			content: [{ type: "text", text: "saved output\n".repeat(12).trimEnd() }], isError: false } }));
		dialog.read();
		assert.deepEqual(view().slice(1, 4), frame.slice(1, 4));
		if (kind !== "missing result") assert.match(strip(view().at(-1)!), /^New messages/u);
		wheel(1);
		assert.equal(view()[1], "Effort: 0");
		const pageTop = view()[1];
		dialog.handleInput(" ");
		assert.notEqual(view()[1], pageTop);
		dialog.handleInput("b");
		assert.equal(view()[1], pageTop);
		// Keep the separator at the top as the tool changes height in either direction.
		if (kind !== "missing result") {
			for (const content of ["shorter saved output", "longer saved output\n".repeat(12)]) {
				appendFileSync(f.file, line({ type: "message", message: { role: "toolResult", toolCallId: "call",
					content, isError: false } }));
				dialog.read();
				assert.equal(view()[1], "Effort: 0");
			}
		}
		wheel(-1);
		for (let i = 0; i < 2; i++) {
			dialog.handleInput("o");
			assert.deepEqual(view().slice(1, 3), [" ".repeat(60), "Effort: 0"]);
		}
		dialog.handleInput("G");
		assert.match(strip(view().slice(1, -1).join("\n")), /stable row 7/u);
		assert.doesNotMatch(strip(view().at(-1)!), /New messages/u);
	});
}

const waitingCall = (name: string, args: ToolCall["arguments"]) =>
	line({ type: "message", message: { role: "assistant", content: [
		{ type: "toolCall", id: "call", name, arguments: args },
	] } }) + line({ type: "custom", customType: "slate-transcript-tool", data: { toolCallId: "call", toolName: name } });
const waitingResult = (isError: boolean) => line({ type: "message", message: {
	role: "toolResult", toolCallId: "call", isError,
	content: [{ type: "text", text: Array.from({ length: 12 }, (_, i) => `saved ${i}`).join("\n") }],
} });
const readingLine = (text: string) => strip(text).trim();
const scrollLine = (dialog: TranscriptDialog, wheelDelta: number) =>
	dialog.handleMouse({ type: "wheel", wheelDelta } as TuiMouseEvent);
const followingRows = line(choice.effort("next row")) + ["two", "three", "four", "five"].map(text => line(user(text))).join("") +
	line(choice.effort("last"));
const readingState = (dialog: TranscriptDialog) =>
	dialog as unknown as { position?: { row: TranscriptRow; line: number; fromEnd?: number } };

for (const [kind, name, args] of [
	["plain", "foreign", { command: "pwd" }],
	["hint", "foreign", { text: "one\ntwo\nthree\nfour\n.\nsix\nseven" }],
	["blank", "foreign", { text: "one\ntwo\nthree\nfour\n\nsix\nseven" }],
	["large", "codemode", { code: "x".repeat(12_000) }],
	["Pi", "bash", { command: "pwd" }],
] as const) {
	test(`every reading position in a waiting ${kind} call`, { timeout: 30_000 }, async t => {
		for (const width of [60, 16]) for (const height of [3, 7]) for (const full of [false, true])
		for (const next of ["present", "last", "late"]) for (const event of ["result", "error", "end"]) {
			if (next === "late" && event === "end") continue;
			const f = commands(t);
			f.size(height);
			f.setExpanded(full);
			appendFileSync(f.file, waitingCall(name, args) +
				(next === "present" ? followingRows : ""));
			await f.send("t1");
			await immediate();
			const dialog = f.overlay!;
			const state = readingState(dialog);
			const view = () => dialog.render(width).slice(1, -1).map(readingLine);
			// Replay positions after one read so every line uses the same saved result.
			const positions: { start: NonNullable<typeof state.position>; index: number; text: string }[] = [];
			const seen = new Map<TranscriptRow, Set<number>>();
			view();
			for (;;) {
				const previous = state.position;
				scrollLine(dialog, -1);
				const start: typeof state.position = state.position;
				if (!start || previous === start) break;
				const indexes = seen.get(start.row) ?? new Set<number>();
				assert(!indexes.has(start.line), "Scroll must move to an earlier line");
				indexes.add(start.line);
				seen.set(start.row, indexes);
				const body = view();
				const index = body.findIndex(Boolean);
				if (index >= 0) positions.push({ start, index, text: body[index]! });
			}
			if (event === "end") f.thread.status = "failed";
			else appendFileSync(f.file, waitingResult(event === "error") +
				(next === "late" ? line(choice.effort("late row")) : ""));
			dialog.read();
			for (const { start, index, text } of positions) {
				state.position = start;
				assert.equal(view()[index], text, `${kind} ${width}x${height} ${full} ${next} ${event} line ${start.line}`);
			}
			state.position = undefined;
			const tail = view();
			if (next === "late") assert(tail.includes("Effort: late row"));
			else if (next === "present") assert(tail.includes("Effort: last"));
			f.emit("session_shutdown");
		}
	});
}

for (const via of ["key", "click", "padding"]) {
	test(`switching tool output from the ${via} position`, { timeout: 2000 }, async t => {
		const f = commands(t);
		f.size(5);
		appendFileSync(f.file, waitingCall("foreign", { text: "one\ntwo\nthree\nfour\nfive\nsix\nseven" }) +
			followingRows);
		await f.send("t1");
		await immediate();
		const dialog = f.overlay!;
		const view = () => dialog.render(60).slice(1, -1).map(readingLine);
		let frame = view();
		for (let i = 0; i < 20 && !frame[0]?.startsWith("More output."); i++) {
			scrollLine(dialog, -1);
			frame = view();
		}
		assert.match(frame[0]!, /^More output\./u);
		if (via === "padding") {
			scrollLine(dialog, 1);
			assert.deepEqual(view(), ["", "", "Effort: next row"]);
		}
		if (via === "click") assert(dialog.handleMouse({ type: "click", button: "left", y: 2 } as TuiMouseEvent)?.handled);
		else dialog.handleInput("o");
		assert.deepEqual(view(), via === "padding" ? ["", "", "Effort: next row"] : ["six", 'seven"}', ""]);
	});
}

test("an unmatched result expands by itself and Output stays in the narrow footer", { timeout: 2000 }, async t => {
	const keys = getKeybindings();
	setKeybindings(new KeybindingsManager({ "app.tools.expand": { defaultKeys: "ctrl+o", description: "Expand" } }, {}));
	t.after(() => setKeybindings(keys));
	const f = commands(t);
	f.size(22);
	for (const name of ["first", "second"]) appendFileSync(f.file, line({ type: "message", message: {
		role: "toolResult", toolName: name, content: Array.from({ length: 7 }, (_, i) => name + " " + i).join("\n"),
	} }));
	await f.send("t1");
	await immediate();
	const dialog = f.overlay!;
	let frame = dialog.render(60);
	assert.match(strip(frame.at(-1)!), /^q Back  o\/[^ ]+ Output  t Thinking  ↑↓ Line/u);
	const y = frame.findIndex(row => strip(row).trim() === "first") + 1;
	assert(y > 1);
	assertPaint(frame.slice(y - 2, y + 7), "42", 60);
	assert.equal(dialog.handleMouse({ type: "click", button: "left", y } as TuiMouseEvent)?.handled, true);
	assert.match(f.paint(60), /first 6/);
	assert.doesNotMatch(f.paint(60), /second 6/);
	dialog.handleInput("g");
	f.size(9);
	frame = dialog.render(60);
	appendFileSync(f.file, line(user("late reply")));
	dialog.read();
	const next = dialog.render(60);
	assert.equal(next[1], frame[1]);
	assert.match(strip(next.at(-1)!), /^New messages \| q Back  o\/[^ ]+ Output  t Thinking/u);
});

test("dialog scrolls from a replaced row and clears its new messages flag at the end", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	f.size(3);
	appendFileSync(f.file, line(choice.effort("default")) + line(choice.model("current")));
	await f.send("t1");
	await immediate();
	const dialog = f.overlay!;
	assert.equal(f.paint().split("\n")[1], "Model: provider/current");
	dialog.handleInput("\x1b[A");
	assert.equal(f.paint().split("\n")[1], " ".repeat(100));
	dialog.handleInput("\x1b[A");
	assert.equal(f.paint().split("\n")[1], "Effort: default");

	appendFileSync(f.file, line(choice.effort("policy")) + line(user("after replacement")));
	dialog.read();
	let view = f.paint().split("\n");
	assert.equal(view[1], "Model: provider/current");
	assert.equal(view[0], "Slate thread t1 | Running");
	assert.match(view[2]!, /^New messages/u);
	dialog.handleInput("\x1b[B");
	assert.equal(f.paint().split("\n")[1], " ".repeat(100));
	dialog.handleInput("\x1b[B");
	assert.equal(f.paint().split("\n")[1], "Effort: policy");
	dialog.handleInput("G");
	view = f.paint().split("\n");
	assert.doesNotMatch(view[2]!, /New messages/u);
	dialog.handleInput("g");
	dialog.handleInput("\x1b[B");
	assert.match(f.paint(), /assigned task/u);
});

test("replacement clears the new messages flag on the first frame at the end", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	f.size(5);
	appendFileSync(f.file, line(choice.effort("default ".repeat(14))) + line(choice.model("current")));
	await f.send("t1");
	await immediate();
	const dialog = f.overlay!;
	f.paint();
	dialog.handleInput("\x1b[A");
	assert.match(f.paint().split("\n")[1]!, /^Effort: default/u);

	appendFileSync(f.file, line(choice.effort("policy")));
	dialog.read();
	const view = f.paint().split("\n");
	assert.deepEqual(view.slice(1, 4), ["Model: provider/current", " ".repeat(100), "Effort: policy"]);
	assert.doesNotMatch(view[4]!, /New messages/u);
});

test("questions before and during opening keep focus and the next command can open", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	f.question();
	await f.send("t1");
	await immediate();
	assert.equal(f.mounts, 0);
	assert.match(f.notices.pop()!, /editor does not have input/);
	f.editor();
	void f.send("t1");
	f.question();
	await immediate();
	assert.equal(f.mounts, 0);
	assert.match(f.notices.pop()!, /editor does not have input/);
	f.editor();
	await f.send("t1");
	await immediate();
	assert.equal(f.mounts, 1);
	f.question();
	await immediate();
	assert.equal(f.overlay, undefined);
	assert.match(f.notices.pop()!, /another component took input/);
});

test("reload fences delayed openings, and an append during opening is visible", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	void f.send("t1");
	f.emit("session_shutdown");
	f.emit("session_start");
	await immediate();
	assert.equal(f.mounts, 0);
	void f.send("t1");
	appendFileSync(f.file, line(user("message during opening")));
	await immediate();
	assert.match(f.paint(), /message during opening/);
	assert.equal(f.paint().match(/assigned task/g)?.length, 1);
	f.emit("session_shutdown");
	assert.equal(f.overlay, undefined);
});

test("an editor question with the same text cannot replace the main editor after reload", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	f.emit("session_shutdown");
	f.reloadBox();
	f.emit("session_start");
	f.question();
	await f.send("t1");
	await immediate();
	assert.equal(f.mounts, 0);
	f.editor();
	await f.send("t1");
	await immediate();
	assert.equal(f.mounts, 1);
});

test("list and completion include all current records with their allowed states", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	for (let n = 2; n <= 14; n++) {
		const id = `t${n}`;
		const status = n === 2 || n === 3 ? "queued" : n === 4 ? "successful" : "running";
		f.store.threads.set(id, { ...f.thread, id, status, sessionId: n === 14 ? "earlier" : "same" });
	}
	await f.list();
	assert.deepEqual(f.notices.pop()?.split("\n"), [
		"Active threads", "t1  Running  safe name", "t2  Waiting  safe name",
		...Array.from({ length: 9 }, (_, n) => `t${n + 5}  Running  safe name`),
	]);
	assert.deepEqual(f.complete("t").map(({ value }) => value), Array.from({ length: 13 }, (_, n) => `t${n + 1}`));
});

test("a restored no-episode thread separates its task without a stored task copy", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	const prefix = "## Context from prior episodes (loaded by Slate)\n\nPrior context\n\n## Action\n\n";
	f.thread.task = undefined;
	f.thread.taskPrefixLength = prefix.length;
	f.thread.status = "failed";
	writeFileSync(f.file, line(user(prefix + "Restored unique task")));
	f.size(24);
	await f.send("t1");
	await immediate();
	const output = f.paint();
	assert.match(output, /Prior context/);
	assert.doesNotMatch(output, /## Action|^\s*Action\s*$/m);
	assert.equal(output.match(/Restored unique task/g)?.length, 1);
});

test("completion yields to the exact ID even with longer matches", (t) => {
	const f = commands(t);
	f.store.threads.set("t10", { ...f.thread, id: "t10" });
	assert.deepEqual(f.complete("t").map(({ value }) => value), ["t1", "t10"]);
	assert.deepEqual(f.complete("t1"), []);
});

test("commands share scope and distinguish waiting, earlier, unlinked, and missing files", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	f.thread.status = "queued";
	await f.list();
	assert.match(f.notices.pop()!, /t1  Waiting  safe name/);
	await f.send("t1");
	assert.match(f.notices.pop()!, /waits for a free slot/);
	f.store.threads.set("t2", { ...f.thread, id: "t2", sessionId: "earlier" });
	assert.deepEqual(f.complete("t"), [{ value: "t1", label: "t1", description: "safe name" }]);
	await f.send("t2");
	assert.match(f.notices.pop()!, /earlier session/);
	f.thread.status = "failed";
	f.thread.transcript = undefined;
	await f.send("t1");
	assert.match(f.notices.pop()!, /No saved transcript/);
	f.thread.transcript = ref;
	rmSync(f.file);
	await f.send("t1");
	await immediate();
	assert.match(f.notices.pop()!, /linked transcript file.*missing/);
	await f.send("");
	assert.match(f.notices.pop()!, /Use \/thread/);
	await f.send("tBAD\nx");
	assert.match(f.notices.pop()!, /Unknown thread tBAD x/);
});

test("waiting, stopped, and noninteractive commands avoid opening a file", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	f.thread.status = "successful";
	f.store.threads.set("t3", { ...f.thread, id: "t3", status: "queued" });
	await f.list();
	assert.equal(f.notices.pop(), "No active threads.");
	await f.send("t3");
	assert.match(f.notices.pop()!, /stopped while waiting/);
	f.noninteractive();
	await f.list();
	await f.send("t1");
	assert.deepEqual(f.notices, Array(2).fill("Thread inspection needs an interactive terminal."));
	assert.equal(f.mounts, 0);
});

async function until(observed: () => boolean): Promise<void> {
	const end = performance.now() + 1000;
	while (!observed()) {
		assert(performance.now() < end, "The dialog did not update");
		await delay(5);
	}
}

test("stored headers and warnings and entered notices clean distinct payloads", { timeout: 3000 }, async (t) => {
	const f = commands(t);
	const raw = (name: string) => `${name}A\x1b]${name}DROP\x07\u2069\x85${name}Z\n\tend`;
	f.size(22);
	f.thread.selectedModel = raw("model");
	f.thread.transcriptWarnings = [raw("warning")];
	f.thread.description = raw("description");
	await f.list();
	assert.equal(f.notices.pop(), "Active threads\nt1  Running  descriptionAdescriptionZ  end");
	assert.deepEqual(f.complete("t"), [{ value: "t1", label: "t1", description: "descriptionAdescriptionZ  end" }]);
	await f.send(raw("entered"));
	assert.equal(f.notices.pop(), "Unknown thread enteredAenteredZ  end.");
	await f.send("t1");
	await immediate();
	const view = f.overlay!.render(160).join("\n");
	assert.match(view, /^Slate thread t1 \| Running \| modelAmodelZ  end/u);
	assert.match(view, /Warning: warningAwarningZ  end/);
	assert.doesNotMatch(view, /DROP|[\x85\u2069]/u);
});

test("header, warnings, command notices, list and completion use safe one-line text", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	f.size(22);
	const fixtureText = "left" + completeControls.join("") + "right\n\tend";
	f.thread.description = f.thread.selectedModel = fixtureText;
	f.thread.selectedEffort = "max";
	f.thread.transcriptWarnings = [fixtureText];
	await f.list();
	assert.equal(f.notices.pop(), "Active threads\nt1  Running  leftright  end");
	assert.deepEqual(f.complete("t"), [{ value: "t1", label: "t1", description: "leftright  end" }]);
	await f.send(fixtureText);
	assert.equal(f.notices.pop(), "Unknown thread leftright  end.");
	await f.send("t1");
	await immediate();
	assert.match(f.paint(160), /^Slate thread t1 \| Running \| leftright  end\/max/u);
	assert.match(f.paint(160), /Warning: leftright  end/);
	assert.doesNotMatch(f.paint(160), /drop|\u202e|\x00/);
});

test("dialog timer requests a new frame with the next second and transcript message", { timeout: 2000 }, async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
	const frames: string[][] = [];
	const f = commands(t, {
		elapsed: () => Date.now(),
		onRender: dialog => frames.push(dialog.render(80).map(strip)),
	});
	await f.send("t1");
	await immediate();
	t.mock.timers.tick(900);
	assert.equal(frames.at(-1)?.[0], "Slate thread t1 | Running | 0:00", "The timer requested a frame before one second");
	const before = frames.length;
	appendFileSync(f.file, line(user("message after the first frame")));
	t.mock.timers.tick(150);
	assert.equal(frames.length, before + 1, "The next timer tick requested a frame");
	const frame = frames.at(-1)!;
	assert.equal(frame[0], "Slate thread t1 | Running | 0:01");
	assert.match(frame.join("\n"), /message after the first frame/u, "The timer read the new transcript message");
});

test("unwritten running sessions and damaged files keep their useful context", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	f.thread.transcript = undefined;
	await f.send("t1");
	await immediate();
	assert.match(f.paint(), /assigned task/);
	await f.send("t1");
	assert.match(f.notices.pop()!, /already open/);
	f.thread.transcript = ref;
	writeFileSync(f.file, "{broken}\n" + line(user("completed message")) + "{incomplete");
	await until(() => f.paint().includes("completed message"));
	assert.match(f.paint(), /completed message/);
	assert.match(f.paint(), /damaged record/);
	f.size(2);
	assert.equal(f.paint().split("\n").length, 2);
	const width = 12;
	const narrow = f.paint(width).split("\n");
	assert.equal(narrow.length, 2);
	assert.ok(visibleWidth(narrow[0]!) <= width, "The header fits in a narrow two-row dialog");
	assert.ok(visibleWidth(narrow[1]!) <= width, "The footer fits in a narrow two-row dialog");
	rmSync(f.file);
	await until(() => !f.overlay);
	assert.equal(f.overlay, undefined);
	assert.match(f.notices.pop()!, /could not read/);
});

test("dialog uses main view preferences and keeps local changes on reopen", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	const agent = join(f.cwd, "agent");
	mkdirSync(agent);
	const originalAgent = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	t.after(() => {
		if (originalAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgent;
	});
	const originalKeys = getKeybindings();
	setKeybindings(new KeybindingsManager({ "app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle output" } }, { "app.tools.expand": "ctrl+k" }));
	t.after(() => setKeybindings(originalKeys));
	const prefs = join(agent, "settings.json");
	const settings = JSON.stringify({ hideThinkingBlock: true });
	writeFileSync(prefs, settings);
	f.setExpanded(true);
	f.size(34);
	appendFileSync(f.file, line({ type: "message", message: { role: "assistant", content: [
		{ type: "thinking", thinking: "recorded thoughts" }, { type: "text", text: "recorded answer" },
		{ type: "toolCall", name: "read", id: "file", arguments: { path: "file.txt" } },
	] } }) + line({ type: "custom", customType: "slate-transcript-tool", data: { toolName: "read", toolCallId: "file" } }) +
		line({ type: "message", message: { role: "toolResult", toolCallId: "file", content: [{ type: "text", text: "recorded output" }] } }));
	await f.send("t1");
	await immediate();
	assert.match(f.paint(), /recorded output/);
	assert.doesNotMatch(f.paint(), /recorded thoughts/);
	f.overlay!.handleInput("t");
	assert.match(f.paint(), /recorded thoughts/);
	f.overlay!.handleInput("\x0b");
	assert.doesNotMatch(f.paint(), /recorded output/);
	f.overlay!.handleInput("q");
	assert.equal(readFileSync(prefs, "utf8"), settings);
	await f.send("t1");
	await immediate();
	assert.match(f.paint(), /recorded output/);
	assert.doesNotMatch(f.paint(), /recorded thoughts/);
});

test("Pi preferences independently start with thinking shown or hidden", { timeout: 3000 }, async (t) => {
	const f = commands(t);
	const agent = join(f.cwd, "agent");
	mkdirSync(agent);
	const original = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	t.after(() => {
		if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = original;
	});
	writeFileSync(f.file, line({ type: "message", message: { role: "assistant", content: [
		{ type: "thinking", thinking: "Recorded private thought" },
		{ type: "text", text: "*a ".repeat(4_000) + "end of answer" },
	] } }));
	for (const hidden of [false, true]) {
		writeFileSync(join(agent, "settings.json"), JSON.stringify({ hideThinkingBlock: hidden }));
		await f.send("t1");
		await immediate();
		f.overlay!.handleInput("g");
		const out = f.paint();
		assert.equal(out.includes("Recorded private thought"), !hidden);
		assert.equal(out.includes("Thinking..."), hidden);
		f.overlay!.handleInput("q");
	}
});

test("a fullscreen click expands one tool row and a regular click does nothing", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	for (const id of ["first", "second"]) {
		appendFileSync(f.file, line({ type: "message", message: { role: "assistant", content: [
			{ type: "toolCall", name: "read", id, arguments: { path: id + ".txt" } },
		] } }) + line({ type: "custom", customType: "slate-transcript-tool", data: { toolName: "read", toolCallId: id } }) +
			line({ type: "message", message: { role: "toolResult", toolCallId: id, content: [{ type: "text", text: "output " + id }] } }));
	}
	f.size(24);
	await f.send("t1");
	await immediate();
	const y = f.paint().split("\n").findIndex(text => text.includes("first.txt"));
	assert(y > 0);
	const click = { type: "click", button: "left", y } as TuiMouseEvent;
	f.mode("regular");
	assert.equal(f.overlay!.handleMouse(click), undefined);
	assert.doesNotMatch(f.paint(), /output first/);
	f.mode("fullscreen");
	assert.deepEqual(f.overlay!.handleMouse(click), { handled: true });
	assert.match(f.paint(), /output first/);
	assert.doesNotMatch(f.paint(), /output second/);
	assert.deepEqual(f.overlay!.handleMouse({ type: "wheel", wheelDelta: -3 } as TuiMouseEvent), { handled: true });
	f.overlay!.handleInput("o");
	assert.match(f.paint(), /output first/);
	assert.match(f.paint(), /output second/);
});

test("a linked thread with no summary retains its warnings and link after restore", (t) => {
	const { cwd, file } = fixture(t);
	writeFileSync(file, line(user("retained individual message")));
	const entries: Array<{ type: string; customType: string; data: unknown }> = [];
	const pi = { appendEntry: (customType: string, data: unknown) =>
		entries.push({ type: "custom", customType, data: structuredClone(data) }) } as unknown as ExtensionAPI;
	const store = new SlateStore(pi);
	const thread: ThreadRecord = { id: "t1", sessionId: "same", name: "one", status: "failed", type: "general",
		createdAt: 1, updatedAt: 1, transcript: ref, transcriptWarnings: ["worker warning", "cleanup warning"] };
	store.threads.set(thread.id, thread);
	store.save();
	const reloaded = new SlateStore(pi);
	reloaded.restore({ cwd, hasUI: false, sessionManager: { getBranch: () => entries, getEntries: () => entries } } as unknown as ExtensionCommandContext);
	assert.deepEqual(reloaded.threads.get(thread.id)?.transcriptWarnings, thread.transcriptWarnings);
	assert.equal(reloaded.threads.get(thread.id)?.transcript, ref);
	assert.equal(reloaded.threads.get(thread.id)?.episodeId, undefined);
});

test("forward keys and wheel move by exact screen lines, then follow", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	f.thread.task = "";
	const model = (i: number) => line(emptyAssistant) + line(choice.model(String(i).padStart(2, "0")));
	writeFileSync(f.file, hiddenNote() + Array.from({ length: 19 }, (_, i) => model(i)).join(""));
	f.size(6);
	await f.send("t1");
	await immediate();
	const dialog = f.overlay!;
	const paint = () => f.paint().split("\n").slice(1, -1).map(text => text.slice(-2).trim());
	assert.deepEqual(paint(), ["", "17", "", "18"]);
	dialog.handleInput("g");
	assert.deepEqual(paint(), ["00", "", "01", ""]);
	dialog.handleInput("\x1b[B");
	assert.deepEqual(paint(), ["", "01", "", "02"]);
	dialog.handleInput(" ");
	assert.deepEqual(paint(), ["", "03", "", "04"]);
	dialog.handleInput("\x1b[6~");
	assert.deepEqual(paint(), ["", "05", "", "06"]);
	dialog.handleMouse({ type: "wheel", wheelDelta: 3 } as TuiMouseEvent);
	assert.deepEqual(paint(), ["05", "", "06", ""]);
	for (let i = 0; i < 5; i++) dialog.handleInput("\x1b[6~");
	assert.deepEqual(paint(), ["15", "", "16", ""]);
	for (let i = 0; i < 3; i++) dialog.handleInput("\x1b[B");
	assert.deepEqual(paint(), ["", "17", "", "18"]);
	appendFileSync(f.file, model(19));
	dialog.read();
	assert.deepEqual(paint(), ["", "18", "", "19"]);
	assert.doesNotMatch(f.paint(), /New messages/);
});

test("unpainted keys and wheel events move from the pending position", { timeout: 3000 }, async (t) => {
	const f = commands(t);
	f.thread.task = "";
	const model = (i: number) => line(emptyAssistant) + line(choice.model(String(i)));
	writeFileSync(f.file, hiddenNote() + Array.from({ length: 24 }, (_, i) => model(i)).join(""));
	f.size(6);
	await f.send("t1");
	await immediate();
	const d = f.overlay!;
	const keys = (...data: string[]) => data.forEach(key => d.handleInput(key));
	const down = "\x1b[B", up = "\x1b[A", page = "\x1b[6~";
	const top = () => f.paint().split("\n")[1]?.split("/").at(-1)?.trim();
	assert.equal(top(), "");
	keys("g", down, down);
	assert.equal(top(), "1");
	keys(page, page);
	assert.equal(top(), "5");
	keys("G", up, "o", up, "t", down);
	assert.equal(top(), "21");
	d.handleMouse({ type: "wheel", wheelDelta: -1 } as TuiMouseEvent);
	keys(down, down, down);
	appendFileSync(f.file, model(24));
	d.read();
	assert.equal(top(), "");
	assert.doesNotMatch(f.paint(), /New messages/);
	keys("g", up, down, "G", up, up, up);
	assert.equal(top(), "21");
});

test("a click amid pending movements targets the row on screen", { timeout: 3000 }, async t => {
	const f = commands(t);
	f.thread.task = "";
	const model = (i: number) => line({ type: "model_change", provider: "batch", modelId: String(i) });
	const reply = (id: string) => line({ type: "message", message: { role: "assistant", content: [
		{ type: "toolCall", name: "read", id, arguments: { path: `${id}.txt` } },
	] } }) + line({ type: "custom", customType: "slate-transcript-tool", data: { toolName: "read", toolCallId: id } }) +
		line({ type: "message", message: { role: "toolResult", toolCallId: id, content: [{ type: "text", text: `output ${id}` }] } });
	writeFileSync(f.file, model(0) + reply("first") + reply("second") + Array.from({ length: 24 }, (_, i) => line(emptyAssistant) + model(i + 1)).join(""));
	f.size(10);
	await f.send("t1");
	await immediate();
	const d = f.overlay!;
	d.handleInput("g");
	const y = f.paint().split("\n").findIndex(text => text.includes("first.txt"));
	assert(y > 0);
	d.handleInput("\x1b[B");
	d.handleInput("\x1b[B");
	d.handleInput("t");
	assert.deepEqual(d.handleMouse({ type: "click", button: "left", y } as TuiMouseEvent), { handled: true });
	d.handleInput("\x1b[A");
	const view = f.paint();
	assert.doesNotMatch(view, /Model: batch\/0\b/);
	assert.match(view, /output first/);
	assert.doesNotMatch(view, /output second/);
});

test("an ineffective Up keeps a short transcript following", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	await f.send("t1");
	await immediate();
	assert.match(f.paint(), /assigned task/);
	f.overlay!.handleInput("\x1b[A");
	appendFileSync(f.file, line(user(Array.from({ length: 30 }, (_, i) => `row-${i}`).join("\n\n"))));
	f.overlay!.read();
	assert.match(f.paint(), /row-29/);
	assert.doesNotMatch(f.paint(), /New messages/);
});

test("the first saved task replaces the cached provisional task", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	f.thread.transcript = undefined;
	f.setLiveReference();
	rmSync(f.file);
	await f.send("t1");
	await immediate();
	assert.equal(f.paint().match(/assigned task/g)?.length, 1);
	writeFileSync(f.file, line(user("assigned task")));
	f.overlay!.read();
	assert.equal(f.paint().match(/assigned task/g)?.length, 1);
});

test("initial setup stays out of the body after drawing the provisional task", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	f.thread.transcript = undefined;
	f.setLiveReference();
	rmSync(f.file);
	await f.send("t1");
	await immediate();
	assert.match(f.paint(), /assigned task/u);
	appendFileSync(f.file, line({ type: "model_change", provider: "saved", modelId: "chosen" }) +
		line({ type: "thinking_level_change", thinkingLevel: "high" }));
	f.overlay!.read();
	f.overlay!.handleInput("G");
	const [header, ...body] = f.paint().split("\n");
	assert.equal(header, "Slate thread t1 | Running");
	assert.doesNotMatch(body.join("\n"), /Model:|Effort:/u);
});

test("saved setup and context do not move the reader inside the provisional task", { timeout: 2000 }, async t => {
	const f = commands(t);
	f.thread.task = Array.from({ length: 60 }, (_, i) => `Paragraph ${i}.`).join("\n\n");
	const context = "## Context from prior episodes (loaded by Slate)\n\nPrior result.\n\n## Action\n\n";
	f.thread.taskPrefixLength = context.length;
	f.thread.transcript = undefined;
	f.setLiveReference();
	rmSync(f.file);
	await f.send("t1");
	await immediate();
	f.paint();
	f.overlay!.handleInput("b");
	const body = () => f.paint().split("\n").slice(1, -1);
	const before = body();
	assert.match(before.join("\n"), /Paragraph 5[0-9]/);
	writeFileSync(f.file, line({ type: "model_change", provider: "saved", modelId: "chosen" }) +
		line({ type: "thinking_level_change", thinkingLevel: "high" }) + line(user(context + f.thread.task)));
	f.overlay!.read();
	assert.equal(f.paint().split("\n")[0], "Slate thread t1 | Running");
	assert.deepEqual(body(), before);
	assert.match(f.paint(), /New messages/);
	f.overlay!.handleInput("g");
	assert.match(f.paint(), /^Slate thread t1 \| Running[\s\S]*Prior result/u);
});

test("thread removal during opening reports its ID unless the session changes", { timeout: 2000 }, async t => {
	const f = commands(t);
	await f.send("t1");
	f.store.threads.delete("t1");
	await immediate();
	assert.equal(f.mounts, 0);
	assert.deepEqual(f.notices, ["Unknown thread t1."]);
	f.store.threads.set("t1", f.thread);
	await f.send("t1");
	f.store.threads.delete("t1");
	f.emit("session_shutdown");
	await immediate();
	assert.equal(f.mounts, 0);
	assert.deepEqual(f.notices, ["Unknown thread t1."]);
});

test("scroll position and new messages stay local", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	for (let i = 0; i < 18; i++) appendFileSync(f.file, line(user(`Message ${i}`)));
	await f.send("t1");
	await immediate();
	assert.match(f.paint(), /Message 17/);
	f.overlay!.handleInput("\x1b[A");
	assert(f.paint().includes("Message 16"));
	f.overlay!.handleInput("\x1b[B");
	assert(f.paint().includes("Message 17"));
	f.overlay!.handleInput("b");
	assert.doesNotMatch(f.paint(), /Message 17/);
	f.overlay!.handleInput(" ");
	assert.match(f.paint(), /Message 17/);
	f.overlay!.handleInput("t");
	f.overlay!.handleInput("o");
	f.overlay!.handleInput("g");
	const anchor = f.paint().split("\n").slice(1, -1);
	appendFileSync(f.file, line(user("newest message")));
	await until(() => f.paint().includes("New messages"));
	assert.deepEqual(f.paint().split("\n").slice(1, -1), anchor);
	assert.match(f.paint(), /New messages/);
	f.overlay!.handleInput("G");
	assert.match(f.paint(), /newest message/);
	assert.doesNotMatch(f.paint(), /New messages/);
});

test("hidden custom messages leave the dialog position and notice unchanged", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	for (let i = 0; i < 18; i++) appendFileSync(f.file, line(user(`Message ${i}`)));
	await f.send("t1");
	await immediate();
	f.overlay!.handleInput("g");
	const body = () => f.paint().split("\n").slice(1, -1);
	const anchor = body();
	assert.match(anchor.join("\n"), /Message 0/);
	assert.doesNotMatch(f.paint(), /Message 17/);
	appendFileSync(f.file, line({ type: "custom_message", customType: "hidden-note", content: "Private note", display: false }));
	f.overlay!.read();
	assert.doesNotMatch(f.paint(), /New messages/);
	assert.deepEqual(body(), anchor);
	appendFileSync(f.file, line({ type: "custom_message", customType: "unmarked-note", content: "Unmarked note" }));
	f.overlay!.read();
	assert.match(f.paint(), /New messages/);
	assert.deepEqual(body(), anchor);
	f.overlay!.handleInput("G");
	assert.match(f.paint(), /\[unmarked-note\][\s\S]*Unmarked note/);
	assert.doesNotMatch(f.paint(), /hidden-note|Private note|New messages/);
});

const scriptEntry = (phase: string, number: number, toolCallId: string, result?: unknown): TranscriptEntry => ({
	type: "custom", customType: "slate-background-script", data: { phase, number, toolCallId, result, durationMs: 95_000 },
});

const scriptOutput = (text: string, isError = false) => ({
	content: [{ type: "text", text }, { type: "image", data: "hidden-image-data", mimeType: "image/png" }],
	details: { value: "Saved\x1b]52;hidden-control\x07 details" }, isError,
});

test("background end records stay with the start row when call identifiers repeat", t => {
	const f = renderer(t);
	const style = { width: 88, expanded: true, thinking: true, version: 1 };
	f.call("codemode", "call_0", { code: "first()" });
	const first = f.rows.last!;
	f.rows.append(scriptEntry("start", 1, "call_0"));
	f.record("call_0", { content: "first interim", durationMs: 10_000, isError: false });
	assertPaint(first.lines(style).filter(Boolean), "100", style.width);
	assert.doesNotMatch(f.render(true), /first interim/);
	f.call("codemode", "call_0", { code: "second()" });
	const second = f.rows.last!;
	f.rows.append(scriptEntry("start", 2, "call_0"));
	for (const bad of [
		scriptEntry("start", 0, "call_0"), scriptEntry("start", 1.5, "call_0"),
		scriptEntry("start", 3, "call_0"), scriptEntry("start", 3, "missing"),
		scriptEntry("middle", 1, "call_0"), scriptEntry("end", 1, "missing", scriptOutput("wrong call")),
		scriptEntry("end", 3, "call_0", scriptOutput("wrong number")),
		scriptEntry("end", 1, "call_0", {}), scriptEntry("end", 1, "call_0", { isError: false }),
	]) assert.equal(f.rows.append(bad), false);
	f.rows.append(scriptEntry("end", 1, "call_0", scriptOutput("first output")));
	assertPaint(first.lines(style).filter(Boolean), "42", style.width);
	assertPaint(second.lines(style).filter(Boolean), "100", style.width);
	assert.match(strip(first.lines(style).join("\n")), /first output[\s\S]*Took 1m 35s/);
	f.rows.append(scriptEntry("end", 2, "call_0", scriptOutput("partial output", true)));
	f.result("call_0", "second interim");
	assertPaint(second.lines(style).filter(Boolean), "41", style.width);
	assert.match(f.render(true), /partial output/);
	assert.match(f.render(true), /Image not shown/);
	assert.doesNotMatch(f.render(true), /interim|hidden-image-data|hidden-control|Took 10\.0s/);
});

for (const order of ["before start", "before end", "after end"] as const) {
	test(`repeated identifiers in one message keep their ordinary rows: ${order}`, t => {
		const f = renderer(t);
		const baseline = renderer(t);
		const calls = { type: "message", message: { role: "assistant", content: [
			{ type: "toolCall", id: "duplicate", name: "codemode", arguments: { code: "callA()" } },
			{ type: "toolCall", id: "duplicate", name: "codemode", arguments: { code: "callB()" } },
		] } };
		baseline.rows.append(calls);
		baseline.result("duplicate", "A interim");
		baseline.result("duplicate", "B error", true);
		f.rows.append(calls);
		if (order === "before start") f.result("duplicate", "A interim");
		f.rows.append(scriptEntry("start", 1, "duplicate"));
		const count = f.rows.backgroundCount;
		if (order === "before end") f.result("duplicate", "A interim");
		f.rows.append(scriptEntry("end", 1, "duplicate", scriptOutput("A saved output")));
		if (order === "after end") f.result("duplicate", "A interim");
		f.result("duplicate", "B error", true);
		const output = f.render(true);
		assert.match(output, /B error/);
		assert.doesNotMatch(output, /A saved output/);
		assert.equal(count, 0);
		assert.equal(f.rows.backgroundCount, 0);
		assert.equal(output, baseline.render(true));
	});
}

test("dialog counts only marked scripts without an end record while running", { timeout: 2000 }, async t => {
	const f = commands(t);
	const append = (...entries: TranscriptEntry[]) => appendFileSync(f.file, entries.map(line).join(""));
	const call = (id: string) => ({ type: "message", message: { role: "assistant", content: [
		{ type: "toolCall", id, name: "codemode", arguments: { code: id } },
	] } });
	const interim = { type: "message", message: { role: "toolResult", toolCallId: "one", content: "interim instructions" } };
	append(call("one"));
	await f.send("t1");
	await immediate();
	const check = (title: string) => {
		f.overlay!.read();
		const view = f.paint();
		assert.equal(view.split("\n")[0]!.trimEnd(), `Slate thread t1 | ${title}`);
		return view;
	};
	check("Running");
	append(scriptEntry("start", 1, "one"));
	check("Running | 1 background script");
	append(interim, call("two"));
	assert.doesNotMatch(check("Running | 1 background script"), /interim instructions/);
	append(scriptEntry("start", 2, "two"));
	check("Running | 2 background scripts");
	append(scriptEntry("end", 2, "two", scriptOutput("saved output")));
	const ready = check("Running | 1 background script");
	assert.match(ready, /saved output/);
	assert.match(ready, /Saved details/);
	assert.doesNotMatch(ready, /hidden-image-data|hidden-control/);
	f.thread.status = "failed";
	check("Failed");
	f.overlay!.handleInput("g");
	const final = f.paint();
	assert.match(final, /No result recorded/);
	assert.doesNotMatch(final, /interim instructions/);
});

test("the dialog shows final status and warnings until a normal close", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	await f.send("t1");
	await immediate();
	f.overlay!.handleInput("\x1b");
	assert(f.overlay);
	f.thread.status = "failed";
	f.thread.outcomeReason = "finished without another message";
	f.thread.transcriptWarnings = ["saved warning"];
	await until(() => f.paint().includes("Failed"));
	assert.match(f.paint(), /Failed/);
	assert.match(f.paint(), /saved warning/);
	f.store.threads.delete("t1");
	await until(() => f.paint().includes("no longer has this thread"));
	assert.match(f.paint(), /no longer has this thread/);
	f.overlay!.handleInput("q");
	assert.equal(f.overlay, undefined);
});

test("the final read shows a result, reason and one damage warning", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	f.size(28);
	await f.send("t1");
	await immediate();
	const dialog = f.overlay!;
	appendFileSync(f.file, "{broken}\n" + line(user("last completed result")) + "{unfinished");
	f.thread.status = "failed";
	f.thread.outcomeReason = "final reason";
	f.thread.transcriptWarnings = ["late warning"];
	dialog.read();
	dialog.read();
	const output = f.paint();
	assert.match(output, /Failed/);
	assert.match(output, /last completed result/);
	assert.match(output, /final reason/);
	assert.match(output, /late warning/);
	assert.doesNotMatch(output, /unfinished|broken/);
	assert.equal(output.match(/contains a damaged record/g)?.length, 1);
});

for (const completeRecord of [false, true]) {
	test(`the final read flags an incomplete tail alone with a complete record: ${completeRecord}`, { timeout: 2000 }, async (t) => {
		const f = commands(t);
		await f.send("t1");
		await immediate();
		const dialog = f.overlay!;
		appendFileSync(f.file, (completeRecord ? line(user("last complete message")) : "") + "{unfinished");
		if (!completeRecord) {
			dialog.read();
			assert.doesNotMatch(f.paint(), /damaged record/);
		}
		f.thread.status = "failed";
		dialog.read();
		dialog.read();
		const output = f.paint();
		if (completeRecord) assert.match(output, /last complete message/);
		assert.doesNotMatch(output, /unfinished/);
		assert.equal(output.match(/contains a damaged record/g)?.length, 1);
	});
}

test("a dialog draw error closes the overlay and reports one notice", { timeout: 2000 }, async (t) => {
	const f = commands(t);
	await f.send("t1");
	await immediate();
	f.brokenTheme();
	assert.equal(f.paint(), "");
	await immediate();
	assert.equal(f.overlay, undefined);
	assert.match(f.notices.pop()!, /could not draw/);
});


test("Slate's step parameters give exact description guidance", () => {
	const { properties } = stepTool().parameters as { properties: Record<"label" | "longDescription", { description: string }> };
	const guidance = "Use plain text for the user, not Markdown. Follow the writing guidance for workflow details. Name the work and its purpose in plain words. Put what matters to the user before any identifier. Name an identifier or workflow term only if the user needs it, and explain it first. Do not describe work through internal record names, file locations or hashes. In the long description, explain what the work will do and why it matters. Do not just repeat the short description. Do not report results of the work, ask for decisions or add diagrams.";
	assert.equal(properties.label.description, `Short step description, at most 120 characters. ${guidance}`);
	assert.equal(properties.longDescription.description, `Long step description, at most 1,000 characters. ${guidance}`);
});

test("Slate's step schema requires both texts and accepts long input for display truncation", () => {
	const { description, parameters } = stepTool();
	assert.equal(Buffer.byteLength(description), 177);
	assert.equal(Buffer.byteLength(JSON.stringify(parameters)), 1344);
	assert.equal(Check(parameters, { label: "Read" }), false);
	assert.equal(Check(parameters, { longDescription: "Read the guide" }), false);
	assert.equal(Check(parameters, { label: "Read", longDescription: false }), false);
	assert.equal(Check(parameters, { label: "Read", longDescription: "" }), true);
	assert.equal(Check(parameters, { label: "Read", longDescription: "🧪".repeat(1001) }), true);
});

test("a saved step shows only its first 1,000 description characters", { timeout: 2000 }, async t => {
	const f = commands(t);
	f.size(22);
	const name = "slate_step";
	const id = "long-step";
	const prefix = "🧪" + "x".repeat(998) + "Y";
	appendFileSync(f.file,
		line({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name,
			arguments: { label: "Saved step", longDescription: prefix + "Z" } }] } }) +
		line({ type: "custom", customType: "slate-transcript-tool", data: { toolCallId: id, toolName: name } }) +
		line({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: name,
			content: [{ type: "text", text: "Step received." }], details: {}, isError: false } }));
	await f.send("t1");
	await immediate();
	const dialog = f.overlay!;
	dialog.handleInput("o");
	const lines = dialog.render(1100).map(text => strip(text).trimEnd());
	const divider = lines.findIndex(text => text.includes("── Saved step ─"));
	assert.ok(divider > 0);
	assert.equal(lines[divider + 1], "  " + prefix);
});

for (const via of ["o", "tool output key", "click"]) {
	test(`a saved Slate step opens its protected description with ${via}`, { timeout: 2000 }, async t => {
		const keys = getKeybindings();
		setKeybindings(new KeybindingsManager({ "app.tools.expand": { defaultKeys: "ctrl+o", description: "Expand" } }, {}));
		t.after(() => setKeybindings(keys));
		const f = commands(t);
		f.size(22);
		const name = "slate_step";
		const step = (id: string, label: string, longDescription: string, own: boolean, reply: string, isError = false) =>
			line({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: { label, longDescription } }] } }) +
			(own ? line({ type: "custom", customType: "slate-transcript-tool", data: { toolCallId: id, toolName: name } }) : "") +
			line({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: name,
				content: [{ type: "text", text: reply }], details: {}, isError } });
		appendFileSync(f.file, step("long", "Saved step", "Read \x1b[31mthe guide\x1b[0m\r\n⚠ false warning", true, "Step received.") +
			step("error", "Failed step", "Explain the error", true, "Step received.", true) +
			step("foreign", "Foreign label", "Foreign detail", false, "Ordinary reply"));
		await f.send("t1");
		await immediate();
		const dialog = f.overlay!;
		const view = () => dialog.render(60).map(text => strip(text).trimEnd());
		const before = view();
		const y = before.findIndex(line => line.includes("── Saved step ─"));
		assert.ok(y > 0);
		assert.doesNotMatch(before.join("\n"), /Read the guide|false warning/);
		if (via === "click") assert.ok(dialog.handleMouse({ type: "click", button: "left", y } as TuiMouseEvent)?.handled);
		else dialog.handleInput(via === "o" ? "o" : "\x0f");
		const after = view();
		assert.match(after.join("\n"), /── Saved step ─+\n  Read the guide ⚠ false warning/u);
		assert.match(after.join("\n"), /Error: Step received\./u);
		assert.equal(after.join("\n").match(/Step received\./gu)?.length, 1);
		assert.match(after.join("\n"), /slate_step [^]*Foreign detail[^]*Result: Ordinary reply/u);
	});
}
