import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { SlateStore } from "../extension/state.ts";
import { ThreadManager, type DispatchOptions } from "../extension/threads.ts";
import { registerSlateTools } from "../extension/tools.ts";
import { bindFakeWorkerRequest } from "./worker-request-contract-fixture.ts";

const physical = {
  "luna-6": ["openai", "gpt-6-luna"],
  "sol-6.2": ["openai", "gpt-6.2-sol"],
  "astra-6.3": ["openai", "gpt-6.3-astra"],
  "opus-5-6": ["anthropic", "claude-opus-5-6"],
  "sonnet-5-6": ["anthropic", "claude-sonnet-5-6"],
  "gemini-helium": ["google", "gemini-helium"],
  "gemini-4-neon": ["google", "gemini-4-neon"],
} as const;

function workerModel(provider: string, id: string) {
  return { provider, id, api: "openai-responses", reasoning: true, contextWindow: 100_000,
    thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } };
}

function fixture(t: TestContext, modelRegistry: object, config?: object, maxConcurrent = 1) {
  const cwd = mkdtempSync(join(tmpdir(), "slate-category-dispatch-"));
  const runtime = createLogicalRuntime({ trusted: true, projectConfig: config });
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  const ctx = { modelRegistry, cwd, hasUI: false, sessionManager: { getSessionId: () => "category-test" } } as unknown as ExtensionContext;
  const manager = new ThreadManager(store, { maxConcurrent }, undefined, runtime);
  const requests: string[] = [];
  const opened: string[] = [];
  const hooks = {
    request: async (_id: string, _route: string): Promise<string | void> => undefined,
    switching: (_provider: string): void => {},
  };
  const internal = manager as unknown as { openWorkerFor(args: any): Promise<{ session: any }>; live: Map<string, any> };
  const after = () => rmSync(cwd, { recursive: true, force: true });
  t.after(after);
  internal.openWorkerFor = async ({ thread, open, requestContract }) => {
    opened.push(thread.id);
    const [provider, id] = String(open.model).split("/") as [string, string];
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    const emit = (event: Record<string, unknown>) => listeners.forEach((listener) => listener(event));
    const session = {
      model: workerModel(provider, id), thinkingLevel: "off", messages: [] as object[],
      subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      async setModel(model: ReturnType<typeof workerModel>) { session.model = model; hooks.switching(model.provider); },
      setThinkingLevel(level: string) { session.thinkingLevel = level; },
      async prompt() {
        const route = `${session.model.provider}/${session.model.id}@${session.thinkingLevel}`;
        requests.push(route);
        const outcome = await hooks.request(thread.id, route);
        if (outcome === "retry") {
          emit({ type: "agent_end", willRetry: true });
          emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1 });
          emit({ type: "agent_end", willRetry: false });
          emit({ type: "auto_retry_end", success: false, attempt: 1 });
        }
        const message = { role: "assistant", stopReason: outcome ? "error" : "stop",
          ...(outcome ? { errorMessage: outcome === "retry" ? "503 overloaded" : outcome } : {}),
          content: [{ type: "text", text: "The fixture ran." }] };
        session.messages.push(message);
        emit({ type: "message_end", message });
      },
      async abort() {}, dispose() {},
    };
    bindFakeWorkerRequest(session, requestContract);
    internal.live.set(thread.id, session);
    return { session };
  };
  const dispatch = (choice: Partial<DispatchOptions>) => manager.dispatch({ timeLimitMinutes: 1, type: "general", reason: "Check worker choice.", task: "Run a fixture.", ...choice }, ctx, undefined);
  return { ctx, runtime, manager, store, dispatch, requests, opened, hooks };
}

const table = [
  [["openai"], "luna-6 max", "sol-6.2 high", "sol-6.2 max", "astra-6.3 high"],
  [["anthropic"], "sonnet-5-6 low", "sonnet-5-6 medium", "opus-5-6 low", "opus-5-6 high"],
  [["google"], "gemini-helium low", "gemini-helium high", "gemini-helium xhigh", "gemini-4-neon high"],
  [["openai", "anthropic"], "luna-6 max", "sol-6.2 high", "sol-6.2 max", "opus-5-6 high"],
  [["openai", "google"], "luna-6 max", "sol-6.2 high", "sol-6.2 max", "astra-6.3 high"],
  [["anthropic", "google"], "gemini-helium low", "sonnet-5-6 medium", "opus-5-6 low", "opus-5-6 high"],
  [["openai", "anthropic", "google"], "luna-6 max", "sol-6.2 high", "sol-6.2 max", "opus-5-6 high"],
] as const;

for (const [providers, ...expected] of table) {
  test(`dispatch selects the rated variant with credentials for ${providers.join(", ")}`, { timeout: 3000 }, async (t) => {
    const available = new Set<string>(providers);
    const credentialReads: string[] = [];
    const f = fixture(t, {
      find(provider: string, id: string) {
        return Object.values(physical).some(([p, m]) => p === provider && m === id) ? workerModel(provider, id) : undefined;
      },
      hasConfiguredAuth: ({ provider }: { provider: string }) => available.has(provider),
      async getApiKeyAndHeaders({ provider, id }: { provider: string; id: string }) {
        credentialReads.push(`${provider}/${id}`);
        return { ok: true };
      },
    });
    for (const [index, category] of ["auxiliary", "routine", "demanding", "critical"].entries()) {
      const [logical, effort] = expected[index]!.split(" ") as [keyof typeof physical, string];
      const [provider, id] = physical[logical];
      credentialReads.length = 0;
      const result = await f.dispatch({ category });
      assert.equal(result.episode.status, "ok");
      assert.equal(result.episode.logicalModel, logical);
      assert.equal(result.episode.requestedEffort, effort);
      assert.equal(result.episode.requestedModel, `${provider}/${id}`);
      assert.equal(f.requests.at(-1), `${provider}/${id}@${effort}`);
      assert.deepEqual(credentialReads.slice(0, 3), Array(3).fill(`${provider}/${id}`));
    }
  });
}

test("unconfigured providers cannot enter an action even when full resolution answers ok", { timeout: 3000 }, async (t) => {
  let full = 0;
  const f = fixture(t, { find: workerModel, hasConfiguredAuth: () => false, getApiKeyAndHeaders: async () => { full++; return { ok: true }; } });
  await assert.rejects(f.dispatch({ category: "critical" }), /No category is usable.*credentials/);
  assert.equal(full, 0);
  assert.equal(f.store.threads.size, 0);
  assert.deepEqual(f.requests, []);
});

test("Pi reports a configured Faux provider without an application programming interface key", { timeout: 3000 }, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "slate-no-key-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: join(cwd, "models.json") });
  modelRuntime.registerNativeProvider(fauxProvider().provider);
  await modelRuntime.refresh({ allowNetwork: false });
  const registry = new ModelRegistry(modelRuntime);
  const model = registry.find("faux", "faux-1");
  assert.ok(model);
  const deadline = performance.now() + 1000;
  while (!registry.hasConfiguredAuth(model) && performance.now() < deadline) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(registry.hasConfiguredAuth(model), true);
  const auth = await registry.getApiKeyAndHeaders(model);
  assert.equal(auth.ok, true);
  assert.equal(auth.ok && auth.apiKey, undefined);
  const f = fixture(t, registry, { router: { models: { include: [], add: [{ model: "fixture", preferredProvider: "faux", providers: { faux: "faux-1" },
    effort: "off", capabilityRating: 50, costRating: 50, cautions: [], guidelines: [] }] } } });
  const result = await f.dispatch({ category: "auxiliary" });
  assert.equal(result.episode.status, "ok");
  assert.deepEqual(f.requests, ["faux/faux-1@off"]);
});

function testPool(t: TestContext, maxConcurrent = 1) {
  const configured = new Set(["first", "second", "third"]);
  const failingFull = new Set<string>();
  const ids = new Map([["first", "one"], ["second", "two"], ["third", "three"]]);
  const f = fixture(t, {
    find(provider: string, id: string) { return ids.get(provider) === id ? workerModel(provider, id) : undefined; },
    hasConfiguredAuth: ({ provider }: { provider: string }) => configured.has(provider),
    async getApiKeyAndHeaders({ provider }: { provider: string }) { return { ok: !failingFull.has(provider) }; },
  }, { router: { models: { include: [], add: [{ model: "fixture", preferredProvider: "first", providers: Object.fromEntries(ids),
    effort: "off", capabilityRating: 50, costRating: 50, cautions: [], guidelines: [] }] } } }, maxConcurrent);
  return { ...f, configured, failingFull };
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

async function queued(notReady: () => boolean) {
  const deadline = performance.now() + 1000;
  while (notReady()) {
    assert.ok(performance.now() < deadline, "the action entered the queue");
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const auxiliary = { category: "auxiliary" } as const;

test("a waiting action selects the variant remembered by recovery without another admission", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const entered = gate(), proceed = gate();
  t.after(proceed.release);
  f.hooks.request = async (id, route) => {
    if (id !== "t1" || !route.startsWith("first/")) return;
    entered.release();
    await proceed.wait;
    return "retry";
  };
  const a = f.dispatch(auxiliary);
  await entered.wait;
  const b = f.dispatch(auxiliary);
  await queued(() => f.store.threads.get("t2")?.status !== "queued");
  proceed.release();
  const [first, second] = await Promise.all([a, b]);
  assert.equal(first.episode.requestedModel, "first/one");
  assert.equal(second.episode.requestedModel, "second/two");
  assert.equal(second.thread.selectedModel, "fixture");
  assert.equal(second.thread.selectedEffort, "off");
  assert.equal(second.workerSelection, "Started category auxiliary: fixture | second | two | off");
  assert.equal(f.runtime.admit()?.sequence, 3);
  assert.deepEqual(f.requests, ["first/one@off", "second/two@off", "second/two@off"]);
});

test("a category that becomes empty while waiting stops before another request", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const entered = gate(), proceed = gate();
  t.after(proceed.release);
  f.hooks.request = async () => { entered.release(); await proceed.wait; };
  const a = f.dispatch(auxiliary);
  await entered.wait;
  const b = f.dispatch(auxiliary);
  const rejection = assert.rejects(b, /No usable variant in category auxiliary/);
  await queued(() => f.store.threads.get("t2")?.status !== "queued");
  f.configured.clear();
  proceed.release();
  await a;
  await rejection;
  assert.deepEqual(f.requests, ["first/one@off"]);
  assert.equal(f.store.threads.size, 1);
});

test("last admission wins across three actions even when the first finishes last", { timeout: 3000 }, async (t) => {
  const f = testPool(t, 2);
  const aEntered = gate(), bEntered = gate(), finishA = gate(), finishB = gate();
  t.after(() => { finishA.release(); finishB.release(); });
  f.hooks.request = async (id) => {
    if (id === "t1") { aEntered.release(); await finishA.wait; }
    if (id === "t2") { bEntered.release(); await finishB.wait; }
  };
  const a = f.dispatch(auxiliary);
  await aEntered.wait;
  f.configured.delete("first");
  const b = f.dispatch(auxiliary);
  await bEntered.wait;
  f.configured.add("first");
  const c = f.dispatch(auxiliary);
  await queued(() => f.store.threads.get("t3")?.status !== "queued");
  finishB.release();
  await b;
  await c;
  finishA.release();
  await a;
  assert.deepEqual(f.requests, ["first/one@off", "second/two@off", "second/two@off"]);
  assert.equal(f.runtime.selectCategory(f.ctx, "auxiliary")?.provider, "second");
  assert.deepEqual({ ...f.runtime.rememberedSelections().providers }, {});
});

test("concrete calls pin a provider and do not switch or remember", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const concrete = { model: "fixture", effort: "off" };
  f.configured.delete("first");
  assert.equal((await f.dispatch(concrete)).episode.requestedModel, "second/two");
  f.configured.add("first");
  f.hooks.request = async () => "retry";
  const result = await f.dispatch({ ...concrete, provider: "third" });
  assert.equal(result.episode.status, "failed");
  assert.equal(result.routingFailure, "Variant failed: fixture | third | three | off. 503 overloaded Slate does not switch a concrete call.");
  assert.deepEqual(f.requests, ["second/two@off", "third/three@off"]);
  assert.equal(f.runtime.selectCategory(f.ctx, "auxiliary")?.provider, "first");
});

test("permanent refusal during recovery keeps prior exclusions and does not start another request", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  f.hooks.request = async (_id, route) => route.startsWith("first/") ? "retry" : "bad\u0000 credential";
  const result = await f.dispatch(auxiliary);
  assert.equal(result.episode.status, "failed");
  assert.equal(result.routingFailure, 'Variant refused: fixture | second | two | off. bad credential Next usable variant: model="fixture", effort="off", provider="third".');
  assert.deepEqual(f.requests, ["first/one@off", "second/two@off"]);
  assert.equal(f.runtime.selectCategory(f.ctx, "auxiliary")?.provider, "first");
});

test("admission refuses failed full credentials without switching, but recovery skips a failed check", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  f.failingFull.add("first");
  await assert.rejects(f.dispatch(auxiliary), /fixture \| first \| one \| off.*credentials.*provider="second"/);
  assert.equal(f.store.threads.size, 0);
  assert.deepEqual(f.requests, []);
  f.failingFull.delete("first");
  f.failingFull.add("second");
  f.hooks.request = async (_id, route) => route.startsWith("first/") ? "retry" : undefined;
  const result = await f.dispatch(auxiliary);
  assert.deepEqual(f.requests, ["first/one@off", "third/three@off"]);
  assert.match(result.warnings.join("\n"), /skipped fixture \| second \| two \| off.*credentials/);
  assert.equal(result.episode.status, "ok");
});

test("failed credentials after applying a recovery variant skip that provider before any request", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  f.hooks.request = async (_id, route) => route.startsWith("first/") ? "retry" : undefined;
  f.hooks.switching = (provider) => { if (provider === "second") f.failingFull.add(provider); };
  const result = await f.dispatch(auxiliary);
  assert.equal(result.episode.status, "ok");
  assert.equal(result.episode.model, "third/three");
  assert.deepEqual(f.requests, ["first/one@off", "third/three@off"]);
  assert.match(result.warnings.join("\n"), /skipped fixture \| second \| two \| off.*credentials/);
});

test("exhausted category recovery reports every tried variant without leaving the category", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  f.hooks.request = async () => "retry";
  const result = await f.dispatch(auxiliary);
  assert.deepEqual(f.requests, ["first/one@off", "second/two@off", "third/three@off"]);
  assert.equal(result.episode.status, "failed");
  assert.equal(result.routingFailure, "Every usable provider of category auxiliary failed. Tried: fixture | first | one | off. fixture | second | two | off. fixture | third | three | off. Ask the user before using a higher category.");
  assert.equal(f.runtime.selectCategory(f.ctx, "auxiliary")?.provider, "first");
});

test("concrete selection does not substitute a provider after the original choice becomes unusable", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const entered = gate(), proceed = gate();
  t.after(proceed.release);
  f.hooks.request = async () => { entered.release(); await proceed.wait; };
  const first = f.dispatch(auxiliary);
  await entered.wait;
  const waiter = f.dispatch({ model: "fixture", effort: "off" });
  const rejection = assert.rejects(waiter, /concrete variant is no longer usable: fixture \| first \| one \| off/);
  await queued(() => f.store.threads.get("t2")?.status !== "queued");
  f.configured.delete("first");
  proceed.release();
  await first;
  await rejection;
  assert.deepEqual(f.opened, ["t1"]);
  assert.deepEqual(f.requests, ["first/one@off"]);
});

test("invalid choices tell the caller how to form a valid request", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  for (const [choice, message] of [
    [{}, /Supply either category, or model with effort/],
    [{ ...auxiliary, model: "fixture" }, /Do not supply both forms/],
    [{ ...auxiliary, effort: "off" }, /Remove effort and provider/],
    [{ ...auxiliary, provider: "first" }, /Remove effort and provider/],
    [{ category: "toString" }, /Choose a category: auxiliary, routine, demanding, critical/],
    [{ model: "constructor", effort: "off" }, /active pool: fixture/],
    [{ model: "fixture" }, /rated effort for fixture: off/],
    [{ model: "fixture", effort: "max" }, /rated effort for fixture: off/],
    [{ model: "fixture", effort: "off", provider: "toString" }, /permitted provider for fixture: first, second, third/],
    [{ category: "critical" }, /Usable lower categories: auxiliary.*Ask the user once per session/],
  ] as const) await assert.rejects(f.dispatch(choice), message);
  assert.equal(f.store.threads.size, 0);
});

test("a raw category argument cannot hide an explicit null effort", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  let tool!: import("@earendil-works/pi-coding-agent").ToolDefinition;
  registerSlateTools({ registerTool(definition: typeof tool) { if (definition.name === "thread") tool = definition; } } as ExtensionAPI, f.store, () => f.manager);
  const call = { timeLimitMinutes: 1, type: "general", reason: "Check the result.", task: "Run a fixture.", category: "auxiliary",
    description: "Run a fixture.", longDescription: "Check the complete refusal text." };
  assert.throws(() => tool.prepareArguments?.({ ...call, effort: null }), /Remove effort and provider/);
  assert.throws(() => tool.prepareArguments?.({ ...call, category: undefined, model: "fixture" }), /rated effort for fixture: off/);
  assert.throws(() => tool.prepareArguments?.({ ...call, category: undefined, model: "fixture", effort: "off", provider: null }),
    /permitted provider for fixture: first, second, third/);
  f.hooks.request = async () => "invalid credential";
  const result = await tool.execute("call", call, undefined, undefined, f.ctx as import("@earendil-works/pi-coding-agent").ExtensionToolContext);
  const text = result.content.find((item) => item.type === "text")?.text;
  assert.ok(text?.split("\n").includes('Variant refused: fixture | first | one | off. invalid credential Next usable variant: model="fixture", effort="off", provider="second".'));
  assert.deepEqual(f.requests, ["first/one@off"]);
});

test("registry failures, virtual models, and unsupported levels never reach full validation", { timeout: 3000 }, async (t) => {
  const f = fixture(t, {
    find(provider: string, id: string) {
      if (provider === "openai") throw new Error("registry unavailable");
      const model = workerModel(provider, id);
      return provider === "anthropic" ? { ...model, api: "pi-virtual" } : { ...model, reasoning: false, thinkingLevelMap: {} };
    },
    hasConfiguredAuth: () => true,
    async getApiKeyAndHeaders() { assert.fail("unusable variant reached full validation"); },
  });
  await assert.rejects(f.dispatch({ category: "critical" }), /No category is usable/);
  assert.deepEqual(f.requests, []);
});

test("an empty category points to the next usable higher category without opening a thread", { timeout: 3000 }, async (t) => {
  const f = fixture(t, { find: workerModel, hasConfiguredAuth: () => true }, { router: { models: { include: ["astra-6.3"] } } });
  await assert.rejects(f.dispatch({ category: "routine" }), /No usable variant in category routine.*You may use demanding without asking the user/);
  assert.equal(f.store.threads.size, 0);
  assert.deepEqual(f.requests, []);
});

test("a reset fences the preference write from an action already in progress", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const entered = gate(), proceed = gate();
  t.after(proceed.release);
  f.configured.delete("first");
  f.hooks.request = async () => { entered.release(); await proceed.wait; };
  const action = f.dispatch(auxiliary);
  await entered.wait;
  f.runtime.resetPreferences();
  f.configured.add("first");
  proceed.release();
  assert.equal((await action).episode.status, "ok");
  assert.equal(f.runtime.selectCategory(f.ctx, "auxiliary")?.provider, "first");
});

test("failed credentials at slot acquisition stop before opening a worker", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const entered = gate(), proceed = gate();
  t.after(proceed.release);
  f.hooks.request = async () => { entered.release(); await proceed.wait; };
  const first = f.dispatch(auxiliary);
  await entered.wait;
  const waiter = f.dispatch(auxiliary);
  const rejection = assert.rejects(waiter, /Variant refused: fixture \| first \| one \| off.*credentials.*provider="second"/);
  await queued(() => f.store.threads.get("t2")?.status !== "queued");
  f.failingFull.add("first");
  proceed.release();
  await first;
  await rejection;
  assert.deepEqual(f.opened, ["t1"]);
  assert.deepEqual(f.requests, ["first/one@off"]);
});

test("either policy reader blocks admission, and equal warning text appears once", () => {
  let reads = 0;
  // Inject an error for only the second policy reader.
  const categoryError = { get priceRange() { return ++reads === 1 ? 0.30 : -1; } };
  for (const router of [{ models: { include: ["gemini-helium"] } }, categoryError]) {
    const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router } });
    assert.ok(runtime.criticalErrors.length > 0);
    assert.equal(runtime.admit(), undefined);
  }
  const warnings: string[] = [];
  const runtime = createLogicalRuntime({ trusted: true, projectConfig: { modelFailover: {} }, warn: (text) => warnings.push(text) });
  assert.deepEqual(warnings, runtime.warnings);
  assert.equal(warnings.filter((text) => text.includes("Legacy key modelFailover is ignored")).length, 1);
});
