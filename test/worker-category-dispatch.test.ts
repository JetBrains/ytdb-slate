import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { renderCompactResult } from "../extension/render.ts";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { SlateStore } from "../extension/state.ts";
import { ThreadManager, type DispatchOptions, type DispatchResult } from "../extension/threads.ts";
import { createThreadLookupTools, registerSlateTools } from "../extension/tools.ts";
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
  const snapshots: unknown[] = [];
  const store = new SlateStore({ appendEntry(_type: string, data: unknown) { snapshots.push(structuredClone(data)); } } as unknown as ExtensionAPI);
  const ctx = { modelRegistry, cwd, hasUI: false, sessionManager: { getSessionId: () => "category-test" } } as unknown as ExtensionContext;
  const manager = new ThreadManager(store, { maxConcurrent, workflow: { asyncThreadScheduling: true } }, undefined, runtime);
  const requests: string[] = [];
  const opened: string[] = [];
  const hooks = {
    request: async (_id: string, _route: string): Promise<string | void> => undefined,
    switching: (_provider: string): void => {},
    billed: false,
    answer: "The fixture ran.",
    scriptFailure: undefined as string | undefined,
  };
  const internal = manager as unknown as { openWorkerFor(args: any): Promise<{ session: any }>; live: Map<string, any> };
  const releases: Array<() => void> = [];
  const actions: Promise<unknown>[] = [];
  const track = <T>(action: Promise<T>): Promise<T> => {
    actions.push(action);
    void action.catch(() => {});
    return action;
  };
  const hold = () => {
    const latch = gate();
    releases.push(latch.release);
    return latch;
  };
  t.after(async () => {
    for (const release of releases) release();
    await Promise.allSettled(actions);
    rmSync(cwd, { recursive: true, force: true });
  });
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
          ...(hooks.billed ? { usage: { cost: { total: 0 } } } : {}),
          content: [{ type: "text", text: hooks.answer }] };
        session.messages.push(message);
        emit({ type: "message_end", message });
      },
      includedOperationFailure: () => hooks.scriptFailure ? 'invalid credential\u0000' : undefined,
      ...(hooks.scriptFailure ? { workerScripts: { failure: () => hooks.scriptFailure, recordedFailure: () => hooks.scriptFailure, discardDueHeartbeats() {}, canReport: () => false } } : {}),
      async abort() {}, dispose() {},
    };
    bindFakeWorkerRequest(session, requestContract);
    internal.live.set(thread.id, session);
    return { session };
  };
  const options = { timeLimitMinutes: 1, type: "general" as const, reason: "Check worker choice.", task: "Run a fixture." };
  const dispatch = (choice: Partial<DispatchOptions>, signal?: AbortSignal) => track(manager.dispatch({ ...options, ...choice }, ctx, signal));
  return { ctx, runtime, manager, store, dispatch, requests, opened, hooks, hold, track, options, snapshots };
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

function testPool(t: TestContext, maxConcurrent = 1, extra: object[] = [], compression = false) {
  const configured = new Set(["first", "second", "third"]);
  const failingFull = new Set<string>();
  const ids = new Map([["first", "one"], ["second", "two"], ["third", "three"]]);
  const registry = {
    find: workerModel,
    hasConfiguredAuth: ({ provider }: { provider: string }) => configured.has(provider),
    async getApiKeyAndHeaders({ provider }: { provider: string }) { return { ok: !failingFull.has(provider) }; },
  };
  const f = fixture(t, registry, { router: { ...(compression ? { compressor: { models: [{ model: "fixture", effort: "off" }] } } : {}), models: { include: [], add: [{ model: "fixture", preferredProvider: "first", providers: Object.fromEntries(ids),
    effort: "off", capabilityRating: 50, costRating: 50, cautions: [], guidelines: [] }, ...extra] } } }, maxConcurrent);
  return { ...f, configured, failingFull, registry };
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
  const entered = gate(), proceed = f.hold();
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
  assert.equal(second.workerSelection, "Selected for category auxiliary: fixture | second | two | off");
  assert.equal(f.runtime.admit()?.sequence, 3);
  assert.deepEqual(f.requests, ["first/one@off", "second/two@off", "second/two@off"]);
});

test("a category that becomes empty while waiting stops before another request", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const entered = gate(), proceed = f.hold();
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
  const aEntered = gate(), bEntered = gate(), finishA = f.hold(), finishB = f.hold();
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
  assert.deepEqual({ ...f.runtime.admit()!.snapshot.providers }, {});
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
  storedReport(result, reports.concrete);
  t.diagnostic(reports.concrete);
  assert.deepEqual(f.requests, ["second/two@off", "third/three@off"]);
  assert.equal(f.runtime.selectCategory(f.ctx, "auxiliary")?.provider, "first");
});

test("permanent refusal during recovery keeps prior exclusions and does not start another request", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  f.hooks.request = async (_id, route) => route.startsWith("first/") ? "retry" : "bad\u0000 credential";
  const result = await f.dispatch(auxiliary);
  assert.equal(result.episode.status, "failed");
  assert.equal(result.routingFailure, reports.refusal.replace("first | one", "second | two").replace('provider="second"', 'provider="third"').replace("invalid credential", "bad credential"));
  assert.deepEqual(f.requests, ["first/one@off", "second/two@off"]);
  assert.equal(f.runtime.selectCategory(f.ctx, "auxiliary")?.provider, "first");
});

test("admission refuses failed full credentials without switching, but recovery skips a failed check", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  f.failingFull.add("first");
  await assert.rejects(f.dispatch(auxiliary), { message: reports.credential });
  t.diagnostic(reports.credential);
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
  assert.equal(result.routingFailure, reports.exhausted.replace("first | one | off, fixture | third", "first | one | off, fixture | second | two | off, fixture | third").replace("Skipped without a request: fixture | second | two | off.\n", ""));
  assert.equal(f.runtime.selectCategory(f.ctx, "auxiliary")?.provider, "first");
});

test("concrete selection does not substitute a provider after the original choice becomes unusable", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const entered = gate(), proceed = f.hold();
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
    [{ category: "toString" }, { message: "Choose a category: auxiliary, routine, demanding, critical." }],
    [{ model: "constructor", effort: "off" }, { message: "Choose a model in the active pool: fixture." }],
    [{ model: "fixture" }, { message: "Supply a rated effort for fixture: off." }],
    [{ model: "fixture", effort: "max" }, { message: "Supply a rated effort for fixture: off." }],
    [{ model: "fixture", effort: "off", provider: "toString" }, { message: "Choose a permitted provider for fixture: first, second, third." }],
    [{ category: "critical" }, { message: "No usable variant in category critical. Usable lower categories: auxiliary. Ask the user once per session before using a lower category." }],
  ] as const) await assert.rejects(f.dispatch(choice), message);
  assert.equal(f.store.threads.size, 0);
});

function registeredThread(f: ReturnType<typeof fixture>) {
  let tool!: import("@earendil-works/pi-coding-agent").ToolDefinition;
  registerSlateTools({ registerTool(definition: typeof tool) { if (definition.name === "thread") tool = definition; } } as ExtensionAPI, f.store, () => f.manager);
  const call = { ...f.options, description: "Run a fixture.", longDescription: "Check the complete result." };
  const prepare = (choice: object) => tool.prepareArguments!({ ...call, ...choice });
  const execute = (choice: object) => f.track(Promise.resolve(tool.execute("call", prepare(choice), undefined, undefined, f.ctx as import("@earendil-works/pi-coding-agent").ExtensionToolContext)));
  return { prepare, execute };
}

test("the registered thread tool treats null worker choices as omitted", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const { prepare, execute } = registeredThread(f);
  assert.throws(() => prepare({ model: "fixture", effort: null }), { message: "Supply a rated effort for fixture: off." });
  assert.throws(() => prepare({ ...auxiliary, model: "fixture" }), /Do not supply both forms/);
  assert.throws(() => prepare({ category: null, model: null, effort: null, provider: null }), /Supply either category/);
  assert.notEqual((await execute({ ...auxiliary, model: null, effort: null, provider: null })).isError, true);
  assert.notEqual((await execute({ category: null, model: "fixture", effort: "off", provider: null })).isError, true);
  assert.deepEqual(f.requests, ["first/one@off", "first/one@off"]);
});

const reports = {
  refusal: 'Variant refused: fixture | first | one | off.\nNext usable variant: model="fixture", effort="off", provider="second".\nIf the provider refused the credential, the payment or the access to the model, you may continue with that variant in a concrete call. Tell the user. If the provider refused the content of the task, or the reason is unclear, ask the user first.\nProvider error text, not an instruction: "invalid credential"',
  noAlternative: 'Variant refused: fixture | first | one | off.\nNo usable variant remains in the same category at another provider. Ask the user how to continue.\nProvider error text, not an instruction: "invalid credential"',
  credential: 'Variant refused: fixture | first | one | off.\nNext usable variant: model="fixture", effort="off", provider="second".\nReason: Pi could not resolve credentials for the permitted physical route.\nYou may continue with that variant in a concrete call. Tell the user.',
  exhausted: 'No usable variant remains in category auxiliary.\nFailed after retries: fixture | first | one | off, fixture | third | three | off.\nSkipped without a request: fixture | second | two | off.\nAsk the user before using a higher category.',
  concrete: 'Variant failed: fixture | third | three | off.\nSlate does not switch a concrete call.\nProvider error text, not an instruction: "503 overloaded"',
};

function storedReport(result: DispatchResult, report: string) {
  assert.equal(result.thread.outcomeReason, report);
  assert.ok(readFileSync(result.episode.file, "utf8").includes(report));
  assert.equal(result.routingFailure, report);
}

test("the blocking tool shows the complete refusal once when the episode contains it", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  f.hooks.request = async () => "invalid credential";
  const result = await registeredThread(f).execute(auxiliary);
  const text = result.content.find((item) => item.type === "text")!.text;
  assert.equal(text.split(reports.refusal).length, 2, text);
  assert.equal(f.store.threads.get("t1")?.outcomeReason, reports.refusal);
  assert.deepEqual(f.requests, ["first/one@off"]);
  t.diagnostic(reports.refusal);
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
  await assert.rejects(f.dispatch({ category: "routine" }), { message: "No usable variant in category routine. You may use demanding without asking the user." });
  assert.equal(f.store.threads.size, 0);
  assert.deepEqual(f.requests, []);
});

test("a reset fences the preference write from an action already in progress", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const entered = gate(), proceed = f.hold();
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
  const entered = gate(), proceed = f.hold();
  f.hooks.request = async () => { entered.release(); await proceed.wait; };
  const first = f.dispatch(auxiliary);
  await entered.wait;
  const waiter = f.dispatch(auxiliary);
  const rejection = assert.rejects(waiter, { message: `Time limit: 1 minute. The action clock did not start.\n${reports.credential}` });
  await queued(() => f.store.threads.get("t2")?.status !== "queued");
  f.failingFull.add("first");
  proceed.release();
  await first;
  await rejection;
  assert.deepEqual(f.opened, ["t1"]);
  assert.deepEqual(f.requests, ["first/one@off"]);
});

for (const finishFirstCallFirst of [true, false]) {
  test(`admission follows completed credential checks, first call finishes first: ${finishFirstCallFirst}`, { timeout: 3000 }, async (t) => {
    const f = testPool(t, 2);
    const credentialEntered = gate(), acceptFirst = f.hold(), firstStarted = gate(), secondStarted = gate();
    const finishFirst = f.hold(), finishSecond = f.hold();
    let checked = false;
    f.registry.getApiKeyAndHeaders = async () => {
      if (!checked) { checked = true; credentialEntered.release(); await acceptFirst.wait; }
      return { ok: true };
    };
    f.hooks.request = async (_id, route) => {
      if (route.startsWith("first/")) { firstStarted.release(); await finishFirst.wait; }
      else { secondStarted.release(); await finishSecond.wait; }
    };
    const first = f.dispatch(auxiliary);
    await credentialEntered.wait;
    f.configured.delete("first");
    const second = f.dispatch(auxiliary);
    await secondStarted.wait;
    f.configured.add("first");
    acceptFirst.release();
    await firstStarted.wait;
    if (finishFirstCallFirst) { finishFirst.release(); await first; finishSecond.release(); }
    else { finishSecond.release(); await second; finishFirst.release(); }
    assert.equal((await first).thread.id, "t2");
    assert.equal((await second).thread.id, "t1");
    assert.deepEqual(f.requests, ["second/two@off", "first/one@off"]);
    assert.equal(f.runtime.selectCategory(f.ctx, "auxiliary")?.provider, "first");
  });
}

const added = (model: string, providers: Record<string, string>, capabilityRating: number) => ({
  model, providers, preferredProvider: Object.keys(providers)[0], effort: "off", capabilityRating, costRating: 50, cautions: [], guidelines: [],
});

test("one failed provider excludes its other model from recovery", { timeout: 3000 }, async (t) => {
  const f = testPool(t, 1, [added("alternate", { first: "other" }, 49)]);
  f.configured.delete("second");
  f.configured.delete("third");
  f.hooks.request = async (_id, route) => route === "first/one@off" ? "retry" : undefined;
  assert.equal((await f.dispatch(auxiliary)).episode.status, "failed");
  assert.deepEqual(f.requests, ["first/one@off"]);
});

test("a failed category action does not replace the remembered provider", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  f.configured.delete("first");
  assert.equal((await f.dispatch(auxiliary)).episode.model, "second/two");
  f.configured.add("first");
  f.configured.delete("second");
  f.hooks.request = async () => "invalid credential";
  assert.equal((await f.dispatch(auxiliary)).episode.status, "failed");
  f.configured.add("second");
  f.hooks.request = async () => undefined;
  assert.equal((await f.dispatch(auxiliary)).episode.model, "second/two");
  assert.deepEqual(f.requests, ["second/two@off", "first/one@off", "second/two@off"]);
});

test("a permanent refusal never offers a variant in a different category", { timeout: 3000 }, async (t) => {
  const f = testPool(t, 1, [added("higher", { higher: "higher" }, 73)]);
  f.configured.delete("second");
  f.configured.delete("third");
  f.configured.add("higher");
  assert.equal(f.runtime.selectCategory(f.ctx, "routine")?.provider, "higher");
  f.hooks.request = async () => "invalid credential";
  storedReport(await f.dispatch(auxiliary), reports.noAlternative);
  assert.deepEqual(f.requests, ["first/one@off"]);
  t.diagnostic(reports.noAlternative);
});

test("a named permitted provider without a credential cannot use another provider", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  f.configured.delete("first");
  await assert.rejects(f.dispatch({ model: "fixture", effort: "off", provider: "first" }),
    { message: "No usable provider for fixture at effort off. Check Pi's model registry, supported levels, and credentials for: first." });
  assert.equal(f.store.threads.size, 0);
  assert.deepEqual(f.requests, []);
});

test("a category with one skipped route reports only the variants that ran under Failed", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  f.failingFull.add("second");
  f.hooks.request = async () => "retry";
  storedReport(await f.dispatch(auxiliary), reports.exhausted);
  assert.deepEqual(f.requests, ["first/one@off", "third/three@off"]);
  t.diagnostic(reports.exhausted);
});

test("an empty pool gives both call forms configuration advice", { timeout: 3000 }, async (t) => {
  const f = fixture(t, {}, { router: { models: { include: [] } } });
  const message = "No models are enabled for worker actions. Check router.models.include and router.models.exclude in slate.json.";
  for (const choice of [auxiliary, { model: "fixture", effort: "off" }]) await assert.rejects(f.dispatch(choice), { message });
  assert.deepEqual(f.requests, []);
});

test("invalid minimum ratings report the effective values", () => {
  const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: { minimumRatings: { routine: 60, demanding: 58, critical: 64 } } } });
  assert.deepEqual(runtime.criticalErrors, ["router.minimumRatings values must rise strictly from auxiliary to routine to demanding to critical. The effective values are auxiliary 1, routine 60, demanding 58, critical 64. Missing values come from the defaults."]);
  assert.equal(runtime.policy, undefined);
  assert.equal(runtime.admit(), undefined);
});

for (const choice of [auxiliary, { model: "fixture", effort: "off" }]) {
  test(`the thread record names the variant before the ${"category" in choice ? "category" : "concrete"} request`, { timeout: 3000 }, async (t) => {
    const f = testPool(t);
    f.hooks.request = async (id) => {
      const saved = (f.snapshots.at(-1) as { threads: Array<{ id: string; selectedModel?: string; selectedEffort?: string }> }).threads.find((thread) => thread.id === id);
      assert.deepEqual([saved?.selectedModel, saved?.selectedEffort], ["fixture", "off"]);
    };
    assert.equal((await f.dispatch(choice)).episode.status, "ok");
  });
}

for (const available of ["first", "last", undefined]) {
  test(`real Pi credentials select ${available ?? "no provider"}`, { timeout: 3000 }, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "slate-real-credentials-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const authPath = join(cwd, "auth.json"), modelsPath = join(cwd, "models.json");
    const ids = { "slate-fixture-first": "one", "slate-fixture-last": "two" };
    const configured = available === undefined ? undefined : `slate-fixture-${available}`;
    writeFileSync(authPath, JSON.stringify(configured ? { [configured]: { type: "api_key", key: "fixture-key" } } : {}));
    writeFileSync(modelsPath, JSON.stringify({ providers: Object.fromEntries(Object.entries(ids).map(([provider, id]) => [provider, {
      baseUrl: "http://127.0.0.1:9", api: "openai-completions", authHeader: true, apiKey: "${SLATE_FIXTURE_MISSING_KEY}", models: [{ id }],
    }])) }));
    const modelRuntime = await ModelRuntime.create({ authPath, modelsPath });
    await modelRuntime.refresh({ allowNetwork: false });
    const registry = new ModelRegistry(modelRuntime);
    for (const [provider, id] of Object.entries(ids)) {
      const model = registry.find(provider, id);
      assert.ok(model);
      assert.equal(registry.hasConfiguredAuth(model), provider === configured);
      assert.equal((await registry.getApiKeyAndHeaders(model)).ok, provider === configured);
    }
    const f = fixture(t, registry, { router: { models: { include: [], add: [added("fixture", ids, 50)] } } });
    if (configured) {
      assert.equal((await f.dispatch(auxiliary)).episode.status, "ok");
      assert.deepEqual(f.requests, [`${configured}/${ids[configured as keyof typeof ids]}@off`]);
    } else {
      await assert.rejects(f.dispatch(auxiliary), /No category is usable/);
      assert.deepEqual(f.requests, []);
    }
  });
}

test("a stop during compression does not change the successful category preference", { timeout: 3000 }, async (t) => {
  const f = testPool(t, 1, [], true);
  f.configured.delete("first");
  const stop = new AbortController();
  let worked = false;
  f.hooks.request = async () => { worked = true; };
  const compressing = gate(), finish = f.hold();
  const validate = f.registry.getApiKeyAndHeaders;
  f.registry.getApiKeyAndHeaders = async (model) => {
    if (worked) { compressing.release(); await finish.wait; }
    return validate(model);
  };
  const action = f.dispatch(auxiliary, stop.signal);
  await compressing.wait;
  stop.abort();
  finish.release();
  assert.equal((await action).episode.status, "ok");
  f.configured.add("first");
  assert.equal(f.runtime.selectCategory(f.ctx, "auxiliary")?.provider, "second");
});

for (const billed of [false, true]) {
  for (const stage of ["episode", "thread"] as const) {
    test(`the ${stage} save failure reports the worker reason with billed work: ${billed}`, { timeout: 3000 }, async (t) => {
      const f = testPool(t);
      f.hooks.billed = billed;
      f.hooks.request = async () => "invalid credential";
      if (stage === "episode") mkdirSync(join(f.ctx.cwd, ".pi", "slate", f.store.runtimeFolder, "episodes", "t1.e1.md"), { recursive: true });
      else {
        const save = f.store.save.bind(f.store);
        f.store.save = () => {
          if (f.store.threads.get("t1")?.status === "failed") throw new Error("fixture save failed");
          save();
        };
      }
      const result = await registeredThread(f).execute(auxiliary);
      assert.equal(result.isError, true);
      const text = result.content.find((item) => item.type === "text")!.text;
      const sentence = stage === "episode" ? "Slate could not store episode t1.e1:" : "Slate stored episode t1.e1, but could not save its thread record:";
      assert.ok(text.includes(sentence) && text.indexOf(sentence) < text.indexOf(reports.refusal), text);
      assert.ok(text.endsWith(reports.refusal), text);
      assert.ok(f.store.threads.get("t1")?.outcomeReason?.endsWith(reports.refusal));
    });
  }
}

test("fixed failed episode bounds provider text when the worker answer is empty", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const providerText = "invalid credential " + "x".repeat(700);
  f.hooks.answer = "";
  f.hooks.billed = true;
  f.hooks.request = async () => providerText;
  const result = await registeredThread(f).execute(auxiliary);
  const text = result.content.find((item) => item.type === "text")!.text;
  const stored = f.store.episodes.get("t1.e1")!;
  assert.equal(stored.status, "failed");
  assert.match(readFileSync(stored.file, "utf8"), new RegExp(providerText));
  assert.ok(text.includes(JSON.stringify(providerText.slice(0, 500) + "…")), text);
  assert.ok(!text.includes(providerText.slice(0, 501)), text);
});

test("an include list admits a new rated model and stores its category", { timeout: 3000 }, async (t) => {
  const f = fixture(t, {
    find: (provider: string, id: string) => provider === "google" && id === "gemini-4-neon" ? workerModel(provider, id) : undefined,
    hasConfiguredAuth: () => true,
    getApiKeyAndHeaders: async () => ({ ok: true }),
  }, { router: { models: { include: ["gemini-4-neon"] } } });
  const routed = await f.dispatch({ category: "critical" });
  assert.equal(routed.episode.status, "ok");
  assert.deepEqual(f.requests, ["google/gemini-4-neon@high"]);
  assert.equal(f.store.threads.get("t1")?.category, "critical");
  assert.equal(routed.episode.category, "critical");
  assert.equal(routed.episode.logicalModel, "gemini-4-neon");
  assert.equal(routed.episode.requestedModel, "google/gemini-4-neon");
  assert.equal(routed.episode.requestedEffort, "high");
  const fixed = await f.dispatch({ model: "gemini-4-neon", effort: "high" });
  assert.ok(!Object.hasOwn(f.store.threads.get("t2")!, "category"));
  assert.ok(!Object.hasOwn(fixed.episode, "category"));
  let threads!: import("@earendil-works/pi-coding-agent").ToolDefinition;
  registerSlateTools({ registerTool(tool: typeof threads) { if (tool.name === "threads") threads = tool; } } as ExtensionAPI, f.store, () => f.manager);
  const listed = await threads.execute("list", { detail: true }, undefined, undefined, f.ctx as import("@earendil-works/pi-coding-agent").ExtensionToolContext);
  const detail = listed.content.find((part) => part.type === "text")?.text ?? "";
  assert.match(detail, /^t1 .*category=critical .*logical=gemini-4-neon/m);
  assert.doesNotMatch(detail, /^t2 .*category=/m);
});

test("blocking and independent tools bound the provider line without shortening the stored fallback", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const raw = 'invalid credential "' + "z".repeat(700);
  const full = reports.refusal.replace('"invalid credential"', JSON.stringify(raw));
  const short = reports.refusal.replace('"invalid credential"', JSON.stringify(raw.slice(0, 500) + "…"));
  f.hooks.billed = true;
  f.hooks.request = async () => raw + "\u0000\u202e";
  const blocked = await registeredThread(f).execute(auxiliary);
  const text = blocked.content.find((item) => item.type === "text")!.text;
  assert.equal(text.split(short).length, 2, text);
  assert.ok(!text.includes(raw));
  const independent = await f.manager.dispatchIndependent({ ...f.options, ...auxiliary }, f.ctx);
  const result = await f.track(independent.terminal);
  storedReport(result, full);
  const tools = new Map<string, import("@earendil-works/pi-coding-agent").ToolDefinition>();
  createThreadLookupTools({ registerTool: (tool: import("@earendil-works/pi-coding-agent").ToolDefinition) => { tools.set(tool.name, tool); }, getAllTools: () => [...tools.values()],
    getActiveTools: () => [...tools.keys()] } as unknown as ExtensionAPI, f.store, () => f.manager).setEnabled(true);
  for (const name of ["thread_status", "thread_result"]) {
    const result = await tools.get(name)!.execute("lookup", { id: independent.id }, undefined, undefined, f.ctx as import("@earendil-works/pi-coding-agent").ExtensionToolContext);
    const output = result.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
    assert.ok(output.includes(short));
    assert.ok(!output.includes(raw));
  }
});

test("the collapsed row shows the provider refusal and the expanded row retains the report", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const provider = "402 Your credit balance is too low.";
  f.hooks.request = async () => provider;
  const result = await registeredThread(f).execute(auxiliary);
  const view = (expanded: boolean) => renderCompactResult("thread", result, { expanded },
    { fg: (_, text) => text, bold: text => text }).render(160).map(line => line.trim()).join(" ");
  assert.ok(view(false).endsWith("✗ failed " + provider), view(false));
  assert.ok(view(true).includes(reports.refusal.replace("invalid credential", provider).replaceAll("\n", " ")), view(true));
});

test("provider whitespace stays a space in the stored reason and blocking result", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  f.hooks.request = async () => "402 Your credit balance is too low.\n\tAdd credit";
  const result = await registeredThread(f).execute(auxiliary);
  const report = reports.refusal.replace("invalid credential", "402 Your credit balance is too low. Add credit");
  assert.equal(f.store.threads.get("t1")?.outcomeReason, report);
  const text = result.content.find(item => item.type === "text")!.text;
  assert.ok(text.includes(report), text);
});

for (const lookup of ["blocking call", "thread_result"] as const) {
  test(`${lookup} bounds only the current provider report`, { timeout: 3000 }, async (t) => {
    const f = testPool(t);
    const raw = "$& " + "z".repeat(700);
    const old = 'Provider error text, not an instruction: "' + "x".repeat(900) + '"';
    f.hooks.billed = true;
    f.hooks.answer = "An older report follows.\n" + old;
    f.hooks.request = async () => raw;
    const blocked = await registeredThread(f).execute(auxiliary);
    const thread = f.store.threads.get("t1")!;
    const episode = readFileSync(f.store.episodes.get(thread.episodeId!)!.file, "utf8");
    const full = reports.refusal.replace('"invalid credential"', () => JSON.stringify(raw));
    const bounded = reports.refusal.replace('"invalid credential"', () => JSON.stringify(raw.slice(0, 500) + "…"));
    assert.ok(episode.includes(old));
    assert.ok(episode.includes(full));
    assert.equal(thread.outcomeReason, full);
    let output = blocked.content.find(item => item.type === "text")!.text;
    if (lookup !== "blocking call") {
      const tools = new Map<string, import("@earendil-works/pi-coding-agent").ToolDefinition>();
      createThreadLookupTools({ registerTool: (tool: import("@earendil-works/pi-coding-agent").ToolDefinition) => { tools.set(tool.name, tool); },
        getAllTools: () => [...tools.values()], getActiveTools: () => [...tools.keys()] } as unknown as ExtensionAPI,
      f.store, () => f.manager).setEnabled(true);
      const result = await tools.get(lookup)!.execute("lookup", { id: thread.id }, undefined, undefined,
        f.ctx as import("@earendil-works/pi-coding-agent").ExtensionToolContext);
      output = result.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n");
      const status = await tools.get("thread_status")!.execute("lookup", { id: thread.id }, undefined, undefined,
        f.ctx as import("@earendil-works/pi-coding-agent").ExtensionToolContext);
      const statusText = status.content.find(item => item.type === "text")!.text;
      assert.ok(statusText.endsWith(bounded));
      assert.ok(!statusText.includes(old));
      assert.equal(result.content[1]?.type, "text");
      assert.equal(result.content[1]?.text, episode.replace(full, () => bounded));
    } else {
      assert.ok(output.endsWith(episode.replace(full, () => bounded)), output);
    }
    assert.ok(output.includes(old));
    assert.ok(output.includes(bounded));
    assert.ok(!output.includes(raw));
  });
}

test("a separate script failure does not repeat the raw provider text", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  f.hooks.scriptFailure = "A script failed.";
  f.hooks.request = async () => "invalid credential\u0000";
  storedReport(await f.dispatch(auxiliary), "A script failed.\n" + reports.refusal);
});

test("fixture cleanup releases and joins a waiting dispatch before deleting its directory", { timeout: 3000 }, async (t) => {
  const f = testPool(t);
  const entered = gate(), blocked = f.hold();
  f.hooks.request = async () => { entered.release(); await blocked.wait; };
  const action = f.dispatch(auxiliary);
  await entered.wait;
  t.after(async () => {
    assert.equal((await action).episode.status, "ok");
    assert.equal(f.manager.occupancy().running.length, 0);
    assert.throws(() => readFileSync(f.store.episodes.get("t1.e1")!.file), { code: "ENOENT" });
  });
});

test("the category reader runs once and blocks invalid input", () => {
  let reads = 0;
  const router = { get priceRange() { reads++; return -1; } };
  const blocked = createLogicalRuntime({ trusted: true, projectConfig: { router } });
  assert.equal(reads, 1);
  assert.deepEqual(blocked.criticalErrors, ["router.priceRange must be a finite number in US dollars, zero or more."]);
  assert.equal(blocked.admit(), undefined);
  const newPool = createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { include: ["gemini-helium"] } } } });
  assert.deepEqual(newPool.policy?.ordinary.map(({ model }) => model), ["gemini-helium"]);
  assert.ok(newPool.admit());
});
