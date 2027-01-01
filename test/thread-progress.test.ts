import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ThreadProgress, threadModeWarning } from "../extension/thread-progress.ts";
import { ActionDisplayProgress, renderThreadResult } from "../extension/render.ts";
import { visibleWidth } from "@earendil-works/pi-tui";

const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };

test("one timer delivers the latest snapshot without another event and stops at the end", t => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const sent: { lines: string[] }[] = [];
	const snapshot = (...lines: string[]) => () => ({ lines });
	const progress = new ThreadProgress<{ lines: string[] }>(value => sent.push(value), () => assert.fail("unexpected warning"), Date.now);
	progress.update(snapshot("waiting"));
	progress.update(snapshot("waiting", "running"));
	t.mock.timers.tick(999);
	assert.deepEqual(sent, [{ lines: ["waiting"] }]);
	progress.update(snapshot("waiting", "running", "worker response"));
	t.mock.timers.tick(1);
	assert.deepEqual(sent[1], { lines: ["waiting", "running", "worker response"] });
	progress.update(snapshot("another tool"));
	progress.update(snapshot("done"), true);
	assert.deepEqual(sent.map(value => value.lines.at(-1)), ["waiting", "worker response", "done"]);
	progress.update(snapshot("late"));
	t.mock.timers.tick(10_000);
	assert.equal(sent.length, 3);
});

test("closing clears a pending update", t => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
		const sent: string[] = [];
		const progress = new ThreadProgress(value => sent.push(String(value)), () => false, Date.now);
		progress.update(() => "waiting");
		progress.update(() => "running");
		const handle = t.mock.method(globalThis, "clearTimeout");
		progress.close();
		assert.ok(handle.mock.calls[0]?.arguments[0]);
		t.mock.timers.tick(1000);
		progress.update(() => "cancelled", true);
		t.mock.timers.tick(1000);
		assert.deepEqual(sent, ["waiting"]);
});

test("a pending timer does not keep a child alive", () => {
	const module = new URL("../extension/thread-progress.ts", import.meta.url);
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
		import { ThreadProgress } from ${JSON.stringify(module.href)};
		const progress = new ThreadProgress(console.log, () => {});
		progress.update(() => "first");
		progress.update(() => "pending");
	`], { timeout: 3000, encoding: "utf8" });
	assert.equal(child.status, 0, String(child.error ?? child.stderr));
	assert.equal(child.stdout, "first\n");
});

test("a timer callback failure becomes one warning and the next change carries it", t => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const sent: string[] = [];
	const warnings: unknown[] = [];
	let fail = true;
	const problem = new Error("update failed");
	const progress = new ThreadProgress(value => {
		if (value === "running" && fail) throw problem;
		sent.push(String(value));
	}, error => {
		if (warnings.includes(error)) return false;
		warnings.push(error);
		return true;
	}, Date.now);
	progress.update(() => "waiting");
	progress.update(() => warnings.length > 0 ? "warned" : "running");
	t.mock.timers.tick(1000);
	assert.deepEqual(warnings, [problem]);
	assert.deepEqual(sent, ["waiting"]);
	fail = false;
	t.mock.timers.tick(1000);
	assert.deepEqual(sent, ["waiting"]);
	progress.update(() => warnings.length > 0 ? "warned" : "running");
	assert.deepEqual(sent, ["waiting", "warned"]);
	progress.close();
});

test("the live preview accepts complete text and tool starts and bounds the saved answer", () => {
	const display = new ActionDisplayProgress();
	display.previewMessage([{ type: "thinking", text: "hidden thought" }, { type: "text", text: "one\ntwo" }]);
	display.previewTool("read", { path: "file", offset: "hidden offset" });
	display.previewTool("read", { path: "another", offset: "hidden offset" });
	display.previewTool("grep", { path: "folder", pattern: "a\tb" });
	display.previewTool("tool", { id: "hidden identifier", unknown: "hidden argument" });
	assert.equal(display.previewText(), "one\ntwo\nread: file\nread: another\ngrep: a   b\ntool");
	display.finalAnswer({ stopReason: "stop", content: [{ type: "text", text: "code\tend" }] });
	assert.equal(display.details().displayAnswer, "code   end");
	for (const stopReason of ["error", "aborted", "stop"]) {
		display.finalAnswer({ stopReason, content: [{ type: "text", text: "not final" }, { type: "toolCall" }] });
		assert.equal(display.details().displayAnswer, "");
		if (stopReason !== "stop") {
			display.finalAnswer({ stopReason, content: [{ type: "text", text: "not final" }] });
			assert.equal(display.details().displayAnswer, "");
		}
	}
	const end = "😀".repeat(33_000) + "end";
	display.finalAnswer({ stopReason: "stop", content: [{ type: "text", text: end + "\n".repeat(70_000) }] });
	const details = display.details();
	assert.equal(details.displayPreview, undefined);
	assert.equal(details.displayAnswer?.length, 65_535);
	assert.doesNotMatch(details.displayAnswer!, /[\ud800-\udfff]/u);
	assert.ok(details.displayAnswer?.endsWith("😀end"));
	assert.equal(display.previewText().startsWith("one\ntwo"), true);
});

for (const shape of ["single block", "many blocks"] as const) {
	test(`preview and answer bound cleaning and joining for a large ${shape}`, t => {
		const suffix = "x".repeat(67_000) + "\tvisible end";
		const input = shape === "single block"
			? [{ type: "text", text: "x".repeat(500_000) + suffix + "\n".repeat(70_000) }]
			: Array.from({ length: 100 }, (_, index) => ({ type: "text", text: index === 99 ? suffix : "x".repeat(67_000) }));
		const display = new ActionDisplayProgress();
		const replace = String.prototype.replace;
		const join = Array.prototype.join;
		const trimEnd = String.prototype.trimEnd;
		const overLimit: number[] = [];
		const record = (size: number) => { if (size > 200_000) overLimit.push(size); };
		const copies = [
			t.mock.method(String.prototype, "replace", function (this: string, ...args: Parameters<typeof replace>) {
				record(this.length);
				return replace.apply(this, args);
			}),
			t.mock.method(String.prototype, "trimEnd", function (this: string) {
				record(this.length);
				return trimEnd.call(this);
			}),
		];
		Array.prototype.join = function (this: unknown[], separator?: string) {
			record(this.reduce<number>((sum, item) => sum + (typeof item === "string" ? item.length : 0), 0));
			return join.call(this, separator);
		};
		try {
			display.previewMessage(input);
			assert.equal(display.previewText(), shape === "single block" ? "\n".repeat(65_536) : suffix.replace("\t", "   ").slice(-65_536));
			display.finalAnswer({ stopReason: "stop", content: input });
			assert.equal(display.details().displayAnswer, suffix.replace("\t", "   ").slice(-65_536));
			display.previewTool("grep", { pattern: "x".repeat(500_000) + "pattern end" });
			assert.ok(display.previewText().startsWith("grep: "));
			assert.ok(display.previewText().endsWith("pattern end"));
		} finally {
			Array.prototype.join = join;
			for (const copy of copies) copy.mock.restore();
		}
		assert.deepEqual(overLimit, []);
	});
}

test("saved values cannot add Slate lines and each marked line fits", () => {
	const hostile = "\n\t\u2028\u2029\u001b]52;\u0007";
	const joined = "क्".repeat(90) + "क";
	const fields = { threadName: "thread name" + hostile + joined, displayStatus: "failed", done: true,
		displayReason: "reason" + hostile + "forged reason " + joined, displayAnswer: "answer\n⚠ forged answer\n" + joined + hostile,
		warnings: ["warn" + hostile + "forged warning " + joined, "other warning"], threadId: "t1" + hostile + joined,
		type: "reviewer", episodeId: "e1" + hostile + joined,
		displaySelectedModel: "model" + hostile + joined, displayTotalCost: "≥$1" + hostile + joined };
	const row = renderThreadResult({ details: JSON.parse(JSON.stringify(fields)) }, { expanded: true, threadDevMode: true }, theme);
	for (const width of [40, 80, 1, 2]) {
		const lines = row.render(width);
		assert.ok(lines.every(line => visibleWidth(line) <= width));
		assert.doesNotMatch(lines.join("\n").replaceAll("\u001b[0m", ""), /[\t\u001b\u0007\u2028\u2029]/u);
		assert.equal(lines.filter(line => line.startsWith("⚠ forged")).length, 0);
		assert.ok(lines.some(line => line.startsWith("│")));
		if (width === 1) assert.ok(lines.filter(line => line.startsWith("│")).every(line => line === "│"));
	}
	const wide = row.render(1000).map(line => line.trimEnd());
	assert.match(wide[0]!, /^reviewer, model.*, \$1/u);
	assert.match(wide[2]!, /^  reason +\]52;forged reason /u);
	assert.deepEqual(wide.slice(3, 6), ["Last complete report or last worker text:", "│answer", "│⚠ forged answer"]);
	assert.match(wide.at(-1)!, /^⚠ other warning/u);
	assert.doesNotMatch(wide.join("\n"), /thread ID:|selected model:|episode ID:|total cost:|≥/u);
	const legacy = renderThreadResult({ details: { done: true, status: "ok", ranModel: "physical", episodeId: "e1" } }, { expanded: true }, theme);
	assert.deepEqual(legacy.render(100).map(line => line.trimEnd()), ["✓ successful"]);
	const noAnswer = renderThreadResult({ details: { done: true, status: "ok", displayAnswer: "" } }, { expanded: true }, theme);
	assert.equal(noAnswer.render(100)[1]?.trimEnd(), "The worker gave no final answer.");
	const sameAnswer = renderThreadResult({ details: { done: true, status: "ok", displayAnswer: "The worker gave no final answer." } }, { expanded: true }, theme);
	assert.deepEqual(sameAnswer.render(100).map(line => line.trimEnd()), [
		"✓ successful", "Last complete report or last worker text:", "│The worker gave no final answer.",
	]);
});

test("a failed expanded row uses the failed tool or a plain fallback", () => {
	for (const displayFailure of ["Tool failed: read", undefined]) {
		const result = { details: { displayStatus: "failed", displayReason: "", displayFailure } };
		const view = renderThreadResult(result, { expanded: true }, theme).render(80);
		assert.deepEqual(view.map(line => line.trim()), ["✗ failed", displayFailure ?? "Action failed."]);
	}
});

test("a cancelled row with two explicit reasons keeps both", () => {
	const result = { details: { displayStatus: "cancelled", displayStatusReason: "first reason", displayReason: "second reason" } };
	const view = renderThreadResult(result, { expanded: true }, theme).render(80);
	assert.deepEqual(view.map(line => line.trim()), ["✗ cancelled",
		"Stopped by the user or by the end of the session.", "first reason", "second reason"]);
});

test("the regular-mode warning uses the current terminal and a mark in any branch", { timeout: 3000 }, async () => {
	let sessionId = "resume-session";
	let mode: string | undefined = "fullscreen";
	let reads = 0;
	let failSave = false;
	let failNotify = false;
	const notified: [string, string][] = [];
	const entries: unknown[] = [];
	const widgets = new Map<string, unknown>([["slate-summary", true]]);
	const pi = { appendEntry(customType: string, data: string) {
		if (failSave) throw new Error("disk failure");
		entries.push({ type: "custom", customType, data });
	} } as unknown as ExtensionAPI;
	const context = {
		mode: "tui", hasUI: true, sessionManager: { getSessionId: () => sessionId, getEntries: () => [...entries] },
		ui: { notify(message: string, level: string) {
			notified.push([message, level]);
			if (failNotify) throw new Error("notification failure");
		}, setWidget(key: string, factory?: (tui: { mode: string }) => { render(): string[] }) {
			if (!factory) { widgets.delete(key); return; }
			reads++;
			if (!mode) throw new Error("terminal unavailable");
			const component = factory({ mode });
			assert.deepEqual(component.render(), []);
			widgets.set(key, component);
		} },
	};
	const check = (overrides = {}) => threadModeWarning(pi, { ...context, ...overrides } as unknown as ExtensionContext);
	assert.equal(check(), undefined);
	mode = undefined;
	assert.equal(check(), undefined);
	assert.deepEqual([...widgets.keys()], ["slate-summary"]);
	mode = "regular";
	for (const other of ["rpc", "print", "json"]) assert.equal(check({ mode: other }), undefined);
	assert.equal(reads, 2);
	await Promise.all([Promise.resolve().then(() => check()), Promise.resolve().then(() => check())]);
	const message = 'pi uses the regular display mode. When a part of a thread row outside the visible area changes, pi clears the terminal history and prints the session again. The screen can flicker and the scroll position can move. To avoid this, set "tuiMode" to "fullscreen" in the pi settings.';
	check();
	assert.deepEqual(notified, [[message, "warning"]]);
	assert.equal(reads, 3);
	sessionId = "fork-session";
	check();
	sessionId = "unsaved-session";
	failSave = true;
	failNotify = true;
	check();
	check();
	assert.deepEqual(notified, Array.from({ length: 3 }, () => [message, "warning"]));
	assert.equal(entries.length, 2);
	assert.deepEqual([...widgets.keys()], ["slate-summary"]);
});
