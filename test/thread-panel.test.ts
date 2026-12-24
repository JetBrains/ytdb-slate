import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, HStack, Spacer, Text, VStack, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createThreadPanelSession, renderThreadPanel, THREAD_PANEL_WIDGET } from "../extension/thread-panel.ts";
import type { ThreadOccupancy } from "../extension/threads.ts";
import { registerSlateMode } from "../extension/mode.ts";
import { SlateStore } from "../extension/state.ts";
import { EMPTY_WORKER_EXTENSION_SET } from "../extension/worker-extensions.ts";

const { renderLayoutFrame } = await import(new URL("layout.js", import.meta.resolve("@earendil-works/pi-tui")).href);
const empty = "No threads are running. This panel shows running threads and their tasks.";
const clean = (line: string) => stripTerminalSequences(line).replace(/[\u200e\u2066\u2069]/gu, "");
const examples = [
	["Read docs", 3865], ["Review diff", 491], ["Check output", 363], ["Check setup", 290],
	["Run tests", 196], ["Read config", 130], ["Read tests", 64], ["Check logs", 47],
] as const;
const now = 4_000_000;
const running = examples.map(([label, seconds], i) => ({ id: `t${21 + i}`, label, started: now - seconds * 1000 }));

test("panel reproduces the five approved examples", () => {
	const render = (list: typeof running, waiting: number, width: number, rows = 15) =>
		renderThreadPanel({ running: list, waiting }, now, width, rows).map(clean);
	assert.deepEqual(render(running.slice(0, 3), 0, 80), [
		"t21 1:04:25 Read docs    | t22 8:11 Review diff     | t23 6:03 Check output",
	]);
	assert.deepEqual(render(running, 3, 80), [
		"t21 1:04:25 Read docs    | t24 4:50 Check setup     | t27 1:04 Read tests",
		"t22 8:11 Review diff     | t25 3:16 Run tests       | t28 0:47 Check logs",
		"t23 6:03 Check output    | t26 2:10 Read config     | 8 running, 3 waiting",
	]);
	assert.deepEqual(render(running, 3, 60), [
		"t21 1:04:25 Read docs        | t24 4:50 Check setup",
		"t22 8:11 Review diff         | t25 3:16 Run tests",
		"t23 6:03 Check output        | 8 running, 3 waiting",
	]);
	assert.deepEqual(render([], 0, 80), [empty]);
	assert.deepEqual(render(running, 3, 80, 10), [
		"t21 1:04:25 Read docs    | t23 6:03 Check output    | t25 3:16 Run tests",
		"t22 8:11 Review diff     | t24 4:50 Check setup     | 8 running, 3 waiting",
	]);
});

test("panel uses the maximum fitting entries and the minimum rows at each size", () => {
	const list = Array.from({ length: 12 }, (_, i) => ({ id: `t${i + 1}`, label: "task", started: now }));
	for (let width = 20; width <= 130; width++) {
		const cols = width < 51 ? 1 : width < 78 ? 2 : 3;
		for (let height = 1; height <= 40; height++) {
			const limit = Math.min(3, Math.floor(height / 5));
			for (let n = 0; n <= 12; n++) for (let waiting = 0; waiting <= 3; waiting++) {
				const capacity = cols * limit;
				const needsCount = waiting > 0 || n > Math.min(capacity, 8);
				const shown = Math.max(0, Math.min(n, 8, capacity - Number(needsCount)));
				const lines = renderThreadPanel({ running: list.slice(0, n), waiting }, now, width, height).map(clean);
				assert.equal(lines.length, limit === 0 ? 0 : Math.max(1, Math.ceil((shown + Number(needsCount)) / cols)));
				assert.ok(lines.every(line => visibleWidth(line) <= width));
				const cells = lines.map(line => line.split(" | ").map(s => s.trim()));
				const byColumn = Array.from({ length: cols }, (_, i) => cells.map(row => row[i]).filter(Boolean)).flat();
				assert.deepEqual(byColumn.slice(0, shown).map(cell => cell!.split(" ")[0]), list.slice(0, shown).map(t => t.id));
				if (limit > 0 && needsCount) {
					const fullCount = waiting ? `${n} running, ${waiting} waiting` : `${n} running`;
					assert.equal(byColumn[shown], fullCount.length > width ? fullCount.slice(0, width - 1) + "…" : fullCount);
				}
			}
		}
	}
});

test("cell boundaries, complete times, hostile labels and model details", () => {
	const list = [
		{ id: "t1", started: now - 3599999, label: "  \u0301\x1b[2J👩‍💻 🇹🇭ำ 🇱🇦ຳ |│｜∣ ❘    עברית\u202e " },
		{ id: "t10", started: now - 3600000, label: "ث".repeat(200), model: "my-model", effort: "high" },
		{ id: "t11", started: now, label: "🇹🇭ำ🇱🇦ຳ".repeat(50) },
	];
	for (let width = 1; width <= 130; width++) {
		const lines = renderThreadPanel({ running: list, waiting: 3 }, now, width, 40);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width);
			assert.doesNotMatch(line, /[\x00-\x1f\u202a-\u202e\u0e33\u0eb3│｜∣❘]| {2,}עברית/u);
			assert.equal([...line.matchAll(/\|/gu)].length, [...line.matchAll(/ \u200e\| /gu)].length);
			assert.equal(line.split("\u2066").length, line.split("\u2069").length);
			assert.doesNotMatch(line, /my-model|high/);
		}
	}
	const render = (width: number, state: ThreadOccupancy) => renderThreadPanel(state, now, width, 15).map(clean);
	assert.deepEqual(render(7, { running: [list[1]!], waiting: 0 }), ["1 runn…"]);
	assert.deepEqual(render(11, { running: [list[1]!], waiting: 0 }), ["t10 1:00:00"]);
	const short = { ...list[1]!, label: "task" };
	assert.deepEqual(render(18, { running: [short], waiting: 0 }), ["t10 1:00:00 task"]);
	assert.deepEqual(render(45, { running: [short], waiting: 0 }), ["t10 1:00:00 task my-model high"]);
	assert.deepEqual(render(80, { running: list.slice(0, 2), waiting: 0 })[0]!.match(/t1 59:59/u)?.[0], "t1 59:59");
	assert.deepEqual(render(20, { running: list.slice(0, 2), waiting: 0 }).map(line => /^ *t\d+ /u.exec(line)?.[0].length),
		[4, 4]);
	assert.match(renderThreadPanel({ running: list.slice(0, 1), waiting: 1 }, now, 130, 40)[0]!, / \u200e\| \u2066\u200e1 running, 1 waiting/u);
});

function fixture(t: TestContext, mode = "tui", initialMode = "fullscreen") {
	let state: ThreadOccupancy = { running: [], waiting: 0 };
	let now = 0;
	let tick: (() => void) | undefined;
	let clockStarts = 0;
	let clockStops = 0;
	let renders = 0;
	let failDraw = false;
	let failRows = false;
	const notices: string[] = [];
	const writes: Array<string | undefined> = [];
	const handle = { unref() { clockStarts++; } };
	t.mock.method(globalThis, "setInterval", (fn: () => void, ms: number) => {
		assert.equal(ms, 1000);
		tick = fn;
		return handle;
	});
	t.mock.method(globalThis, "clearInterval", (id: unknown) => {
		if (id === handle) {
			tick = undefined;
			clockStops++;
		}
	});
	t.mock.method(performance, "now", () => now);

	const initial = new VStack([new Text("transcript", 0, 0)]);
	const tui = {
		mode: initialMode,
		stopped: false,
		layoutRoot: initial as Component | undefined,
		implicitScrollView: new Spacer(0),
		terminal: { columns: 100, height: 40, get rows() {
			if (failRows) throw new Error("rows");
			return this.height;
		} },
		requestRender(...args: unknown[]) {
			assert.deepEqual(args, []);
			renders++;
		},
		setLayoutRoot(root: Component) {
			this.layoutRoot = root;
			this.requestRender();
		},
	};
	const theme = { fg(_slot: string, text: string) {
		if (failDraw) throw new Error("style");
		return `\x1b[2m${text}\x1b[0m`;
	} };
	type Widget = Component & { dispose(): void };
	let widget: Widget | undefined;
	const ctx = {
		mode, hasUI: true, isProjectTrusted: () => true,
		sessionManager: { getBranch: () => [], getEntries: () => [] },
		ui: {
			setStatus() {},
			setWidget(key: string, factory?: (tui: unknown, theme: unknown) => Widget, options?: unknown) {
				if (key !== THREAD_PANEL_WIDGET) return;
				writes.push(factory ? key : undefined);
				widget?.dispose();
				widget = factory?.(tui, theme);
				if (factory) assert.deepEqual(options, { placement: "aboveEditor" });
			},
			notify(message: string, level: string) {
				assert.equal(level, "warning");
				notices.push(message);
			},
		},
	} as unknown as ExtensionContext;
	const panel = createThreadPanelSession(() => state);
	return {
		panel, ctx, tui, initial, notices, writes,
		get tick() { return tick; },
		get renders() { return renders; },
		get clockStarts() { return clockStarts; },
		get clockStops() { return clockStops; },
		get widget() { return widget; },
		advance(time = 1000) { now += time; tick?.(); },
		setState(next: ThreadOccupancy) { state = next; },
		setNow(next: number) { now = next; },
		fail(kind: "draw" | "rows") { if (kind === "draw") failDraw = true; else failRows = true; },
		draw(width = tui.terminal.columns, height = tui.terminal.height): string[] {
			return (renderLayoutFrame(tui.layoutRoot, width, height, () => {}).lines as string[]).map(line => clean(line).trimEnd());
		},
	};
}

test("only interactive mode registers one empty widget, and draws read sampled time", (t) => {
	for (const mode of ["rpc", "print", "json"]) {
		const f = fixture(t, mode);
		f.panel.setMode(true, f.ctx);
		assert.deepEqual(f.writes, []);
		assert.equal(f.tick, undefined);
		t.mock.restoreAll();
	}
	const f = fixture(t);
	f.panel.setMode(false, f.ctx);
	assert.deepEqual(f.writes, []);
	f.panel.setMode(true, f.ctx);
	f.panel.setMode(true, f.ctx);
	assert.deepEqual(f.writes, [THREAD_PANEL_WIDGET]);
	assert.deepEqual(f.widget?.render(100), []);
	assert.equal(f.clockStarts, 1);
	assert.equal(f.draw()[0], empty);
	assert.equal(f.draw()[1], "transcript");
	const baseline = f.renders;
	f.advance();
	assert.equal(f.renders, baseline);
	f.setState({ running: [{ id: "t1", started: 1000, label: "Read tests" }], waiting: 0 });
	assert.equal(f.draw()[0], empty);
	f.advance();
	assert.equal(f.renders, baseline + 1);
	assert.match(f.draw()[0]!, /^t1 0:01 /u);
	f.setNow(2005);
	assert.match(f.draw()[0]!, /^t1 0:01 /u);
	f.advance(10);
	assert.equal(f.renders, baseline + 1);
	f.setNow(4999);
	assert.match(f.draw()[0]!, /^t1 0:01 /u);
	f.setState({ running: [], waiting: 0 });
	f.advance();
	assert.equal(f.draw()[0], empty);
	f.tui.terminal.height = 4;
	assert.equal(f.draw()[0], "transcript");
	f.tui.terminal.height = 5;
	assert.equal(f.draw()[0], empty);
	f.tui.stopped = true;
	assert.equal(f.tui.layoutRoot!.render(100)[0]?.trimEnd(), "transcript");
	f.tui.stopped = false;
	assert.equal(f.draw()[0], empty);
	const late = f.tick!;
	f.panel.setMode(false, f.ctx);
	assert.equal(f.clockStops, 1);
	assert.equal(f.tui.layoutRoot, f.initial);
	const after = f.renders;
	late();
	assert.equal(f.renders, after);
	f.panel.setMode(true, f.ctx);
	assert.equal(f.draw()[0], empty);
	f.panel.shutdown();
	assert.equal(f.clockStops, 2);
	f.widget?.dispose();
	f.panel.setMode(true, f.ctx);
	assert.equal(f.tui.layoutRoot, f.initial);
	assert.deepEqual(f.notices, []);
});

test("regular starts silently and a new fullscreen renderer remounts the part", (t) => {
	const f = fixture(t, "tui", "regular");
	f.panel.setMode(true, f.ctx);
	f.advance();
	assert.equal(f.tui.layoutRoot, f.initial);
	f.tui.mode = "fullscreen";
	f.advance();
	assert.equal(f.draw()[0], empty);
	const old = f.tui.layoutRoot!;
	f.tui.mode = "regular";
	f.tui.mode = "fullscreen";
	f.tui.layoutRoot = f.initial;
	f.tui.implicitScrollView = new Spacer(0);
	f.advance();
	f.advance();
	assert.equal(f.draw()[0], empty);
	assert.equal(old.render(100)[0]?.trimEnd(), "transcript");
	f.widget?.dispose();
	assert.equal(f.clockStops, 1);
	assert.equal(f.tui.layoutRoot, f.initial);
	f.panel.setMode(true, f.ctx);
	f.panel.shutdown();
	assert.equal(f.clockStarts, 1);
	assert.deepEqual(f.notices, []);
});

test("foreign rows stay ahead of Slate and searchable removal repairs exactly once", (t) => {
	const f = fixture(t);
	const foreign = new Text("foreign", 0, 0);
	const before = new VStack([foreign, f.initial]);
	f.tui.layoutRoot = before;
	f.panel.setMode(true, f.ctx);
	assert.deepEqual(f.draw().slice(0, 3), [empty, "foreign", "transcript"]);
	const installed = f.tui.layoutRoot!;
	const after = new VStack([foreign, installed]);
	f.tui.layoutRoot = after;
	for (let i = 0; i < 2; i++) {
		f.advance();
		assert.deepEqual(f.draw().slice(0, 4), ["foreign", empty, "foreign", "transcript"]);
		assert.equal(f.tui.layoutRoot, after);
	}
	f.tui.layoutRoot = f.initial;
	f.advance();
	const restored = f.tui.layoutRoot!;
	assert.notEqual(restored, installed);
	f.advance();
	assert.equal(f.tui.layoutRoot, restored);
	assert.equal(f.draw().filter(line => line === empty).length, 1);
	const nested = new VStack([foreign, installed, restored]);
	f.tui.layoutRoot = nested;
	f.panel.shutdown();
	assert.equal(f.tui.layoutRoot, nested);
	assert.equal(f.draw().includes(empty), false);
	assert.equal(f.draw()[0], "foreign");
});

test("actual layout width governs the panel inside a foreign column", (t) => {
	const f = fixture(t);
	f.setState({ running, waiting: 3 });
	f.setNow(now);
	f.panel.setMode(true, f.ctx);
	const layout = new HStack([
		{ component: f.tui.layoutRoot!, basis: 50, shrink: 0 },
		{ component: new Text("other", 0, 0), basis: 50, shrink: 0 },
	]);
	f.tui.layoutRoot = layout;
	const lines = f.draw();
	assert.match(lines[0]!, /^t21 .* +other$/u);
	assert.match(lines[1]!, /^t22 /u);
	assert.match(lines[2]!, /^8 running, 3 waiting/u);
	assert.ok(!lines.slice(0, 3).some(line => line.includes("|")));
	f.panel.shutdown();
	assert.equal(f.tui.layoutRoot, layout);
});

test("opaque replacement ends the panel without modifying the replacement", (t) => {
	const f = fixture(t);
	f.panel.setMode(true, f.ctx);
	const old = f.tui.layoutRoot!;
	const root = { render: (width: number) => old.render(width), invalidate() {} };
	f.tui.layoutRoot = root;
	f.advance();
	f.advance();
	assert.equal(f.tui.layoutRoot, root);
	assert.equal(f.draw()[0], "transcript");
	assert.equal(f.clockStops, 1);
	assert.equal(f.notices.length, 1);
	f.panel.setMode(false, f.ctx);
	f.panel.setMode(true, f.ctx);
	assert.equal(f.tick, undefined);
	assert.equal(f.notices.length, 1);
});

test("mode changes update the panel before a throwing save", { timeout: 1000 }, async (t) => {
	const f = fixture(t);
	let start: ((event: unknown, ctx: ExtensionContext) => Promise<void>) | undefined;
	let command: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
	const pi = {
		on(name: string, handler: typeof start) { if (name === "session_start") start = handler; },
		registerCommand(_name: string, definition: { handler: typeof command }) { command = definition.handler; },
		registerTool() {}, getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
		appendEntry() { throw new Error("save fixture"); },
	} as unknown as ExtensionAPI;
	const store = new SlateStore(pi);
	const mode = (on: boolean, ctx: ExtensionContext) => f.panel.setMode(on, ctx);
	registerSlateMode(pi, store, { startHandoff: async () => {}, effectiveContextBudget: w => w },
		() => ({ orchestratorModeDefault: true }), () => EMPTY_WORKER_EXTENSION_SET,
		undefined, undefined, undefined, undefined, undefined, undefined, mode);
	assert.ok(start && command);
	await start({}, f.ctx);
	assert.equal(f.draw()[0], empty);
	await assert.rejects(command("off", f.ctx), /save fixture/u);
	assert.equal(store.orchestratorMode, false);
	assert.equal(f.draw()[0], "transcript");
	assert.equal(f.tick, undefined);
	await assert.rejects(command("on", f.ctx), /save fixture/u);
	assert.equal(store.orchestratorMode, true);
	assert.equal(f.draw()[0], empty);
	f.panel.shutdown();
});

test("missing host layout, draw errors and layout errors fail closed in separate sessions", (t) => {
	for (const fault of ["missing", "draw", "rows", "layout"] as const) {
		const f = fixture(t);
		if (fault === "missing") f.tui.layoutRoot = undefined;
		f.panel.setMode(true, f.ctx);
		if (fault === "draw" || fault === "rows") {
			f.fail(fault);
			assert.equal(f.draw()[0], "transcript");
		}
		if (fault === "layout") {
			const installed = f.tui.layoutRoot!;
			const layout = new VStack([installed]);
			const key = Symbol.for("@earendil-works/pi-tui/layout-node");
			Object.defineProperty(layout, key, { configurable: true, value() { throw new Error("layout inspection"); } });
			f.tui.layoutRoot = layout;
			f.advance();
			assert.equal(f.tui.layoutRoot, layout);
			delete (layout as unknown as Record<symbol, unknown>)[key];
			assert.equal(f.draw()[0], "transcript");
		}
		assert.equal(f.tick, undefined);
		assert.equal(f.clockStops, fault === "missing" ? 0 : 1);
		f.panel.setMode(false, f.ctx);
		f.panel.setMode(true, f.ctx);
		assert.equal(f.notices.length, 1);
		t.mock.restoreAll();
	}
});
