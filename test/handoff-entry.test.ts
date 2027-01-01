import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerSlateHandoff } from "../extension/handoff.ts";
import { SlateStore } from "../extension/state.ts";

function fixture(manager = SessionManager.inMemory("/tmp")) {
  const messages: unknown[] = [];
  const warnings: string[] = [];
  const pi = {
    on() {},
    appendEntry(name: string, data: unknown) { manager.appendCustomEntry(name, data); },
    sendMessage(message: unknown) { messages.push(message); },
  } as unknown as ExtensionAPI;
  const store = new SlateStore(pi);
  const hooks = registerSlateHandoff(pi, store, () => ({}));
  const ctx = {
    cwd: "/tmp", model: { provider: "custom", id: "custom" }, hasUI: true,
    ui: { notify: (text: string) => warnings.push(text) }, sessionManager: manager,
  } as unknown as ExtensionCommandContext;
  return { store, hooks, ctx, manager, messages, warnings };
}

test("budget and unpaused resume accept unmapped models without a runtime", { timeout: 2000 }, async () => {
  const parent = fixture();
  parent.store.paused = true;
  parent.store.pauseReason = "context-budget";
  assert.equal(await parent.hooks.resume!(parent.ctx), true);
  assert.equal(parent.store.paused, false);
  assert.equal(parent.store.pauseReason, undefined);
  assert.equal(await parent.hooks.resume!(parent.ctx), true);
});

test("resume keeps a saved ordinary pause until its clear is saved", { timeout: 2000 }, async () => {
  for (const reason of ["context-budget", undefined] as const) {
    const saved = fixture();
    saved.store.paused = true;
    saved.store.pauseReason = reason;
    saved.store.save();
    const reopened = fixture(saved.manager);
    reopened.store.restore(reopened.ctx);
    assert.equal(reopened.store.paused, true);
    assert.equal(reopened.store.pauseReason, reason);
    const save = reopened.store.save.bind(reopened.store);
    reopened.store.save = () => { throw new Error("resume save refused"); };
    assert.equal(await reopened.hooks.resume!(reopened.ctx), false);
    assert.equal(reopened.store.paused, true, "failed save must keep the live pause");
    assert.equal(reopened.store.pauseReason, reason);
    assert.match(reopened.warnings.join("\n"), /could not save.*resume save refused.*\/slate resume to retry/);
    assert.deepEqual(reopened.messages, []);
    reopened.store.restore(reopened.ctx);
    assert.equal(reopened.store.paused, true, "failed save must keep the saved pause");
    reopened.store.save = save;
    assert.equal(await reopened.hooks.resume!(reopened.ctx), true);
    reopened.store.restore(reopened.ctx);
    assert.equal(reopened.store.paused, false);
    assert.equal(reopened.store.pauseReason, undefined);
    assert.deepEqual(reopened.messages, []);
  }
});
