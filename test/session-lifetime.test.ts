const TEST_ROUTE = { timeLimitMinutes: 30, model: "luna-6", effort: "max", reason: "test fixture" } as const;

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "../verification/test-hooks.mjs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SlateConfig } from "../extension/state.ts";
import type { ThreadSessionScope } from "../extension/threads.ts";

const codingAgentModule = await import("@earendil-works/pi-coding-agent") as unknown as {
  codingAgentStub: {
    createAgentSession(options: Record<string, unknown>): Promise<{ session: unknown }>;
  };
};
const { codingAgentStub } = codingAgentModule;
const originalCreateAgentSession = codingAgentStub.createAgentSession;
const { ThreadManager } = await import("../extension/threads.ts");
const { createLogicalRuntime } = await import("../extension/logical-model-runtime.ts");
const { SlateStore, THREAD_TYPES } = await import("../extension/state.ts");

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

interface PromptGate {
  entered(): void;
  wait: Promise<void>;
}

function session(counter: { disposed: number }, promptGate?: PromptGate) {
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const messages: { role: string; content: unknown }[] = [];
  let delegatedRequests = 0;
  return {
    messages,
    get delegatedRequests() { return delegatedRequests; },
    agent: {
      hasQueuedMessages: () => false,
      finishTurn() {}, steer() {}, followUp() {}, async processEvents() {},
      onPayload: async (payload: unknown, _model?: unknown) => payload,
      streamFunction: async (..._args: unknown[]) => {
        delegatedRequests += 1;
        return { delegated: true };
      },
    },
    model: undefined,
    thinkingLevel: "medium",
    sessionFile: undefined,
    modelRuntime: { getRegisteredProviderIds() { return []; } },
    subscribe(listener: (event: Record<string, unknown>) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async prompt(text: string) {
      const requestModel = this.model ?? { api: "openai-responses", provider: "test", id: "worker" };
      await this.agent.streamFunction(requestModel, { systemPrompt: "", messages: [], tools: [] }, {
        reasoning: this.thinkingLevel === "off" ? undefined : this.thinkingLevel,
      });
      promptGate?.entered();
      await promptGate?.wait;
      messages.push({ role: "user", content: text });
      const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] };
      messages.push(message);
      for (const listener of listeners) listener({ type: "message_end", message });
    },
    async abort() {},
    async bindExtensions() {},
    getActiveToolNames: () => ["codemode", "codemode_cancel"],
    getAllTools: () => ["codemode", "codemode_cancel"].map(name => ({ name, sourceInfo: { path: "<inline:slate-worker-codemode>" } })),
    extensionRunner: { async emit() {}, createToolContext() {} },
    _findLastAssistantMessage() { return messages.findLast(message => message.role === "assistant"); },
    _commitBoundaryDrafts() {},
    _hiddenDeclarations: new Set<string>(),
    _applyToolLoadout(names: string[]) { return names.map(name => ({ name })); },
    _executeNestedToolCall() {},
    dispose() { counter.disposed++; },
    async setModel(model: unknown) { (this as { model?: unknown }).model = model; return true; },
    setThinkingLevel(level: string) { this.thinkingLevel = level; },
    getContextUsage() { return undefined; },
  };
}

test("session scope gives distinct workers one shared key", { timeout: 2000 }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "slate-session-scope-"));
  const opened: ReturnType<typeof session>[] = [];
  const counter = { disposed: 0 };
  codingAgentStub.createAgentSession = async (options) => {
    const created = session(counter);
    (created as { model?: unknown }).model = options.model;
    opened.push(created);
    return { session: created };
  };
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { replace: [{ model: "luna-6", preferredProvider: "test", providers: { test: "worker" } }] } } } });
  const manager = new ThreadManager(store, {}, undefined, runtime, undefined, {
    promptCacheKey: "slate-session-shared",
  });
  const ctx = {
    sessionManager: { getSessionId: () => "session-lifetime" },
    cwd, model: undefined, hasUI: false, isProjectTrusted: () => true,
    modelRegistry: {
      find(provider: string, id: string) { return provider === "test" && id === "worker" ? { api: "openai-responses", provider, id, reasoning: true, thinkingLevelMap: { max: "max" } } : undefined; },
      async getApiKeyAndHeaders() { return { ok: true, apiKey: "fixture" }; },
      hasConfiguredAuth() { return true; }, async getAvailable() { return []; },
      getRegisteredProviderIds() { return []; }, getRegisteredNativeProvider() { return undefined; }, getRegisteredProviderConfig() { return undefined; },
    },
  } as unknown as ExtensionContext;
  try {
    await manager.dispatch({ ...TEST_ROUTE, task: "first", type: "general" }, ctx, undefined);
    await manager.dispatch({ ...TEST_ROUTE, task: "second", type: "general" }, ctx, undefined);
    for (const openedSession of opened) {
      const payload: Record<string, unknown> = {};
      await openedSession.agent.onPayload?.(payload, { api: "openai-responses" });
      assert.equal(payload.prompt_cache_key, "slate-session-shared");
    }
    assert.equal(opened.length, 2);
    assert.deepEqual(opened.map((worker) => worker.delegatedRequests), [1, 1]);
  } finally {
    codingAgentStub.createAgentSession = originalCreateAgentSession;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("the request contract works with the cache key on or off", { timeout: 2000 }, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "slate-two-switches-"));
  const opened: Array<{ worker: ReturnType<typeof session>; rawStream: unknown }> = [];
  const counter = { disposed: 0 };
  const disabledPromptEntered = deferred<void>();
  const disabledPromptRelease = deferred<void>();
  codingAgentStub.createAgentSession = async (options) => {
    const gate = opened.length === 2
      ? { entered: () => disabledPromptEntered.resolve(), wait: disabledPromptRelease.promise }
      : undefined;
    const created = session(counter, gate);
    (created as { model?: unknown }).model = options.model;
    // The raw stream function, taken BEFORE slate can wrap it. A later identity
    // comparison shows whether Slate installed the request contract.
    opened.push({ worker: created, rawStream: created.agent.streamFunction });
    return { session: created };
  };
  const openaiModel = { api: "openai-responses", provider: "test", id: "worker" };
  const ctx = {
    sessionManager: { getSessionId: () => "session-lifetime" },
    cwd, model: undefined, hasUI: false, isProjectTrusted: () => true,
    modelRegistry: {
      find(provider: string, id: string) { return provider === "test" && id === "worker" ? { ...openaiModel, reasoning: true, thinkingLevelMap: { max: "max" } } : undefined; },
      async getApiKeyAndHeaders() { return { ok: true, apiKey: "fixture" }; },
      hasConfiguredAuth() { return true; }, async getAvailable() { return []; },
      getRegisteredProviderIds() { return []; }, getRegisteredNativeProvider() { return undefined; }, getRegisteredProviderConfig() { return undefined; },
    },
  } as unknown as ExtensionContext;
  const managerWith = (config: SlateConfig, scope: ThreadSessionScope) =>
    new ThreadManager(
      new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI),
      config,
      undefined,
      createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { replace: [{ model: "luna-6", preferredProvider: "test", providers: { test: "worker" } }] } } } }),
      undefined,
      scope,
    );
  const payloadKey = async (worker: ReturnType<typeof session>): Promise<unknown> => {
    const payload: Record<string, unknown> = {};
    await worker.agent.onPayload?.(payload, openaiModel);
    return payload.prompt_cache_key;
  };
  try {
    const noKey = managerWith({ cacheKeyEnabled: false }, { promptCacheKey: "slate-session-withheld" });
    await noKey.dispatch({ ...TEST_ROUTE, task: "without key", type: "general" }, ctx, t.signal);
    const first = opened[0]!;
    assert.equal(await payloadKey(first.worker), undefined, "a disabled cache key must not reach the payload");
    assert.notStrictEqual(first.worker.agent.streamFunction, first.rawStream, "the request contract works without a cache key");

    const keyOnly = managerWith({}, { promptCacheKey: "slate-session-key-only" });
    await keyOnly.dispatch({ ...TEST_ROUTE, task: "key only", type: "general" }, ctx, t.signal);
    const second = opened[1]!;
    assert.equal(await payloadKey(second.worker), "slate-session-key-only");
    assert.notStrictEqual(second.worker.agent.streamFunction, second.rawStream);

    const busy = managerWith({}, { promptCacheKey: "slate-session-both" });
    const busyDispatch = busy.dispatch({ ...TEST_ROUTE, task: "many requests", type: "general" }, ctx, t.signal);
    await disabledPromptEntered.promise;
    const third = opened[2]!;
    assert.equal(await payloadKey(third.worker), "slate-session-both");
    assert.notStrictEqual(third.worker.agent.streamFunction, third.rawStream);

    const before = third.worker.delegatedRequests;
    for (let i = 0; i < 16; i++) {
      const result = third.worker.agent.streamFunction(openaiModel, {}, {
        signal: t.signal,
        reasoning: third.worker.thinkingLevel === "off" ? undefined : third.worker.thinkingLevel,
      });
      assert.equal(third.worker.delegatedRequests, before + i + 1, "each request reaches the stream before yielding");
      await result;
    }
    disabledPromptRelease.resolve();
    await busyDispatch;
  } finally {
    disabledPromptRelease.resolve();
    codingAgentStub.createAgentSession = originalCreateAgentSession;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("each completed action opens and disposes a distinct real worker session", { timeout: 2000 }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "slate-session-lifetime-"));
  const opened: unknown[] = [];
  const counter = { disposed: 0 };
  codingAgentStub.createAgentSession = async (options: Record<string, unknown>) => {
    const created = session(counter);
    (created as { model?: unknown }).model = options.model;
    opened.push(created);
    return { session: created };
  };
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  const runtime = createLogicalRuntime({
    trusted: true,
    projectConfig: { router: { models: { replace: [{ model: "luna-6", preferredProvider: "test", providers: { test: "worker" } }] } } },
  });
  const manager = new ThreadManager(store, { cacheKeyEnabled: false }, undefined, runtime, { enabled: true, maxRetries: 0, baseDelayMs: 0 });
  const ctx = {
    sessionManager: { getSessionId: () => "session-lifetime" },
    cwd,
    model: undefined,
    hasUI: false,
    isProjectTrusted: () => true,
    modelRegistry: {
      find(provider: string, id: string) { return provider === "test" && id === "worker" ? { provider, id, reasoning: true, thinkingLevelMap: { max: "max" } } : undefined; },
      async getApiKeyAndHeaders() { return { ok: true, apiKey: "fixture" }; }, hasConfiguredAuth() { return true; }, async getAvailable() { return []; },
    },
  } as unknown as ExtensionContext;
  try {
    for (const type of THREAD_TYPES) {
      const before = opened.length;
      await manager.dispatch({ ...TEST_ROUTE, type, task: `${type} first` }, ctx, undefined);
      await manager.dispatch({ ...TEST_ROUTE, type, task: `${type} second` }, ctx, undefined);
      assert.notStrictEqual(opened[before], opened[before + 1], `${type} actions must not reuse a session`);
    }
    assert.equal(opened.length, THREAD_TYPES.length * 2);
    assert.equal(new Set(opened).size, opened.length);
    assert.equal(counter.disposed, opened.length);
    assert.equal((manager as unknown as { live: Map<string, unknown> }).live.size, 0);
  } finally {
    codingAgentStub.createAgentSession = originalCreateAgentSession;
    rmSync(cwd, { recursive: true, force: true });
  }
});
