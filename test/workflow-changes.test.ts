import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { CHANGE_RECORDS_DOC, SAFE_RECORD_WRITE_DOC } from "../extension/paths.ts";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "../extension/index.ts";
import { createChangeFolder, isChangeFolder } from "../extension/artifact-names.ts";
import { createChangeDirectory } from "../extension/slate-files.ts";
import { ADOPTED_SNAPSHOT_FIELDS, SlateStore, type SlateSnapshot } from "../extension/state.ts";
import { registerSlateTools } from "../extension/tools.ts";
import { ThreadManager } from "../extension/threads.ts";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { workerPreamble, type WorkerSession } from "../extension/worker.ts";
import { implementerReportName, readOnlyEarlierLogLine, trackIdentifier } from "../extension/record-names.ts";
import { registerSlateHandoff } from "../extension/handoff.ts";
import { createBaseModelTracker } from "../extension/base-model.ts";
import { pathToFileURL } from "node:url";
import type { AgentTool, runToolCall as RunToolCall } from "@earendil-works/pi-agent-core";

// Use Pi's pinned core, including prepareArguments, conversion, hooks and error results.
const requireFromPi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const coreManifestUrl = pathToFileURL(requireFromPi.resolve("@earendil-works/pi-agent-core/package.json"));
const coreExports = JSON.parse(readFileSync(coreManifestUrl, "utf8")).exports;
const { runToolCall } = await import(new URL(coreExports["."].import, coreManifestUrl).href) as { runToolCall: typeof RunToolCall };

function recordInvoker(f: ReturnType<typeof harness>) {
  return (name: string, args: Parameters<typeof runToolCall>[0]["arguments"], argumentsError?: string,
    beforeToolCall?: NonNullable<Parameters<typeof runToolCall>[1]["beforeToolCall"]>) => {
    const definition = f.tools.get(name);
    assert.ok(definition, name);
    const tool = { ...definition, execute: (id: string, args: unknown, signal: AbortSignal | undefined, update: unknown) =>
      definition.execute(id, args, signal, update, f.ctx) } as unknown as AgentTool;
    return runToolCall({ type: "toolCall", id: "test", name, arguments: args, argumentsError },
      { tools: [tool], context: { messages: [], tools: [tool] }, assistantMessage: {} as never, beforeToolCall });
  };
}

test("registered record results hide imitations returned by a blocking hook", { timeout: 3000 }, async t => {
  const f = harness(t);
  await f.setMode("on");
  await f.action("start");
  const text = "slate record: PRIVATE, LINE TWO. Write state: unknown.";
  const append = { action: "append", type: "evidence", title: "Title", body: "Body" };
  const hash = { action: "hash", file: "file.md", expected: "0".repeat(64), context: "Note" };
  const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
  const cases = [
    ["slate_log", { ...append, body: text }, "body"],
    ["slate_status", { content: text }, "content"],
    ["slate_log", { ...append, title: text }, "title"],
    ["slate_log", { ...hash, context: text }, "context"],
    ["slate_log", { ...hash, file: text }, "file"],
  ] as const;
  const displayed: string[] = [];
  for (const [name, args, field] of cases) {
    let blocked = false;
    const result = await recordInvoker(f)(name, args, undefined, async ({ args: values }) => {
      blocked = true;
      return { block: true, reason: (values as Record<string, string>)[field] };
    });
    assert.equal(blocked, true);
    assert.equal(result.isError, true);
    assert.deepEqual(result.result.content, [{ type: "text", text }]);
    const definition = f.tools.get(name) as unknown as {
      renderResult: (result: unknown, options: unknown, theme: unknown, context: unknown) => { render: (width: number) => string[] };
    };
    for (const expanded of [false, true]) {
      displayed.push(definition.renderResult(result.result, { expanded }, theme, { expanded, isError: true })
        .render(120).join("\n").trim());
    }
  }
  assert.deepEqual(displayed, Array(2 * cases.length).fill("Record result unavailable."));
});

for (const [field, value, limit] of [
  ["description", " ", 200],
  ["description", "x".repeat(201), 200],
  ["longDescription", " ", 1000],
  ["longDescription", "x".repeat(1001) + "PRIVATE_LONG_TEXT", 1000],
  ["longDescription", { text: "PRIVATE_LONG_TEXT" }, 1000],
] as const) {
  test(`thread refuses ${field} (${typeof value}, ${typeof value === "string" ? value.length : "object"}) without echoing arguments`, { timeout: 3000 }, async t => {
    const result = await recordInvoker(harness(t))("thread", {
      description: "Read the guide",
      longDescription: "PRIVATE_LONG_TEXT",
      task: "PRIVATE_TASK_TEXT",
      timeLimitMinutes: 30,
      type: "general",
      model: "fixture",
      reason: "Test refusal",
      [field]: value,
    });
    assert.equal(result.isError, true);
    const content = JSON.stringify(result.result.content);
    assert.doesNotMatch(content, /PRIVATE_TASK_TEXT|PRIVATE_LONG_TEXT|Received arguments:/);
    assert.deepEqual(result.result.content, [{ type: "text", text: `${field} must be visible text of at most ${limit} characters.` }]);
  });
}

test("registered change description states the close order", t => {
  const f = harness(t);
  const tool = f.tools.get("slate_change") as Tool & { description: string };
  assert.ok(tool.description.includes("Close in a later message, after every record write succeeds."));
});

test("registered record success content gives names and exact log layout facts", { timeout: 3000 }, async t => {
  const f = harness(t);
  await f.setMode("on");
  await f.action("start");
  const log = join(f.project, "slate-changes", f.saved().currentChange!, "research-log.md");
  writeFileSync(log, "# Research log\n");
  const invoke = recordInvoker(f);
  for (const [name, sentence] of [
    ["slate_log", "Success gives the record name, action, added line break count and whether a word was split."],
    ["slate_status", "Success gives the record name."],
  ] as const) assert.ok((f.tools.get(name) as Tool & { description: string }).description.includes(sentence));
  const check = async (name: string, args: Parameters<typeof invoke>[1], text: string) => {
    const result = await invoke(name, args);
    assert.equal(result.isError, false, JSON.stringify(result.result.content));
    assert.deepEqual(result.result.content, [{ type: "text", text }]);
  };
  const append = { action: "append", type: "evidence", title: "Private title" };
  await check("slate_log", { ...append, body: "X".repeat(5000) },
    "Record: research-log.md. Action: append. Added line breaks: 1. Split word: true.");
  await check("slate_log", { ...append, body: "Private words ".repeat(360) },
    "Record: research-log.md. Action: append. Added line breaks: 1. Split word: false.");
  await check("slate_log", { ...append, body: "Private body" },
    "Record: research-log.md. Action: append. Added line breaks: 0. Split word: false.");
  await check("slate_log", { action: "create", track: "3.2" },
    "Record: track-3.2-research-log.md. Action: create. Added line breaks: 0. Split word: false.");
  const status = "Private status";
  await check("slate_status", { content: status }, "Record: status.md.");
  const hash = { action: "hash", file: "status.md", expected: createHash("sha256").update(status).digest("hex"), track: "3.2" };
  await check("slate_log", { ...hash, context: "Private note" },
    "Record: track-3.2-research-log.md. Action: hash. Added line breaks: 0. Split word: false.");
  await check("slate_log", { ...hash, context: "Y".repeat(5000) },
    "Record: track-3.2-research-log.md. Action: hash. Added line breaks: 1. Split word: true.");
});

test("registered record tools reject private invalid arguments before Pi can echo them", { timeout: 3000 }, async t => {
  const f = harness(t, false);
  const text = "FABRICATED_RECORD_TEXT";
  const append = { action: "append", type: "evidence", title: text, body: text };
  const invoke = recordInvoker(f);
  for (const [name, good, wrong, missing] of [
    ["slate_log", append, { ...append, body: [text] }, { action: "append", title: text }],
    ["slate_status", { content: text }, { content: [text] }, { extra: text }],
  ] as const) {
    const refused = [
      await invoke(name, wrong), await invoke(name, missing), await invoke(name, { ...good, extra: text }), await invoke(name, {}),
      await invoke(name, {}, "Received arguments: " + text),
    ];
    for (const result of refused) {
      assert.equal(result.isError, true);
      assert.deepEqual(result.result.content, [{ type: "text", text: "slate record: invalid record arguments. Write state: no-write." }]);
    }
    const off = await invoke(name, good);
    assert.equal(off.isError, true);
    assert.deepEqual(off.result.content, [{ type: "text", text: "slate record: orchestrator mode required. Write state: no-write." }]);
    const render = f.tools.get(name) as unknown as {
      renderCall: (args: unknown, theme: unknown, context: unknown) => { render: (width: number) => string[] };
      renderResult: (result: unknown, options: unknown, theme: unknown, context: unknown) => { render: (width: number) => string[] };
    };
    const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
    for (const expanded of [false, true]) {
      const call = (args: unknown) => render.renderCall(args, theme, { expanded }).render(120).join("\n");
      const publicFields = name === "slate_log" ? { ...append, title: "Public title" } : good;
      if (expanded) assert.match(call(publicFields), /FABRICATED_RECORD_TEXT/);
      else {
        assert.doesNotMatch(call(publicFields), /FABRICATED_RECORD_TEXT/);
        assert.match(call(publicFields), name === "slate_log" ? /append root log evidence Public title/ : /status\.md/);
      }
      for (const malformed of [wrong, missing, { ...good, extra: text }, {}, null, undefined, []]) {
        assert.match(call(malformed), /invalid display data/);
        assert.doesNotMatch(call(malformed), /FABRICATED_RECORD_TEXT/);
      }
      for (const isError of [false, true]) {
        const result = { content: [{ type: "text", text }], details: { text } };
        assert.doesNotMatch(render.renderResult(result, { expanded }, theme, { expanded, isError, args: good }).render(120).join("\n"), /FABRICATED_RECORD_TEXT/);
      }
    }
  }
  await f.setMode("on");
  const opened = await f.action("start");
  const folder = (opened as unknown as { details: { folder: string } }).details.folder;
  const dir = join(f.project, "slate-changes", folder);
  writeFileSync(join(dir, "research-log.md"), "Existing manual log");
  for (const [name, params, bad, reason] of [
    ["slate_log", append, { ...append, title: "\u0000" + text }, /invalid log text/],
    ["slate_status", { content: text }, { content: text.repeat(4096) }, /status line exceeds/],
  ] as const) {
    assert.ok(f.active().includes(name));
    const failed = await invoke(name, bad);
    assert.equal(failed.isError, true);
    const error = JSON.stringify(failed.result.content);
    assert.match(error, reason);
    assert.match(error, /Write state: no-write/);
    assert.ok(!error.includes(text));
    const succeeded = await invoke(name, params);
    assert.equal(succeeded.isError, false);
    const definition = f.tools.get(name) as unknown as {
      renderResult: (result: unknown, options: unknown, theme: unknown, context: unknown) => { render: (width: number) => string[] };
    };
    const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
    for (const expanded of [false, true]) {
      const view = (value: typeof succeeded) => definition.renderResult(
        value.result, { expanded }, theme, { expanded, isError: value.isError },
      ).render(120).join("\n");
      assert.match(view(succeeded), name === "slate_log" ? /✓ research-log\.md/ : /✓ status\.md/);
      assert.match(view(failed), /Write state: no-write/);
      assert.doesNotMatch(view(succeeded) + view(failed), /FABRICATED_RECORD_TEXT/);
      assert.doesNotMatch(JSON.stringify(succeeded.result), /FABRICATED_RECORD_TEXT/);
    }
    const path = join(dir, name === "slate_log" ? "research-log.md" : "status.md");
    const alias = join(dir, "extra-name");
    linkSync(path, alias);
    try {
      const blocked = await invoke(name, params);
      const expected = "slate record: record has multiple names, possibly due to interrupted creation. Write state: no-write.";
      assert.equal(blocked.isError, true);
      assert.deepEqual(blocked.result.content, [{ type: "text", text: expected }]);
      for (const expanded of [false, true]) {
        assert.equal(definition.renderResult(blocked.result, { expanded }, theme, { expanded, isError: blocked.isError })
          .render(120).join("\n").trim(), expected);
      }
    } finally { rmSync(alias); }
  }
  assert.equal((await invoke("slate_log", { action: "create", track: 1 })).isError, false);
  assert.equal((await invoke("slate_log", { action: "hash", file: "status.md",
    expected: createHash("sha256").update(text).digest("hex"), context: text, track: 1 })).isError, false);
  const trackPath = join(dir, "track-1-research-log.md");
  const beforeMismatch = readFileSync(trackPath);
  const mismatch = await invoke("slate_log", {
    action: "hash", file: "status.md", expected: "0".repeat(64), context: text, track: 1,
  });
  assert.equal(mismatch.isError, true);
  const mismatchText = JSON.stringify(mismatch.result.content);
  assert.match(mismatchText, /SHA-256 mismatch\. Write state: no-write\./);
  assert.doesNotMatch(mismatchText, /FABRICATED_RECORD_TEXT/);
  assert.deepEqual(readFileSync(trackPath), beforeMismatch);
  assert.equal((await invoke("slate_log", { action: "create" })).isError, true);
  assert.equal((await invoke("slate_log", { action: "hash", context: text })).isError, true);
  assert.match(readFileSync(join(dir, "research-log.md"), "utf8"), /^Existing manual log\n## \[evidence\]/);
  assert.equal(readFileSync(join(dir, "status.md"), "utf8"), text);
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error(text); });
  syncBuiltinESMExports();
  try {
    const tool = f.tools.get("slate_status")!;
    await assert.rejects(tool.execute("unknown", { content: text + " replacement" }, undefined, undefined, f.ctx),
      { message: "slate record: replacement could not be verified. Write state: unknown." });
  } finally { rename.mock.restore(); syncBuiltinESMExports(); }
  const write = t.mock.method(fs, "writeSync", () => { throw new Error(text); });
  syncBuiltinESMExports();
  try {
    const tool = f.tools.get("slate_log")!;
    await assert.rejects(tool.execute("unknown", append, undefined, undefined, f.ctx),
      (err: Error) => /append could not be verified.*Write state: unknown.*Earlier bytes:/.test(err.message) && !err.message.includes(text));
  } finally { write.mock.restore(); syncBuiltinESMExports(); }
});

test("registered track log creation matches both byte forms in its description", { timeout: 3000 }, async t => {
  const f = harness(t);
  await f.setMode("on");
  await f.action("start");
  const source = f.saved().currentChange!;
  const tool = f.tools.get("slate_log")!;
  const description = (tool as Tool & { description: string }).description;
  const forms = /Create writes `([^`]+)` followed by one line feed\. If the direct source folder has that track log, create writes `([^`]+)` followed by one line feed instead\./u.exec(description);
  assert.ok(forms, "the create description gives both exact byte forms");
  const create = async (track: number) => {
    await tool.execute("create", { action: "create", track }, undefined, undefined, f.ctx);
    return readFileSync(join(f.project, "slate-changes", f.saved().currentChange!, `track-${track}-research-log.md`));
  };
  assert.deepEqual(await create(1), Buffer.from(forms[1] + "\n"));
  f.session("fork-owner");
  await f.start("fork");
  assert.equal(f.saved().sourceChange, source);
  assert.deepEqual(await create(1), Buffer.from(forms[2]!.replace("<source>", source).replace("<track>", "1") + "\n"));
  assert.deepEqual(await create(2), Buffer.from(forms[1] + "\n"));
});

type Tool = { execute: (...args: any[]) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> };
function harness(t: import("node:test").TestContext, trusted = true) {
  const root = mkdtempSync(join(tmpdir(), "slate-changes-"));
  const project = join(root, "project");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events = new Map<string, Array<(event: any, ctx: ExtensionContext) => unknown>>();
  const tools = new Map<string, Tool>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => unknown }>();
  const warnings: string[] = [];
  let active = ["read", "thread", "slate_change"];
  let branch: Array<{ type: "custom"; customType: string; data: SlateSnapshot }> = [];
  const entries: typeof branch = [];
  let sessionId = "successor";
  let failSave = false;
  let failNextSave = false;
  let hasUI = true;
  const pi = {
    on(name: string, handler: (event: any, ctx: ExtensionContext) => unknown) { events.set(name, [...(events.get(name) ?? []), handler]); },
    registerCommand(name: string, command: { handler: (args: string, ctx: ExtensionContext) => unknown }) { commands.set(name, command); },
    registerTool(tool: Tool & { name: string }) { tools.set(tool.name, tool); },
    registerToolRenderer() {},
    getActiveTools: () => active,
    setActiveTools(names: string[]) { active = names; },
    getAllTools: () => [...tools.values()],
    getThinkingLevel: () => undefined, sendMessage() {},
    appendEntry(name: string, data: SlateSnapshot) {
      if (failSave || failNextSave) { failNextSave = false; throw new Error("injected save failure"); }
      const entry = { type: "custom" as const, customType: name, data: structuredClone(data) };
      entries.push(entry); branch.push(entry);
    },
  };
  const ctx = {
    cwd: project, mode: "rpc", get hasUI() { return hasUI; }, model: undefined, modelRegistry: {},
    isProjectTrusted: () => trusted,
    sessionManager: { getBranch: () => branch, getEntries: () => entries, getSessionId: () => sessionId, getSessionFile: () => undefined },
    ui: { notify: (message: string) => warnings.push(message), setWidget() {}, setStatus() {} },
  } as unknown as ExtensionContext;
  extension(pi as unknown as ExtensionAPI);
  return {
    project, root, tools, warnings, entries, ctx, active: () => active,
    async event(name: string) { for (const handler of events.get(name) ?? []) await handler({}, ctx); },
    async start(reason: string) { for (const handler of events.get("session_start") ?? []) await handler({ reason }, ctx); },
    async doctrine() {
      let systemPrompt: string | undefined;
      for (const handler of events.get("before_agent_start") ?? []) {
        const result = await handler({ systemPrompt: systemPrompt ?? "BASE" }, ctx) as { systemPrompt?: string } | undefined;
        systemPrompt = result?.systemPrompt ?? systemPrompt;
      }
      assert.ok(typeof systemPrompt === "string", "the doctrine handler supplies a system prompt");
      return systemPrompt;
    },
    async action(action: "start" | "close") { return tools.get("slate_change")!.execute("id", { action }, undefined, undefined, ctx); },
    async resume() { await commands.get("slate")!.handler("resume", ctx); },
    async setMode(value: "on" | "off") { await commands.get("slate")!.handler(value, ctx); },
    saved() { return entries.at(-1)!.data; },
    branchTo(snapshot: SlateSnapshot) { branch = [{ type: "custom", customType: "slate-state", data: snapshot }]; },
    session(id: string) { sessionId = id; },
    failSaves(value: boolean) { failSave = value; },
    failNextSave() { failNextSave = true; },
    headless() { hasUI = false; },
    handoff(snapshot: SlateSnapshot) {
      branch = [{ type: "custom", customType: "slate-handoff", data: { sessionId: "successor", snapshot } as unknown as SlateSnapshot }];
    },
  };
}

test("start, close, resume, reload and handoff preserve one visible change without deletion", { timeout: 10000 }, async (t) => {
  const f = harness(t);
  await f.start("startup");
  assert.ok(!f.active().includes("slate_change"), "mode off hides the action");
  await assert.rejects(f.action("start"), /requires orchestrator mode/);
  const snapshot = f.saved.bind(f);
  // Enable the saved orchestrator mode through a restored snapshot.
  f.branchTo({ format: "single-action-v1", threads: [], episodes: [], orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0 });
  await f.start("reload");
  assert.ok(f.active().includes("slate_change"));
  const result = await f.action("start");
  const name = snapshot().currentChange!;
  assert.ok(isChangeFolder(name));
  assert.equal(snapshot().changeOwnerSessionId, "successor");
  assert.match(result.content[0]!.text, new RegExp(name));
  const log = join(f.project, "slate-changes", name, "research-log.md");
  assert.equal(readFileSync(log, "utf8"), "# Research log\n");
  assert.match(await f.doctrine(), new RegExp(`Current research log: slate-changes/${name}/research-log.md`));
  assert.match(await f.doctrine(), new RegExp(`slate-changes/${name}/track-<number>-implementer-report.md`));
  await assert.rejects(f.action("start"), /close the current change/);
  for (const reason of ["resume", "reload", "startup"]) {
    await f.start(reason);
    assert.equal(snapshot().currentChange, name, `${reason} continues the folder`);
  }
  const handoff = structuredClone(snapshot());
  f.branchTo(handoff);
  await f.start("startup");
  assert.equal(snapshot().currentChange, name, "saved successor state continues the folder");
  await f.action("close");
  assert.equal(snapshot().currentChange, undefined);
  assert.equal(existsSync(log), true, "close deletes nothing");
  await f.start("resume");
  assert.equal((await f.doctrine()).includes(`Current research log: slate-changes/${name}`), false);
});

test("change actions retain closed state after a failed start save and restore ownership after a failed close save", { timeout: 1000 }, async (t) => {
  const f = harness(t);
  f.branchTo({ format: "single-action-v1", threads: [], episodes: [], orchestratorMode: true,
    paused: false, workerCostUsd: 0, carriedCostUsd: 0 });
  await f.start("resume");
  await assert.rejects(f.action("close"), /no change is open/);
  f.failNextSave();
  await assert.rejects(f.action("start"), /injected save failure/);
  assert.match(await f.doctrine(), /No change open/);
  await f.action("start");
  const source = f.saved().currentChange!;
  f.branchTo({ ...f.saved(), changeOwnerSessionId: "parent" });
  await f.start("fork");
  const folder = f.saved().currentChange!;
  f.failNextSave();
  await assert.rejects(f.action("close"), /injected save failure/);
  assert.match(await f.doctrine(), new RegExp(`Current research log: slate-changes/${folder}/research-log.md`));
  assert.match(await f.doctrine(), new RegExp(`Read-only source log: slate-changes/${source}/research-log.md`));
  for (const stage of ["save", "reload"]) {
    if (stage === "reload") await f.start("reload");
    await f.resume();
    const saved = f.saved();
    assert.deepEqual([saved.currentChange, saved.sourceChange, saved.changeOwnerSessionId], [folder, source, "successor"], stage);
  }
  await f.action("close");
  assert.equal(f.saved().currentChange, undefined);
  assert.equal(existsSync(join(f.project, "slate-changes", folder, "research-log.md")), true);
});

test("session ownership isolates forks and copied parent history after tree movement", { timeout: 10000 }, async (t) => {
  const f = harness(t);
  const first = createChangeFolder();
  createChangeDirectory(f.project, first);
  const base: SlateSnapshot = { format: "single-action-v1", threads: [], episodes: [], currentChange: first, changeOwnerSessionId: "parent", orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0 };
  f.branchTo(base);
  await f.start("fork");
  const second = f.saved().currentChange!;
  assert.notEqual(second, first);
  assert.equal(f.saved().changeOwnerSessionId, "successor");
  assert.equal(readFileSync(join(f.project, "slate-changes", second, "research-log.md"), "utf8"), `Read-only earlier log: slate-changes/${first}/research-log.md\n`);
  assert.equal(f.saved().sourceChange, first);
  f.branchTo(base); // /tree selects inherited history before the fork's own state entry.
  await f.start("reload");
  const third = f.saved().currentChange!;
  assert.notEqual(third, first);
  assert.notEqual(third, second, "tree reload creates its own folder");
  assert.equal(f.entries.length, 2, "tree reload persists the new ownership");
  assert.match(await f.doctrine(), new RegExp(`Current research log: slate-changes/${third}/research-log.md`));
  assert.equal(f.saved().sourceChange, first);
  f.session("later-fork");
  f.branchTo(f.saved());
  await f.start("fork");
  assert.equal(f.saved().sourceChange, third);
  assert.equal(readFileSync(join(f.project, "slate-changes", f.saved().currentChange!, "research-log.md"), "utf8"), `Read-only earlier log: slate-changes/${third}/research-log.md\n`);
  const doctrine = await f.doctrine();
  assert.match(doctrine, new RegExp(`Read-only source log: slate-changes/${third}/research-log.md`));
  assert.doesNotMatch(doctrine, new RegExp(`Read-only source log: slate-changes/${first}/research-log.md`));
  assert.equal(readFileSync(join(f.project, "slate-changes", first, "research-log.md"), "utf8"), "# Research log\n");
});

test("failed ownership allocation persists no open change across reload", { timeout: 10000 }, async (t) => {
  const f = harness(t);
  const source = createChangeFolder();
  const base: SlateSnapshot = { format: "single-action-v1", threads: [], episodes: [], currentChange: source,
    changeOwnerSessionId: "parent", orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0 };
  f.branchTo(base);
  writeFileSync(join(f.project, "slate-changes"), "blocked");
  await f.start("fork");
  assert.equal(f.saved().currentChange, undefined, "failure saves closed state");
  assert.match(f.warnings.join("\n"), /No change is open/);
  rmSync(join(f.project, "slate-changes"));
  await f.start("reload");
  assert.match(await f.doctrine(), /No change open/);
  assert.equal(f.saved().currentChange, undefined, "reload cannot reopen the source");
  assert.equal(existsSync(join(f.project, "slate-changes", source)), false);
});

test("failed first ownership save persists the closed state", { timeout: 10000 }, async (t) => {
  const f = harness(t);
  const source = createChangeFolder();
  createChangeDirectory(f.project, source);
  f.branchTo({ format: "single-action-v1", threads: [], episodes: [], currentChange: source,
    changeOwnerSessionId: "parent", orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0 });
  f.failNextSave();
  await f.start("fork");
  assert.equal(f.saved().currentChange, undefined);
  assert.match(f.warnings.join("\n"), /injected save failure/);
  await f.start("reload");
  assert.match(await f.doctrine(), /No change open/);
});

test("failed cleanup save reports a second warning", { timeout: 10000 }, async (t) => {
  const f = harness(t);
  const source = createChangeFolder();
  f.branchTo({ format: "single-action-v1", threads: [], episodes: [], currentChange: source,
    changeOwnerSessionId: "parent", orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0 });
  writeFileSync(join(f.project, "slate-changes"), "blocked");
  f.failSaves(true);
  await f.start("fork");
  assert.match(f.warnings.join("\n"), /could not persist the closed change/);
  assert.match(await f.doctrine(), /No change open/);
});

test("same session id continues a change and missing or invalid owners allocate", { timeout: 10000 }, async (t) => {
  const f = harness(t);
  const first = createChangeFolder();
  createChangeDirectory(f.project, first);
  const base: SlateSnapshot = { format: "single-action-v1", threads: [], episodes: [], currentChange: first,
    changeOwnerSessionId: "successor", orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0 };
  f.branchTo(base);
  for (const reason of ["resume", "reload", "startup"]) {
    await f.start(reason);
    assert.equal((await f.doctrine()).includes(`Current research log: slate-changes/${first}/`), true);
    assert.equal(f.entries.length, 0, "matching owner does not allocate or save");
  }
  for (const owner of [undefined, "", 12] as unknown[]) {
    f.branchTo({ ...base, changeOwnerSessionId: owner as string });
    await f.start("reload");
    assert.notEqual(f.saved().currentChange, first);
    assert.equal(f.saved().sourceChange, first);
    assert.equal(f.saved().changeOwnerSessionId, "successor");
  }
});

test("headless invalid names and owner have a diagnostic", { timeout: 10000 }, async (t) => {
  const f = harness(t);
  f.headless();
  f.branchTo({ format: "single-action-v1", threads: [], episodes: [], currentChange: "../bad",
    sourceChange: "../also-bad", changeOwnerSessionId: "", orchestratorMode: true,
    paused: false, workerCostUsd: 0, carriedCostUsd: 0 });
  const messages: string[] = [];
  const warn = console.warn;
  console.warn = (message: string) => { messages.push(message); };
  try { await f.start("reload"); } finally { console.warn = warn; }
  assert.match(messages.join("\n"), /invalid currentChange/);
  assert.match(messages.join("\n"), /invalid sourceChange/);
  assert.match(messages.join("\n"), /invalid changeOwnerSessionId/);
});

test("real handoff session_start adopts and saves the same current change", { timeout: 10000 }, async (t) => {
  const f = harness(t);
  const folder = createChangeFolder();
  createChangeDirectory(f.project, folder);
  f.handoff({ format: "single-action-v1", threads: [], episodes: [], currentChange: folder,
    orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0 });
  await f.start("startup");
  assert.equal(f.saved().currentChange, folder);
  assert.equal(f.saved().changeOwnerSessionId, "successor");
  assert.equal(f.saved().paused, true);
  await f.start("reload");
  assert.equal(f.saved().currentChange, folder, "handoff successor continues the folder");
  assert.equal(readFileSync(join(f.project, "slate-changes", folder, "research-log.md"), "utf8"), "# Research log\n");
});

test("hostile snapshot and fork source names are refused, reported, and never used", { timeout: 10000 }, async (t) => {
  const f = harness(t);
  const bad: SlateSnapshot = { format: "single-action-v1", threads: [], episodes: [], currentChange: "../outside", sourceChange: "change-20260230T000000Z-" + "0".repeat(32), orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0 };
  f.branchTo(bad);
  await f.start("fork");
  assert.ok(f.warnings.some((s) => s.includes("invalid currentChange")));
  assert.ok(f.warnings.some((s) => s.includes("sourceChange")));
  assert.equal(f.entries.length, 0, "invalid fork source creates no new save");
  assert.match(await f.doctrine(), /No change open\. Use slate_change start/);
  assert.equal(existsSync(join(f.project, "slate-changes")), false);
});

test("change creation refuses a symbolic-link directory component", (t) => {
  const f = harness(t);
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(f.project, "slate-changes"));
  assert.throws(() => createChangeDirectory(f.project, createChangeFolder()), /symbolic link/);
  assert.equal(existsSync(join(f.root, "outside", "research-log.md")), false);
});

test("the real change tool refuses a linked parent and creates no outside file", { timeout: 10000 }, async (t) => {
  const f = harness(t);
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(f.project, "slate-changes"));
  f.branchTo({ format: "single-action-v1", threads: [], episodes: [], orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0 });
  await f.start("resume");
  await assert.rejects(f.action("start"), /symbolic link/);
  assert.equal(f.entries.length, 0);
  assert.deepEqual(lstatSync(join(f.project, "slate-changes")).isSymbolicLink(), true);
});

test("folder grammar rejects malformed, calendar-invalid, traversal and runtime names", () => {
  const generated = createChangeFolder();
  assert.equal(isChangeFolder(generated), true);
  for (const candidate of ["../other", "change-20260230T123456Z-" + "a".repeat(32), "change-20260101T123456Z-" + "G".repeat(32), "runtime-20260101T123456Z-" + "a".repeat(32), generated + "/log"])
    assert.equal(isChangeFolder(candidate), false, candidate);
  assert.deepEqual(Object.keys(ADOPTED_SNAPSHOT_FIELDS), ["format", "threads", "episodes", "threadSeq", "resetBoundaries", "currentChange", "changeOwnerSessionId", "sourceChange", "orchestratorMode", "paused", "pauseReason", "workerCostUsd", "carriedCostUsd"]);
});

const reportMethodGroups = [
  ["destination", ["Under `slate-changes/`, write only this report, assigned implementation maps and action scratch."]],
  ["start copy", ["Before each action’s first report write, copy the report to a temporary file.", "For a new report, use an empty copy."]],
  ["first append", ["Start reports with `>>`. Later appends use only `>>`."]],
  ["append", ["Write each new text to its own temporary file.", "Create reports with the first `>>`.", "Append each temporary file with `>>`."]],
  ["final check", ["After the last write, the implementer checks the whole report once with `cat` and `cmp`.", "The report must equal the start copy plus all appended temporary files in order."]],
  ["report", ["Report the path, comparison and result in the final response.", "Report a failed or unclear append or check and stop. Never retry that append."]],
] as const;

const mapRules = [
  "Map duties apply in new or migrated changes.",
  `For maps, read <${CHANGE_RECORDS_DOC}> § Manual records and safe writes before writing.`,
  "Maps explain committed source at implementation end.",
  "For each delivered source commit, fixers update affected statements and the named commit, even if no statement changes.",
  `Create assigned new maps only with the installed safe-record-write command. Read <${SAFE_RECORD_WRITE_DOC}>: introduction and § Record preparation and recovery execution for edits, preservation and present-record repair, all for command creation (also absent-record restoration). Hash and successor checks: record-only.`,
  "Keep interrupted edits as edits even when their destinations vanish.",
  "Pause map writes unless the task names the destination, creation or edit, write and check methods, read-only sources and, for edits, the eligible stored-bytes hash and verified preserved-copy path.",
  "Tasks name checked map-attempt entries.",
  "A record-only worker checks stored bytes against the writer's same-attempt report. The orchestrator logs the result.",
] as const;
function assertMapMethod(task: string, rules: readonly string[] = mapRules) {
  for (const rule of rules) assert.equal(task.split(rule).length, 2, rule);
}

test("runtime map fields remain a subset of common safe-write duties", () => {
  const common = readFileSync(CHANGE_RECORDS_DOC, "utf8");
  const owner = common.match(/Tasks name destinations, creation\/edit, write\/check methods, read-only sources and checked operation\/attempt entries\./)![0]!.replace("destinations", "destination").replace("creation/edit", "creation or edit").replace("write/check methods", "write and check methods") + " " + common.match(/Edit tasks name ([^.]+)\./)![1]!;
  const guidance = readFileSync(new URL("../extension/tools.ts", import.meta.url), "utf8");
  const runtime = guidance.match(/Pause map writes unless the task names ([^.]+)\./)![1]!;
  const fields = runtime.replace("and, for edits, ", ", ").split(/, | and /);
  assert.ok(fields.length >= 4);
  for (const field of fields) assert.ok(owner.includes(field.replace(/^the /, "")), field);
  assert.ok(common.includes("Tasks name destinations, creation/edit, write/check methods, read-only sources and checked operation/attempt entries."));
  assert.ok(common.includes("Edit tasks name the eligible stored-bytes hash, verified preserved-copy path and checked entries."));
});

function assertReportMethod(task: string, groups: readonly (readonly [string, readonly string[]])[] = reportMethodGroups) {
  for (const [group, sentences] of groups) {
    assert.ok(task.includes(sentences.join(" ")), `generated ${group} guidance must match the approved method`);
    for (const sentence of sentences) assert.equal(task.split(sentence).length, 2, `${group} sentence must appear once`);
  }
}

test("method clauses occur once and clauses within each report group stay in order", () => {
  const groups = [["first", ["Red.", "Round."]], ["later", ["Blue.", "Square."]]] as const;
  assertReportMethod("Red. Round. Blue. Square.", groups);
  assert.throws(() => assertReportMethod("Red. Blue. Square.", groups), /first guidance/);
  assert.throws(() => assertReportMethod("Red. Round.", groups), /later guidance/);
  assert.throws(() => assertReportMethod("Red. Round. Square. Blue.", groups), /later guidance/);
  assert.throws(() => assertReportMethod("Red. Round. Blue. Square. Blue.", groups), /later sentence must appear once/);
  const clauses = ["Red.", "Round."];
  assertMapMethod("Red. Round.", clauses);
  assert.throws(() => assertMapMethod("Red.", clauses), /Round/);
  assert.throws(() => assertMapMethod("Red. Round. Red.", clauses), /Red/);
});

test("implementer receives its report path and approved method with and without a source", { timeout: 10000 }, async () => {
  let thread: Tool | undefined;
  let task: string | undefined;
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  store.currentChange = "change-20261004T000000Z-" + "c".repeat(32);
  registerSlateTools({ registerTool(tool: Tool & { name: string }) { if (tool.name === "thread") thread = tool; } } as unknown as ExtensionAPI,
    store, () => ({ async dispatch(opts: { task: string }) {
      task = opts.task;
      return {
        thread: { id: "t1", name: "implementation", type: "implementer" },
        episode: { id: "t1.e1", status: "ok", file: "/unused" },
        episodeText: "done", warnings: [], usage: {},
      };
    } }) as unknown as ThreadManager);
  assert.ok(thread);
  const call = { timeLimitMinutes: 30, name: "implementation", type: "implementer", task: "Make the fix", description: "Make the fix.", longDescription: "Run the fixture to verify the result.", model: "sol-6.1", effort: "high", reason: "routine" };
  const missing = await thread.execute("id", call, undefined, undefined, {});
  assert.equal(missing.isError, true);
  assert.match(missing.content[0]?.text ?? "", /requires trackNumber/);
  const guidanceBytes: number[] = [];
  for (const source of [undefined, "change-20261004T000000Z-" + "d".repeat(32)]) {
    store.sourceChange = source;
    assert.notEqual((await thread.execute("id", { ...call, trackNumber: 3 }, undefined, undefined, {})).isError, true);
    assert.match(task!, new RegExp(`slate-changes/${store.currentChange}/track-3-implementer-report.md`));
    assert.equal(task!.includes("<number>"), false);
    assertReportMethod(task!);
    if (source) {
      assert.ok(task!.includes(`If the source folder has this track's report, continue it in this new report and name slate-changes/${source}/track-3-implementer-report.md as read-only in the new report's first entry. Do not edit the source report.`));
      assert.ok(task!.includes(`Never write in the read-only source folder \`slate-changes/${source}/\`.`));
    } else {
      assert.doesNotMatch(task!, /If the source folder|read-only source folder/);
    }
    assertMapMethod(task!);
    if (source) assert.ok(task!.includes("If an assigned map exists only in the source folder, pause map writing until a record-only worker creates its successor copy. Do not create a replacement map from scratch."));
    const originalTask = task!;
    assert.ok(readFileSync(CHANGE_RECORDS_DOC, "utf8").includes("Implementers write only their own reports and assigned implementation maps."));
    for (const fix of ["Agentic-review fix", "User-review fix"]) {
      assert.notEqual((await thread.execute("id", { ...call, task: fix, trackNumber: 3 }, undefined, undefined, {})).isError, true);
      assertMapMethod(task!);
      assertReportMethod(task!);
    }
    task = originalTask;
    const rendered = task!.slice(call.task.length + 2);
    const prefix = dirname(CHANGE_RECORDS_DOC) + sep;
    assert.ok(rendered.includes(`<${CHANGE_RECORDS_DOC}> § Manual records and safe writes`));
    const portable = rendered.split(prefix).join("");
    for (const testPrefix of ["/opt/slate/docs/", "/tmp/slate checkout/docs/", "/tmp/映射 é/docs/", "C:\\slate checkout\\docs\\"]) {
      const relocated = portable.replace("<change-records.md>", `<${testPrefix}change-records.md>`).replace("<safe-record-write.md>", `<${testPrefix}safe-record-write.md>`);
      assert.equal(Buffer.byteLength(relocated), Buffer.byteLength(portable) + 2 * Buffer.byteLength(testPrefix));
      assert.equal(relocated.split(testPrefix).join(""), portable);
    }
    assert.equal(Buffer.byteLength(rendered), Buffer.byteLength(portable) + 2 * Buffer.byteLength(prefix));
    guidanceBytes.push(Buffer.byteLength(portable));
  }
  const resultAfterUnclearAppend = (guidance: string, appends: number) => {
    assertReportMethod(guidance);
    assert.ok(appends <= 1, "an unclear append cannot be retried");
  };
  const duplicate = "payload" + "payload";
  assert.equal(duplicate, ["payload", "payload"].join(""), "reconstructed concatenation alone accepts a duplicate retry");
  assert.doesNotThrow(() => resultAfterUnclearAppend(task!, 1));
  assert.throws(() => resultAfterUnclearAppend("The circle is red.", 1), /generated .* guidance must match the approved method/);
  assert.throws(() => resultAfterUnclearAppend(task!, 2), /an unclear append cannot be retried/);
  assert.deepEqual(guidanceBytes, [1926, 2480], "portable production-rendered guidance bytes, source absent and present");
  const published = readFileSync(new URL("../docs/context-budget.md", import.meta.url), "utf8");
  const format = (bytes: number) => bytes.toLocaleString("en-US");
  assert.ok(published.includes(`Its generated guidance is ${format(guidanceBytes[0]!)} UTF-8 bytes without a source folder.`));
  assert.ok(published.includes(`With a canonical source folder, the guidance is ${format(guidanceBytes[1]!)} bytes.`));
  for (const trusted of [false, true]) {
    const preambleBytes = Buffer.byteLength(workerPreamble(trusted, false));
    assert.ok(published.includes(`| ${trusted ? "On" : "Off"} | ${format(preambleBytes)} | ${guidanceBytes.map(format).join(" / ")} | ${guidanceBytes.map((bytes) => format(bytes + preambleBytes)).join(" / ")} |`));
  }
});

test("all worker task identities retain literal totals and accepted growth", { timeout: 10000 }, async () => {
  const expected: Array<[string, number, number, number, number]> = [
    ["record repair task",14547,14793,246,14794],
    ["preservation retry",14046,19593,5547,19594],
    ["map preservation retry",17812,23795,5983,23798],
    ["draft creation",11775,14793,3018,14794],
    ["activated plan edit",11775,19593,7818,19594],
    ["design edit",14046,19593,5547,19594],
    ["restoration and edit retry",14046,19593,5547,19594],
    ["map edit",17812,23795,5983,23798],
    ["map restoration and retry",17812,23795,5983,23798],
    ["map command creation/hash/successor",26693,32985,6292,32988],
    ["command creation",22927,28783,5856,28784],
    ["worker hash check",22927,28783,5856,28784],
    ["successor checks",22927,28783,5856,28784],
    ["Implementer report",1782,1926,144,1926],
    ["Implementer report/map edit",19594,25721,6127,25724],
    ["Implementer report/map retry",19594,25721,6127,25724],
    ["Implementer report/map creation",28475,34911,6436,34914],
    ["Fixer report",1782,1926,144,1926],
    ["Fixer report/map edit",19594,25721,6127,25724],
    ["Fixer report/map retry",19594,25721,6127,25724],
    ["Fixer report/map creation",28475,34911,6436,34914],
    ["Implementer report source",2336,2480,144,2480],
    ["Implementer report/map edit source",20148,26275,6127,26278],
    ["Implementer report/map retry source",20148,26275,6127,26278],
    ["Implementer report/map creation source",29029,35465,6436,35468],
    ["Fixer report source",2336,2480,144,2480],
    ["Fixer report/map edit source",20148,26275,6127,26278],
    ["Fixer report/map retry source",20148,26275,6127,26278],
    ["Fixer report/map creation source",29029,35465,6436,35468],
  ];
  const text = (path: string | URL) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
  const size = (value: string) => Buffer.byteLength(value);
  const common = text(CHANGE_RECORDS_DOC);
  const c = size(common.slice(common.indexOf("## Manual records and safe writes")));
  const worker = text(SAFE_RECORD_WRITE_DOC);
  const n = size(worker.slice(0, worker.indexOf("## Command contract"))) + size(worker.slice(worker.indexOf("## Record preparation and recovery execution")));
  const m = size(text(new URL("../docs/maps.md", import.meta.url)))
    + size(text(new URL("../docs/diagram-rules.md", import.meta.url)));
  const actual: Array<[string, number]> = [
    ["record repair task", c],
    ["preservation retry", c+n], ["map preservation retry", c+n+m],
    ["draft creation", c], ["activated plan edit", c+n], ["design edit", c+n],
    ["restoration and edit retry", c+n], ["map edit", c+n+m], ["map restoration and retry", c+n+m],
    ["map command creation/hash/successor", c+size(worker)+m],
    ["command creation", c+size(worker)], ["worker hash check", c+size(worker)], ["successor checks", c+size(worker)],
  ];
  let thread: Tool | undefined, rendered = "";
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  store.currentChange = "change-20261004T000000Z-" + "c".repeat(32);
  registerSlateTools({ registerTool(tool: Tool & { name: string }) { if (tool.name === "thread") thread = tool; } } as unknown as ExtensionAPI,
    store, () => ({ async dispatch(opts: { task: string }) {
      rendered = opts.task;
      return { thread: { id: "t1", type: "implementer" }, episode: { id: "t1.e1", status: "ok", file: "/unused" }, episodeText: "done", warnings: [], usage: {} };
    } }) as unknown as ThreadManager);
  for (const source of [false, true]) for (const role of ["Implementer", "Fixer"]) {
    store.sourceChange = source ? "change-20261004T000000Z-" + "d".repeat(32) : undefined;
    const task = role === "Fixer" ? "Agentic-review fix" : "Make the fix";
    assert.notEqual((await thread!.execute("id", { timeLimitMinutes: 30, type: "implementer", task, description: "Make the fix.", longDescription: "Run the fixture to verify the result.", trackNumber: 3, model: "sol-6.1", effort: "high", reason: "routine" }, undefined, undefined, {})).isError, true);
    assertMapMethod(rendered);
    assertReportMethod(rendered);
    assert.doesNotMatch(rendered, /record-write-pending\.md|RECORD_WRITE_PENDING_DOC/);
    const guidance = size(rendered.slice(task.length + 2).split(dirname(CHANGE_RECORDS_DOC) + sep).join(""));
    const suffix = source ? " source" : "";
    actual.push([role+" report"+suffix, guidance], [role+" report/map edit"+suffix, guidance+c+n+m],
      [role+" report/map retry"+suffix, guidance+c+n+m], [role+" report/map creation"+suffix, guidance+c+size(worker)+m]);
  }
  const check = (entries: Array<[string, number]>) => {
    assert.equal(new Set(entries.map(([id]) => id)).size, entries.length, "duplicate task identity");
    assert.deepEqual(entries.map(([id]) => id).sort(), expected.map(([id]) => id).sort(), "task identity roster");
    for (const [id, value] of entries) {
      const [, before, measured, delta, limit] = expected.find(([key]) => key === id)!;
      assert.equal(value, measured, id);
      assert.equal(value-before, delta, id);
      assert.ok(value <= limit, id);
    }
  };
  assert.deepEqual(expected.map(([, , , , limit]) => limit), [14794, 19594, 23798, 14794, 19594, 19594, 19594, 23798, 23798, 32988, 28784, 28784, 28784, 1926, 25724, 25724, 34914, 1926, 25724, 25724, 34914, 2480, 26278, 26278, 35468, 2480, 26278, 26278, 35468], "exact task limits");
  check(actual);
  const publication = text(new URL("../verification/README.md", import.meta.url))
    .split("\n## Workflow-phase context maintenance\n")[1]?.split("\n## ")[0];
  assert.ok(publication, "workflow-phase maintenance section");
  const mapReads: Record<string, string> = {
    "record repair task": "Record repair task",
    "map preservation retry": "Common plus narrow with maps",
    "map edit": "Common plus narrow with maps",
    "map restoration and retry": "Common plus narrow with maps",
    "map command creation/hash/successor": "Common plus full with maps",
  };
  let compared = 0;
  for (const [id, , , , limit] of expected) {
    const report = /^(?:Implementer|Fixer) report\/map (edit|retry|creation)( source)?$/.exec(id);
    const label = report
      ? `Report and map ${report[1] === "creation" ? "creation" : "edit or retry"} ${report[2] ? "with" : "without"} a source folder`
      : mapReads[id];
    if (!label) continue;
    const rows: string[] = publication.split("\n").filter(line => line.startsWith(`| ${label} |`));
    assert.deepEqual(rows, [`| ${label} | ${limit.toLocaleString("en-US")} |`], `published worker limit: ${id}`);
    compared++;
  }
  assert.equal(compared, 17, "worker task rows compared with their published limits");
  assert.equal(actual.length, 29);
  assert.match(publication, /402 session continuation pairs and 29 worker task kinds/);
  assert.throws(() => check([["append", 19594], ...actual]));
  assert.throws(() => check(actual.slice(1)));
  assert.throws(() => check([...actual, actual[0]!]));
  assert.throws(() => check([["unexpected task", actual[0]![1]], ...actual.slice(1)]));
  for (const [id, , , , limit] of expected) {
    const ceiling = (value: number) => assert.ok(value <= limit, id);
    ceiling(limit-1);
    ceiling(limit);
    assert.throws(() => ceiling(limit+1));
  }
});

test("dispatch validates original and changed identifiers through real Pi preparation", { timeout: 10000 }, async () => {
  let definition: AgentTool | undefined;
  const tasks: string[] = [];
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  store.currentChange = createChangeFolder();
  store.sourceChange = createChangeFolder();
  registerSlateTools({ registerTool(tool: { name: string }) {
    if (tool.name === "thread") definition = tool as unknown as AgentTool;
  } } as unknown as ExtensionAPI, store, () => ({ async dispatch(opts: { task: string }) {
    tasks.push(opts.task);
    return { thread: { id: "t1", name: "test", type: "implementer" },
      episode: { id: "t1.e1", status: "ok", file: "/unused" }, episodeText: "done", warnings: [], usage: {} };
  } }) as unknown as ThreadManager);
  assert.ok(definition);
  const identifierParameter = (definition.parameters as unknown as { properties: { trackNumber: { description: string } } }).properties.trackNumber;
  assert.match(identifierParameter.description, /positive safe integer or canonical dotted path number/);
  assert.match(identifierParameter.description, /At most 128 ASCII characters/);
  assert.match(identifierParameter.description, /Each component is 1 through 9007199254740991, without leading zeros/);
  const tool = { ...definition, execute: (id: string, args: unknown, signal: AbortSignal | undefined, update: unknown) =>
    (definition as unknown as Tool).execute(id, args, signal, update, {}) } as AgentTool;
  const call = { timeLimitMinutes: 30, type: "implementer", task: "work", description: "Make the fix.", longDescription: "Run the fixture to verify the result.", model: "sol-6.1", effort: "high", reason: "test" };
  const invoke = (args: Record<string, unknown>, hook?: (context: any) => Promise<void>) => runToolCall(
    { type: "toolCall", id: "test", name: "thread", arguments: args as never },
    { tools: [tool], context: { messages: [], tools: [tool] }, assistantMessage: {} as never, beforeToolCall: hook ? async (context) => { await hook(context); return undefined; } : undefined },
  );
  for (const description of [null, 42, false, "\u2800"]) {
    const result = await invoke({ ...call, description, trackNumber: "1" });
    assert.equal(result.isError, true, String(description));
    assert.deepEqual(tasks, []);
  }
  const { description: _description, ...missingDescription } = call;
  const missing = await invoke({ ...missingDescription, trackNumber: "1" });
  assert.equal(missing.isError, true);
  assert.match(missing.result.content[0]?.type === "text" ? missing.result.content[0].text : "", /^Validation failed for tool "thread":[\s\S]*- description: missing/);
  assert.equal(Number(tasks.length), 0);
  const at128 = `${"1.".repeat(56)}1234567890123456`;
  assert.equal(at128.length, 128);
  const at129 = `${"1.".repeat(57)}123456789012345`;
  assert.equal(at129.length, 129);
  const accepted = [1, 3, 105, Number.MAX_SAFE_INTEGER, "1", "1.2", "1.2.3", "9007199254740991", "1.9007199254740991", at128];
  for (const trackNumber of accepted) {
    const result = await invoke({ ...call, trackNumber });
    assert.equal(result.isError, false, JSON.stringify(trackNumber));
    assert.ok(tasks.at(-1)!.includes(`Implementer report: slate-changes/${store.currentChange}/track-${trackNumber}-implementer-report.md.`));
    assert.ok(tasks.at(-1)!.includes(`name slate-changes/${store.sourceChange}/track-${trackNumber}-implementer-report.md as read-only in the new report's first entry. Do not edit the source report.`));
  }
  const rejected = [true, false, null, undefined, 0, -1, 1.2, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity,
    "", "0", "01", "01.2", "1.02", "1..2", "1.", ".1", " 1", "1 ", "1\n", "1\u0000", "１", "١", "1/2", "../1", "1\\2", "1e2", "+1", "1-2", "9007199254740992", "1.9007199254740992", at129];
  for (const type of ["implementer", "general"] as const) {
    for (const trackNumber of rejected) {
      const count = tasks.length;
      let hookReached = false;
      const result = await invoke({ ...call, type, trackNumber }, async () => { hookReached = true; });
      assert.equal(result.isError, true, `${type}: ${String(trackNumber)}`);
      assert.match(result.result.content[0]!.type === "text" ? result.result.content[0]!.text : "", /trackNumber/);
      assert.equal(hookReached, false, "invalid original input must stop before the post-conversion hook");
      assert.equal(tasks.length, count, "no rejected value may dispatch");
    }
  }
  assert.equal((await invoke({ ...call, type: "general" })).isError, false, "omission remains valid outside implementation");
  const count = tasks.length;
  assert.equal((await invoke(call)).isError, true, "open implementation needs an identifier");
  for (const changed of ["01.2", true, "1.9007199254740992", at129]) {
    const result = await invoke({ ...call, trackNumber: "1.2" }, async ({ args }) => { args.trackNumber = changed; });
    assert.equal(result.isError, true, "post-validation mutation must be visible");
    assert.equal(tasks.length, count);
  }
  // Change the value between the execute entry check and report-name construction.
  for (const changed of ["01.2", "1\n", "1.9007199254740992", at129]) {
    const args = { ...call, trackNumber: "1.2" };
    Object.defineProperty(args, "type", { get() { args.trackNumber = changed; return "implementer"; } });
    const late = await (definition as unknown as Tool).execute("late", args, undefined, undefined, {});
    assert.equal(late.isError, true);
    assert.match(late.content[0]?.text ?? "", /trackNumber/);
    assert.equal(tasks.length, count, "report-name check must not trust an earlier validation");
  }
  store.currentChange = undefined;
  assert.equal((await invoke(call)).isError, false, "closed implementation may omit the identifier");
  assert.equal((await invoke({ ...call, trackNumber: null })).isError, true, "closed change still rejects supplied invalid input");
  const maxName = `track-${at128}-implementer-report.md`;
  assert.equal(Buffer.byteLength(maxName), 156);
  assert.equal(Buffer.byteLength(`track-${at128}-research-log.md`), 150);
  assert.ok(Buffer.byteLength(maxName) <= 255);
  const folder = mkdtempSync(join(tmpdir(), "slate-report-name-"));
  try {
    writeFileSync(join(folder, maxName), "report", { flag: "wx" });
    writeFileSync(join(folder, `track-${at128}-research-log.md`), "log", { flag: "wx" });
    assert.equal(readFileSync(join(folder, maxName), "utf8"), "report");
  } finally { rmSync(folder, { recursive: true }); }
  const common = readFileSync(join(process.cwd(), "docs/change-records.md"), "utf8");
  assert.match(common, /The identifier has at most 128 characters\./);
  assert.match(common, /Each component is at most 9,007,199,254,740,991\./);
  assert.doesNotMatch(common, /safe-record\.py|safe-record-recipe/);
});

test("shared identifiers and report names retain exact boundaries", () => {
  const at128 = `${"1.".repeat(56)}1234567890123456`;
  const at129 = `${"1.".repeat(57)}123456789012345`;
  assert.equal(at128.length, 128);
  assert.equal(at129.length, 129);
  for (const value of [1, 105, Number.MAX_SAFE_INTEGER, "1", "1.2.3", "1.9007199254740991", at128]) {
    assert.equal(trackIdentifier(value), String(value));
    assert.equal(implementerReportName(value), `track-${value}-implementer-report.md`);
  }
  for (const value of [null, true, 0, -1, 1.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1,
    "", "0", "01", "1.02", "1..2", "1.", ".1", " 1", "1 ", "1\n", "1\r", "1\0", "１", "١",
    "1/2", "../1", "1\\2", "1e2", "+1", "1-2", "9007199254740992", "1.9007199254740992", at129]) {
    assert.throws(() => trackIdentifier(value), /trackNumber/);
    assert.throws(() => implementerReportName(value), /trackNumber/);
  }
});

test("earlier-log helper matches the producer's exact first-line bytes", (t) => {
  const f = harness(t), source = createChangeFolder(), current = createChangeFolder();
  createChangeDirectory(f.project, source);
  createChangeDirectory(f.project, current, source);
  const bytes = readFileSync(join(f.project, "slate-changes", current, "research-log.md"));
  assert.deepEqual(bytes.subarray(0, bytes.indexOf(10)), Buffer.from(readOnlyEarlierLogLine(source)));
  assert.equal(readOnlyEarlierLogLine(source), `Read-only earlier log: slate-changes/${source}/research-log.md`);
  assert.throws(() => readOnlyEarlierLogLine("../source"), /valid change folder/);
});

for (const event of ["session_start", "session_shutdown"]) {
  test(`index ${event} joins an ordinary worker operation before a folder fork`, { timeout: 1000 }, async (t) => {
    const f = harness(t), original = createChangeFolder();
    createChangeDirectory(f.project, original);
    f.branchTo({ format: "single-action-v1", threads: [], episodes: [], currentChange: original,
      changeOwnerSessionId: "successor", orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0 });
    await f.start("startup");
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const dispatch = ThreadManager.prototype.dispatch;
    ThreadManager.prototype.dispatch = async function () {
      const operation = (async () => { entered(); await gate; })();
      (this as unknown as { live: Map<string, WorkerSession> }).live.set("held", {
        abort: async () => {}, shutdownWorker: async () => { await operation; },
      } as unknown as WorkerSession);
      await operation;
      throw new Error("held operation finished");
    };
    const worker = f.tools.get("thread")!.execute("held", { timeLimitMinutes: 30, type: "general", task: "held ordinary work", description: "Hold the worker.", longDescription: "Run the fixture to verify the result.", model: "sol-6.1", effort: "high", reason: "fixture" }, undefined, undefined, f.ctx).catch((error: Error) => error);
    await started;
    f.session("fork-owner");
    let finished = false;
    const transfer = f.event(event).then(() => { finished = true; });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(finished, false, "index must await manager.disposeAll");
      assert.equal(existsSync(join(f.project, "slate-changes", original, "research-log.md")), true);
      assert.equal(f.entries.length, 0, "the fork must not be saved while the worker operation runs");
    } finally { release(); await worker; await transfer; ThreadManager.prototype.dispatch = dispatch; }
    if (event === "session_shutdown") await f.start("fork");
    assert.notEqual(f.saved().currentChange, original);
    assert.equal(f.saved().sourceChange, original);
    assert.equal(f.saved().changeOwnerSessionId, "fork-owner");
  });
}

for (const reject of [false, true]) {
  test(`handoff ${reject ? "rejects idle cancellation without replacement" : "awaits ordinary worker idle before replacement"}`, { timeout: 1000 }, async (t) => {
    const f = harness(t), store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const hooks = registerSlateHandoff({ on() {}, registerCommand() {}, appendEntry() {} } as unknown as ExtensionAPI, store, () => ({}), () => createBaseModelTracker({ warn() {} }));
    let release!: () => void;
    const operation = new Promise<void>((resolve) => { release = resolve; });
    let replacements = 0;
    const transfer = hooks.startHandoff({ ...f.ctx,
      waitForIdle: async () => { await operation; if (reject) throw new Error("idle cancelled"); },
      newSession: async () => { replacements++; return { cancelled: true }; },
    } as any);
    const outcome = reject ? assert.rejects(transfer, /idle cancelled/) : transfer;
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(replacements, 0, "replacement must wait for the worker operation");
    } finally { release(); await outcome; }
    assert.equal(replacements, reject ? 0 : 1);
  });
}

test("startup preserves planted versions and temporary record bytes across resume, fork and handoff", { timeout: 1000 }, async (t) => {
  const f = harness(t), folder = createChangeFolder();
  createChangeDirectory(f.project, folder);
  const directory = join(f.project, "slate-changes", folder);
  mkdirSync(join(directory, "versions"));
  mkdirSync(join(directory, "tmp", "action.leftover"), { recursive: true });
  const files = ["versions/status.v1.md", "versions/root-design.v2.md", ".slate-record-candidate", ".slate-record-version", "tmp/action.leftover/start-copy"];
  const bytes = files.map((name, index) => { const value = Buffer.from([0, index, 255, 10]); writeFileSync(join(directory, name), value); return value; });
  const state: SlateSnapshot = { format: "single-action-v1", threads: [], episodes: [], currentChange: folder,
    changeOwnerSessionId: "successor", orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0 };
  for (const reason of ["startup", "resume", "fork", "handoff"]) {
    f.branchTo(state);
    if (reason === "fork") f.session("fork-owner");
    if (reason === "handoff") { f.session("successor"); f.handoff(state); }
    await f.start(reason);
    files.forEach((name, index) => assert.deepEqual(readFileSync(join(directory, name)), bytes[index], `${reason}: ${name}`));
  }
});

test("close checks live ownership before saving and dispatch rejects captured drift", { timeout: 2000 }, async (t) => {
  const f = harness(t);
  let store!: SlateStore;
  const save = SlateStore.prototype.save;
  t.mock.method(SlateStore.prototype, "save", function (this: SlateStore) { store = this; save.call(this); });
  f.branchTo({ format: "single-action-v1", threads: [], episodes: [], orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0 });
  await f.start("resume"); await f.action("start");
  t.mock.restoreAll();
  const runtime = createLogicalRuntime({ trusted: true });
  const opts = { timeLimitMinutes: 30, model: "luna-6", effort: "max", reason: "close ordering", type: "general" as const, task: "close ordering" };
  const dispatchContext = { ...f.ctx, modelRegistry: { find: (provider: string, id: string) => ({ provider, id, reasoning: true, thinkingLevelMap: { max: "max" } }), hasConfiguredAuth: () => true } } as unknown as ExtensionContext;
  for (const phase of ["validation", "first-yield", "closed"]) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const route = Object.freeze({ ...runtime, async validateWorker() {
      if (phase === "validation") await gate;
      return { ok: true } as const;
    } });
    const manager = new ThreadManager(store, {}, undefined, route);
    const change = store.currentChange;
    const controller = new AbortController(); controller.abort();
    if (phase === "closed") await f.action("close");
    const action = manager.dispatch(opts, dispatchContext, controller.signal);
    const rejected = assert.rejects(action, phase === "validation" ? /changed during action validation/ : /cancelled before/);
    if (phase === "validation") { await f.action("close"); release(); }
    if (phase === "first-yield") {
      await Promise.resolve();
      const before = f.entries.length;
      await assert.rejects(f.action("close"), /cannot close/);
      assert.equal(f.entries.length, before); assert.equal(store.currentChange, change);
      assert.equal(store.actionTemporaryOwners.size, 1);
    }
    await rejected;
    assert.equal(store.actionTemporaryOwners.size, 0); assert.equal(store.threads.size, 0);
    if (phase === "validation") {
      assert.equal(existsSync(join(f.project, "slate-changes", change!, "tmp")), false);
      await f.action("start");
    }
    if (phase === "closed") assert.equal(store.currentChange, undefined);
  }
});

test("legacy root research log is only named as read-only earlier input", { timeout: 10000 }, async (t) => {
  const f = harness(t);
  writeFileSync(join(f.project, "research-log.md"), "legacy bytes");
  const state: SlateSnapshot = { format: "single-action-v1", threads: [], episodes: [], orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0 };
  f.branchTo(state);
  await f.start("resume");
  assert.match(await f.doctrine(), /Read-only legacy root log: research-log.md/);
  await f.action("start");
  assert.equal(readFileSync(join(f.project, "research-log.md"), "utf8"), "legacy bytes");
});
