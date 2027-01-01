import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createChangeFolder } from "../extension/artifact-names.ts";
import { registerSlateHandoff } from "../extension/handoff.ts";
import { createChangeDirectory } from "../extension/slate-files.ts";
import { registerSlateMode } from "../extension/mode.ts";
import { EMPTY_WORKER_EXTENSION_SET } from "../extension/worker-extensions.ts";
import { SlateStore } from "../extension/state.ts";

for (const scenario of ["root only", "subtree first", "unknown subtree result"]) {
  test(`paused owner saves handoff records: ${scenario}`, { timeout: 5000 }, async t => {
    const cwd = mkdtempSync(join(tmpdir(), "slate-handoff-records-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const folder = createChangeFolder();
    const dir = createChangeDirectory(cwd, folder);
    const root = join(dir, "research-log.md");
    const child = join(dir, "track-1-research-log.md");
    writeFileSync(root, "Root history\n");
    let pause!: string;
    const hooks = new Map();
    const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
    const pi = { on: hooks.set.bind(hooks), appendEntry() {}, registerCommand() {},
      registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) { tools.set(tool.name, tool); },
      sendMessage(message: { content: string }) { pause = message.content; } } as unknown as ExtensionAPI;
    const store = new SlateStore(pi);
    Object.assign(store, { orchestratorMode: true, currentChange: folder, changeOwnerSessionId: "owner" });
    const handoff = registerSlateHandoff(pi, store, () => ({ contextBudget: { tokens: 100 } }), () => ({}) as never);
    registerSlateMode(pi, store, handoff, () => ({}), () => EMPTY_WORKER_EXTENSION_SET);
    const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "owner" } } as unknown as ExtensionToolContext;
    assert.deepEqual(await hooks.get("session_before_compact")({reason: "threshold"}, ctx), { cancel: true });
    assert.equal(store.paused, true);
    assert.match(pause, /Save and verify typed handoff entries in order: active subtree log if present, then root log/);
    assert.match(pause, /Brief after verified saves\. On failed or unverified save, give a failure brief and write no further handoff entry/);
    const call = tools.get("slate_log")!.execute;
    assert.equal(typeof call, "function");
    const entry = { action: "append", type: "handoff" } as const;
    if (scenario !== "root only") {
      assert.deepEqual((await call("create", { action: "create", track: 1 }, undefined, undefined, ctx)).details,
        { name: "track-1-research-log.md", action: "create", addedLineBreaks: 0, splitWord: false });
      if (scenario === "unknown subtree result") {
        const write = fs.writeSync;
        const spy = t.mock.method(fs, "writeSync", (...args: Parameters<typeof write>) => {
          const count = Reflect.apply(write, fs, args);
          if (typeof args[1] !== "number" && Buffer.isBuffer(args[1]) && args[1].includes("Subtree ready")) {
            writeFileSync(child + ".copy", readFileSync(child));
            renameSync(child + ".copy", child);
          }
          return count;
        });
        syncBuiltinESMExports();
        t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
      }
      const save = call("child", { ...entry, track: 1, title: "Subtree ready", body: "Next action" }, undefined, undefined, ctx);
      if (scenario === "unknown subtree result") {
        await assert.rejects(save, /append could not be verified.*Write state: unknown/);
        assert.match(pause, /If unknown, say the write could not be verified\.\nPut the recovery stop and pending repair steps first in the brief/);
      } else assert.deepEqual((await save).details,
        { name: "track-1-research-log.md", action: "append", addedLineBreaks: 0, splitWord: false });
      assert.match(readFileSync(child, "utf8"), /\[handoff\].*Subtree ready\nBody bytes: 11\nNext action\nEnd of entry\.$/);
      assert.equal(readFileSync(root, "utf8"), "Root history\n");
    }
    // The instructions govern this ordering. Slate does not enforce it.
    if (scenario !== "unknown subtree result") {
      const body = scenario === "root only" ? "Next action" : "Requires track 1 entry: Subtree ready";
      const result = await call("root", { ...entry, title: "Session state", body }, undefined, undefined, ctx);
      assert.deepEqual(result.details, { name: "research-log.md", action: "append", addedLineBreaks: 0, splitWord: false });
      const stored = readFileSync(root, "utf8");
      assert.match(stored, /^Root history\n## \[handoff\] \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z — Session state\n/);
      assert.ok(stored.endsWith(` — Session state\nBody bytes: ${Buffer.byteLength(body)}\n${body}\nEnd of entry.`));
    }
    assert.equal(store.paused, true);
  });
}

test("handoff keeps recovery steps at the front of the retained brief", { timeout: 5000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), "slate-handoff-brief-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const parent = SessionManager.inMemory(cwd);
  const successor = SessionManager.inMemory(cwd);
  const hooks = new Map();
  let pause = "";
  const pi = { on: hooks.set.bind(hooks), appendEntry() {}, sendMessage(message: { content: string }) { pause = message.content; } } as unknown as ExtensionAPI;
  const store = new SlateStore(pi);
  store.orchestratorMode = true;
  const handoff = registerSlateHandoff(pi, store, () => ({}), () => ({}) as never);
  const stop = "Pause affected work. The write could not be verified. Inspect after stop confirmation. Log the result first.\n";
  const ctx = {
    cwd, hasUI: false, isProjectTrusted: () => false, sessionManager: parent, waitForIdle: async () => {},
    newSession: async (options: { setup(manager: typeof successor): Promise<void> }) => {
      await options.setup(successor);
      return { cancelled: false };
    },
  } as unknown as Parameters<typeof handoff.startHandoff>[0];
  await hooks.get("session_before_compact")({ reason: "threshold" }, ctx);
  assert.equal(store.paused, true);
  parent.appendMessage({ role: "assistant", content: [{ type: "text", text: stop + "Thread details. ".repeat(450) + "END OF BRIEF" }] } as Parameters<typeof parent.appendMessage>[0]);
  await handoff.startHandoff(ctx);
  const entry = successor.getBranch().find(item => item.type === "custom" && item.customType === "slate-handoff");
  assert.ok(entry?.type === "custom");
  const { kickoff } = entry.data as { kickoff: string };
  assert.ok(kickoff.includes(stop));
  assert.match(kickoff, /\[\.\.\. brief truncated\]/);
  assert.ok(!kickoff.includes("END OF BRIEF"));
  assert.match(pause, /Put the recovery stop and pending repair steps first in the brief/);
});

test("record guidance bounds failure briefs, transfers and repair targets", () => {
  const doc = (name: string) => readFileSync(new URL(`../docs/${name}.md`, import.meta.url), "utf8");
  const workflow = doc("track-workflow");
  assert.match(workflow, /Brief after verified saves\. On failed or unverified save, give a failure brief and write no further handoff entry\./);
  assert.match(workflow, /Put the recovery stop and pending repair steps first in the brief\./);
  assert.match(doc("change-records"), /A handoff may carry an unknown record tool write with its recovery stop\./);
  const recovery = doc("record-write-recovery");
  assert.match(recovery, /Do not hand off, switch sessions, close the change or fork while the task runs\./);
  assert.match(recovery, /Repair only one research log or `status\.md`/);
});
