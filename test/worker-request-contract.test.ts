import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { createAgentSession, generateSummary, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, isRetryableAssistantError, normalizeContext, streamSimple, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createWorkerRequestContract,
  WORKER_REQUEST_STOP_ERROR,
  installWorkerRequestContract,
  openWorkerSession,
  WORKER_REQUEST_CONTRACT_ERROR,
  type WorkerSession,
} from "../extension/worker.ts";

const scratch = mkdtempSync(join(tmpdir(), "slate-throttle-worker-"));
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
const oldOffline = process.env.PI_OFFLINE;
process.env.PI_CODING_AGENT_DIR = join(scratch, "agent");
process.env.PI_OFFLINE = "1";
const sessions: WorkerSession[] = [];

after(() => {
  for (const session of sessions) session.dispose();
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  if (oldOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = oldOffline;
  rmSync(scratch, { recursive: true, force: true });
});

async function worker(name: string, trusted = false): Promise<WorkerSession> {
  mkdirSync(join(scratch, name), { recursive: true });
  const ctx = {
    cwd: join(scratch, name),
    hasUI: false,
    isProjectTrusted: () => trusted,
    model: undefined,
    modelRegistry: {
      getRegisteredProviderIds: () => [],
      getRegisteredNativeProvider: () => undefined,
      getRegisteredProviderConfig: () => undefined,
    },
  } as unknown as ExtensionContext;
  const session = await openWorkerSession({ ctx });
  sessions.push(session);
  return session;
}

function model(api: Api = "openai-responses"): Model<Api> {
  return {
    api, provider: "openai", id: "test-model", name: "test-model",
    baseUrl: "https://example.invalid/v1", reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100,
  } as Model<Api>;
}

function response(text = "summary") {
  return {
    role: "assistant", content: [{ type: "text", text }], api: "openai-responses",
    provider: "openai", model: "test-model", stopReason: "stop",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: Date.now(),
  };
}

test("worker request contract accepts off as undefined and uses a stable non-retryable refusal", { timeout: 5000 }, () => {
  const contract = createWorkerRequestContract();
  contract.expect({ provider: "openai", model: "test-model", effort: "off" });
  const result = contract.accept(model(), undefined, undefined, () => "delegated");
  assert.equal(result, "delegated");
  assert.deepEqual(contract.latestAccepted(), { model: { provider: "openai", id: "test-model" }, effort: "off" });
  assert.throws(
    () => contract.accept({ ...model(), id: "drift" }, undefined, undefined, () => "must not run"),
    (error: Error) => error.message === WORKER_REQUEST_CONTRACT_ERROR,
  );
  assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: WORKER_REQUEST_CONTRACT_ERROR } as never), false);
});

test("worker request contracts isolate actions and replace history only on acceptance", { timeout: 5000 }, () => {
  const first = createWorkerRequestContract();
  const second = createWorkerRequestContract();
  first.expect({ provider: "openai", model: "test-model", effort: "off" });
  second.expect({ provider: "openai", model: "other", effort: "high" });
  first.accept(model(), undefined, undefined, () => "initial");
  assert.equal(second.latestAccepted(), undefined);
  // One refused request is terminal for its own owner. The blocked-request rule
  // and the later legitimate recovery acceptance therefore need separate owners.
  // Both rules keep the assertions they had before that tightening.
  const blockedOwner = createWorkerRequestContract();
  blockedOwner.expect({ provider: "openai", model: "test-model", effort: "off" });
  blockedOwner.accept(model(), undefined, undefined, () => "initial");
  blockedOwner.expect({ provider: "openai", model: "recovery", effort: "high" });
  assert.throws(() => blockedOwner.accept(model(), undefined, undefined, () => "blocked"));
  assert.deepEqual(blockedOwner.latestAccepted(), { model: { provider: "openai", id: "test-model" }, effort: "off" });
  first.expect({ provider: "openai", model: "recovery", effort: "high" });
  const controller = new AbortController();
  first.accept({ ...model(), id: "recovery" }, "high", undefined, () => { controller.abort(); return "accepted"; });
  assert.deepEqual(first.latestAccepted(), { model: { provider: "openai", id: "recovery" }, effort: "high" });
  first.expect({ provider: "openai", model: "later", effort: "high" });
  assert.throws(() => first.accept({ ...model(), id: "blocked-later" }, "high", undefined, () => "must not run"));
  assert.deepEqual(first.latestAccepted(), { model: { provider: "openai", id: "recovery" }, effort: "high" });
  second.accept({ ...model(), id: "other" }, "high", undefined, () => "second");
  assert.deepEqual(second.latestAccepted(), { model: { provider: "openai", id: "other" }, effort: "high" });
  first.invalidate();
  assert.throws(() => first.accept({ ...model(), id: "recovery" }, "high", undefined, () => "stale"));
});

test("fresh workers use the SDK stream wrapper rather than streamSimple", { timeout: 5000 }, async () => {
  const session = await worker("identity");
  assert.notStrictEqual(session.agent.streamFunction, streamSimple);
  assert.equal(typeof session.agent.streamFunction, "function");
});

test("workers suppress real cache refreshes without changing host or saved settings", { timeout: 10_000 }, async (t) => {
  const globalFile = join(scratch, "agent", "settings.json");
  mkdirSync(join(scratch, "agent"), { recursive: true });
  const eligible = { ...model(), contextWindow: 1_000_000, promptCache: { short: 300 },
    cost: { input: 10, output: 10, cacheRead: 0.1, cacheWrite: 0 } };
  const context = normalizeContext({ messages: [{ role: "user", content: "warmable request", timestamp: 0 }] });
  for (const trusted of [false, true]) {
    for (const mode of [undefined, "off", "streaming", "idle"] as const) {
      const name = `warming-${trusted}-${mode ?? "default"}`;
      const projectFile = join(scratch, name, ".pi", "settings.json");
      mkdirSync(join(scratch, name, ".pi"), { recursive: true });
      const globalJson = JSON.stringify({ cacheWarming: mode, defaultThinkingLevel: "low" });
      const projectJson = JSON.stringify({ cacheWarming: "idle", defaultThinkingLevel: "high" });
      writeFileSync(globalFile, globalJson);
      writeFileSync(projectFile, projectJson);
      const hostSettings = SettingsManager.create(join(scratch, name), join(scratch, "agent"), { projectTrusted: trusted });
      const session = await worker(name, trusted);
      assert.equal(session.settingsManager.getCacheWarmingMode(), "off", "disabled before any request");
      assert.equal(session.settingsManager.getDefaultThinkingLevel(), trusted ? "high" : "low");
      const { session: control } = await createAgentSession({
        cwd: join(scratch, name), agentDir: join(scratch, "agent"), model: eligible,
        settingsManager: hostSettings, sessionManager: SessionManager.inMemory(), resourceLoader: session.resourceLoader,
      });
      const counts = new Map([[session, 0], [control, 0]]);
      const output = response() as AssistantMessage;
      output.usage.input = 100_000;
      const contract = createWorkerRequestContract();
      contract.expect({ provider: eligible.provider, model: eligible.id, effort: "off" });
      installWorkerRequestContract(session, contract);
      try {
        for (const candidate of [session, control]) {
          candidate.agent.state.model = eligible;
          candidate.sessionManager.appendMessage(output);
          candidate.modelRuntime.streamSimple = (_model, _context, options) => {
            const count = counts.get(candidate)!;
            if (count > 0) assert.equal(options?.maxTokens, 1, "the extra request is a real upstream warm refresh");
            counts.set(candidate, count + 1);
            const stream = createAssistantMessageEventStream();
            stream.push({ type: "done", reason: "stop", message: output });
            stream.end();
            return stream;
          };
        }
        t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
        for (const candidate of [session, control]) {
          await candidate.agent.streamFunction(eligible, context, { sessionId: candidate.sessionId, cacheRetention: "short" });
        }
        assert.equal(session.cacheWarmingStatus?.reason, "cache warming disabled");
        if (mode !== "off") {
          assert.equal(control.cacheWarmingStatus?.state, "scheduled");
          assert.equal(control.cacheWarmingStatus?.decision?.action, "warm");
          assert.ok(control.cacheWarmingStatus!.decision!.expectedSavings > 0.05);
        }
        t.mock.timers.tick(270_000);
        await nextTick(); // Let the real timer's asynchronous refresh and usage persistence finish.
        assert.equal(counts.get(control), mode === "off" ? 1 : 2, "positive control reaches the provider without worker suppression");
        assert.equal(counts.get(session), 1, "no background request bypasses worker admission");
        assert.equal(control.sessionManager.getBranch().filter((entry) => entry.type === "usage").length, mode === "off" ? 0 : 1);
        assert.equal(session.sessionManager.getBranch().filter((entry) => entry.type === "usage").length, 0);
        assert.deepEqual(contract.latestAccepted(), { model: { provider: eligible.provider, id: eligible.id }, effort: "off" });
        // Explicit persistence still targets only the worker's no-write storage.
        session.settingsManager.setDefaultThinkingLevel("max");
        await session.settingsManager.flush();
        session.settingsManager.reload();
        assert.equal(session.settingsManager.getCacheWarmingMode(), "off", "reload retains the isolated override");
        assert.equal(hostSettings.getCacheWarmingMode(), mode ?? "idle");
        assert.equal(readFileSync(globalFile, "utf8"), globalJson);
        assert.equal(readFileSync(projectFile, "utf8"), projectJson);
      } finally {
        control.dispose();
        session.dispose();
        t.mock.timers.reset();
        rmSync(globalFile, { force: true });
      }
    }
  }
});

test("worker stream preserves model, context, options, and delegated errors", { timeout: 5000 }, async () => {
  const session = await worker("wrapper");
  const contract = createWorkerRequestContract();
  const sentinel = new Error("provider stand-in");
  let delegated: unknown[] = [];
  session.agent.streamFunction = (...args) => { delegated = args; throw sentinel; };
  installWorkerRequestContract(session, contract);
  const context = normalizeContext({ systemPrompt: "", messages: [], tools: [] });
  const options = { signal: new AbortController().signal };
  for (const selected of [model(), { ...model(), id: "alternate" }, { ...model(), api: "anthropic-messages", provider: "anthropic" } as const]) {
    contract.expect({ provider: selected.provider, model: selected.id, effort: "off" });
    assert.throws(() => session.agent.streamFunction(selected, context, options), sentinel);
    assert.strictEqual(delegated[0], selected);
    assert.strictEqual(delegated[1], context);
    assert.strictEqual(delegated[2], options);
    assert.equal(contract.latestAccepted(), undefined);
  }
  const rejected = await worker("rejected-handoff");
  const rejectedContract = createWorkerRequestContract();
  rejectedContract.expect({ provider: "openai", model: "test-model", effort: "off" });
  rejected.agent.streamFunction = async () => { throw sentinel; };
  installWorkerRequestContract(rejected, rejectedContract);
  await assert.rejects(async () => rejected.agent.streamFunction(model(), context, options), sentinel);
  assert.deepEqual(rejectedContract.latestAccepted(), { model: { provider: "openai", id: "test-model" }, effort: "off" });
});

for (const api of ["openai-responses", "anthropic-messages"] as const) {
  test(`worker blocks an aborted request without a refusal: ${api}`, { timeout: 5000 }, async () => {
    const session = await worker("wrapper");
    const contract = createWorkerRequestContract();
    const selected = { ...model(), api };
    contract.expect({ provider: selected.provider, model: selected.id, effort: "off" });
    let sent = 0;
    session.agent.streamFunction = () => { sent++; return createAssistantMessageEventStream(); };
    installWorkerRequestContract(session, contract);
    const context = normalizeContext({ systemPrompt: "", messages: [], tools: [] });
    assert.throws(() => session.agent.streamFunction(selected, context, { signal: AbortSignal.abort() }), { message: WORKER_REQUEST_STOP_ERROR });
    assert.equal(sent, 0);
    assert.equal(contract.latestAccepted(), undefined);
    assert.equal(contract.refusal(), undefined);
  });
}

test("the request signal reaches the stream after handoff", { timeout: 5000 }, async () => {
  const session = await worker("wrapper");
  const contract = createWorkerRequestContract();
  const selected = model();
  contract.expect({ provider: selected.provider, model: selected.id, effort: "off" });
  const controller = new AbortController();
  let delegatedSignal: AbortSignal | undefined;
  session.agent.streamFunction = (_model, _context, options) => {
    delegatedSignal = options?.signal;
    controller.abort();
    return createAssistantMessageEventStream();
  };
  installWorkerRequestContract(session, contract);
  session.agent.streamFunction(selected, normalizeContext({ systemPrompt: "", messages: [], tools: [] }), { signal: controller.signal });
  assert.strictEqual(delegatedSignal, controller.signal);
  assert.equal(delegatedSignal?.aborted, true);
  assert.deepEqual(contract.latestAccepted(), { model: { provider: selected.provider, id: selected.id }, effort: "off" });
});

test("real SDK summary generation crosses the worker request contract once", { timeout: 5000 }, async () => {
  const session = await worker("summary");
  let delegated = 0;
  let delegatedModel: unknown;
  let summaryOptions: Record<string, unknown> | undefined;
  session.agent.streamFunction = (async (selected: unknown, _context: unknown, options: Record<string, unknown>) => {
    delegated++;
    delegatedModel = selected;
    summaryOptions = options;
    return { result: async () => response() };
  }) as typeof session.agent.streamFunction;
  const contract = createWorkerRequestContract();
  contract.expect({ provider: "openai", model: "test-model", effort: "off" });
  installWorkerRequestContract(session, contract);
  const controller = new AbortController();
  const summaryModel = model();
  const text = await generateSummary(
    [{ role: "user", content: [{ type: "text", text: "history" }], timestamp: Date.now() }],
    summaryModel, 100, "test-key", undefined, controller.signal, undefined, undefined, undefined,
    session.agent.streamFunction,
  );
  assert.equal(text, "summary");
  assert.strictEqual(summaryOptions?.signal, controller.signal, "the provider handoff keeps Pi's original request signal");
  assert.equal(delegated, 1);
  assert.strictEqual(delegatedModel, summaryModel);
  assert.deepEqual(contract.latestAccepted(), { model: { provider: "openai", id: "test-model" }, effort: "off" });
  assert.equal(summaryOptions?.cacheRetention, "none");
  assert.equal(typeof summaryOptions?.sessionId, "string");
});

test("the request owner records an attempted refused request and keeps caller cancellation separate", { timeout: 5000 }, () => {
  const missing = createWorkerRequestContract();
  assert.equal(missing.requestStarted(), false);
  assert.throws(
    () => missing.accept(model(), undefined, undefined, () => "no expectation exists"),
    (error: Error) => error.message === WORKER_REQUEST_CONTRACT_ERROR,
  );
  assert.equal(missing.refusal(), WORKER_REQUEST_CONTRACT_ERROR, "a request without a current expectation is a refusal");

  assert.equal(missing.requestStarted(), false);

  const drifted = createWorkerRequestContract();
  drifted.expect({ provider: "openai", model: "test-model", effort: "off" });
  assert.equal(drifted.refusal(), undefined);
  assert.equal(drifted.requestStarted(), false);
  drifted.accept(model(), undefined, undefined, () => "accepted before the refusal");
  assert.equal(drifted.requestStarted(), true);
  assert.throws(() => drifted.accept({ ...model(), id: "drift" }, undefined, undefined, () => "must not run"));
  assert.equal(drifted.refusal(), WORKER_REQUEST_CONTRACT_ERROR, "a drifted request is a refusal");
  // The corrected route is the exact pair the owner now expects. The first
  // refusal is terminal for this action, so this request must not hand off.
  drifted.expect({ provider: "openai", model: "drift", effort: "off" });
  let correctedHandoffs = 0;
  assert.throws(
    () => drifted.accept({ ...model(), id: "drift" }, undefined, undefined, () => { correctedHandoffs++; return "must not run"; }),
    (error: Error) => error.message === WORKER_REQUEST_CONTRACT_ERROR,
  );
  assert.equal(correctedHandoffs, 0, "a corrected pair cannot be accepted after a refusal");
  assert.deepEqual(
    drifted.latestAccepted(),
    { model: { provider: "openai", id: "test-model" }, effort: "off" },
    "the identity accepted before the refusal stays",
  );
  assert.equal(drifted.refusal(), WORKER_REQUEST_CONTRACT_ERROR, "a later request cannot clear the recorded refusal");

  const stale = createWorkerRequestContract();
  stale.expect({ provider: "openai", model: "test-model", effort: "off" });
  stale.invalidate();
  assert.throws(() => stale.accept(model(), undefined, undefined, () => "must not run"));
  assert.equal(stale.refusal(), WORKER_REQUEST_CONTRACT_ERROR, "a request that reaches an inactive owner is a refusal");

  const cancelled = createWorkerRequestContract();
  cancelled.expect({ provider: "openai", model: "test-model", effort: "off" });
  const controller = new AbortController();
  controller.abort();
  assert.throws(() => cancelled.accept(model(), undefined, controller.signal, () => "must not run"));
  assert.equal(cancelled.refusal(), undefined, "caller cancellation is not a refused request");
  assert.equal(cancelled.latestAccepted(), undefined);
});

test("a stopped request keeps an earlier refusal", { timeout: 5000 }, async () => {
  const session = await worker("refused-before-stop");
  let refusals = 0;
  const contract = createWorkerRequestContract(undefined, () => { refusals++; });
  installWorkerRequestContract(session, contract);
  const context = normalizeContext({ messages: [] });
  assert.throws(() => session.agent.streamFunction(model(), context), { message: WORKER_REQUEST_CONTRACT_ERROR });
  contract.invalidate();
  assert.throws(() => session.agent.streamFunction(model(), context), { message: WORKER_REQUEST_STOP_ERROR });
  assert.equal(contract.refusal(), WORKER_REQUEST_CONTRACT_ERROR);
  assert.equal(refusals, 1);
});

test("repeated lifecycle invalidation aborts once, throws nothing, and changes no owner state", { timeout: 5000 }, () => {
  const contract = createWorkerRequestContract();
  contract.expect({ provider: "openai", model: "test-model", effort: "off" });
  contract.accept(model(), undefined, undefined, () => "accepted");
  let aborts = 0;
  contract.invalidationSignal.addEventListener("abort", () => { aborts++; });
  contract.invalidate();
  assert.doesNotThrow(() => contract.invalidate());
  contract.invalidate();
  assert.equal(aborts, 1, "one lifecycle invalidation aborts the signal exactly once");
  assert.equal(contract.invalidationSignal.aborted, true);
  assert.deepEqual(contract.latestAccepted(), { model: { provider: "openai", id: "test-model" }, effort: "off" });
  assert.equal(contract.refusal(), undefined, "an invalidation that no request reached is not a refusal");
});

  test("session owner signal crosses the worker stream boundary", { timeout: 5_000 }, async () => {
    const session = await worker("owner-signal");
    const owner = new AbortController(), run = new AbortController();
    const contract = createWorkerRequestContract(owner.signal);
    contract.expect({ provider: "openai", model: "test-model", effort: "off" });
    const signals: AbortSignal[] = [];
    session.agent.streamFunction = (_model, _context, options) => {
      assert.ok(options?.signal);
      signals.push(options.signal);
      const stream = createAssistantMessageEventStream();
      stream.end(response() as AssistantMessage);
      return stream;
    };
    installWorkerRequestContract(session, contract);
    const context = normalizeContext({ messages: [] });
    await session.agent.streamFunction(model(), context, { signal: run.signal });
    await session.agent.streamFunction(model(), context);
    owner.abort();
    assert.equal(signals.length, 2);
    assert.ok(signals.every((signal) => signal.aborted));
    assert.equal(run.signal.aborted, false);
    await assert.rejects(async () => session.agent.streamFunction(model(), context), { message: WORKER_REQUEST_STOP_ERROR });
    assert.equal(signals.length, 2);
    assert.equal(contract.refusal(), undefined);
  });
