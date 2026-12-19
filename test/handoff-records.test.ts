import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createChangeFolder } from "../extension/artifact-names.ts";
import { registerSlateHandoff } from "../extension/handoff.ts";
import { createChangeDirectory } from "../extension/slate-files.ts";
import { createSlateLog } from "../extension/slate-log.ts";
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
    const pi = { on: hooks.set.bind(hooks), appendEntry() {}, sendMessage(message: { content: string }) { pause = message.content; } } as unknown as ExtensionAPI;
    const store = new SlateStore(pi);
    Object.assign(store, { orchestratorMode: true, currentChange: folder, changeOwnerSessionId: "owner" });
    registerSlateHandoff(pi, store, () => ({ contextBudget: { tokens: 100 } }), () => ({}) as never);
    const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => "owner" } };
    assert.deepEqual(await hooks.get("session_before_compact")({reason: "threshold"}, ctx), { cancel: true });
    assert.equal(store.paused, true);
    assert.match(pause, /save and verify its typed handoff entry first\. If that save fails, write no root summary/);
    assert.match(pause, /Verify the root save before giving the brief/);
    const call = createSlateLog(store, { now: () => new Date(0), checkpoint(point) {
      if (scenario !== "unknown subtree result" || point !== "append-written") return;
      writeFileSync(child + ".copy", readFileSync(child));
      renameSync(child + ".copy", child);
    } });
    const entry = { action: "append", type: "handoff" } as const;
    if (scenario !== "root only") {
      await call("create", { action: "create", track: 1 }, undefined, undefined, ctx);
      const save = call("child", { ...entry, track: 1, title: "Subtree ready", body: "Next action" }, undefined, undefined, ctx);
      if (scenario === "unknown subtree result") {
        await assert.rejects(save, /append could not be verified.*Write state: unknown/);
        assert.match(pause, /say the write could not be verified and pass the recovery stop/);
      } else await save;
      assert.match(readFileSync(child, "utf8"), /\[handoff\].*Subtree ready\nBody bytes: 11\nNext action\nEnd of entry\.$/);
      assert.equal(readFileSync(root, "utf8"), "Root history\n");
    }
    // The instructions govern this ordering. Slate does not enforce it.
    if (scenario !== "unknown subtree result") {
      const body = scenario === "root only" ? "Next action" : "Requires track 1 entry: Subtree ready";
      await call("root", { ...entry, title: "Session state", body }, undefined, undefined, ctx);
      assert.ok(readFileSync(root, "utf8").endsWith(` — Session state\nBody bytes: ${Buffer.byteLength(body)}\n${body}\nEnd of entry.`));
    }
    assert.equal(store.paused, true);
  });
}
