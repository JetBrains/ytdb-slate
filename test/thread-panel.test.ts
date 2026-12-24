import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, HStack, Spacer, Text, VStack, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createThreadPanelSession, renderThreadPanel, THREAD_PANEL_WIDGET } from "../extension/thread-panel.ts";
import type { ThreadOccupancy } from "../extension/threads.ts";
import { registerSlateMode } from "../extension/mode.ts";
import { SlateStore } from "../extension/state.ts";
import { EMPTY_WORKER_EXTENSION_SET } from "../extension/worker-extensions.ts";

import { panelViewport, renderLayoutFrame } from "./thread-panel-fixture.ts";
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

test("vertical separator forms become slashes at each range border", () => {
	const ranges = [
		[0x2502, 0x2503], [0x2506, 0x2507], [0x250a, 0x254b], [0x254e, 0x254f], [0x2551, 0x2570],
		[0x2575], [0x2577], [0x2579], [0x257b], [0x257d], [0x257f], [0x2588, 0x2590], [0x2595],
		[0x1fb70, 0x1fb75], [0x1fb7c, 0x1fb7f], [0x1fb87, 0x1fb8b], [0x1fb94], [0x1fbaf], [0x1fbb7, 0x1fbb8], [0x1cc90], [0x1ce13, 0x1ce15],
		[0x237f], [0x2385], [0x239b, 0x23ae], [0x23b8, 0x23b9], [0x23be, 0x23cc], [0x23d0], [0x23ed, 0x23ef], [0x23f8], [0x23fd],
		[0x2223, 0x2226], [0x22a2, 0x22a3], [0x22a6, 0x22af], [0x22d5], [0x22f3, 0x22f4], [0x22fb, 0x22fc],
		[0x2ade], [0x2ae2, 0x2ae6], [0x2aef, 0x2af0], [0x2af2, 0x2af6], [0x2afc], [0x2afe, 0x2aff],
		[0x2980], [0x298b, 0x2990], [0x2999, 0x299a], [0x29b6, 0x29b7], [0x29cf, 0x29d0], [0x29de], [0x2758, 0x275a], [0x2772, 0x2773],
		[0x007c], [0x00a6], [0x01c0, 0x01c3], [0x02c8], [0x02cc], [0x05c0], [0x07ca], [0x1175], [0x16c1], [0x2016], [0x20d2, 0x20d3],
		[0x2e20, 0x2e21], [0x2e3e], [0x2e55, 0x2e58], [0x2f01], [0x2f05], [0x300c, 0x300f], [0x3163], [0x31d1], [0x31da], [0x4e28], [0x4e85], [0xfe31, 0xfe34],
		[0xff3b], [0xff3d], [0xff5c], [0xff62, 0xff63], [0xffdc], [0xffe8],
	];
	const draw = (label: string) => clean(renderThreadPanel({ running: [{ id: "t1", label, started: now }], waiting: 0 }, now, 120, 15)[0]!);
	for (const [first, last = first] of ranges) {
		for (const point of new Set([first!, last!])) {
			assert.equal(draw(`a${String.fromCodePoint(point)}b`), "t1 0:00 a/b", point.toString(16));
		}
	}
	assert.equal(draw("lI1ا ━ ┄ ┈ ╌ ═ ╱ ╶ ▔ ░ 🭶"), "t1 0:00 lI1ا ━ ┄ ┈ ╌ ═ ╱ ╶ ▔ ░ 🭶");
});

test("normalization preserves decomposed syllables and accents", () => {
	const label = "한국어 기록".normalize("NFD") + " a\u030db\u030ec\u0329d\u0348";
	const line = renderThreadPanel({ running: [{ id: "t1", label, started: now }], waiting: 0 }, now, 80, 15)[0]!;
	assert.equal(clean(line), "t1 0:00 " + label.normalize("NFC"));
});

test("joined spacing characters cannot move adjacent entries", () => {
	for (const hostile of ["ൎ", "ᄀ"]) {
		const line = renderThreadPanel({ running: [
			{ id: "t1", label: hostile.repeat(200), started: now },
			{ id: "t3", label: "Check output", started: now },
		], waiting: 0 }, now, 80, 15)[0]!;
		const prefix = line.slice(0, line.indexOf("|"));
		assert.equal([...prefix].reduce((sum, point) => sum + visibleWidth(point), 0), 25, hostile);
		assert.match(clean(line), / \| t3 0:00 Check output$/u);
	}
	const label = "हिन्दी தமிழ் മലയാളം ภาษาไทย ພາສາລາວ 한국어 العربية 👩🏽‍💻 🇹🇭 ✈️";
	const line = renderThreadPanel({ running: [{ id: "t1", label, started: now }], waiting: 0 }, now, 240, 15)[0]!;
	assert.equal(line, "\u2066t1 0:00 " + label + "\u2069");
});

function fixture(t: TestContext, mode = "tui", initialMode = "fullscreen", chat: Component = new VStack([new Text("transcript", 0, 0)])) {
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

	const initial = chat;
	const tui = {
		mode: initialMode,
		stopped: false,
		layoutRoot: initial as Component | undefined,
		implicitScrollView: new Spacer(0) as Component,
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

test("renderer change accepts a fresh Pi layout with opaque leaves", (t) => {
	const old = panelViewport();
	const f = fixture(t, "tui", "fullscreen", old.root);
	f.panel.setMode(true, f.ctx);
	const wrapped = f.tui.layoutRoot!;
	assert.equal(f.draw()[0], empty);
	const replacement = panelViewport();
	f.tui.mode = "regular";
	f.tui.mode = "fullscreen";
	f.tui.layoutRoot = replacement.root;
	f.tui.implicitScrollView = replacement.transcript;
	f.advance();
	f.advance();
	assert.equal(f.draw().filter(line => line === empty).length, 1);
	assert.equal(f.notices.length, 0);
	assert.ok(!wrapped.render(100).map(clean).includes(empty));
	f.panel.shutdown();
});

test("known Pi layouts remount once and only a new opaque wrapper ends the panel", (t) => {
	for (const shape of ["direct", "older removed", "older restored", "new searchable", "new opaque", "changed regions", "new renderer"]) {
		const chat = panelViewport();
		const f = fixture(t, "tui", "fullscreen", chat.root);
		const foreign = new Text("foreign", 0, 0);
		const older = new VStack([foreign, chat.root]);
		if (shape.startsWith("older")) f.tui.layoutRoot = older;
		f.panel.setMode(true, f.ctx);
		assert.equal(f.draw().filter(line => line === empty).length, 1);
		const next = panelViewport();
		f.tui.layoutRoot = shape === "older restored" ? older
			: shape === "new searchable" ? new VStack([foreign, chat.root])
			: shape === "new opaque" ? { render: width => chat.root.render(width), invalidate() {} }
			: shape === "new renderer" ? next.root : chat.root;
		if (shape === "changed regions") chat.replace();
		if (shape === "new renderer") f.tui.implicitScrollView = next.transcript;
		f.advance();
		const once = f.tui.layoutRoot;
		f.advance();
		assert.equal(f.tui.layoutRoot, once, shape);
		assert.equal(f.draw().filter(line => line === empty).length, shape === "new opaque" ? 0 : 1, shape);
		assert.equal(f.notices.length, shape === "new opaque" ? 1 : 0, shape);
		f.panel.shutdown();
		t.mock.restoreAll();
	}
});

test("off and timer remount preserve foreign children added to Slate's stack", (t) => {
	const chat = panelViewport();
	const f = fixture(t, "tui", "fullscreen", chat.root);
	f.panel.setMode(true, f.ctx);
	const first = f.tui.layoutRoot as VStack;
	first.addChild(new Text("foreign added", 0, 0));
	f.panel.setMode(false, f.ctx);
	assert.ok(f.tui.layoutRoot === first, "mode off keeps the changed stack");
	assert.ok(f.draw().includes("foreign added"));
	assert.ok(!f.draw().includes(empty));
	f.panel.setMode(true, f.ctx);
	const second = f.tui.layoutRoot as VStack;
	second.removeChild(second.children[0]!);
	second.addChild(new Text("foreign after removal", 0, 0));
	f.advance();
	assert.notEqual(f.tui.layoutRoot, second);
	assert.equal(f.notices.length, 0);
	assert.equal(f.draw().filter(line => line === empty).length, 1);
	f.panel.shutdown();
	assert.equal(f.tui.layoutRoot, second);
	assert.ok(f.draw().includes("foreign added"));
	assert.ok(f.draw().includes("foreign after removal"));
	assert.ok(!f.draw().includes(empty));
});

for (const hidden of [false, true]) test(`timer compares at drawn width (hidden: ${hidden})`, (t) => {
	const f = fixture(t);
	f.panel.setMode(true, f.ctx);
	let shown = true;
	f.tui.layoutRoot = new HStack([
		{ component: f.tui.layoutRoot!, basis: 50, shrink: 0, visible: () => shown },
		{ component: new Text("other", 0, 0), basis: 50, shrink: 0 },
	]);
	assert.match(f.draw()[0]!, /No threads .*…/u);
	const before = f.renders;
	if (hidden) {
		shown = false;
		f.setState({ running: [], waiting: 2 });
	}
	for (let i = 0; i < 4; i++) {
		f.advance();
		assert.ok(!f.draw().some(line => line.includes("waiting")));
	}
	assert.equal(f.renders, before + Number(hidden));
	if (hidden) {
		shown = true;
		assert.match(f.draw()[0]!, /0 running, 2 waiting/u);
		f.advance();
		assert.equal(f.renders, before + 1);
	}
	f.panel.shutdown();
});

test("resize draws with current height and a wide count reduces the column count", (t) => {
	const f = fixture(t);
	f.tui.terminal.columns = 78;
	f.setState({ running, waiting: 123_456_789 });
	f.setNow(now);
	f.panel.setMode(true, f.ctx);
	for (let height = 1; height <= 40; height++) {
		f.tui.terminal.height = height;
		const limit = Math.min(3, Math.floor(height / 5));
		const lines = f.draw();
		const panel = lines.slice(0, limit);
		assert.ok(panel.every(line => line.split(" | ").length === 2));
		if (limit) assert.match(panel.at(-1)!, / \| 8 running, 123456789 waiting$/u);
		assert.equal(panel.flatMap(line => [...line.matchAll(/t\d+ /gu)]).length, Math.max(0, 2 * limit - 1));
		assert.equal(lines[limit], "transcript");
	}
	f.panel.shutdown();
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
