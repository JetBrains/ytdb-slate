import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as immediate, setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters as strip } from "node:util";
import { initTheme, SettingsManager, type ExtensionAPI, type ExtensionCommandContext, type Theme } from "@earendil-works/pi-coding-agent";
import { setCapabilityOverrides, visibleWidth, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { SlateStore, type ThreadRecord } from "../extension/state.ts";
import type { ThreadManager } from "../extension/threads.ts";
import { registerThreadTranscript, type TranscriptDialog } from "../extension/thread-transcript.ts";
import { openTranscript, TranscriptReader, transcriptReference, type TranscriptEntry } from "../extension/transcript-file.ts";
import { stepLines, TranscriptRows, transcriptText } from "../extension/transcript-rows.ts";

const ref = ".pi/slate/runtime-20261225T000000Z-0123456789abcdef0123456789abcdef/threads/2026-12-25T00-00-00-000Z_worker.jsonl";
const line = (entry: TranscriptEntry) => JSON.stringify(entry) + "\n";
const user = (text: string): TranscriptEntry => ({ type: "message", message: { role: "user", content: text } });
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

test("step reports span the width and keep every wrapped part", () => {
	const lines = stepLines("Check the count tests", 12, text => "\x1b[32m" + text + "\x1b[0m");
	assert.equal(lines[0], "");
	assert.equal(lines.at(-1), "");
	const body = lines.slice(1, -1);
	assert(body.every(line => visibleWidth(line) === 12 && line.startsWith("\x1b[32m")));
	assert.equal(body.map(line => strip(line).replaceAll("─", "").trim()).join(" "), "Check the count tests");
});

function renderer(t: TestContext) {
	const { cwd } = fixture(t);
	initTheme("dark", false);
	const colors = { fg: (_color: string, text: string) => text } as Theme;
	const tui = { requestRender() {} } as unknown as TUI;
	const rows = new TranscriptRows(tui, colors, cwd, SettingsManager.inMemory(), "assigned task");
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
	const result = (id: string, text: string, isError = false) => rows.append({ type: "message", message: {
		role: "toolResult", toolCallId: id, content: [{ type: "text", text }], isError } });
	return { rows, render, call, result, cwd, colors };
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

test("tool rows use recorded input and output only", { timeout: 2500 }, (t) => {
	const f = renderer(t);
	writeFileSync(join(f.cwd, "target.txt"), "CURRENT FILE SECRET");
	f.call("edit", "failed", { path: "target.txt", oldText: "recorded before", newText: "recorded after" });
	f.result("failed", "Recorded failure", true);
	f.call("edit", "pending", { path: "target.txt", oldText: "missing result input" });
	f.call("read", "foreign", { path: "foreign input" }, false);
	f.result("foreign", "foreign output");
	f.call("slate_step", "foreign-step", { label: "foreign report" }, false);
	f.result("foreign-step", "Step received.");
	f.call("slate_step", "slate-step", { label: "recorded report" });
	f.result("slate-step", "Step received.");
	f.call("slate_step", "other-reply", { label: "second report" });
	f.result("other-reply", "other reply");
	f.call("read", "builtin", { path: "target.txt" });
	f.result("builtin", "recorded read output");
	const short = strip(f.render());
	const full = strip(f.render(true));
	assert.match(short, /More output\. Press o/);
	assert.doesNotMatch(short, /recorded read output/);
	assert.match(full, /recorded read output/);
	assert.match(full, /recorded before.*recorded after/);
	assert.match(full, /Recorded failure/);
	assert.match(full, /missing result input/);
	assert.match(full, /read \{"path":"foreign input"\}\s+Result: foreign output/);
	assert.match(full, /slate_step \{"label":"foreign report"\}\s+Result: Step received\./);
	assert.match(full, /── recorded report ─/);
	assert.match(full, /Reply: other reply/);
	assert.equal(full.match(/Step received\./g)?.length, 1);
	assert.doesNotMatch(full, /CURRENT FILE SECRET/);
});

test("recorded context, summaries, model changes and malformed parts stay ordered", (t) => {
	const f = renderer(t);
	f.rows.append({ type: "message", message: { role: "system", content: "hidden instructions" } });
	f.rows.append({ type: "model_change", provider: "recorded", modelId: "before" });
	f.rows.append({ type: "thinking_level_change", thinkingLevel: "low" });
	f.rows.append(user("## Context from prior episodes (loaded by Slate)\n\nPrior result.\n\n## Action\n\nassigned task"));
	f.rows.append({ type: "custom_message", customType: "slate-worker-reminder", content: "Recorded reminder", display: false });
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
	assert.match(out, /Model: recorded\/before[\s\S]*Effort: low[\s\S]*Prior result\.[\s\S]*assigned task[\s\S]*Recorded reminder[\s\S]*Recorded compaction summary[\s\S]*Recorded branch summary[\s\S]*Image not shown[\s\S]*Recorded after[\s\S]*could not be drawn[\s\S]*Recorded unpaired result[\s\S]*Model: recorded\/after/);
	assert.doesNotMatch(out, /hidden instructions|opaque/);
	assert.equal(f.rows.damaged, true);
	assert.equal(f.rows.model, "recorded/after");
	assert.equal(f.rows.effort, "low");
});

test("large parts remain complete without rich rendering", { timeout: 1500 }, (t) => {
	const f = renderer(t);
	f.rows.append(user("start " + "_a".repeat(25_000) + " finish"));
	f.call("edit", "large", { path: "target.txt", oldText: "Ж".repeat(50_000), newText: "other side" });
	f.result("large", "Recorded diff result");
	const full = strip(f.render(true));
	assert.equal(full.match(/_a/g)?.length, 25_000);
	assert.equal(full.match(/Ж/g)?.length, 50_000);
	assert.equal(full.match(/Large part shown as plain text/g)?.length, 2);
	assert.match(full, /finish/);
	assert.match(full, /other side/);
});

function commands(t: TestContext) {
	const { cwd, file } = fixture(t);
	initTheme("dark", false);
	const theme = { fg: (_color: string, text: string) => text } as Theme;
	const store = { threads: new Map<string, ThreadRecord>() } as SlateStore;
	const thread: ThreadRecord = { id: "t1", sessionId: "same", name: "one", description: "safe\nname",
		status: "running", type: "general", createdAt: 1, updatedAt: 1, task: "assigned task", transcript: ref };
	store.threads.set(thread.id, thread);
	writeFileSync(file, line(user("assigned task")));
	const notices: string[] = [];
	const manager = {
		inspectionStatus: (record: ThreadRecord) => record.status === "queued" && record.id === "t3" ? "cancelled" : record.status,
		inspectionTranscript: (record: ThreadRecord) => record.transcript,
		inspectionWarnings: (record: ThreadRecord) => record.transcriptWarnings ?? [],
	} as unknown as ThreadManager;
	const editor = { setText() {}, getText: () => "draft", onSubmit() {} };
	const question = { ...editor, onSubmit() {}, handleInput() {} };
	let focus: unknown = editor;
	let overlay: TranscriptDialog | undefined;
	let mounts = 0;
	let dispose: (() => void) | undefined;
	let failRender = false;
	const tui = {
		mode: "fullscreen", terminal: { rows: 10 },
		requestRender() {},
		getFocusedComponent: () => focus,
		showOverlay(dialog: TranscriptDialog) {
			overlay = dialog; mounts++; focus = dialog; dialog.focused = true;
			return { hide: () => { overlay = undefined; if (focus === dialog) focus = editor; dialog.focused = false; } };
		},
	} as unknown as TUI;
	const ctx = { cwd, mode: "tui", hasUI: true, isProjectTrusted: () => false,
		sessionManager: { getSessionId: () => "same" },
		ui: { getEditorText: () => "draft", getToolsExpanded: () => false, notify: (text: string) => notices.push(text),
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
	return { file, notices, thread, store, emit, send: (id: string) => registered.get("thread")!.handler(id, ctx),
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
		editor() { focus = editor; } };
}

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
	await delay(200);
	assert.match(f.paint(), /completed message/);
	assert.match(f.paint(), /damaged record/);
	f.size(2);
	assert.equal(f.paint().split("\n").length, 2);
	rmSync(f.file);
	await delay(200);
	assert.equal(f.overlay, undefined);
	assert.match(f.notices.pop()!, /could not read/);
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

test("scroll position, new messages, final status, errors, and a normal close stay local", { timeout: 3000 }, async (t) => {
	const f = commands(t);
	for (let i = 0; i < 18; i++) appendFileSync(f.file, line(user(`Message ${i}`)));
	await f.send("t1");
	await immediate();
	assert.match(f.paint(), /Message 17/);
	f.overlay!.handleInput("\\x1b[A");
	assert(f.paint().includes("Message 16"));
	f.overlay!.handleInput("\\x1b[B");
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
	await delay(200);
	assert.deepEqual(f.paint().split("\n").slice(1, -1), anchor);
	assert.match(f.paint(), /New messages/);
	f.overlay!.handleInput("G");
	assert.match(f.paint(), /newest message/);
	assert.doesNotMatch(f.paint(), /New messages/);
	f.overlay!.handleInput("\x1b");
	assert(f.overlay);
	f.thread.status = "failed";
	f.thread.outcomeReason = "finished without another message";
	f.thread.transcriptWarnings = ["saved warning"];
	await delay(200);
	assert.match(f.paint(), /Failed/);
	assert.match(f.paint(), /saved warning/);
	f.store.threads.delete("t1");
	await delay(200);
	assert.match(f.paint(), /no longer has this thread/);
	f.overlay!.handleInput("q");
	assert.equal(f.overlay, undefined);
	f.store.threads.set("t1", f.thread);
	await f.send("t1");
	await immediate();
	f.brokenTheme();
	assert.equal(f.paint(), "");
	await immediate();
	assert.equal(f.overlay, undefined);
	assert.match(f.notices.pop()!, /could not draw/);
});
