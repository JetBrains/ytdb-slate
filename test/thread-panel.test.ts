import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, Container, HStack, MouseRegion, ScrollView, Text, VStack, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createThreadPanelSession, renderThreadPanel, THREAD_PANEL_WIDGET } from "../extension/thread-panel.ts";
import type { ThreadOccupancy } from "../extension/threads.ts";
import { registerSlateMode } from "../extension/mode.ts";
import { SlateStore } from "../extension/state.ts";
import { EMPTY_WORKER_EXTENSION_SET } from "../extension/worker-extensions.ts";

import { panelViewport, renderLayoutFrame } from "./thread-panel-fixture.ts";
const empty = "No running threads.";
const shortHint = "Click a thread or [transcript] to read it";
const hint = shortHint + ", or its row for long descriptions";
const rule = (width: number) => {
	const text = width >= 80 ? hint : shortHint;
	return width < 46 ? "─".repeat(width) : "── " + text + " " + "─".repeat(width - text.length - 4);
};

test("separator aligns hints at 46 and 80 columns and has no target", () => {
	for (const entries of [[], running]) for (const width of [45, 46, 79, 80, 100]) {
		const targets: NonNullable<Parameters<typeof renderThreadPanel>[5]> = [];
		const draw = (rows: number) => renderThreadPanel({ running: entries, waiting: 0 }, now, width, rows,
			text => `[dim ${text}]`, targets, text => `[border ${text}]`);
		const actual = draw(15);
		const text = width >= 80 ? hint : shortHint;
		const separator = width < 46 ? `[border ${"─".repeat(width)}]` :
			`[border ──] [dim ${text}] [border ${"─".repeat(width - text.length - 4)}]`;
		assert.equal(actual.length, 4);
		assert.equal(actual.at(-1), separator);
		assert.equal(visibleWidth(renderThreadPanel({ running: entries, waiting: 0 }, now, width, 15).at(-1)!), width);
		assert.ok(targets.every(target => target.row < 3));
		assert.equal(draw(5).length, 1);
	}
});
const clean = (line: string) => stripTerminalSequences(line).replace(/[\u200e\u2066\u2069]/gu, "");
const examples = [
	["Read docs", 3865], ["Review diff", 491], ["Check output", 363], ["Check setup", 290],
	["Run tests", 196], ["Read config", 130], ["Read tests", 64], ["Check logs", 47],
] as const;
const now = 4_000_000;
const running = examples.map(([label, seconds], i) => ({ id: `t${21 + i}`, label, started: now - seconds * 1000 }));

test("panel keeps column order, count text, times and height", () => {
	const render = (list: typeof running, waiting: number, width: number, rows = 15) =>
		renderThreadPanel({ running: list, waiting }, now, width, rows).map(clean);
	assert.deepEqual(render(running.slice(0, 3), 0, 80), [
		"t21 1:04:25 Read docs", "t22 8:11 Review diff", "t23 6:03 Check output", rule(80),
	]);
	assert.deepEqual(render(running, 3, 80), [
		"t21 1:04:25 Read docs    | t24 4:50 Check setup     | t27 1:04 Read tests",
		"t22 8:11 Review diff     | t25 3:16 Run tests       | t28 0:47 Check logs",
		"t23 6:03 Check output    | t26 2:10 Read config     | 8 running, 3 waiting",
		rule(80),
	]);
	assert.deepEqual(render(running, 3, 60), [
		"t21 1:04:25 Read docs        | t24 4:50 Check setup",
		"t22 8:11 Review diff         | t25 3:16 Run tests",
		"t23 6:03 Check output        | 8 running, 3 waiting",
		rule(60),
	]);
	assert.deepEqual(render([], 0, 80), [empty, "", "", rule(80)]);
	assert.deepEqual(render(running, 3, 80, 10), [
		"t21 1:04:25 Read docs    | t23 6:03 Check output    | t25 3:16 Run tests",
		"t22 8:11 Review diff     | t24 4:50 Check setup     | 8 running, 3 waiting",
		rule(80),
	]);
});

test("panel matches the four design examples", () => {
	const task = [
		"Check the saved summary for the worker", "Run tests", "Read the transcript after a model switch",
		"Review the saved row", "Read settings", "Check output", "Check the final cost", "Read notes", "Review checks",
	];
	const draw = (width: number, n: number) => clean(renderThreadPanel({
		running: task.slice(0, n).map((label, i) => ({ id: "t" + (i + 1), label, started: now - 60_000 })),
		waiting: 0,
	}, now, width, 15)[0]!).split(" | ").map(s => s.trim());
	assert.deepEqual(draw(100, 3), ["t1 1:00 Check the saved summary for the worker"]);
	assert.deepEqual(draw(80, 4), ["t1 1:00 Check the saved summary for t…", "t3 1:00 Read the transcript after a m…"]);
	assert.deepEqual(draw(100, 4), ["t1 1:00 Check the saved summary for the worker", "t3 1:00 Read the transcript after a model switch"]);
	assert.deepEqual(draw(100, 9), ["t1 1:00 Check the saved summar…", "t4 1:00 Review the saved row", "t7 1:00 Check the final cost"]);
});

test("panel uses the maximum fitting entries and reserves its height at each size", () => {
	const list = Array.from({ length: 12 }, (_, i) => ({ id: `t${i + 1}`, label: "task", started: now }));
	for (let width = 20; width <= 130; width++) {
		const cols = width < 51 ? 1 : width < 78 ? 2 : 3;
		for (let height = 1; height <= 40; height++) {
			const limit = Math.min(3, Math.floor(height / 5));
			for (let n = 0; n <= 12; n++) for (let waiting = 0; waiting <= 3; waiting++) {
				const candidates = Array.from({ length: cols }, (_, i) => {
					const columns = i + 1;
					const places = columns * limit;
					const needsCount = waiting > 0 || n > places;
					return { columns, needsCount, shown: Math.max(0, Math.min(n, places - Number(needsCount))) };
				});
				const { columns, needsCount, shown } = candidates.reduce((best, next) => next.shown > best.shown ? next : best);
				const lines = renderThreadPanel({ running: list.slice(0, n), waiting }, now, width, height).map(clean);
				assert.equal(lines.length, limit + Number(height >= 6));
				assert.ok(lines.every(line => visibleWidth(line) <= width));
				if (height >= 6) assert.equal(lines[limit], rule(width));
				const used = limit === 0 ? 0 : Math.max(1, Math.ceil((shown + Number(needsCount)) / columns));
				assert.deepEqual(lines.slice(used, limit), Array<string>(limit - used).fill(""));
				const cells = lines.slice(0, limit).map(line => line.split(" | ").map(s => s.trim()));
				assert.equal(Math.max(...cells.map(row => row.length), 1), limit ? Math.max(1, Math.ceil((shown + Number(needsCount)) / used)) : 1);
				const byColumn = Array.from({ length: columns }, (_, i) => cells.map(row => row[i]).filter(Boolean)).flat();
				assert.deepEqual(byColumn.slice(0, shown).map(cell => cell!.split(" ")[0]), list.slice(0, shown).map(t => t.id));
				if (limit > 0 && needsCount) {
					const fullCount = waiting ? `${n} running, ${waiting} waiting` : `${n} running`;
					assert.equal(byColumn[shown], fullCount.length > width ? fullCount.slice(0, width - 1) + "…" : fullCount);
				}
			}
		}
	}
});

test("the separator uses its own style and fits even at one column", () => {
	const state = { running: [], waiting: 2 };
	const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;
	const border = (text: string) => `\x1b[90m${text}\x1b[39m`;
	assert.deepEqual(renderThreadPanel(state, now, 1, 4, dim, [], border), []);
	assert.deepEqual(renderThreadPanel(state, now, 1, 5, dim, [], border), [dim("…")]);
	assert.deepEqual(renderThreadPanel(state, now, 1, 6, dim, [], border), [dim("…"), border("─")]);
});

test("cell boundaries, complete times, hostile labels and no model or effort", () => {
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
	assert.deepEqual(render(7, { running: [list[1]!], waiting: 0 }), ["1 runn…", "", "", rule(7)]);
	assert.deepEqual(render(11, { running: [list[1]!], waiting: 0 }), ["t10 1:00:00", "", "", rule(11)]);
	const short = { ...list[1]!, label: "task" };
	assert.deepEqual(render(18, { running: [short], waiting: 0 }), ["t10 1:00:00 task", "", "", rule(18)]);
	assert.deepEqual(render(45, { running: [short], waiting: 0 }), ["t10 1:00:00 task", "", "", rule(45)]);
	assert.deepEqual(render(80, { running: list.slice(0, 2), waiting: 0 })[0]!.match(/t1 59:59/u)?.[0], "t1 59:59");
	assert.deepEqual(render(20, { running: list.slice(0, 2), waiting: 0 }).map(line => /^ *t\d+ /u.exec(line)?.[0].length),
		[4, 4, undefined, undefined]);
	assert.equal(renderThreadPanel({ running: list.slice(0, 1), waiting: 1 }, now, 130, 40)[1], "\u20661 running, 1 waiting\u2069");
});

test("eight columns keep both complete entries and their click areas", () => {
	const targets: NonNullable<Parameters<typeof renderThreadPanel>[5]> = [];
	const running = [{ id: "t9", label: "Check panel", started: 0 }, { id: "t10", label: "Read result", started: 590_000 }];
	assert.deepEqual(renderThreadPanel({ running, waiting: 0 }, 600_000, 8, 10, undefined, targets).map(clean),
		["t9 10:00", "t10 0:10", rule(8)]);
	assert.deepEqual(targets, [
		{ row: 0, start: 0, end: 8, id: "t9" },
		{ row: 1, start: 0, end: 8, id: "t10" },
	]);
});

test("panel skips an oversized identifier and keeps later entries", () => {
	const list = [
		{ id: "t123456789", label: "too wide", started: now },
		{ id: "t2", label: "task", started: now },
		{ id: "t3", label: "task", started: now },
	];
	assert.deepEqual(renderThreadPanel({ running: list, waiting: 0 }, now, 8, 15).map(clean),
		["t2 0:00", "t3 0:00", "3 runni…", rule(8)]);
});

test("vertical separator forms become slashes at each range border", () => {
	const ranges = [
		[0x2502, 0x2503], [0x2506, 0x2507], [0x250a, 0x250b], [0x251c, 0x252b], [0x253c, 0x254b],
		[0x254e, 0x254f], [0x2551], [0x255e, 0x2563], [0x256a, 0x256c],
		[0x2575], [0x2577], [0x2579], [0x257b], [0x257d], [0x257f], [0x2588, 0x2590], [0x2595],
		[0x1fb70, 0x1fb75], [0x1fb87, 0x1fb8b], [0x1fbaf],
		[0x2223], [0x2225], [0x23b8, 0x23b9], [0x23d0], [0x23fd], [0x2af4], [0x2afc], [0x2afe, 0x2aff],
		[0x239c], [0x239f], [0x23a2], [0x23a5], [0x23aa], [0x23ae], [0x2e3e],
		[0x2758, 0x275a], [0x2980], [0x2999],
		[0x007c], [0x00a6], [0x01c0, 0x01c1], [0x02c8], [0x02cc], [0x05c0], [0x07ca], [0x1175], [0x16c1], [0x2016], [0x20d2, 0x20d3],
		[0x2f01], [0x3163], [0x31d1], [0x4e28], [0xfe31, 0xfe33], [0xff5c], [0xffdc], [0xffe8],
	];
	const draw = (label: string) => clean(renderThreadPanel({ running: [{ id: "t1", label, started: now }], waiting: 0 }, now, 240, 15)[0]!);
	for (const [first, last = first] of ranges) {
		for (const point of new Set([first!, last!])) {
			assert.equal(draw(`a${String.fromCodePoint(point)}b`), "t1 0:00 a/b", point.toString(16));
		}
	}
	const ordinary = "lI1ا ━ ┄ ┈ ╌ ═ ╱ ╶ ▔ ░ 🭶 └ ┐ ┬ ┴ ╚ ╦ ╩ ╭ ⎿ ⫲ ㇚ → 🮷 🮸";
	assert.equal(draw(ordinary), "t1 0:00 " + ordinary);
});

test("ordinary brackets, media controls, operators and Hindi punctuation stay intact", () => {
	const label = "「設定」を『確認』［選択］ Play ⏭ pause ⏸ ⊢ [x] ⌈x⌉ हिन्दी। ⎡x⎤";
	const line = renderThreadPanel({ running: [{ id: "t1", label, started: now }], waiting: 0 }, now, 240, 15)[0]!;
	assert.equal(clean(line), "t1 0:00 " + label);
});

test("Korean vowels and final letters stay joined to the leading letter", () => {
	const oldKorean = "ᄒᆞᆫ".repeat(3);
	const extended = "\u1100\ud7b0\ud7cb";
	const label = oldKorean + " " + extended;
	const line = renderThreadPanel({ running: [{ id: "t1", label, started: now }], waiting: 0 }, now, 80, 15)[0]!;
	assert.equal(line, "\u2066t1 0:00 " + label + "\u2069");
	assert.equal(visibleWidth(label), 9);
});

test("only complete standard emoji stay joined when spacing characters disagree", () => {
	const draw = (label: string, width: number) => renderThreadPanel({ running: [
		{ id: "t1", label, started: now },
		{ id: "t2", label: "Normal entry", started: now },
		{ id: "t3", label: "Check output", started: now },
	], waiting: 0 }, now, width, 5)[0]!;
	const sum = (group: string) => [...group].reduce((total, point) => total + visibleWidth(point), 0);
	for (const [label, joined] of [["a🏽".repeat(30), "a🏽"], ["ൎ😀".repeat(12), "ൎ😀"]] as const) {
		const line = draw(label, 100);
		const prefix = line.slice(0, line.indexOf("|"));
		assert.equal(visibleWidth(prefix), 32, joined);
		assert.equal(sum(prefix), 32, joined);
		assert.match(clean(line), / \| t2 0:00 Normal entry +\| t3 0:00 Check output$/u);
	}
	const samples = "x 🏽 x\ufe0f 1️⃣ 🇹🇭 🇦🇦";
	const line = draw(samples, 240);
	const groups = /t1 0:00 (.*?)\u2069/u.exec(line)?.[1];
	assert.equal(groups, "x \u200e🏽 x 1️⃣ 🇹🇭 🇦\u200e🇦");
	const widths = [1, sum("🏽"), 1, 2, 2, sum("🇦🇦")];
	assert.deepEqual(groups.split(" ").map(visibleWidth), widths);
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
		], waiting: 0 }, now, 80, 5)[0]!;
		const prefix = line.slice(0, line.indexOf("|"));
		assert.equal([...prefix].reduce((sum, point) => sum + visibleWidth(point), 0), 39, hostile);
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
	assert.deepEqual(f.draw().slice(0, 5), [empty, "", "", rule(100), "transcript"]);
	const baseline = f.renders;
	f.advance();
	assert.equal(f.renders, baseline);
	f.setState({ running: [{ id: "t1", started: 1000, label: "Read tests" }], waiting: 0 });
	assert.equal(f.draw()[0], empty);
	f.advance();
	assert.equal(f.renders, baseline + 1);
	const active = f.draw();
	assert.match(active[0]!, /^t1 0:01 /u);
	assert.deepEqual(active.slice(1, 5), ["", "", rule(100), "transcript"]);
	f.setNow(2005);
	assert.match(f.draw()[0]!, /^t1 0:01 /u);
	f.advance(10);
	assert.equal(f.renders, baseline + 1);
	f.setNow(4990);
	assert.match(f.draw()[0]!, /^t1 0:01 /u);
	f.advance();
	assert.equal(f.renders, baseline + 2);
	assert.match(f.draw()[0]!, /^t1 0:04 /u);
	f.advance(5);
	assert.equal(f.renders, baseline + 2);
	f.setState({ running: [], waiting: 0 });
	f.advance();
	assert.equal(f.renders, baseline + 3);
	assert.deepEqual(f.draw().slice(0, 5), [empty, "", "", rule(100), "transcript"]);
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
	assert.deepEqual(f.draw().slice(0, 6), [empty, "", "", rule(100), "foreign", "transcript"]);
	const installed = f.tui.layoutRoot!;
	const after = new VStack([foreign, installed]);
	f.tui.layoutRoot = after;
	for (let i = 0; i < 2; i++) {
		f.advance();
		assert.deepEqual(f.draw().slice(0, 7), ["foreign", empty, "", "", rule(100), "foreign", "transcript"]);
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

test("foreign scroll view and plain container keep one panel without replacing the root", (t) => {
	const f = fixture(t);
	f.panel.setMode(true, f.ctx);
	const scroll = new ScrollView(f.tui.layoutRoot!);
	f.tui.layoutRoot = scroll;
	f.advance();
	assert.equal(f.tui.layoutRoot, scroll, "ScrollView root");
	assert.equal(f.draw().filter(line => line === empty).length, 1);
	assert.deepEqual(f.notices, []);

	const container = new Container();
	container.addChild(f.tui.layoutRoot!);
	f.tui.layoutRoot = container;
	f.advance();
	assert.equal(f.tui.layoutRoot, container, "Container root");
	assert.equal(f.draw().filter(line => line === empty).length, 1);
	assert.deepEqual(f.notices, []);
	f.panel.shutdown();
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

test("a new opaque wrapper around the panel keeps one panel at the top", (t) => {
	const f = fixture(t);
	f.panel.setMode(true, f.ctx);
	const old = f.tui.layoutRoot!;
	const root = new MouseRegion(old, () => undefined);
	f.tui.layoutRoot = root;
	for (let i = 0; i < 3; i++) {
		f.advance();
		assert.deepEqual(f.draw().slice(0, 5), [empty, "", "", rule(100), "transcript"]);
		assert.equal(f.draw().filter(line => line === empty).length, 1);
	}
	assert.equal(f.notices.length, 0);
	cyclePanel(f);
	f.panel.shutdown();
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
	f.advance();
	f.advance();
	assert.equal(f.draw().filter(line => line === empty).length, 1);
	assert.equal(f.notices.length, 0);
	assert.ok(!wrapped.render(100).map(clean).includes(empty));
	f.panel.shutdown();
});

test("known Pi layouts remount once, even with a new opaque wrapper", (t) => {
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
		f.advance();
		const once = f.tui.layoutRoot;
		f.advance();
		assert.equal(f.tui.layoutRoot, once, shape);
		assert.equal(f.draw().filter(line => line === empty).length, 1, shape);
		assert.equal(f.notices.length, 0, shape);
		f.panel.shutdown();
		t.mock.restoreAll();
	}
});

function assertOnePanel(f: ReturnType<typeof fixture>) {
	const lines = f.draw();
	assert.equal(lines[0], empty);
	assert.equal(lines.filter(line => line === empty).length, 1);
	assert.deepEqual(f.notices, []);
}

function cyclePanel(f: ReturnType<typeof fixture>) {
	f.panel.setMode(false, f.ctx);
	assert.ok(!f.draw().includes(empty));
	f.panel.setMode(true, f.ctx);
	assertOnePanel(f);
}

test("real Pi viewport remounts after a temporary foreign view and both restorations", (t) => {
	const chat = panelViewport();
	const f = fixture(t, "tui", "fullscreen", chat.root);
	f.panel.setMode(true, f.ctx);
	const originalStack = f.tui.layoutRoot!;
	cyclePanel(f);
	for (const restored of [chat.root, originalStack]) {
		f.tui.layoutRoot = new MouseRegion(new Text("temporary view", 0, 0), () => undefined);
		f.advance();
		assertOnePanel(f);
		assert.equal(f.draw()[4], "temporary view");
		cyclePanel(f);
		f.tui.layoutRoot = restored;
		f.advance();
		assertOnePanel(f);
		cyclePanel(f);
	}
	f.panel.shutdown();
});

test("real Pi viewport remounts after removal and nesting of mouse regions", (t) => {
	const chat = panelViewport();
	const wrap = (child: Component) => new MouseRegion(child, () => undefined);
	const f = fixture(t, "tui", "fullscreen", wrap(chat.root));
	f.panel.setMode(true, f.ctx);
	assertOnePanel(f);
	cyclePanel(f);
	f.tui.layoutRoot = chat.root;
	f.advance();
	assertOnePanel(f);
	cyclePanel(f);
	for (const depth of [1, 2]) {
		const stack: Component = f.tui.layoutRoot!;
		f.tui.layoutRoot = depth === 1 ? wrap(stack) : wrap(wrap(stack));
		for (let i = 0; i < 3; i++) {
			f.advance();
			assertOnePanel(f);
		}
		cyclePanel(f);
	}
	f.panel.shutdown();
});

test("ten consecutive missing parts end the panel without taking rows", (t) => {
	const chat = panelViewport();
	const f = fixture(t, "tui", "fullscreen", chat.root);
	const original = f.draw();
	f.panel.setMode(true, f.ctx);
	assertOnePanel(f);
	const retired: VStack[] = [];
	for (let i = 0; i < 9; i++) {
		f.tui.layoutRoot = chat.root;
		f.advance();
		assertOnePanel(f);
		const stack = f.tui.layoutRoot as VStack;
		assert.equal(stack.children.length, 2);
		assert.equal(stack.children[1], chat.root);
		retired.push(stack);
	}
	f.tui.layoutRoot = chat.root;
	f.advance();
	assert.equal(f.tui.layoutRoot, chat.root);
	assert.deepEqual(f.draw(), original);
	assert.equal(f.tick, undefined);
	assert.equal(f.clockStops, 1);
	assert.equal(f.notices.length, 1);
	for (const stack of retired) {
		f.tui.layoutRoot = stack;
		assert.deepEqual(f.draw(), original);
	}
	f.tui.layoutRoot = chat.root;
	f.panel.setMode(false, f.ctx);
	f.panel.setMode(true, f.ctx);
	f.advance();
	assert.equal(f.tick, undefined);
	assert.deepEqual(f.draw(), original);
	assert.equal(f.notices.length, 1);
});

test("a found part or a mode cycle resets consecutive misses", (t) => {
	const chat = panelViewport();
	const f = fixture(t, "tui", "fullscreen", chat.root);
	f.panel.setMode(true, f.ctx);
	const missNine = () => {
		for (let i = 0; i < 9; i++) {
			f.tui.layoutRoot = chat.root;
			f.advance();
			assertOnePanel(f);
		}
	};
	missNine();
	const found = f.tui.layoutRoot;
	f.advance();
	assertOnePanel(f);
	assert.equal(f.tui.layoutRoot, found);
	missNine();
	cyclePanel(f);
	missNine();
	f.panel.shutdown();
});

test("a parent measuring and drawing the stack preserves every foreign child", (t) => {
	const f = fixture(t);
	f.panel.setMode(true, f.ctx);
	const stack = f.tui.layoutRoot as VStack;
	stack.addChild(new Text("foreign added", 0, 0));
	let measured = 0;
	const parent: Component = {
		render(width) {
			measured = stack.render(width).length;
			return stack.render(width);
		},
		invalidate() {},
	};
	f.tui.layoutRoot = parent;
	const withPanel = [empty, "", "", rule(100), "transcript", "foreign added"];
	assert.deepEqual(f.draw().slice(0, 6), withPanel);
	assert.equal(measured, 6);
	f.advance();
	assert.deepEqual(f.draw().slice(0, 6), withPanel);
	assert.equal(measured, 2);
	f.panel.setMode(false, f.ctx);
	assert.deepEqual(f.draw().slice(0, 2), ["transcript", "foreign added"]);
	assert.equal(measured, 2);
	f.panel.setMode(true, f.ctx);
	assert.deepEqual(f.draw().slice(0, 6), withPanel);
	f.panel.shutdown();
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
	assert.match(f.draw()[0]!, /^No running threads\. +other$/u);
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

test("panel refresh paints the whole entry when only its clock color changes", t => {
	const f = fixture(t);
	const colors = { warning: "\x1b[33m", error: "\x1b[31m" };
	Object.assign(f.ctx.ui, { theme: { fg(slot: keyof typeof colors, text: string) {
		return colors[slot] ? colors[slot] + text + "\x1b[39m" : text;
	} } });
	const entry = { id: "t1", label: "Check state", started: 0, finalTimeMs: 1000 };
	f.setState({ running: [entry], waiting: 1 });
	f.panel.setMode(true, f.ctx);
	const raw = () => renderLayoutFrame(f.tui.layoutRoot, 100, 40, () => {}).lines[0]!;
	const normal = raw();
	assert.match(normal, /t1 0:01 Check state/u);
	for (const timeColor of ["warning", "error"] as const) {
		const before = f.renders;
		f.setState({ running: [{ ...entry, timeColor }], waiting: 1 });
		f.advance();
		assert.equal(f.renders, before + 1);
		const row = raw();
		assert.ok(row.includes(colors[timeColor] + "t1 0:01 Check state\x1b[39m"));
		assert.equal(clean(row), clean(normal));
		assert.equal(visibleWidth(row), visibleWidth(normal));
		f.advance();
		assert.equal(f.renders, before + 1);
	}
	f.panel.shutdown();
});

test("the active theme supplies the muted border color", (t) => {
	const f = fixture(t);
	const styled: Array<[string, string]> = [];
	Object.assign(f.ctx.ui, { theme: { fg(slot: string, text: string) {
		styled.push([slot, text]);
		return text;
	} } });
	f.panel.setMode(true, f.ctx);
	f.draw();
	assert.ok(styled.length > 0);
	assert.deepEqual(styled, [["borderMuted", "──"], ["borderMuted", "─".repeat(21)]]);
	f.panel.shutdown();
});

test("the real Pi viewport keeps the conversation and all three editor lines", (t) => {
	const editor = ["editor one", "editor two", "editor three"];
	const chat = panelViewport(new Text(editor.join("\n"), 0, 0));
	const f = fixture(t, "tui", "fullscreen", chat.root);
	f.panel.setMode(true, f.ctx);
	for (const height of [5, 6, 9, 10, 14, 15]) {
		f.tui.terminal.height = height;
		const frame = f.draw();
		assert.ok(frame.includes("transcript"), `conversation at height ${height}`);
		assert.deepEqual(frame.filter(line => editor.includes(line)), editor, `editor at height ${height}`);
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
		if (height >= 6) assert.equal(lines[limit], rule(78));
		assert.equal(lines[limit + Number(height >= 6)], "transcript");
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
	registerSlateMode(pi, store, { effectiveContextBudget: w => w },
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
