import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { compressEpisode, createCompletedFactRecorder } from "../extension/episodes.ts";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { slateLogRequest } from "../extension/slate-log.ts";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, Text, TuiMainScreen, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import slateExtension from "../extension/index.ts";
import { createHandoffTool, createThreadLookupTools, registerSlateTools } from "../extension/tools.ts";
import { RECORD_WRITE_REASONS } from "../extension/record-admission.ts";
import { registerSlateMode } from "../extension/mode.ts";
import { sanitizeThreadDevMode, SlateStore } from "../extension/state.ts";
import type { ThreadManager } from "../extension/threads.ts";
import { EMPTY_WORKER_EXTENSION_SET } from "../extension/worker-extensions.ts";
import { ActionDisplayProgress, createTranscriptClick, protectDisplay, recordDisplay, renderCompactCall, renderCompactResult } from "../extension/render.ts";
import { createToolHtmlRenderer } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/tool-renderer.js";
import { ToolExecutionComponent } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/tool-execution.js";
import { fileURLToPath } from "node:url";
import { loadThemeFromPath, setThemeInstance, theme as piTheme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
const forbidden = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufff9-\ufffb]/;
const hostile = '\x1b]52;c;YQ==\x07\x1b]8;;https://evil.test\x1b\\link\x1b]8;;\x1b\\\x1b[31m\x00\x01\x08\x0b\x0c\x1f\x7f\x9d52;c;x\x9c\x9b31m\u061c\u200e\u200f\u202a\u202e\u2066\u2069\ufff9\ufffa\ufffb';
const links = '[trusted](https://evil.test/path) <https://evil.test/auto>';
const tools = ["thread", "threads", "episode", "slate_change"];

test("the step precedes status and is only drawn in a running thread", () => {
  const args = { name: "name", description: "Task description" };
  const label = "\u0300\u200D🧪\n✗ name failed " + hostile + "漢".repeat(120);
  for (const expanded of [false, true]) {
    const context = { args, expanded, isPartial: true };
    assert.equal(output(renderCompactCall("thread", args, theme, context)), "thread Task description");
    const running = { threadName: args.name, done: false, displayStatus: "running", displayActivity: "Tool: read" };
    for (const [details, partial] of [
      [{ ...running, displayStep: label }, true],
      [running, true],
      [{ ...running, displayStatus: "waiting", displayStep: label }, true],
      [{ ...running, displayStep: label }, false],
      [{ ...running, done: true, displayStatus: "successful", displayStep: label }, false],
      [{ ...running, displayStatus: "cancelled", displayStep: label }, false],
    ] as const) {
      const result = { details };
      const component = renderCompactResult("thread", result, { expanded, isPartial: partial }, theme);
      const lines = component.render(80).map(line => line.trimEnd());
      const live = partial && details.displayStatus === "running" && "displayStep" in details;
      if (live) {
        assert.match(lines[0]!, /^Step: .*name failed/);
        assert.match(lines.at(-1)!, /^⏳ running$/);
        assert.doesNotMatch(lines.join("\n"), /Tool: read|^✗/mu);
      } else {
        assert.doesNotMatch(lines.join("\n"), /Step:|name failed/u);
        if (details === running && !expanded) assert.match(lines.join("\n"), /Tool: read/);
      }
      for (const width of [1, 2, 5, 40, 80]) {
        const rendered = component.render(width);
        assert.ok(rendered.every(line => visibleWidth(line) <= width && !forbidden.test(stripTerminalSequences(line))), JSON.stringify({ width, rendered }));
        assert.doesNotMatch(rendered.join("\n"), /\u200d/u);
      }
    }
  }
});
test("wrapped Slate rows keep Thai and Lao vowels on one line", () => {
  for (const [sentence, vowel, parts] of [
    ["ฉันกำลังทำงานและจำคำนี้ได้", "ำ", "ํา"],
    ["ຂ້ອຍກຳລັງເຮັດວຽກແລະຈື່ຄຳນີ້", "ຳ", "ໍາ"],
  ] as const) {
    const running = { displayStatus: "running", done: false };
    const options = { expanded: true, isPartial: true };
    const step = renderCompactResult("thread", { details: { ...running, displayStep: sentence } }, options, theme);
    const preview = renderCompactResult("thread", { details: { ...running, displayPreview: sentence } }, options, theme);
    const episode = renderCompactResult("episode", { content: [{ type: "text", text: sentence }], details: {} }, options, theme);
    for (const width of [8, 9, 10, 11, 12, 16, 20, 40]) {
      for (const [name, component] of [["step", step], ["preview", preview], ["episode", episode]] as const) {
        const rendered = component.render(width);
        const lines = rendered.map(line => stripTerminalSequences(line).replace(/^│/u, "").trim());
        const label = `${name} at ${width} columns: ${lines.join(" / ")}`;
        assert.ok(rendered.every(line => visibleWidth(line) <= width), label);
        const visibleVowels = lines.reduce((count, line) => count + line.split(parts).length - 1, 0);
        assert.equal(visibleVowels, sentence.split(vowel).length - 1, label);
        assert.ok(lines.join("").includes(sentence.replaceAll(vowel, parts)), label);
      }
    }
  }
});

test("the marked preview wraps a flag and vowel before clipping", () => {
  for (const [flag, vowel, parts] of [["🇹🇭", "ำ", "ํา"], ["🇱🇦", "ຳ", "ໍາ"]]) {
    const preview = renderCompactResult("thread", {
      details: { displayStatus: "running", displayPreview: `x${flag}${vowel}` },
    }, { expanded: true, isPartial: true }, theme);
    const marked = (width: number) => preview.render(width).filter(line => line.startsWith("│")).map(line => line.trimEnd());
    assert.deepEqual(marked(4), ["│x", `│${flag}${parts}`]);
    for (const width of [1, 2, 3]) {
      const lines = marked(width);
      assert.ok(lines.length > 0);
      assert.ok(lines.every(line => visibleWidth(line) <= width));
      assert.doesNotMatch(lines.join(""), new RegExp(`[${parts}]`, "u"));
    }
    assert.ok(marked(3).includes("│…"));
  }
});

test("Unicode spaces cannot indent a wrapped step like a warning", () => {
  for (const width of [40, 80]) {
    const context = { expanded: false, isPartial: true, threadDevMode: true };
    const details = { threadName: "name", displayStatus: "running", displayWarning: true, displayWarningSummary: "Review this" };
    const render = (step: string) => renderCompactResult("thread", { details: { ...details, displayStep: step } }, context, theme)
      .render(width).map(line => line.trimEnd());
    for (const space of ["\u00a0", "\u2003", "\u2800", "\u202f"]) {
      const prefix = "x".repeat(width - 7);
      const lines = render(prefix + space + "⚠ Review this");
      assert.deepEqual(lines, render(prefix + " ⚠ Review this"));
      assert.ok(lines.includes("  ⚠ Review this"));
      const status = lines.findIndex(line => line.endsWith("⏳ running"));
      assert.ok(status > 0);
      assert.ok(lines.slice(0, status).every(line => !lines.slice(status).includes(line)));
    }
  }
});

function output(component: { render(width: number): readonly string[] }, width = 120) {
  return component.render(width).map((line) => line.trimEnd()).join("\n");
}

for (const tool of tools) {
  test(`${tool} protects every call and result view without changing evidence`, () => {
    const args = { name: `name\r\n\t${hostile}`, action: hostile, task: `${hostile}${links}`, context: [hostile], model: hostile };
    const lines = Array.from({ length: 20 }, (_, n) => `progress-${n} ${hostile}`);
    const result = { content: [{ type: "text", text: `${hostile}${links}\nFULL RESULT` }], details: {
      threadName: args.name, done: false, status: "failed", lines,
      displayActivity: hostile, displayFailure: hostile, warnings: [hostile], extra: hostile,
      displayAnswer: `${hostile}${links}\nFINAL ANSWER`, ...(tool === "thread" ? { displayFailureReason: `Reason ${hostile}` } : {}),
    } };
    const before = JSON.stringify({ args, result });
    for (const expanded of [false, true]) {
      for (const isPartial of [false, true]) {
        for (const width of [40, 120]) {
          const call = output(renderCompactCall(tool, args, theme, { expanded, isPartial }), width);
          const rendered = output(renderCompactResult(tool, result, { expanded, isPartial }, theme, { isError: true }), width);
          assert.doesNotMatch(call + rendered, forbidden);
          assert.match(rendered, /failed/);
          assert.doesNotMatch(rendered, /running/);
          if (!expanded) {
            assert.doesNotMatch(call, /FULL RESULT|trusted|model|task|progress-/);
            assert.doesNotMatch(rendered, /FULL RESULT|trusted|progress-/);
          } else if (tool === "thread") {
            assert.doesNotMatch(call, /trusted|model|task/);
            assert.doesNotMatch(rendered, /FULL RESULT|progress-/);
            assert.match(rendered.replace(/[\n│]/g, ""), /https:\/\/evil\.test\/auto/);
            assert.match(rendered, /^│FINAL ANSWER/m);
          } else {
            // Destination remains literal text, not an OSC 8 terminal hyperlink.
            assert.match(call.replace(/\n/g, ""), /https:\/\/evil\.test\/path/);
            assert.match(rendered.replace(/\n/g, ""), /https:\/\/evil\.test\/auto/);
            assert.match(rendered, /FULL RESULT/);
            assert.match(rendered, /progress-0/);
            assert.match(rendered, /progress-19/);
          }
        }
      }
    }
    assert.equal(JSON.stringify({ args, result }), before);
  });

  test(`${tool} handles missing and malformed result details and arguments`, () => {
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    const throwing = { get name(): string { throw new Error(hostile); }, get details(): never { throw new Error(hostile); } };
    for (const value of [undefined, null, 42, "bad", [], cyclic, throwing, { content: [null, { type: "text", text: 42 }], details: { lines: 42 } }]) {
      for (const expanded of [false, true]) {
        const call = output(renderCompactCall(tool, value, theme, { expanded }));
        const result = output(renderCompactResult(tool, value, { expanded }, theme, { isError: true }));
        assert.doesNotMatch(call + result, forbidden);
        assert.match(result, /failed|invalid display data/);
        assert.doesNotMatch(result, /running/);
      }
    }
    assert.match(output(renderCompactResult(tool, { content: [{ type: "text", text: `Error: ${hostile}failure` }] }, { expanded: false }, theme, { isError: true })), /failure/);
    assert.doesNotMatch(output(renderCompactResult(tool, {}, { expanded: false }, theme)), /running/);
  });
}


test("record display limits the label and handles invalid display inputs", () => {
  const display = recordDisplay("slate_log", () => true);
  const title = "T".repeat(60) + "FULL TITLE TAIL";
  const append = { action: "append", type: "evidence", track: "3.2", title, body: "PRIVATE BODY" };
  assert.equal(output(display.renderCall(append, theme)), `slate_log append track 3.2 evidence ${"T".repeat(60)}`);
  assert.match(output(display.renderCall(append, theme, { expanded: true })), /FULL TITLE TAIL[\s\S]*PRIVATE BODY/);
  assert.equal(output(display.renderCall({ action: "create", track: 3 }, theme)), "slate_log create track 3");
  assert.equal(output(display.renderCall({ action: "hash", context: "PRIVATE NOTE" }, theme)), "slate_log hash root log");
  assert.match(output(display.renderCall({ ...append, track: "03" }, theme)), /invalid display data/);
  assert.equal(output(display.renderResult({ details: { name: "track-3.2-research-log.md" } }, { expanded: false }, theme)), "✓ track-3.2-research-log.md");
});

const logDisplay = recordDisplay("slate_log", args => Check(slateLogRequest, args));
const statusSchema = Type.Object({ content: Type.String() }, { additionalProperties: false });
const statusDisplay = recordDisplay("slate_status", args => Check(statusSchema, args));
const streaming = { argsComplete: false, executionStarted: false, isPartial: true };

const appendPrefix = { action: "append", type: "evidence", title: "PRIVATE NOTE" };
const hashPrefix = { action: "hash", file: "research-log.md", expected: "a".repeat(64) };
const cases = [
  { action: "append", tool: "slate_log", display: logDisplay, snapshots: [
    [{}, ""],
    [{ action: "app" }, ""],
    [appendPrefix, ""],
    [{ ...appendPrefix, body: "Hel" }, "append root log evidence PRIVATE NOTE"],
    [{ ...appendPrefix, body: "Hello" }, "append root log evidence PRIVATE NOTE"],
  ] },
  { action: "create", tool: "slate_log", display: logDisplay, snapshots: [
    [{}, ""],
    [{ action: "create" }, ""],
    [{ action: "create", track: "3" }, "create track 3"],
    [{ action: "create", track: "3." }, ""],
    [{ action: "create", track: "3.2" }, "create track 3.2"],
  ] },
  { action: "hash", tool: "slate_log", display: logDisplay, snapshots: [
    [{}, ""],
    [{ action: "hash" }, ""],
    [hashPrefix, ""],
    [{ ...hashPrefix, context: "Rev" }, "hash root log"],
    [{ ...hashPrefix, context: "Reviewed" }, "hash root log"],
  ] },
  { action: "status", tool: "slate_status", display: statusDisplay, snapshots: [
    [{}, ""],
    [{ content: "Upd" }, "status.md"],
    [{ content: "Updated" }, "status.md"],
  ] },
] as const;

for (const { action, tool, display, snapshots } of cases) {
  test(`record ${action} renders each streaming argument snapshot`, () => {
    for (const expanded of [false, true]) {
      for (const [args, label] of snapshots) {
        const actual = output(display.renderCall(args, theme, { ...streaming, expanded }));
        const expected = label ? `${tool} ${label}` : tool;
        assert.doesNotMatch(actual, /invalid display data/);
        assert.equal(actual, expanded && label ? `${expected}\n${JSON.stringify(args, null, 2)}` : expected);
      }
    }
  });
}

test("record calls hide invalid arguments during streaming and keep the error outside streaming", () => {
  const invalidCalls = [
    ["slate_log", logDisplay, appendPrefix],
    ["slate_log", logDisplay, { ...appendPrefix, body: "Complete", track: "03" }],
    ["slate_status", statusDisplay, { content: "PRIVATE", extra: true }],
  ] as const;
  const nonStreaming = [
    { argsComplete: true, executionStarted: false, isPartial: true },
    { argsComplete: false, executionStarted: true, isPartial: true },
    { argsComplete: true, executionStarted: true, isPartial: true },
    { argsComplete: true, executionStarted: true, isPartial: false },
    { argsComplete: false, executionStarted: true, isPartial: false },
    { argsComplete: false, executionStarted: false, isPartial: false },
    { expanded: true },
  ];
  for (const [tool, display, args] of invalidCalls) {
    const error = `✗ ${tool}: invalid display data`;
    assert.equal(output(display.renderCall(args, theme)), error);
    for (const context of nonStreaming) {
      assert.equal(output(display.renderCall(args, theme, { ...context, expanded: true })), error);
    }
    const actual = output(display.renderCall(args, theme, { argsComplete: false, expanded: true }));
    assert.doesNotMatch(actual, /PRIVATE/);
    assert.equal(actual, tool);
  }
});

test("record results use one neutral line for malformed data and unlisted errors", () => {
  const error = (text: unknown) => ({ content: [{ type: "text", text }], details: { name: "status.md" } });
  const malformed = [undefined, null, [], 42, { isError: true },
    { get details(): never { throw new Error("PRIVATE DETAIL"); } },
    { get content(): never { throw new Error("PRIVATE CONTENT"); } },
    { content: [null, { type: "text", text: 1 }] },
    { content: [{ type: "text", text: "slate record: cancelled. Write state: no-write." }, null] },
    error(42), error("slate record: cancelled PRIVATE. Write state: unknown."),
    error("slate record: cancelled. Write state: retry."),
    error("PRIVATE\nslate record: cancelled. Write state: unknown."),
  ];
  for (const tool of ["slate_log", "slate_status"] as const) {
    const display = recordDisplay(tool, () => true);
    for (const expanded of [false, true]) {
      for (const result of malformed) {
        assert.equal(output(display.renderResult(result, { expanded }, theme, { isError: true })), "Record result unavailable.");
      }
      for (const name of ["status.md\n", "research-log.md\n", "track-01-research-log.md", "track-9007199254740992-research-log.md",
        "track-" + "1.".repeat(64) + "1-research-log.md", "PRIVATE", null, undefined]) {
        assert.equal(output(display.renderResult({ details: { name } }, { expanded }, theme)), "Record result unavailable.");
      }
      assert.equal(output(display.renderResult({ get details(): never { throw new Error("PRIVATE DETAIL"); } },
        { expanded }, theme)), "Record result unavailable.");
      assert.equal(output(display.renderResult({ isError: true }, { expanded }, theme)), "Record result unavailable.");
    }
  }
});

test("a saved record result follows the same display rules", () => {
  const result = { content: [{ type: "text", text: "slate record: SHA-256 mismatch. Write state: no-write. Observed SHA-256: PRIVATE." }],
    details: {}, isError: true };
  const saved = JSON.stringify(result);
  for (const expanded of [false, true]) {
    const view = (value: unknown) => output(recordDisplay("slate_log", () => true).renderResult(value, { expanded }, theme));
    assert.equal(view(result), "slate record: SHA-256 mismatch. Write state: no-write.");
    assert.equal(view(JSON.parse(saved)), view(result));
  }
});

test("both record displays show every fixed reason and suppress extra text", () => {
  const directory = new URL("../extension/", import.meta.url);
  const sources = readdirSync(directory, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".ts")).map(name => {
    const path = new URL(name, directory);
    const text = readFileSync(path, "utf8");
    return /RecordWriteError/u.test(text)
      ? ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true) : undefined;
  }).filter(source => source !== undefined);
  const visit = (node: ts.Node, check: (node: ts.Node) => void) => {
    check(node);
    node.forEachChild(child => visit(child, check));
  };
  const reasons = new Set<string>();
  for (const source of sources) {
    const collect = (expr: ts.Expression | undefined): void => {
      assert.ok(expr);
      if (ts.isStringLiteral(expr)) reasons.add(expr.text);
      else if (ts.isConditionalExpression(expr)) {
        collect(expr.whenTrue);
        collect(expr.whenFalse);
      } else if (ts.isIdentifier(expr) && expr.text === "multipleNames") {
        const declaration = source.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations])
          .find(node => node.name.getText(source) === expr.text);
        collect(declaration?.initializer);
      } else assert.fail(`Unresolved record reason: ${expr.getText(source)}`);
    };
    visit(source, node => {
      if (ts.isNewExpression(node) && node.expression.getText(source) === "RecordWriteError") {
        const reason = node.arguments?.[0];
        // Check forwarding separately from the producers of new reasons.
        const forwarded = reason?.getText(source);
        if (source.fileName === "record-admission.ts" && forwarded === "this.reason") return;
        if (source.fileName === "record-files.ts" && (forwarded === "failure" || forwarded === "reason")) return;
        collect(reason);
      }
      if (source.fileName === "record-files.ts" && ts.isCallExpression(node)) {
        if (node.expression.getText(source) === "refuse") collect(node.arguments[0]);
        if (node.expression.getText(source) === "recoverRecord") collect(node.arguments[2]);
      }
    });
  }
  assert.ok(reasons.size > 0);
  assert.deepEqual([...RECORD_WRITE_REASONS].sort(), [...reasons].sort());
  for (const tool of ["slate_log", "slate_status"] as const) {
    const display = recordDisplay(tool, () => true);
    for (const reason of reasons) for (const state of ["no-write", "unknown"]) for (const expanded of [false, true]) {
      const expected = `slate record: ${reason}. Write state: ${state}.`;
      const result = { content: [{ type: "text", text: expected + " PRIVATE BODY" }], details: { content: "PRIVATE CONTENT" } };
      assert.equal(output(display.renderResult(result, { expanded }, theme, { expanded, isError: true })), expected);
    }
  }
});

test("threadDevMode accepts only booleans and defaults to false", () => {
  for (const value of [undefined, false, true, null, 0, 1, "true", [], {}]) {
    const warnings: string[] = [];
    assert.equal(sanitizeThreadDevMode(value, (message) => warnings.push(message)), value === true);
    const invalid = value !== undefined && typeof value !== "boolean";
    assert.deepEqual(warnings, invalid ? ["slate: threadDevMode must be a boolean. Using false."] : []);
  }
});

test("collapsed thread diagnostics appear only for failures or developer mode", () => {
  for (const failed of [false, true]) for (const threadDevMode of [false, true]) for (const isPartial of [false, true]) {
    for (const other of [undefined, "", "Check routing."]) for (const toolFirst of [false, true]) {
      const state = new ActionDisplayProgress();
      state.toolFailed("read");
      const toolWarning = "slate: completed tool calls failed: read (1).";
      const markTool = () => state.warn(toolWarning);
      if (toolFirst) markTool();
      if (other !== undefined) state.warn(other);
      if (!toolFirst) markTool();
      const result = { content: [{ type: "text", text: toolWarning }], details: {
        ...state.details(), status: failed ? "failed" : "ok", done: !isPartial, lines: [toolWarning], warnings: [toolWarning],
      } };
      const before = JSON.stringify(result);
      const rendered = output(renderCompactResult("thread", result, { expanded: false, isPartial, threadDevMode }, theme));
      assert.equal(rendered.includes("Tool failed: read"), threadDevMode || failed);
      assert.equal(rendered.includes("⚠"), threadDevMode || failed);
      if (threadDevMode || failed) assert.ok(rendered.includes(state.warningSummary));
      else assert.doesNotMatch(rendered, /completed tool calls failed|Check routing/);
      if (failed) assert.equal(rendered, output(renderCompactResult("thread", result,
        { expanded: false, isPartial, threadDevMode: !threadDevMode }, theme)));
      const expanded = (mode: boolean) => output(renderCompactResult("thread", result,
        { expanded: true, isPartial, threadDevMode: mode }, theme), 10000);
      assert.equal(expanded(false), expanded(true));
      assert.match(expanded(false), /completed tool calls failed/);
      assert.equal(JSON.stringify(result), before);
      for (const tool of ["threads", "episode"]) {
        const view = (mode: boolean) => output(renderCompactResult(tool, result,
          { expanded: false, isPartial, threadDevMode: mode }, theme));
        assert.equal(view(false), view(true));
        assert.match(view(false), /Tool failed: read/);
      }
    }
  }
});

test("failed thread shows its tool failure and available reason in both modes", () => {
  for (const reason of ["", "Provider unavailable"]) {
    const state = new ActionDisplayProgress();
    state.toolFailed("read");
    state.failed(reason);
    const result = { details: { ...state.details(), status: "failed", done: true } };
    const rendered = output(renderCompactResult("thread", result, { expanded: false }, theme));
    assert.match(rendered, /^✗ failed/);
    assert.match(rendered, /Tool failed: read/);
    if (reason) assert.ok(rendered.includes(reason));
    assert.equal(rendered, output(renderCompactResult("thread", result, { expanded: false, threadDevMode: true }, theme)));
  }
});

test("registered thread reads the current manager config at draw time", () => {
  let config = {};
  const manager = { getConfig: () => config } as ThreadManager;
  const tool = registeredTools(manager).registered.get("thread")!;
  const state = new ActionDisplayProgress();
  state.toolFailed("read");
  state.warn("Check routing.");
  for (const failed of [false, true]) for (const isPartial of [true, false]) {
    const result = { content: [{ type: "text" as const, text: "full evidence" }],
      details: { ...state.details(), status: failed ? "failed" as const : "ok" as const, done: !isPartial } };
    for (const mode of [undefined, true, false, true]) {
      config = { threadDevMode: mode };
      const text = output(tool.renderResult!(result, { expanded: false, isPartial }, theme as never, {} as never));
      assert.equal(text.includes("Tool failed: read"), mode === true || failed);
      assert.equal(text.includes("⚠"), mode === true || failed);
    }
  }
});

test("one-line fields normalize breaks and protection survives cuts and nested escapes", () => {
  assert.equal(protectDisplay("a\r\n\tb", true), "a   b");
  const attack = `\x1b\x1b]0;x\x07]52;x\x07${hostile}`;
  for (const size of [59, 60, 79, 80, 159, 160]) {
    const text = `${"x".repeat(size)}${attack}`;
    const state = new ActionDisplayProgress(); state.toolStarted(text); state.toolFailed(text);
    const rendered = output(renderCompactResult("thread", { details: { threadName: text, displayActivity: state.activity, displayFailure: state.failure } }, { expanded: false, isPartial: true }, theme));
    assert.doesNotMatch(rendered, forbidden);
  }
  assert.equal(protectDisplay("a\nb\tc\rd"), "a\nb\tcd");
});

test("bounded display state keeps failure after the evidence tail moves", () => {
  const state = new ActionDisplayProgress();
  state.toolFailed(`read${hostile}${"x".repeat(10000)}`);
  const failure = state.failure;
  const evidence = new Proxy([] as string[], { get() { throw new Error("Display must not read the evidence list"); } });
  for (let n = 0; n < 10000; n++) { state.toolStarted("read"); state.response(); state.warn(); }
  assert.equal(state.failure, failure);
  assert.ok(state.failure.length <= 93);
  assert.ok(JSON.stringify(state).length < 400);
  const rendered = output(renderCompactResult("thread", { details: { lines: evidence, displayFailure: state.failure, displayActivity: state.activity, displayWarning: state.warning } }, { expanded: false, isPartial: true, threadDevMode: true }, theme));
  assert.match(rendered, /Tool failed: read/);
  assert.match(rendered, /Action warning/);
  assert.doesNotMatch(rendered, /invalid display data/);
  assert.equal(new ActionDisplayProgress().failure, "");
  for (const failed of [false, true]) {
    const text = output(renderCompactResult("thread", { details: { ...state.details(), lines: evidence,
      status: failed ? "failed" : "ok" } }, { expanded: false, isPartial: true }, theme));
    assert.equal(text.includes("Tool failed: read"), failed);
    assert.equal(text.includes("⚠"), failed);
    assert.doesNotMatch(text, /invalid display data/);
  }
});

test("expanded thread rows hide arguments while compact context controls status", () => {
  const task = "full task ".repeat(80);
  const call = output(renderCompactCall("thread", { task, type: "reviewer", model: "fixture", context: [] }, theme, { expanded: true }), 10000);
  assert.equal(call, "thread");
  const result = { content: [{ type: "text", text: "partial content" }], details: { done: false,
    lines: ["old progress"], displayPreview: Array.from({ length: 20 }, (_, n) => "line-" + n).join("\n"), displayActivity: "Tool: read" } };
  const expanded = output(renderCompactResult("thread", result, { expanded: true, isPartial: true }, theme));
  assert.match(expanded, /^⏳ running\n│line-0\n/);
  assert.match(expanded, /\n│line-19$/);
  assert.doesNotMatch(expanded, /old progress|partial content|Details:/);
  const final = output(renderCompactResult("thread", result, { expanded: false, isPartial: true }, theme, { isPartial: false }));
  assert.equal(final, "");
  assert.match(output(renderCompactResult("thread", { details: { done: true, status: "ok" } }, { expanded: false, isPartial: true }, theme)), /successful/);
  assert.match(output(renderCompactResult("threads", { details: { count: 10, failedCount: 2 } }, { expanded: false }, theme)), /10 threads, 2 failed/);
  assert.doesNotMatch(output(renderCompactResult("threads", { details: { count: 0, failedCount: 0 } }, { expanded: false }, theme)), /failed/);
  assert.match(output(renderCompactCall("slate_change", { action: "close" }, theme)), /slate_change close/);
});

test("warnings from evidence stay hidden outside failures and developer mode", () => {
  const result = { content: [{ type: "text", text: "observation grammar repair instructions" }], details: { done: true, warnings: ["repair grammar"] } };
  const compact = output(renderCompactResult("thread", result, { expanded: false }, theme));
  assert.doesNotMatch(compact, /⚠|grammar|instructions/);
  for (const isPartial of [false, true]) for (const failure of [{}, { isError: true }, { details: { status: "failed", warnings: ["repair grammar"] } }]) {
    const failed = Object.keys(failure).length > 0;
    const view = (mode: boolean) => output(renderCompactResult("thread", { ...result, ...failure },
      { expanded: false, isPartial, threadDevMode: mode }, theme));
    assert.equal(view(false).includes("⚠"), failed);
    assert.match(view(true), /⚠ Action warning/);
    if (failed) assert.equal(view(false), view(true));
  }
  const expanded = output(renderCompactResult("thread", result, { expanded: true }, theme));
  assert.match(expanded, /^⚠ repair grammar$/);
  assert.doesNotMatch(expanded, /repair instructions/);
});

function registeredTools(manager?: ThreadManager) {
  const registered = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  const pi = { registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) { registered.set(tool.name, tool); }, registerCommand() {}, on() {}, appendEntry() {} } as unknown as ExtensionAPI;
  const store = new SlateStore(pi);
  registerSlateTools(pi, store, () => manager ?? ({ liveFailoverModel: () => undefined, getConfig: () => ({}) }) as unknown as ThreadManager);
  createThreadLookupTools(pi, store, () => manager!).setEnabled(true);
  createHandoffTool(pi, () => {}).setEnabled(true);
  registerSlateMode(pi, store, { effectiveContextBudget: (n: number) => n }, () => ({}), () => EMPTY_WORKER_EXTENSION_SET);
  return { registered, store };
}

test("actual Slate tool rows fit the terminal even when Pi Text cannot wrap a joined character", () => {
  initTheme(undefined, false);
  const { registered } = registeredTools();
  const joined = "क्".repeat(90) + "क";
  const args = { description: joined, name: joined, task: joined, title: joined, content: joined,
    id: joined, brief: joined, action: "append", type: "implementation" };
  const result = { content: [{ type: "text" as const, text: joined + hostile }],
    details: { threadName: joined, displayStatus: "failed", displayFailureReason: joined, warnings: [joined] }, isError: true };
  assert.equal(registered.size, 9);
  assert.ok(new Text(joined, 0, 0).render(40).some(line => visibleWidth(line) > 40));
  for (const [width, outputPad] of [[2, 1], [3, 1], [40, 1], [80, 1], [7, 3]] as const) {
    for (const [name, definition] of registered) for (const expanded of [false, true]) {
      const host = new ToolExecutionComponent(name, "id", args, { outputPad }, definition, { requestRender() {} } as never, "/tmp");
      host.setExpanded(expanded);
      host.updateResult(result, false);
      const lines = host.render(width);
      assert.ok(lines.length);
      for (const line of lines) assert.ok(visibleWidth(line) <= width, `${name} at ${width} columns, expanded=${expanded}`);
      assert.doesNotMatch(lines.join("\n").replace(/\x1b\[[0-9;]*m/g, ""), forbidden);
      assert.strictEqual(host.render(width), lines);
    }
  }
});

test("regular mode redraw measures the marked text and the box margin together", t => {
  const dark = new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json", import.meta.url);
  setThemeInstance(loadThemeFromPath(fileURLToPath(dark), "truecolor"));
  const root = mkdtempSync(join(tmpdir(), "slate-redraw-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { registered } = registeredTools();
  class Screen extends TuiMainScreen {
    draw() { this.doRender(); }
  }
  const segmenter = new Intl.Segmenter();
  const joins = ["\u0301\u093e\u093e", "\u0338", "\u20e0", "\u20e3", "\u0489", "\u0334", "\ufe0f", "\u200d", "\u1161"];
  const marks = [...Array.from({ length: 0x2200 }, (_, point) => String.fromCodePoint(point)).filter(char => /\p{Mark}/u.test(char))];
  let seed = 369;
  const sampled = Array.from({ length: 192 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return marks[seed % marks.length]!;
  });
  for (const width of [40, 80, 120, 2, 3]) {
    for (const name of ["thread", "episode"]) {
      const terminal = { columns: width, rows: 200, write() {}, stop() { assert.fail("regular mode stopped"); }, hideCursor() {}, showCursor() {} } as unknown as Terminal;
      const screen = new Screen(terminal, false, root);
      const row = new ToolExecutionComponent(name, "id", {}, {}, registered.get(name)!, screen, "/tmp");
      screen.addChild(row);
      row.setExpanded(true);
      row.markExecutionStarted();
      row.updateResult({ content: [{ type: "text", text: "initial" }], details: { displayStatus: "running" }, isError: false }, true);
      screen.draw();
      const check = (input: string) => {
        row.updateResult({ content: [{ type: "text", text: input }],
          details: { displayStatus: "running", displayPreview: input }, isError: false }, true);
        screen.draw();
        const lines = row.render(width);
        assert.ok(lines.every(line => visibleWidth(line) <= width), `${name}, width ${width}`);
        const marked = lines.map(stripTerminalSequences).filter(line => line.startsWith(" │"));
        if (name === "thread") {
          assert.ok(marked.length);
          for (const line of marked) assert.equal(segmenter.segment(line.slice(1)).containing(0)?.segment, "│");
        }
      };
      if (width === 80) {
        for (const vowel of ["\u0e33", "\u0eb3"]) {
          const input = "🇹🇭" + vowel;
          for (const expanded of name === "thread" ? [false, true] : [true]) {
            row.setExpanded(expanded);
            row.updateResult({ content: [{ type: "text", text: input }],
              details: { displayStatus: "running", displayStep: input, displayPreview: input }, isError: false }, true);
            screen.draw();
            assert.match(row.render(width).map(stripTerminalSequences).join("\n"), /🇹🇭/u);
          }
        }
        row.setExpanded(true);
      }
      check(name === "thread" ? "echo hi\n\u0301\u093e\u093eend" : "abc\n\u0301\u093e\u093eend");
      for (const join of joins) check(`abc\n${join}end\n${"x".repeat(width)} ${join}wrapped`);
      for (let i = 0; i < sampled.length; i += 24) check(sampled.slice(i, i + 24).map(mark => mark + "end").join("\n"));
    }
  }
});

test("wrapped thread call and compact error cannot start in the status column", () => {
  initTheme(undefined, false);
  const { registered } = registeredTools();
  for (const width of [40, 80]) for (const token of ["✓ n successful", "⏳", "⚠", "✗", "thread ID:", "|", "│"]) {
    const label = "x".repeat(width - 10) + " " + token;
    for (const expanded of [false, true]) for (const args of [{ description: label }, { name: label }]) {
      const shortName = args.name !== undefined && width === 80;
      const effectiveArgs = shortName ? { name: "界".repeat(35) + " " + token } : args;
      const row = new ToolExecutionComponent("thread", "id", effectiveArgs, {}, registered.get("thread")!, { requestRender() {} } as never, "/tmp");
      row.setExpanded(expanded);
      const call = row.render(width).map(stripTerminalSequences);
      assert.ok(call.some(line => line.startsWith("  " + token)), JSON.stringify({ width, token, call }));
      if (!expanded) {
        row.updateResult({ content: [{ type: "text", text: "x".repeat(width - 5) + " " + token }], isError: true }, false);
        const result = row.render(width).slice(call.length).map(stripTerminalSequences);
        assert.ok(result.some(line => line.startsWith("  " + token)), JSON.stringify({ width, token, result }));
      }
    }
  }
});

test("Slate wraps each thread reason at the continuation width", () => {
  const english = "Review the selected work and check every saved reason before you proceed. ";
  const englishPath = "Review the selected report and record the exception from the last request. ";
  const fixtures = [
    ...[300, 450, 600].map(length => [78, (english + englishPath).repeat(5).slice(0, length).trimEnd()] as const),
    [40, "선택한 작업을 검토하고 저장된 이유를 확인하세요. ".repeat(14).trimEnd()],
    [40, "/project/" + "directory/".repeat(22) + "file.ts"],
  ] as const;
  for (const [width, reason] of fixtures) {
    const row = renderCompactResult("thread", { details: { displayStatus: "failed", displayReason: reason } }, { expanded: true }, theme);
    const expected = new Text("  " + reason, 0, 0).render(width - 1)
      .map((line, index) => (index ? " " : "") + line.trimEnd());
    assert.ok(expected.length > 2);
    const drawn = row.render(width);
    assert.deepEqual(drawn.slice(1).map(line => line.trimEnd()), expected, JSON.stringify({ width, reason }));
    assert.ok(drawn.every(line => visibleWidth(line) <= width));
    assert.strictEqual(row.render(width), drawn);
  }
  for (const width of [1, 2, 3, 78]) {
    const colored = { ...theme, fg: (_: string, text: string) => "\x1b[31m" + text + "\x1b[0m" };
    const part = width === 78 ? "x".repeat(width - 7) : "x".repeat(8);
    for (const expanded of [false, true]) {
      const lines = renderCompactCall("thread", { description: part }, colored, { expanded }).render(width);
      assert.ok(lines.every(line => visibleWidth(line) <= width));
      assert.ok(lines[0]?.includes("\x1b[31m"));
      assert.ok(lines.slice(1).every(line => line.startsWith(" ")));
      assert.equal(lines.length === 1, width === 78);
    }
  }
});

for (const name of ["thread", "threads", "episode", "slate_change", "slate_log", "slate_status", "thread_status", "thread_result", "handoff"]) {
  test(`${name} uses Pi's box and its three background states`, () => {
    const dark = new URL("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json", import.meta.url);
    setThemeInstance(loadThemeFromPath(fileURLToPath(dark), "truecolor"));
    const { registered } = registeredTools();
    const definition = registered.get(name)!;
    const draw = (source: typeof definition, state: "pending" | "success" | "error") => {
      const args = name === "slate_log" ? { action: "create", track: "1" } : name === "slate_status" ? { content: "fixture" } : {};
      const host = new ToolExecutionComponent(name, "id", args, {}, source, { requestRender() {} } as never, "/tmp");
      if (state !== "pending") host.updateResult({ content: [{ type: "text", text: "fixture" }], isError: state === "error" }, false);
      return host.render(80);
    };
    for (const [state, color] of [["pending", "toolPendingBg"], ["success", "toolSuccessBg"], ["error", "toolErrorBg"]] as const) {
      const expected = draw({ ...definition, renderShell: "default" }, state);
      assert.ok(expected.includes(piTheme.bg(color, " ".repeat(80))), `${name} ${state} background`);
      const title = expected.map(line => line.replace(/\x1b\[[0-9;]*m/g, "")).find(line => line.trimStart().startsWith(name));
      assert.ok(title?.startsWith(" " + name), `${name} ${state} margin`);
      assert.deepEqual(draw(definition, state), expected, `${name} ${state} box`);
    }
  });
}

test("disabled tools keep protected rows without replacing a foreign definition", () => {
  initTheme(undefined, false);
  type Resolver = Parameters<ExtensionAPI["registerToolRenderer"]>[0];
  const resolvers: Resolver[] = [];
  const registered: string[] = [];
  slateExtension({ registerToolRenderer(fn: Resolver) { resolvers.push(fn); },
    registerTool(tool: { name: string }) { registered.push(tool.name); },
    registerCommand() {}, on() {} } as unknown as ExtensionAPI);
  assert.equal(resolvers.length, 1);
  const resolve = resolvers[0]!;
  const joined = "क्".repeat(90) + "क";
  for (const name of ["thread_status", "thread_result", "handoff"]) {
    assert.ok(!registered.includes(name));
    const row = resolve(name, () => undefined);
    assert.ok(row);
    for (const expanded of [false, true]) {
      for (const [width, outputPad] of [[2, 1], [3, 1], [40, 1], [80, 1], [7, 3]] as const) {
        const host = new ToolExecutionComponent(name, "id", { id: joined + "\u009b\u009d" }, { outputPad }, row, { requestRender() {} } as never, "/tmp");
        host.setExpanded(expanded);
        host.updateResult({ content: [{ type: "text", text: joined }], isError: false }, false);
        const lines = host.render(width);
        assert.ok(lines.length > 0);
        assert.ok(lines.every(line => visibleWidth(line) <= width));
        assert.doesNotMatch(lines.join("\n"), /[\u009b\u009d]/u);
      }
    }
  }
  for (const foreign of [{}, { renderCall: () => new Text("foreign") }]) {
    assert.strictEqual(resolve("handoff", () => foreign), foreign);
  }
});

test("thread renders labels independently of other arguments", () => {
  for (const expanded of [false, true]) {
    for (const context of [null, "t1.e1", 42]) {
      assert.equal(output(renderCompactCall("thread", { description: "Read files", context }, theme, { expanded })).split("\n")[0], "thread Read files");
      assert.equal(output(renderCompactCall("thread", { name: "old", context }, theme, { expanded })).split("\n")[0], "thread old");
    }
    for (const args of [{ description: "Read files", get context() { throw new Error(hostile); } },
      { name: "Read files", get description() { throw new Error(hostile); } }]) {
      const view = output(renderCompactCall("thread", args, theme, { expanded }));
      assert.equal(view.split("\n")[0], "thread Read files");
      assert.doesNotMatch(view, forbidden);
    }
  }
});

test("thread matches only Pi stop text and keeps the name in the title", () => {
  for (const expanded of [false, true]) {
    for (const [message, stopped] of [["Operation aborted", true], ["Aborted after 1 retry attempt", true],
      ["Aborted after 2 retry attempts", true], ["Aborted after 321 retry attempts", true],
      ["Aborted after 1 retry attempts", false], ["Aborted after 0 retry attempts", false],
      ["Aborted after 2 retry attempts\n", false], ["Worker: Operation aborted", false]] as const) {
      const result = { content: [{ type: "text", text: message }], isError: true };
      const context = { args: { name: "named\u009b" } };
      const lines = output(renderCompactResult("thread", result, { expanded }, theme, context)).split("\n");
      assert.equal(output(renderCompactCall("thread", context.args, theme)), "thread named");
      assert.equal(lines[0], `✗ ${stopped ? "cancelled" : "failed"}`);
      if (stopped) assert.deepEqual(lines.slice(1), ["  Stopped by the user or by the end of the session."]);
      assert.equal(output(renderCompactResult("thread", { ...result, details: { displayStatus: "failed" } }, { expanded }, theme, context)).split("\n")[0],
        "✗ failed");
    }
  }
});

test("thread rows preserve width after encoding unpaired surrogates", () => {
  const name = "a" + "😀".repeat(40);
  const details = { threadName: name, displayStatus: "failed", displayStatusReason: "x" + "😀".repeat(100) + "\ud800" + hostile };
  for (const expanded of [false, true]) {
    const row = renderCompactResult("thread", { details, content: [{ type: "text", text: "\udc00" }] }, { expanded }, theme);
    for (const width of [40, 80, 180]) for (const line of row.render(width)) {
      const decoded = Buffer.from(line).toString();
      assert.equal(visibleWidth(decoded), visibleWidth(line));
      assert.equal(decoded, line);
      assert.doesNotMatch(line, forbidden);
    }
  }
  assert.equal(protectDisplay("a\ud800b\udc00c"), "a�b�c");
});

test("older thread rows without outcome or execution do not claim status", () => {
  for (const details of [{ done: true }, { threadName: "saved" }, undefined]) for (const expanded of [false, true]) {
    const view = output(renderCompactResult("thread", { details }, { expanded, isPartial: true }, theme));
    assert.equal(view.trim(), "");
  }
});


test("thread facts use comma order and show clock facts only for the matching row state", t => {
  const today = new Date(2026, 5, 12, 9, 20);
  const yesterday = new Date(2026, 5, 11, 18, 5);
  t.mock.timers.enable({ apis: ["Date"], now: today });
  const details = { threadId: "t1", type: "reviewer", displaySelectedModel: "chosen", displaySelectedEffort: "high",
    displayTotalCost: "$0.0342", displayContextTokens: 31_000, displayStartedAt: +yesterday,
    displayLastStepAt: +today, displayStep: "Read", displayFinalTimeMs: 3_661_000 };
  for (const expanded of [false, true]) for (const threadDevMode of [false, true]) {
    const render = (status: string, isPartial: boolean, fields = {}, timeLimitMinutes: unknown = 30) => renderCompactResult("thread",
      { details: { ...details, displayStatus: status, ...fields } }, { expanded, threadDevMode, isPartial }, theme,
      { args: { timeLimitMinutes } }).render(180).map(line => line.trimEnd()).join("\n");
    const type = threadDevMode ? "reviewer, " : "";
    const facts = `${type}chosen/high, $0.0342, 31k context, started at: 2026-06-11 18:05, time limit at: 2026-06-11 18:35 (30 minutes)`;
    assert.equal(render("running", true), `Step: Read\n${facts}, last step at: 09:20\n⏳ running`);
    assert.equal(render("running", true, { displayStep: "  " }), `${facts}\n⏳ running`);
    assert.match(render("running", true, {}, 1), /time limit at: 2026-06-11 18:06 \(1 minute\)/u);
    for (const invalid of [null, "30", 1.5, 0, 1441]) assert.doesNotMatch(render("running", true, {}, invalid), /time limit at:/u);
    assert.equal(render("waiting", true), `${type}chosen/high\n⏳ waiting`);
    for (const status of ["successful", "failed", "cancelled"]) {
      const indicator = status === "successful" ? "✓" : "✗";
      assert.deepEqual(render(status, false).split("\n").slice(0, 2), [`${facts}, total time: 1:01:01`, `${indicator} ${status}`]);
    }
  }
});

test("a same-width redraw after local midnight refreshes both clocks and keeps the transcript line", t => {
  const start = new Date(2026, 5, 12, 23, 58);
  const step = new Date(2026, 5, 12, 23, 59);
  const midnight = new Date(2026, 5, 13);
  const limit = new Date(2026, 5, 13, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now: step });
  const details = { threadId: "t1", displayStatus: "running", displayStep: "Read",
    displayStartedAt: +start, displayLastStepAt: +step };
  const rows = [false, true].flatMap(expanded => [false, true].map(link => ({
    link,
    row: renderCompactResult("thread", { details }, { expanded, isPartial: true }, theme, { state: {}, args: { timeLimitMinutes: 3 } },
      link ? { visible: () => true, click: createTranscriptClick(), paintedLine: () => undefined } : undefined),
  })));
  const check = (date: string, limitDate: string) => {
    for (const { link, row } of rows) {
      const lines = row.render(120).map(line => stripTerminalSequences(line).trim());
      assert.deepEqual(lines, ["Step: Read", ...(link ? ["[transcript]"] : []),
        `started at: ${date}23:58, time limit at: ${limitDate}00:01 (3 minutes), last step at: ${date}23:59`, "⏳ running"]);
    }
  };
  check("", "2026-06-13 ");
  t.mock.timers.setTime(+midnight);
  check("2026-06-12 ", "");
  t.mock.timers.setTime(+new Date(limit.getFullYear(), limit.getMonth(), limit.getDate() + 1));
  check("2026-06-12 ", "2026-06-13 ");
});

test("old or malformed saved times omit only the affected facts", t => {
  const today = new Date(2026, 5, 12, 9, 20);
  t.mock.timers.enable({ apis: ["Date"], now: today });
  for (const expanded of [false, true]) {
    const render = (details: object, isPartial = false) => output(renderCompactResult("thread",
      { details: { threadId: "t1", ...details } }, { expanded, isPartial }, theme));
    for (const value of [undefined, null, "123", NaN, Infinity, -1, 8.64e15 + 1]) {
      assert.equal(render({ displayStatus: "running", displayStep: "Read", displayStartedAt: value, displayLastStepAt: value }, true),
        "Step: Read\n⏳ running");
      assert.equal(render({ displayStatus: "successful", displayStartedAt: value, displayFinalTimeMs: 0 }),
        "total time: 0:00\n✓ successful");
    }
    for (const value of [undefined, null, "123", NaN, Infinity, -1]) {
      assert.equal(render({ displayStatus: "successful", displayStartedAt: +today, displayFinalTimeMs: value }),
        "started at: 09:20\n✓ successful");
    }
  }
});

test("Pi opens saved thread rows and exports the duration outside the title", t => {
  const today = new Date(2026, 5, 12, 9, 20);
  t.mock.timers.enable({ apis: ["Date"], now: today });
  initTheme(undefined, false);
  const { registered } = registeredTools();
  const tool = registered.get("thread")!;
  const args = { name: "old name", description: "Inspect work.", model: "not historical evidence" };
  const rows = [
    [{ threadId: "t1", status: "ok", done: true, ranModel: "physical", episodeId: "t1.e1" },
      args, ["t1 Inspect work.", "✓ successful"]],
    [{ threadId: "t2", status: "ok", done: true, displaySelectedModel: "old-model", displayTotalCost: "≥$0.0342" },
      { name: "old name" }, ["t2 old name", "old-model, $0.0342", "✓ successful"]],
    [{ threadId: "t3", status: "ok", done: true, displayTotalCost: "≥$0.0000" },
      args, ["t3 Inspect work.", "✓ successful"]],
    [{ status: "ok", done: true, displayFinalTimeMs: 60_000 },
      args, ["thread Inspect work.", "✓ successful"]],
    [{ threadId: "t8", status: "ok", done: true, displayStartedAt: +today, displayFinalTimeMs: 60_000 },
      args, ["t8 Inspect work.", "started at: 09:20, total time: 1:00", "✓ successful"]],
  ] as const;
  for (const [details, savedArgs, expected] of rows) {
    for (const expanded of [false, true]) {
      const row = new ToolExecutionComponent("thread", "reopen", savedArgs, {}, tool, { requestRender() {} } as never, "/tmp");
      row.updateResult({ content: [], details: JSON.parse(JSON.stringify(details)), isError: false }, false);
      row.setExpanded(expanded);
      assert.deepEqual(row.render(80).map(line => stripTerminalSequences(line).trim()).filter(Boolean), expected);
    }
  }

  const names = ["b", "c"].map(end => "a".repeat(160) + end);
  assert.deepEqual(names.map(displaySelectedModel => renderCompactResult("thread",
    { details: { done: true, status: "ok", displaySelectedModel } }, { expanded: false }, theme).render(200)[0]?.trim()), names);

  const exporter = createToolHtmlRenderer({ getToolRenderers: name => registered.get(name), theme: piTheme, cwd: "/tmp", width: 80 });
  const call = exporter.renderCall("export", "thread", args);
  assert.ok(call);
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
  assert.equal(call.replace(/<[^>]*>/gu, "").replace(/&(amp|lt|gt|quot|#39);/gu, (_, entity: string) => entities[entity]!).trim(),
    "thread Inspect work.");
  assert.doesNotMatch(call, /t8|1:00|not historical evidence/u);
  const result = exporter.renderResult("export", "thread", [{ type: "text", text: "Main session evidence" }], {
    threadId: "t8", done: true, status: "ok", displayFinalTimeMs: 60_000,
    displaySummary: "Stored summary.", displaySelectedModel: "chosen", displaySelectedEffort: "high", displayTotalCost: "$0.0000",
  }, false);
  assert.match(result?.collapsed ?? "", /chosen\/high, \$0\.0000, total time: 1:00[\s\S]*successful/u);
  assert.match(result?.expanded ?? "", /successful[\s\S]*│ Stored summary\./u);
  assert.doesNotMatch(JSON.stringify(result), /Inspect work|t8|Main session evidence/u);
});

test("only the thread facts use muted text, including after wrapping", () => {
  const paint = (code: number, text: string) => `\x1b[${code}m${text}\x1b[39m`;
  const colors: Record<string, number> = { muted: 90, dim: 37, toolOutput: 36, warning: 33, success: 32 };
  const colored = { ...theme, fg: (name: string, text: string) => paint(colors[name]!, text) };
  const facts = { displaySelectedModel: "old-model", displayTotalCost: "$0.0342", displayContextTokens: 31_000 };
  const status = paint(33, "⏳ running");
  for (const expanded of [false, true]) {
    const running = { ...facts, displayStatus: "running", displayStep: "Read" };
    const finished = { ...facts, done: true, status: "ok" };
    const row = (details: object, isPartial: boolean) => renderCompactResult("thread", { details }, { expanded, isPartial }, colored);

    assert.equal(output(row(running, true)), ["Step: Read", paint(90, "old-model, $0.0342, 31k context"), status].join("\n"),
      "running row keeps the step uncolored and colors facts and status separately");
    assert.equal(output(row(running, true), 20), ["Step: Read", "\x1b[90mold-model, $0.0342,", ` ${paint(90, "31k context")}`, status].join("\n"),
      "each wrapped facts line stays muted");
    assert.equal(output(row(finished, false)), [paint(90, "old-model, $0.0342, 31k context"), paint(32, "✓ successful")].join("\n"),
      "finished row colors facts and status separately");
    assert.equal(output(row({ done: true, status: "ok" }, false)), paint(32, "✓ successful"),
      "row without facts has no muted code or blank line");
  }
});

test("the saved summary uses the first 49 wrapped lines and counts the rest", () => {
  const details = { done: true, status: "ok", displayAnswer: "not the summary",
    displaySummary: Array.from({ length: 30 }, (_, i) => `start-${String(i).padStart(2, "0")} second-xx`).join("\n") };
  const make = (data: object) => renderCompactResult("thread", { details: data }, { expanded: true }, theme);
  const row = make(details);
  const narrow = row.render(14).map(line => line.trimEnd());
  assert.deepEqual(narrow.slice(0, 5), ["✓ successful", "│ start-00", "│ second-xx", "│ start-01", "│ second-xx"]);
  assert.equal(narrow[49], "│ start-24");
  assert.equal(narrow.length, 51);
  assert.match(narrow[50]!, /^… \(11 /u);
  const wide = row.render(80).map(line => line.trimEnd());
  assert.equal(wide.length, 31);
  assert.equal(wide.at(-1), "│ start-29 second-xx");
  for (const size of [50, 51]) {
    const text = make({ ...details, displaySummary: Array.from({ length: size }, (_, i) => `line ${i}`).join("\n") }).render(80);
    assert.equal(text.length, 51);
    assert.equal(text.at(-1)?.trimEnd(), size === 50 ? "│ line 49" : "… (2 lines not shown)");
  }
  const hostileSummary = make({ ...details, displaySummary: hostile + "\u2028⚠ fake warning\u2029last" });
  for (const width of [1, 2, 5, 16, 80]) {
    const view = hostileSummary.render(width);
    assert.ok(view.every(line => visibleWidth(line) <= width));
    assert.doesNotMatch(view.join("\n").replaceAll("\x1b[0m", ""), /[\u001b\u2028\u2029]|^⚠|not the summary/mu);
  }
});

test("Pi cancellation and validation errors show the reason without the appended arguments", () => {
  for (const expanded of [false, true]) {
    const stopped = output(renderCompactResult("thread", { content: [{ type: "text", text: "Operation aborted" }] }, { expanded }, theme, { isError: true }));
    assert.match(stopped, /^✗ cancelled\n  Stopped by the user or by the end of the session\./);
    const invalid = output(renderCompactResult("thread", { content: [{ type: "text",
      text: 'Validation failed for tool "thread":\n- description: missing\n\nReceived arguments:\n{"task":"nested arguments"}' }] }, { expanded }, theme, { isError: true }));
    assert.match(invalid, /^✗ failed[\s\S]*description: missing/);
    assert.doesNotMatch(invalid, /Received arguments|nested arguments/);
    assert.equal(output(renderCompactCall("thread", { name: "old name" }, theme, { expanded })).split("\n")[0], "thread old name");
    const label = { description: " Plan\twork\u2028now\u200b ", name: "other" };
    assert.equal(output(renderCompactCall("thread", label, theme, { expanded })).split("\n")[0], "thread Plan work now");
  }
});

test("host renderer boundary never falls back to raw malformed arguments", () => {
  initTheme(undefined, false);
  const { registered } = registeredTools();
  for (const name of tools) {
    const source = registered.get(name)!;
    assert.ok(source.renderCall); assert.ok(source.renderResult);
    const definition: typeof source = {
      ...source,
      renderCall: (args, _theme, context) => source.renderCall!(args, theme as never, context),
      renderResult: (result, options, _theme, context) => source.renderResult!(result, options, theme as never, context),
    };
    let fallbackCalls = 0;
    const host = new ToolExecutionComponent(name, "id", { name: hostile, task: hostile, context: "malformed" }, {}, definition, { requestRender() {} } as never, "/tmp");
    const boundary = host as unknown as { createCallFallback(): never; createResultFallback(): never };
    boundary.createCallFallback = boundary.createResultFallback = () => { fallbackCalls++; throw new Error("unsafe fallback"); };
    for (const expanded of [false, true]) {
      host.setExpanded(expanded);
      for (const partial of [false, true]) {
        host.updateArgs({ name: hostile, context: 42, task: hostile });
        host.updateResult({ content: [{ type: "text", text: hostile + links }], details: null, isError: true }, partial);
        const color = piTheme.getBgAnsi(partial ? "toolPendingBg" : "toolErrorBg");
        const text = output(host).replaceAll(color, "").replaceAll("\x1b[49m", "");
        assert.doesNotMatch(text, forbidden);
        assert.match(text, /failed/);
      }
    }
    assert.equal(fallbackCalls, 0);
  }
});

test("hostile successful, running and failed displays keep exact one-line fields", () => {
  const name = "safe\nforged\tname";
  for (const tool of tools) {
    for (const status of ["ok", "running", "failed"] as const) {
      const result = { details: { threadName: name, done: status !== "running", status: status === "running" ? "ok" : status,
        displayActivity: "Tool: read\nnext\t" + hostile,
        displayFailureReason: status === "failed" ? "Renew credentials.\n" + hostile : "",
        displayWarning: true, displayWarningSummary: "Check results.\n" + hostile } };
      const text = output(renderCompactResult(tool, result, { expanded: false, isPartial: status === "running" }, theme), 10000);
      assert.doesNotMatch(text, forbidden);
      const label = tool === "thread" ? "" : ` ${tool}`;
      const header = tool === "episode" && status !== "running" ? "✓ Episode loaded"
        : `${status === "failed" ? "✗" : status === "running" ? "⏳" : "✓"}${label} ${status === "ok" ? (tool === "thread" ? "successful" : "done") : status}`;
      assert.equal(text.split("\n")[0], header);
      if (status === "running") assert.equal(text.split("\n")[1], "  Tool: read next " + protectDisplay(hostile, true));
      if (status === "failed" && tool !== "episode") assert.ok(text.includes("  Renew credentials. " + protectDisplay(hostile, true)));
      if (tool === "thread" && status !== "failed") assert.doesNotMatch(text, /⚠/);
      else assert.equal(text.split("\n").at(-1), "  ⚠ Check results. " + protectDisplay(hostile, true));
    }
  }
});

test("missing call fields are valid but malformed calls show the protected failure label", () => {
  for (const tool of tools) for (const expanded of [false, true]) {
    assert.equal(output(renderCompactCall(tool, {}, theme, { expanded })).split("\n")[0], tool);
    for (const args of [null, 42, [], { name: 42 }, { task: [] }, { context: 42 }, { context: [42] }]) {
      assert.equal(output(renderCompactCall(tool, args, theme, { expanded })), `✗ ${tool}: invalid display data`);
    }
  }
});

test("recognized malformed details never claim success", () => {
  for (const details of [42, "bad", [], { done: 42 }, { status: 42 }, { status: "future" }, { lines: 42 },
    { threadName: 42 }, { warnings: "bad" }, { warnings: [42] }, { displayActivity: 42 }, { displayFailure: 42 },
    { displayFailureReason: 42 }, { displayWarning: "yes" }, { displayWarningSummary: 42 },
    { count: -1 }, { count: NaN }, { failedCount: 1.5 }]) {
    for (const tool of tools) for (const expanded of [false, true]) {
      assert.equal(output(renderCompactResult(tool, { details }, { expanded }, theme)), `✗ ${tool}: invalid display data`);
    }
  }
});

test("preview and reopened answer keep fifty wrapped lines when the terminal resizes", () => {
  const display = Array.from({ length: 100 }, (_, n) => `${n}:${"x".repeat(61)}`).join("\n");
  for (const details of [{ displayStatus: "running", displayPreview: display },
    JSON.parse(JSON.stringify({ displayStatus: "successful", done: true, displayAnswer: display }))]) {
    const row = renderCompactResult("thread", { details, content: [{ type: "text", text: "COMPRESSED RESULT" }] }, { expanded: true }, theme);
    for (const [width, first] of [[80, 50], [40, 75], [80, 50]]) {
      const lines = row.render(width!);
      const marked = lines.filter(line => line.startsWith("│"));
      assert.equal(marked.length, 50);
      assert.match(marked[0]!, new RegExp(`^│${first}:`));
      assert.equal(marked.join("").match(/99:/g)?.length, 1);
      assert.ok(lines.every(line => visibleWidth(line) <= width!));
      assert.doesNotMatch(lines.join("\n"), /COMPRESSED RESULT|Details:/);
      assert.strictEqual(row.render(width!), lines);
    }
  }
});

test("failure and prioritized warning summaries stay bounded and separate from repair instructions", () => {
  const state = new ActionDisplayProgress();
  state.toolFailed("read");
  state.failed("status reason", "## Open Issues\nRenew credentials before retrying.\n## Handoff Notes\nother");
  assert.equal(state.failureReason, "status reason");
  state.warn("routing warning");
  state.warn("Review the worker transcript before you rely on the result.", 2);
  state.warn("lower priority routing warning");
  state.warn("");
  const text = output(renderCompactResult("thread", { details: { ...state.details(), status: "failed" } }, { expanded: false, threadDevMode: true }, theme));
  assert.match(text, /Tool failed: read/);
  assert.match(text, /status reason/);
  assert.doesNotMatch(text, /Renew credentials/);
  assert.match(text, /Review the worker transcript before you rely on the result/);
  assert.doesNotMatch(text, /lower priority|Expand for details/);
  state.failed("fallback reason");
  assert.equal(state.failureReason, "fallback reason");
  state.failed("x".repeat(10000) + hostile);
  assert.ok(String(state.failureReason).length <= 160);
  state.warn(hostile + "x".repeat(10000), 3);
  assert.ok(state.warningSummary.length <= 160);
  assert.doesNotMatch(state.failureReason + state.warningSummary, forbidden);
});

test("failure reasons prefer diagnostics then tool failure then meaningful episode issues", () => {
  for (const issues of ["None.", "Use exactly five pipe-delimited fields for repair."]) {
    const state = new ActionDisplayProgress();
    state.failed("Provider unavailable", "## Open Issues\n" + issues);
    assert.equal(state.failureReason, "Provider unavailable");
    assert.equal(output(renderCompactResult("thread", { details: { ...state.details(), status: "failed" } }, { expanded: false }, theme)),
      "✗ failed\n  Provider unavailable");
  }
  for (const marker of ["None", "None.", "NONE.", "N/A", "n/a", "-", "", "  "]) {
    const state = new ActionDisplayProgress();
    state.failed(undefined, "## Open Issues\n" + marker + "\nRenew credentials.\nSecond issue.\n## Handoff Notes\nother");
    assert.equal(state.failureReason, "Renew credentials.");
    state.failed(undefined, "## Open Issues\n" + marker);
    assert.equal(output(renderCompactResult("thread", { details: { ...state.details(), status: "failed" } }, { expanded: false }, theme)),
      "✗ failed\n  Action failed. Expand for details.");
  }
  const state = new ActionDisplayProgress();
  state.toolFailed("read");
  state.failed(undefined, "## Open Issues\nRepair instructions.");
  assert.equal(state.failureReason, "");
  assert.equal(output(renderCompactResult("thread", { details: { ...state.details(), status: "failed" } }, { expanded: false, threadDevMode: true }, theme)),
    "✗ failed\n  Tool failed: read");
  state.failed("Provider unavailable", "## Open Issues\nNone.");
  assert.equal(state.failureReason, "Provider unavailable");
});

test("a failed row shows the first issue from a new-format episode", () => {
  const state = new ActionDisplayProgress();
  state.failed(undefined, [
    "## Outcome", "The assigned task failed.", "", "## Objective", "Check the build.",
    "", "## Failed Attempts", "npm test returned exit 1.", "", "## Open Issues",
    "The check could not start.", "A second issue.", "", "## Continuation", "Start the service.",
  ].join("\n"));
  assert.equal(output(renderCompactResult("thread", { details: { ...state.details(), status: "failed" } }, { expanded: false }, theme)),
    "✗ failed\n  The check could not start.");
});

test("a failed fallback row shows the unknown reason before task and worker issues", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "slate-fallback-row-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runtime = createLogicalRuntime({ trusted: true });
  const admission = runtime.admit();
  assert.ok(admission);
  const recorder = createCompletedFactRecorder();
  recorder.addAssistant("## Open Issues\nWORKER ISSUE", "stop");
  const frozen = recorder.freeze();
  const result = await compressEpisode({
    ctx: { cwd, modelRegistry: { getAvailable: () => [] } } as unknown as ExtensionContext, episodeId: "t7.e1", threadId: "t7", threadName: "fallback",
    task: "Check the build.\n\n## Open Issues\nTASK ISSUE", status: "failed",
    messages: [], completedFacts: frozen,
    observations: { stored: false, reason: "no-final-message", grammar: "absent" },
    logicalRuntime: runtime, admission, retryPolicy: { enabled: true, maxRetries: 0, baseDelayMs: 0 },
  });
  assert.equal(result.compressor, "(uncompressed fallback)");
  assert.match(result.text, /The bounded completed result was retained\./);
  const state = new ActionDisplayProgress();
  state.failed(undefined, result.text);
  const row = renderCompactResult("thread", { details: { ...state.details(), status: "failed" } }, { expanded: false }, theme);
  assert.equal(output(row), "✗ failed\n  The failure reason is unknown.");
  assert.match(result.text, /\n\n## Open Issues\nThe failure reason is unknown\.\n\n## Intent\n/);
  assert.equal(result.text.match(/^## Open Issues$/gm)?.length, 3);
  assert.match(result.text, /## Open Issues\nTASK ISSUE/);
  assert.ok(result.text.endsWith(`${frozen.text}\n`));
});

test("expanded rows do not read undisplayed progress lines", () => {
  for (const bad of [42, null, {}, undefined]) {
    const lines = [...Array<string>(100).fill("progress"), bad];
    for (const tool of tools.filter(name => name !== "thread")) {
      assert.equal(output(renderCompactResult(tool, { details: { lines } }, { expanded: true, isPartial: true }, theme)),
        `✗ ${tool}: invalid display data`);
    }
  }
  const lines = new Proxy(Array<string>(10000).fill("progress"), {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key) && Number(key) < 9950) throw new Error("Unbounded line scan");
      return Reflect.get(target, key, receiver);
    },
  });
  const text = output(renderCompactResult("thread", { details: { lines, done: false } }, { expanded: true, isPartial: true }, theme));
  assert.equal(text, "⏳ running");
});

test("episode retrieval status and singular thread count describe the operation", () => {
  assert.equal(output(renderCompactResult("episode", { details: { status: "failed" } }, { expanded: false }, theme)),
    "✓ Episode loaded\n  Stored action failed. Expand for details.");
  assert.match(output(renderCompactResult("episode", {}, { expanded: false }, theme, { isError: true })), /^✗ episode failed/);
  assert.equal(output(renderCompactResult("threads", { details: { count: 1, failedCount: 0 } }, { expanded: false }, theme)), "✓ threads done\n  1 thread");
});

test("registered thread forwards failed terminal progress and final display metadata", { timeout: 5000 }, async () => {
  const usage = { turns: 0, input: 0, output: 0, cost: 0, contextTokens: 0 };
  const display = { displayActivity: "Tool: read", displayFailure: "Tool failed: read",
    displayFailureReason: "Renew credentials.", displayWarning: true, displayWarningSummary: "Check results.",
    displaySelectedModel: "fixture", displaySelectedEffort: "high", displayTotalCost: "$0.1250", displayFinalTimeMs: 2000 };
  const manager = { getConfig: () => ({ threadDevMode: true }), async dispatch(_opts: unknown, _ctx: unknown, _signal: unknown, update: (p: unknown) => void) {
    update({ ...display, threadId: "t1", threadName: "probe", lines: [], usage, done: true, status: "failed" });
    return { display, usage, warnings: [], thread: { id: "t1", name: "probe", type: "reviewer" },
      episode: { id: "t1.e1", status: "failed", file: "/tmp/e", logicalModel: "fixture", workerCostUsd: 0.125, model: "p/physical" },
      episodeText: "unchanged evidence" };
  } } as unknown as ThreadManager;
  const { registered } = registeredTools(manager);
  const tool = registered.get("thread")!;
  let updates = 0;
  const result = await tool.execute("call", { timeLimitMinutes: 30, type: "reviewer", task: "inspect", description: "Inspect work.", longDescription: "Check the work for defects.", model: "fixture", effort: "off", reason: "test" }, undefined, (update) => {
    updates++;
    assert.deepEqual(update.details, { ...display, threadId: "t1", threadName: "probe", type: "reviewer", lines: [], usage, done: true, status: "failed" });
    const text = output(tool.renderResult!(update, { expanded: false, isPartial: true }, theme as never, {} as never));
    assert.match(text, /^reviewer, fixture\/high, \$0\.1250, total time: 0:02\n✗ failed/);
    assert.match(text, /Tool failed: read/); assert.match(text, /Renew credentials/); assert.match(text, /Check results/);
  }, {} as ExtensionToolContext);
  assert.equal(updates, 1);
  assert.deepEqual(result.content, [{ type: "text", text: '[episode t1.e1 | thread t1 "probe" | STATUS: FAILED]\n' +
    'Cost: ≥$0.1250 across reported calls and models. Some cost was not reported | tokens: input ≥0, output ≥0, cache read ≥0, cache write ≥0 | ended p/physical @unknown effort\n\nunchanged evidence' }]);
  const long = output(tool.renderResult!(result, { expanded: true, isPartial: false }, theme as never, {} as never), 160);
  assert.match(long, /^reviewer, fixture\/high, \$0\.1250, total time: 0:02\n✗ failed/);
  assert.doesNotMatch(long, /p\/physical|unchanged evidence|t1\.e1|≥/);
  const text = output(tool.renderResult!(result, { expanded: false, isPartial: false }, theme as never, {} as never));
  assert.match(text, /Tool failed: read/); assert.match(text, /Renew credentials/); assert.match(text, /Check results/);
});

test("episode retrieval and thread-list evidence remain byte-identical after rendering", async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-display-"));
  try {
    const { registered, store } = registeredTools();
    const file = join(root, ".pi", "slate", "episodes", "t1.e1.md");
    mkdirSync(join(root, ".pi", "slate", "episodes"), { recursive: true });
    const text = `${hostile}${links}\n## Key Findings\nALL EVIDENCE\n`;
    writeFileSync(file, text);
    store.episodes.set("t1.e1", { id: "t1.e1", threadId: "t1", task: "task", status: "ok", file, createdAt: 1 });
    const tool = registered.get("episode")!;
    const result = await tool.execute("id", { id: "t1.e1" }, undefined, undefined, { cwd: root } as ExtensionToolContext);
    assert.deepEqual(result.content, [{ type: "text", text }]);
    for (const expanded of [false, true]) output(renderCompactResult("episode", result, { expanded }, theme));
    assert.deepEqual(result.content, [{ type: "text", text }]);
    assert.equal(readFileSync(file, "utf8"), text);
    const list = await registered.get("threads")!.execute("id", {}, undefined, undefined, {
      sessionManager: { getSessionId: () => "compact-display" },
    } as ExtensionToolContext);
    assert.deepEqual(list.content, [{ type: "text", text: "No threads yet. Use the thread tool to create one." }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("long descriptions are plain indented paragraphs in each thread row state", () => {
  for (const [status, partial, started] of [
    ["waiting", true, false], ["running", true, false], ["running", true, true],
    ["successful", false, true], ["failed", false, false], ["cancelled", false, true],
  ] as const) {
    const args = { description: "Read the guide", longDescription: "Thread\x1b[31m\u009d8;;unsafe\u009c purpose\r\n⚠ warning" };
    const details = { threadId: "t1", displayStatus: status,
      ...(started ? { displayStartedAt: 100 } : {}),
      ...(started || status !== "running" ? { displayStep: "Read", displayLongStep: "Step purpose\n✓ successful" } : {}) };
    const render = (expanded: boolean, width: number) => renderCompactResult("thread", { details },
      { expanded, isPartial: partial }, theme, { args }).render(width).map(line => line.trimEnd());
    assert.doesNotMatch(render(false, 80).join("\n"), /purpose|⚠ warning/);
    assert.equal(render(true, 80)[0], "  Thread purpose ⚠ warning");
    const narrow = render(true, 13);
    const threadEnd = narrow.findIndex(line => !line.startsWith("  "));
    assert.ok(threadEnd > 1);
    assert.equal(narrow.slice(0, threadEnd).map(line => line.trim()).join(" "), "Thread purpose ⚠ warning");
    const lines = render(true, 80);
    if (status === "running" && started) assert.deepEqual(lines.slice(1, 3), ["Step: Read", "  Step purpose ✓ successful"]);
    else assert.doesNotMatch(lines.join("\n"), /Step purpose/);
  }
  const { registered } = registeredTools();
  initTheme(undefined, false);
  const exporter = createToolHtmlRenderer({ getToolRenderers: name => registered.get(name), theme: piTheme, cwd: "/tmp", width: 80 });
  const longDescription = "Use <plain text> to describe the result.";
  assert.doesNotMatch(exporter.renderCall("long", "thread", { description: "Read", longDescription }) ?? "", /plain text/u);
  const result = exporter.renderResult("long", "thread", [], { threadId: "t1", done: true, status: "ok" }, false);
  assert.doesNotMatch(result?.collapsed ?? "", /plain text/u);
  assert.match(result?.expanded ?? "", /Use &lt;plain text&gt; to describe the result\.[\s\S]*successful/u);
});
