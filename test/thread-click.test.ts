import assert from "node:assert/strict";
import { setImmediate as immediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { initTheme, SessionManager, ToolExecutionComponent, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Component, type Terminal, Text, TuiAltScreen, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createTranscriptClick, renderThreadCall, renderThreadResult } from "../extension/render.ts";
import { SLATE_STATE_FORMAT, SlateStore, type ThreadRecord } from "../extension/state.ts";
import { createThreadPanelSession } from "../extension/thread-panel.ts";
import { registerThreadTranscript } from "../extension/thread-transcript.ts";
import type { ThreadManager, ThreadOccupancy } from "../extension/threads.ts";

function terminal(t: TestContext, width: number) {
	let input!: (data: string) => void;
	const size = { columns: width, rows: 18 };
	const term = { ...size, start(read: typeof input) { input = read; }, stop() {}, write() {},
		hideCursor() {}, showCursor() {}, clearScreen() {}, clearLine() {}, clearFromCursor() {}, moveBy() {}, setTitle() {}, setProgress() {},
		setProgramStatus() {}, async drainInput() {}, kittyProtocolActive: false } satisfies Terminal;
	class Screen extends TuiAltScreen {
		paint() { this.doRender(); }
		get active() { return !this.stopped; }
	}
	const screen = new Screen(term, false, undefined, { copyOnSelect: false });
	screen.start();
	t.after(() => screen.stop({ preserveScreen: true }));
	const draw = () => {
		screen.requestRender();
		screen.paint();
		return screen.getScreenLines().map(line => stripTerminalSequences(line).replace(/[\u200e\u2066\u2069]/gu, ""));
	};
	type Cell = { x: number; y: number };
	const cell = (lines: string[], label: string, end = 0): Cell => {
		const y = lines.findIndex(line => line.includes(label));
		assert.notEqual(y, -1, label);
		return { x: visibleWidth(lines[y]!.slice(0, lines[y]!.indexOf(label))) + end, y };
	};
	const mouse = ({ x, y }: Cell, code: number, release = false) =>
		input("\x1b[<" + code + ";" + (x + 1) + ";" + (y + 1) + (release ? "m" : "M"));
	return { screen, term, draw, cell, mouse, input: (data: string) => input(data), click(at: Cell, code = 0) { mouse(at, code); mouse(at, code, true); } };
}

for (const [width, count] of [[40, 2], [60, 4], [90, 6]] as const) {
	test("Pi routes each drawn panel entry at width " + width, (t) => {
		const ui = terminal(t, width);
		const main = new Text("conversation", 0, 0);
		ui.screen.setLayoutRoot(main);
		const running = Array.from({ length: count }, (_, i) =>
			({ id: "t" + (i + 1), started: performance.now(), label: "界" }));
		let current: ThreadOccupancy = { running, waiting: 1 };
		const hits: string[] = [];
		let tick!: () => void;
		t.mock.method(globalThis, "setInterval", (handler: () => void) => {
			tick = handler;
			return { unref() {} };
		});
		t.mock.method(globalThis, "clearInterval", () => {});
		const ctx = { mode: "tui", ui: {
			setWidget(_key: string, factory: (host: TuiAltScreen, colors: unknown) => Component) {
				factory(ui.screen, { fg: (_name: string, text: string) => text });
			},
		} } as unknown as ExtensionContext;
		const panel = createThreadPanelSession(() => current, createTranscriptClick(id => hits.push(id)));
		panel.setMode(true, ctx);
		t.after(() => panel.shutdown());
		const lines = ui.draw();
		for (const { id } of running) {
			const at = ui.cell(lines, id + " ");
			const wide = ui.cell([lines[at.y]!], "界", 1);
			if (count === 2) ui.click({ x: wide.x, y: at.y });
			else ui.click(at);
		}
		assert.deepEqual(hits.splice(0), running.map(({ id }) => id));
		const countCell = ui.cell(lines, count + " running");
		ui.click(countCell);
		if (count > 2) {
			const bar = ui.cell(lines, "|");
			ui.click(bar);
			ui.click({ x: bar.x - 2, y: bar.y });
		}
		assert.deepEqual(hits, []);
		const first = ui.cell(lines, "t1 ");
		ui.mouse(first, 0);
		ui.mouse(ui.cell(lines, "t2 "), 0, true);
		assert.deepEqual(hits, []);
		ui.mouse(first, 0);
		current = { running: [], waiting: 0 };
		tick();
		ui.screen.render(width);
		ui.mouse(first, 0, true);
		assert.deepEqual(hits.splice(0), ["t1"]);
		ui.mouse(first, 0);
		current = { running: running.slice(1), waiting: 1 };
		tick();
		const changed = ui.draw();
		assert.deepEqual(ui.cell(changed, "t2 "), first);
		ui.mouse(first, 0, true);
		assert.deepEqual(hits, []);
		current = { running: [], waiting: 0 };
		tick();
		const empty = ui.draw();
		assert.match(empty.join("\n"), /No running threads/);
		ui.click(ui.cell(empty, "No running threads"));
		assert.deepEqual(hits, []);
		current = { running, waiting: 1 };
		tick();
		const original = ui.draw();
		const resizeCell = ui.cell(original, "t1 ");
		Object.assign(ui.term, { columns: width + 2 });
		ui.click(resizeCell);
		assert.deepEqual(hits, []);
		const resized = ui.draw();
		ui.click(ui.cell(resized, "t1 "));
		assert.deepEqual(hits, ["t1"]);
	});
}

function rowFixture(t: TestContext, width: number, transcript?: ReturnType<typeof registerThreadTranscript>) {
	initTheme("dark", false);
	const ui = terminal(t, width);
	const hits: string[] = [];
	let fullscreen = true;
	const click = createTranscriptClick(id => hits.push(id));
	const definition = { renderCall: renderThreadCall, renderResult(...args: Parameters<typeof renderThreadResult>) {
		const [result, options, theme, context] = args;
		return renderThreadResult(result, options, theme, context, transcript?.visible ?? (() => fullscreen && ui.screen.active), transcript?.click ?? click);
	} } as unknown as ToolDefinition;
	const tool = new ToolExecutionComponent("thread", "thread-call", { description: "a description that wraps at narrow widths" },
		{ outputPad: 1 }, definition, ui.screen, process.cwd());
	ui.screen.setLayoutRoot(tool);
	const set = (details: object, partial = false) => tool.updateResult({ content: [], details, isError: false }, partial);
	return { ...ui, hits, tool, set, regular() { fullscreen = false; }, fullscreen() { fullscreen = true; } };
}

test("Pi draws the link after a wrapped step and keeps it active after a result update", (t) => {
	const f = rowFixture(t, 26);
	const progress = { threadId: "t17", displayStatus: "running", displayStep: "repeat this step across three lines of the visible row" };
	f.set(progress, true);
	const lines = f.draw();
	const link = f.cell(lines, "[transcript]");
	assert(link.y > f.cell(lines, "Step:").y + 1);
	assert(link.y < f.cell(lines, "running").y);
	assert(link.y > f.cell(lines, "description").y + 1);
	f.mouse(link, 0);
	f.set({ ...progress, displayActivity: "updated", displayPreview: "Expanded evidence marker" }, true);
	f.draw();
	f.mouse(link, 0, true);
	assert.deepEqual(f.hits.splice(0), ["t17"]);
	for (const code of [2, 4, 8, 16]) f.click(link, code);
	assert.deepEqual(f.hits, []);
	const beside = { x: link.x + "[transcript]".length, y: link.y };
	f.screen.resetTextSelection();
	f.click(beside);
	assert.match(f.draw().join("\n"), /Expanded evidence[ \n]+\|marker/, "a click beside the link expands the row");
	f.screen.resetTextSelection();
	f.click(f.cell(f.draw(), "[transcript]"));
	assert.deepEqual(f.hits, ["t17"]);
});

test("Pi shows complete labels in both forms and every admitted status", (t) => {
	const f = rowFixture(t, 14);
	for (const expanded of [false, true]) {
		f.tool.setExpanded(expanded);
		for (const status of ["waiting", "running", "successful", "failed", "cancelled"]) {
			f.set({ threadId: "t17", displayStatus: status }, status === "waiting" || status === "running");
			const frame = f.draw();
			const link = f.cell(frame, "[transcript]");
			f.screen.resetTextSelection();
			f.click(link);
			assert.deepEqual(f.hits.splice(0), ["t17"], status);
		}
	}
	f.regular();
	assert.doesNotMatch(f.draw().join("\n"), /\[transcript\]/);
	f.fullscreen();
	assert.match(f.draw().join("\n"), /\[transcript\]/);
	f.screen.stop({ preserveScreen: true });
	assert.doesNotMatch(f.tool.render(14).join("\n"), /\[transcript\]/);
	f.screen.start();
	Object.assign(f.term, { columns: 13 });
	assert.doesNotMatch(f.draw().join("\n"), /\[transcript\]/);
	Object.assign(f.term, { columns: 14 });
	f.set({ displayStatus: "failed" });
	assert.doesNotMatch(f.draw().join("\n"), /\[transcript\]/);
});

test("Pi forwards clicks through repeated transcript opens without replacing renderer methods", { timeout: 5000 }, async (t) => {
	const url = new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/tui-renderer.js", import.meta.url);
	const { createInteractiveTuiReference } = await import(url.href) as {
		createInteractiveTuiReference(get: () => Component): ReturnType<typeof terminal>["screen"];
	};
	const session = SessionManager.inMemory(process.cwd());
	let sessionId = session.getSessionId();
	const store = new SlateStore({} as ExtensionAPI);
	const thread: ThreadRecord = { id: "t17", sessionId, name: "click", description: "Read this thread",
		status: "running", type: "general", createdAt: 1, updatedAt: 1, task: "Unique transcript task" };
	store.threads.set(thread.id, thread);
	const manager = {
		inspectionThread: (id: string) => store.threads.get(id),
		inspectionStatus: (record: ThreadRecord) => record.status,
		inspectionTranscript: () => undefined,
		inspectionWarnings: () => [],
	} as unknown as ThreadManager;
	let send!: (id: string, ctx: ExtensionCommandContext) => Promise<void>;
	const transcript = registerThreadTranscript({
		registerCommand(name, { handler }) { if (name === "thread") send = handler; },
	} as ExtensionAPI, store, () => manager);
	const f = rowFixture(t, 70, transcript);
	const reference = createInteractiveTuiReference(() => f.screen);
	const rawMouse = Reflect.get(f.screen, "handleMouseEvent");
	assert.equal(typeof rawMouse, "function");
	assert.notEqual(Reflect.get(reference, "handleMouseEvent"), Reflect.get(reference, "handleMouseEvent"));
	const overlay = t.mock.method(f.screen, "showOverlay");
	const editor = { render: () => ["editor"], invalidate() {}, setText() {}, getText: () => "draft", onSubmit() {} };
	const question = { ...editor };
	const notices: string[] = [];
	let host: { dispose?: () => void } | undefined;
	const ctx = { cwd: process.cwd(), mode: "tui", hasUI: true, isProjectTrusted: () => false,
		sessionManager: { getSessionId: () => sessionId },
		ui: {
			getEditorText: () => editor.getText(), getToolsExpanded: () => false,
			notify: (message: string) => notices.push(message),
			setWidget(_name: string, factory: (screen: Component, colors: unknown) => Component & { dispose?: () => void }) {
				host?.dispose?.();
				host = factory(reference, { fg: (_name: string, value: string) => value });
			},
		},
	} as unknown as ExtensionCommandContext;
	f.screen.setFocus(editor);
	transcript.start(ctx);
	t.after(() => transcript.shutdown());
	f.set({ threadId: "t17", displayStatus: "running" }, true);
	for (let i = 0; i < 22; i++) {
		const link = f.cell(f.draw(), "[transcript]");
		f.click({ ...link, x: link.x + i % 2 });
		await immediate();
		assert.equal(overlay.mock.callCount(), i + 1, notices.join("\n"));
		assert.match(f.draw().join("\n"), /Unique transcript task/);
		assert.equal(Reflect.get(f.screen, "handleMouseEvent"), rawMouse);
		f.input("q");
		assert(f.screen.getFocusedComponent() === editor, "q returns focus to the editor");
	}
	for (const reason of ["question", "copied row"] as const) {
		if (reason === "question") f.screen.setFocus(question);
		else {
			f.screen.setFocus(editor);
			sessionId = SessionManager.inMemory(process.cwd()).getSessionId();
		}
		f.click(f.cell(f.draw(), "[transcript]"));
		await send("t17", ctx);
		await immediate();
		const expected = reason === "question" ? "The transcript did not open because the editor does not have input."
			: "Thread t17 belongs to an earlier session.";
		assert.deepEqual(notices.splice(0), [expected, expected]);
		assert.equal(overlay.mock.callCount(), 22);
	}
	sessionId = session.getSessionId();
	const link = f.cell(f.draw(), "[transcript]");
	f.mouse(link, 0);
	transcript.shutdown();
	transcript.start(ctx);
	f.mouse(link, 0, true);
	await immediate();
	assert.equal(overlay.mock.callCount(), 22);
	assert.deepEqual(notices, []);
	f.screen.stop({ preserveScreen: true });
	assert.doesNotMatch(f.tool.render(70).join("\n"), /\[transcript\]/);
});

test("restore reserves counters and canonical record IDs from abandoned and older branches", () => {
	const manager = SessionManager.inMemory(process.cwd());
	const root = manager.appendCustomEntry("branch-point", {});
	manager.appendCustomEntry("slate-state", { format: SLATE_STATE_FORMAT, threadSeq: 2, threads: [{ id: "t24" }] });
	manager.appendCustomEntry("slate-state", { threadSeq: 26, threads: [{ id: "t28" }] });
	for (const data of [null, { threadSeq: 9007199254740992 }, { threadSeq: "900", threads: [null, 42, {}, { id: "t099" }, { id: "t9007199254740992" }] }]) {
		manager.appendCustomEntry("slate-state", data);
	}
	manager.appendCustomEntry("unrelated", { threadSeq: 101, threads: [{ id: "t102" }] });
	manager.branch(root);
	manager.appendCustomEntry("current", {});
	const ctx = { sessionManager: manager, cwd: process.cwd(), hasUI: false } as unknown as ExtensionContext;
	const restored = new SlateStore({} as ExtensionAPI);
	restored.restore(ctx);
	assert.deepEqual([...restored.threads], []);
	restored.adoptSnapshot({ ...restored.snapshot(), threadSeq: 3 }, ctx);
	assert.equal(restored.claimNextThreadId(), "t29");
	assert.equal(restored.claimNextThreadId(), "t30");
	manager.appendCustomEntry("slate-state", { threadSeq: 33 });
	restored.restore(ctx);
	assert.equal(restored.claimNextThreadId(), "t34");
	manager.appendCustomEntry("slate-state", { threads: [{ id: "t9007199254740991" }] });
	restored.restore(ctx);
	assert.throws(() => restored.claimNextThreadId(), /no unused thread IDs/);
});
