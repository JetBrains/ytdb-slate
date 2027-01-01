import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as immediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { getMarkdownTheme, initTheme, SessionManager, ToolExecutionComponent, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Component, type Terminal, Text, TuiAltScreen, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import slateExtension from "../extension/index.ts";
import { createTranscriptClick, renderThreadCall, renderThreadResult } from "../extension/render.ts";
import { SLATE_STATE_FORMAT, SlateStore, type ThreadRecord } from "../extension/state.ts";
import { createThreadPanelSession } from "../extension/thread-panel.ts";
import { registerThreadTranscript } from "../extension/thread-transcript.ts";
import { ThreadManager, type ThreadOccupancy } from "../extension/threads.ts";

function isolatedAgent(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "slate-thread-click-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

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
	return { screen, term, draw, cell, mouse, input: (data: string) => input(data),
		click(at: Cell, code = 0) { mouse(at, code); mouse(at, code, true); },
		drag(at: Cell, columns: number) {
			const end = { x: at.x + columns, y: at.y };
			mouse(at, 0);
			mouse(end, 32);
			mouse(end, 0, true);
			const selected: unknown = Reflect.get(screen, "getActiveSelectionText").call(screen);
			screen.resetTextSelection();
			return typeof selected === "string" ? selected.replace(/[\u200e\u2066\u2069]/gu, "") : selected;
		},
	};
}

for (const [width, count] of [[40, 2], [60, 4], [90, 6], [100, 9]] as const) {
	test("Pi routes each drawn panel entry at width " + width, (t) => {
		const ui = terminal(t, width);
		const main = new Text("conversation", 0, 0);
		ui.screen.setLayoutRoot(main);
		const running = Array.from({ length: count }, (_, i) =>
			({ id: "t" + (i + 1), started: performance.now(), label: "界" }));
		const waiting = count === 9 ? 0 : 1;
		let current: ThreadOccupancy = { running, waiting };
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
		if (waiting) ui.click(ui.cell(lines, count + " running"));
		if (count > 2) {
			const bar = ui.cell(lines, "|");
			ui.click(bar);
			ui.click({ x: bar.x - 2, y: bar.y });
			ui.click({ x: bar.x + 1, y: bar.y });
			const wide = ui.cell(lines, "界");
			ui.click({ x: wide.x + 2, y: wide.y });
		}
		assert.deepEqual(hits, []);
		const first = ui.cell(lines, "t1 ");
		assert.equal(ui.drag(first, 1), "t1");
		assert.deepEqual(hits, []);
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
		assert.equal(empty[1]!.trim(), "");
		ui.click({ x: 0, y: 1 });
		const separator = ui.cell(empty, "─".repeat(width < 67 ? width : width - 65));
		ui.click(separator);
		assert.equal(ui.drag(separator, 3), "────");
		assert.deepEqual(hits, []);
		current = { running: running.slice(0, 1), waiting: 0 };
		tick();
		const active = ui.draw();
		assert.equal(active[1]!.trim(), "");
		ui.click({ x: 0, y: 1 });
		assert.deepEqual(hits, [], "padding with a running thread");
		ui.click(ui.cell(active, "─".repeat(width < 67 ? width : width - 65)));
		assert.deepEqual(hits, [], "separator with a running thread");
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

function rowFixture(t: TestContext, width: number, transcript?: ReturnType<typeof registerThreadTranscript>, longDescription?: string) {
	initTheme("dark", false);
	const ui = terminal(t, width);
	const hits: string[] = [];
	const click = createTranscriptClick(id => hits.push(id));
	const definition = { renderCall: renderThreadCall, renderResult(...args: Parameters<typeof renderThreadResult>) {
		const [result, options, theme, context] = args;
		return renderThreadResult(result, options, theme, context, transcript?.visible ?? (() => ui.screen.active),
			transcript?.click ?? click, transcript?.paintedLine ?? (row => ui.screen.getScreenLines()[row]));
	} } as unknown as ToolDefinition;
	const tool = new ToolExecutionComponent("thread", "thread-call", { description: "a description that wraps at narrow widths", longDescription },
		{ outputPad: 1 }, definition, ui.screen, process.cwd());
	ui.screen.setLayoutRoot(tool);
	const set = (details: object, partial = false) => tool.updateResult({ content: [], details, isError: false }, partial);
	return { ...ui, hits, tool, set };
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
	assert.equal(f.drag(link, "[transcript]".length - 1), "[transcript]");
	assert.deepEqual(f.hits, []);
	for (const code of [2, 4, 8, 16]) f.click(link, code);
	assert.deepEqual(f.hits, []);
	const beside = { x: link.x + "[transcript]".length, y: link.y };
	f.screen.resetTextSelection();
	f.click(beside);
	assert.match(f.draw().join("\n"), /│Expanded evidence[ \n]+│marker/u, "a click beside the link expands the row");
	f.screen.resetTextSelection();
	f.click(f.cell(f.draw(), "[transcript]"));
	assert.deepEqual(f.hits, ["t17"]);
});

test("Pi repaints the underlined link color when it invalidates the row for a theme change", (t) => {
	const f = rowFixture(t, 40);
	f.set({ threadId: "t17", displayStatus: "successful", displayAnswer: "Final evidence" });
	f.tool.setExpanded(true);
	const getLink = () => {
		const link = f.cell(f.draw(), "[transcript]");
		return { link, styled: f.screen.getScreenLines()[link.y]!.match(/\x1b\[[0-9;]+m\x1b\[4m\[transcript\]\x1b\[24m/u)?.[0] };
	};
	const expected = () => getMarkdownTheme().link("\x1b[4m[transcript]\x1b[24m").replace(/\x1b\[39m$/u, "");
	const dark = getLink();
	assert.equal(dark.styled, expected());
	initTheme("light", false);
	f.screen.invalidate();
	const light = getLink();
	assert.equal(light.styled, expected());
	assert.notEqual(light.styled, dark.styled);
	assert.deepEqual(light.link, dark.link);
	assert.match(f.draw().join("\n"), /│Final evidence/u);
	f.click(light.link);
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
	f.screen.stop({ preserveScreen: true });
	assert.doesNotMatch(f.tool.render(14).join("\n"), /\[transcript\]/);
	f.screen.start();
	Object.assign(f.term, { columns: 13 });
	assert.doesNotMatch(f.draw().join("\n"), /\[transcript\]/);
	Object.assign(f.term, { columns: 14 });
	for (const threadId of [undefined, "bad/id"]) {
		f.set({ threadId, displayStatus: "failed" });
		assert.doesNotMatch(f.draw().join("\n"), /\[transcript\]/);
	}
});

test("Slate entry point routes painted panel and tool row clicks to the thread command", { timeout: 5000 }, async (t) => {
	const cwd = isolatedAgent(t);
	initTheme("dark", false);
	const ui = terminal(t, 70);
	const events = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const tools = new Map<string, ToolDefinition>();
	const notices: string[] = [];
	const widgets = new Map<string, Component & { dispose?(): void }>();
	const sessionManager = SessionManager.inMemory(cwd);
	sessionManager.appendCustomEntry("slate-state", { format: SLATE_STATE_FORMAT, orchestratorMode: true, threads: [], episodes: [] });
	t.mock.method(ThreadManager.prototype, "occupancy", () => ({
		running: [{ id: "t17", started: performance.now(), label: "Panel probe" }], waiting: 0,
	}));
	slateExtension({
		on(name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
			events.set(name, [...(events.get(name) ?? []), fn]);
		},
		registerTool(definition: ToolDefinition) { tools.set(definition.name, definition); },
		registerToolRenderer() {}, registerCommand() {}, getActiveTools: () => ["thread"],
		setActiveTools() {}, getAllTools: () => [...tools.values()], appendEntry() {},
	} as unknown as ExtensionAPI);
	const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
	const ctx = {
		cwd, mode: "tui", hasUI: true, isProjectTrusted: () => false, sessionManager, isIdle: () => true,
		ui: { theme, notify(message: string) { notices.push(message); }, setStatus() {},
			setWidget(key: string, factory?: (screen: TuiAltScreen, colors: typeof theme) => Component) {
				widgets.get(key)?.dispose?.();
				widgets.delete(key);
				if (typeof factory === "function") widgets.set(key, factory(ui.screen, theme));
			},
		},
	} as unknown as ExtensionContext;
	const emit = async (name: string, reason: string) => {
		for (const fn of events.get(name) ?? []) await fn({ reason }, ctx);
	};
	t.after(() => emit("session_shutdown", "quit"));
	const row = new ToolExecutionComponent("thread", "thread-call", { description: "Row probe" },
		{ outputPad: 1 }, tools.get("thread")!, ui.screen, cwd);
	row.updateResult({ content: [], details: { threadId: "t18", displayStatus: "running" }, isError: false }, true);
	ui.screen.setLayoutRoot(row);
	await emit("session_start", "startup");
	const frame = ui.draw();
	notices.length = 0;
	ui.click(ui.cell(frame, "t17 "));
	assert.deepEqual(notices.splice(0), ["Unknown thread t17."]);
	const painted = ui.draw();
	ui.click(ui.cell(painted, "Click a thread row outside [transcript]"));
	assert.deepEqual(notices, []);
	ui.click(ui.cell(painted.map(line => line.includes("Click a thread row") ? "" : line), "[transcript]"));
	assert.deepEqual(notices, ["Unknown thread t18."]);
});

const steps = { short: "Work", long: "Work " + "on the next part ".repeat(5) } as const;
for (const [from, to] of [["short", "long"], ["long", "short"]] as const) {
	for (const target of [from === "short" ? "status" : "step", "label"]) {
		test(`Pi uses the painted ${target} before a ${from}-to-${to} step redraw`, (t) => {
			const f = rowFixture(t, 70);
			const details = { threadId: "t17", displayStatus: "running", displayPreview: "Expanded evidence marker" };
			f.set({ ...details, displayStep: steps[from] }, true);
			const frame = f.draw();
			const label = f.cell(frame, "[transcript]");
			const previous = frame[label.y + (from === "short" ? 1 : -1)]!;
			if (from === "short") assert.match(previous, /running/);
			else assert.match(previous, /next part/);
			f.set({ ...details, displayStep: steps[to] }, true);
			f.screen.requestRender();
			assert(f.screen.getScreenLines()[label.y]!.includes("[transcript]"));
			f.click(target === "label" ? label : { x: label.x + 10, y: label.y + (from === "short" ? 1 : -1) });
			assert.deepEqual(f.hits, target === "label" ? ["t17"] : []);
			const updated = f.draw();
			assert.equal(updated.some(line => line.includes("Expanded evidence marker")), target !== "label");
			assert.equal(f.cell(updated, "[transcript]").y - label.y, from === "short" ? 1 : -1);
		});
	}
}

test("Pi forwards clicks through repeated transcript opens without replacing renderer methods", { timeout: 5000 }, async (t) => {
	isolatedAgent(t);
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
	const manager = new ThreadManager(store, {});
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
	assert(Reflect.set(f.screen, "mode", "regular"));
	assert.doesNotMatch(f.draw().join("\n"), /\[transcript\]/);
	assert(Reflect.set(f.screen, "mode", "fullscreen"));
	assert.match(f.draw().join("\n"), /\[transcript\]/);
	// Repeat enough times to detect a new mouse wrapper on each open.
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

for (const width of [14, 26, 80]) {
	test(`expanded paragraphs keep the transcript link on its own clickable line at width ${width}`, t => {
		const f = rowFixture(t, width, undefined, "Thread purpose\x1b[31m\n⚠ Warning text");
		f.set({ threadId: "t17", displayStatus: "running", displayStep: "Read",
			displayLongStep: "Step purpose\x1b[31m\nStep: not a divider" }, true);
		const collapsed = f.draw();
		assert.doesNotMatch(collapsed.join("\n"), /purpose|Warning text|not a divider/);
		f.tool.setExpanded(true);
		const lines = f.draw();
		const link = f.cell(lines, "[transcript]");
		assert.equal(lines[link.y]?.trim(), "[transcript]");
		assert.ok(f.cell(lines, "Thread").y < f.cell(lines, "Step: Read").y);
		const step = f.cell(lines, "Step: Read");
		const paragraph = lines.slice(step.y + 1, link.y).map(line => line.trim()).join(" ");
		assert.equal(paragraph, "Step purpose Step: not a divider");
		assert.ok(lines.slice(step.y + 1, link.y).every(line => line.startsWith("   ")));
		f.click(link);
		assert.deepEqual(f.hits, ["t17"]);
	});
}
