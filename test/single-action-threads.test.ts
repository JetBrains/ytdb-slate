import { Check, Errors } from "typebox/value";
const limitLine = "Time limit: 30 minutes. At the limit, this action fails and Slate cancels running scripts. You have up to five more minutes to check the work and report.\n\n";
const notStartedTime = " Time limit: 30 minutes. The action clock did not start.";
const zeroTime = " Used time: 0 minutes 0 seconds. Time limit: 30 minutes.";
const TEST_ROUTE = { timeLimitMinutes: 30, model: "fixture", effort: "off", reason: "test fixture" } as const;

import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createChangeFolder } from "../extension/artifact-names.ts";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import * as episodeModule from "../extension/episodes.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import nodeTest, { type TestContext, type TestOptions } from "node:test";
import { CONFIG_DIR_NAME, SessionManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { NO_SESSION_BASELINE, createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { REVIEW_WRITE_SCOPE_DOC } from "../extension/paths.ts";
import { createThreadLookupTools, registerSlateTools } from "../extension/tools.ts";
import { renderCompactResult, type DisplayDetails } from "../extension/render.ts";
import { renderThreadPanel } from "../extension/thread-panel.ts";
import { ToolExecutionComponent } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/tool-execution.js";
import { stripTerminalSequences, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { setImmediate as immediate } from "node:timers/promises";
import { registerThreadTranscript, type TranscriptDialog } from "../extension/thread-transcript.ts";
import { initTheme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { sanitizeThreadRecord, SLATE_STATE_FORMAT, SlateStore, THREAD_TYPES, type EpisodeRecord, type ThreadRecord } from "../extension/state.ts";
import { actionTemporaryMessage, ACTION_TEMPORARY_MESSAGE_TYPE, MAX_CONTEXT_EPISODES, messagesForCompression, ThreadManager, type DispatchOptions, type DispatchProgress, type DispatchResult } from "../extension/threads.ts";
import { openWorkerSession, type WorkerSession, changeGuidance, isJudgementThreadType, workerSystemPromptBlocks, WORKER_REQUEST_CONTRACT_ERROR, type WorkerRequestContract } from "../extension/worker.ts";
import { bindFakeWorkerRequest } from "./worker-request-contract-fixture.ts";
import { createWorkerScripts } from "../extension/worker-scripts.ts";
import { registerSlateHandoff } from "../extension/handoff.ts";

const gateCleanup = new WeakMap<TestContext, () => void>();

function test(name: string, run: (t: TestContext) => void | Promise<void>): void;
function test(name: string, options: TestOptions, run: (t: TestContext) => void | Promise<void>): void;
function test(name: string, options: TestOptions | ((t: TestContext) => void | Promise<void>),
  body?: (t: TestContext) => void | Promise<void>): void {
  const run = typeof options === "function" ? options : body!;
  void nodeTest(name, typeof options === "function" ? {} : options, async t => {
    try { await run(t); }
    finally { gateCleanup.get(t)?.(); }
  });
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function fixtureRuntime() {
  const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { include: [], add: [{ model: "fixture", capabilityRating: 50, effort: "off", costRating: 50, preferredProvider: "test", providers: { test: "worker" }, guidelines: [], cautions: [] }] } } } });
  return Object.freeze({ ...runtime, validateVariant: async () => ({ ok: true } as const) });
}

function recoveryRuntime(crossLogical = false) {
  return createLogicalRuntime({
    trusted: true,
    projectConfig: { router: { models: {
      replace: [{ model: "luna-6", preferredProvider: "test", providers: crossLogical ? { test: "worker" } : { test: "worker", backup: "worker-2" } }],
      ...(crossLogical ? { add: [{ model: "backup-choice", capabilityRating: 50, effort: "low", costRating: 50,
        preferredProvider: "backup", providers: { backup: "worker-2" }, guidelines: [], cautions: [] }] } : {}),
    } } },
  });
}

function workerModel(provider: string, id: string) {
  return {
    provider, id, name: id, api: "openai-responses", baseUrl: "https://invalid.example", reasoning: true,
    input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10_000,
    maxTokens: 100, thinkingLevelMap: { max: "max" },
  };
}

function recoveryContext(root: string, state: { registry: boolean; auth: boolean }): ExtensionContext {
  const models = new Map([
    ["test/worker", workerModel("test", "worker")],
    ["backup/worker-2", workerModel("backup", "worker-2")],
  ]);
  return {
    sessionManager: { getSessionId: () => "single-action" },
    cwd: root, hasUI: false,
    modelRegistry: {
      find(provider: string, id: string) { return state.registry ? models.get(`${provider}/${id}`) : undefined; },
      async getApiKeyAndHeaders() { return state.auth ? { ok: true, apiKey: "test" } : { ok: false, reason: "missing" }; },
      hasConfiguredAuth() { return state.auth; },
      async getAvailable() { return [...models.values()]; },
    },
  } as unknown as ExtensionContext;
}

function managerHarness(root: string) {
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
  const prompts: string[] = [];
  const internal = manager as unknown as {
    runDispatch(
      thread: ThreadRecord,
      opts: DispatchOptions,
      prompt: string,
      ctx: ExtensionContext,
    ): Promise<DispatchResult>;
  };
  internal.runDispatch = async (thread, opts, prompt) => {
    prompts.push(prompt);
    const id = `${thread.id}.e1`;
    const episode: EpisodeRecord = {
      id,
      threadId: thread.id,
      task: opts.task,
      status: "ok",
      file: join(root, ".pi", "slate", "episodes", `${id}.md`),
      ...(opts.reason === undefined ? {} : { reason: opts.reason }),
      createdAt: 1,
    };
    thread.episodeId = id;
    thread.status = "successful";
    return {
      episodeText: "episode",
      episode,
      thread,
      usage: { turns: 1, input: 0, output: 0, cost: 0, contextTokens: 0 },
      warnings: [],
    };
  };
  return { manager, store, prompts };
}

/**
 * The inverse durable contract of an action that recorded nothing: the restored
 * durable snapshot has no episode and no thread reference, the production episode
 * tool refuses that id, and a later action cannot load it as context.
 */
async function assertNoDurableEpisodeConsumers(
  ctx: ExtensionContext,
  episodeId: string,
  snapshot: unknown,
): Promise<void> {
  const restored = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  restored.adoptSnapshot(snapshot as Parameters<SlateStore["adoptSnapshot"]>[0], ctx);
  assert.equal(restored.episodes.has(episodeId), false, `${episodeId}: restored state has no episode`);
  assert.equal(
    restored.threads.get(episodeId.split(".")[0]!)?.episodeId,
    undefined,
    `${episodeId}: restored thread has no episode reference`,
  );
  let episodeTool: { execute(...args: unknown[]): Promise<unknown> } | undefined;
  registerSlateTools(
    { registerTool(tool: { name: string }) { if (tool.name === "episode") episodeTool = tool as unknown as typeof episodeTool; } } as unknown as ExtensionAPI,
    restored,
    () => new ThreadManager(restored, {}, undefined, fixtureRuntime()),
  );
  assert.ok(episodeTool, `${episodeId}: production episode tool registered`);
  await assert.rejects(
    episodeTool.execute("call", { id: episodeId }, undefined, undefined, ctx),
    /Unknown episode/,
  );
  const later = new ThreadManager(restored, {}, undefined, fixtureRuntime());
  const before = restored.threads.size;
  await assert.rejects(
    later.dispatch(
      { ...TEST_ROUTE, task: "inverse durable consumer", type: "general", contextEpisodeIds: [episodeId] },
      ctx,
      undefined,
    ),
    /Unknown context episode/,
  );
  assert.equal(restored.threads.size, before, `${episodeId}: later context rejection allocates no thread`);
}

test("display progress retains failures outside the evidence tail", { timeout: 5_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-display-progress-"));
  try {
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    const session = {
      messages: [] as unknown[], model: { provider: "test", id: "worker" }, thinkingLevel: "off",
      subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      setThinkingLevel() {}, async abort() {}, dispose() {},
      async prompt() {
        for (const listener of listeners) listener({ type: "tool_execution_end", toolName: "read", result: "failure", isError: true });
        for (let n = 0; n < 20; n++) {
          const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "full worker response " + n }] };
          session.messages.push(message);
          for (const listener of listeners) listener({ type: "message_end", message });
        }
      },
    };
    const internal = manager as any;
    internal.openWorkerFor = async (args: any) => {
      bindFakeWorkerRequest(session, args.requestContract);
      internal.live.set(args.thread.id, session);
      return { session };
    };
    let last: import("../extension/threads.ts").DispatchProgress | undefined;
    let callbackFailed = false;
    const result = await manager.dispatch({ ...TEST_ROUTE, type: "general", task: "display progress" }, recoveryContext(root, { registry: true, auth: true }), undefined, (progress) => {
      last = { ...progress };
      if (!callbackFailed) { callbackFailed = true; throw new Error("callback test failure"); }
    });
    assert.ok(last?.done);
    assert.equal(last.status, "ok");
    assert.equal(last.displayFailure, "Tool failed: read");
    assert.equal(last.displayWarning, true);
    assert.ok(last.lines.length > 6);
    assert.doesNotMatch(last.lines.slice(-6).join("\n"), /failure/);
    assert.equal(last.displayActivity, "Worker response received");
    assert.equal(result.display?.displayFailure, "Tool failed: read");
    assert.match(result.display?.displayWarningSummary ?? "", /completed tool calls failed/);
    assert.ok(result.warnings.some((warning) => warning.includes("completed tool calls failed")));
    assert.ok(result.warnings.some((warning) => warning.includes("progress callback failed")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("dispatch waits for real managed settlement before returning and releasing its action folder", { timeout: 10_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-dispatch-real-settlement-"));
  const previousAgent = process.env.PI_CODING_AGENT_DIR, previousOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_OFFLINE = "1";
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  store.currentChange = createChangeFolder();
  mkdirSync(join(root, "slate-changes", store.currentChange), { recursive: true });
  const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
  const entered = deferred(), release = deferred(), settling = deferred();
  let session: WorkerSession | undefined, held: Promise<void> | undefined;
  let returned = false, shutdown = false, shutdownStarted = false, temporary = "";
  const ctx = {
    sessionManager: { getSessionId: () => "single-action" },
    cwd: root, hasUI: false, isProjectTrusted: () => true, model: workerModel("test", "worker"),
    modelRegistry: {
      find: () => workerModel("test", "worker"), hasConfiguredAuth: () => true,
      getAvailable: async () => [], getRegisteredProviderIds: () => [],
      getRegisteredNativeProvider: () => undefined, getRegisteredProviderConfig: () => undefined,
    },
  } as unknown as ExtensionContext;
  const internals = manager as any;
  internals.openWorkerFor = async (args: any) => {
    session = await openWorkerSession({
      ctx, config: { workerExtensions: [], cacheKeyEnabled: false }, extensionPaths: [],
      onCreated: args.observeSession,
    });
    const worker = session;
    worker.prompt = async (text: string) => {
      if (text === "held managed call") { entered.resolve(); await release.promise; }
      else { held = worker.sendUserMessage("held managed call"); await entered.promise; }
    };
    bindFakeWorkerRequest(worker, args.requestContract);
    const settle = worker.settleManagedOperations.bind(worker);
    worker.settleManagedOperations = () => { settling.resolve(); return settle(); };
    const close = worker.shutdownWorker.bind(worker);
    worker.shutdownWorker = async () => { shutdownStarted = true; await close(); shutdown = true; };
    temporary = [...store.actionTemporaryOwners][0]!.path;
    internals.live.set(args.thread.id, worker);
    return { session: worker };
  };
  let action: Promise<DispatchResult> | undefined;
  try {
    action = manager.dispatch({ ...TEST_ROUTE, type: "general", task: "hold managed settlement" }, ctx, undefined);
    void action.then(() => { returned = true; }, () => { returned = true; });
    await settlesWithin(settling.promise, "real settlement to begin", 5_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(session!.activeManagedOperationCount(), 1);
    assert.equal(returned, false, "dispatch cannot return while admitted work remains live");
    assert.equal(store.episodes.size, 0, "dispatch cannot record an outcome before managed settlement");
    assert.equal(shutdownStarted, false, "dispatch awaits settlement before shutdown");
    assert.equal(shutdown, false);
    assert.equal(existsSync(temporary), true);
    assert.equal(store.actionTemporaryOwners.size, 1);
    assert.throws(() => store.assertNoActionTemporaryOwners(), /cannot close/);
    release.resolve();
    await settlesWithin(held!, "the admitted managed call");
    await settlesWithin(action, "dispatch after real settlement", 3_000);
    assert.equal(session!.activeManagedOperationCount(), 0);
    assert.equal(shutdown, true);
    assert.equal(store.actionTemporaryOwners.size, 0);
    assert.equal(existsSync(temporary), false);
  } finally {
    release.resolve();
    if (action) await settlesWithin(action.catch(() => undefined), "dispatch cleanup", 3_000);
    await settlesWithin(manager.disposeAll(), "manager cleanup", 1_000);
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    if (previousOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previousOffline;
    rmSync(root, { recursive: true, force: true });
  }
});

test("action folders join shutdown and completion across terminal outcomes", { timeout: 10_000 }, async (t) => {
  for (const mode of ["ok", "failed", "throw", "tool-error", "nonempty", "settlement", "shutdown", "storage", "cancel", "startup", "completion", "message-error"]) {
    const root = mkdtempSync(join(tmpdir(), "slate-action-lifetime-"));
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    store.currentChange = createChangeFolder();
    const folder = join(root, "slate-changes", store.currentChange), tmp = join(folder, "tmp");
    mkdirSync(folder, { recursive: true });
    const manager = new ThreadManager(store, { maxConcurrent: 1 }, undefined, fixtureRuntime());
    const entered = deferred(), release = deferred(), removal = deferred(), finishRemoval = deferred();
    const controller = new AbortController();
    let shutdown = false, opens = 0, temporary = "", removals = 0, removalBeforeShutdown = false;
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    const session = {
      messages: [] as unknown[], model: { provider: "test", id: "worker" }, thinkingLevel: "off",
      subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      setThinkingLevel(level: string) { session.thinkingLevel = level; },
      async sendCustomMessage(message: unknown, options: unknown) {
        assert.deepEqual(options, { triggerTurn: false });
        assert.equal((message as { customType?: unknown }).customType, "slate-action-temporary");
        if (mode === "message-error") throw new Error("message append failed");
        session.messages.push({ role: "custom", ...message as object });
      },
      async prompt() {
        if (mode === "throw") throw new Error("prompt failed");
        const message = { role: "assistant", stopReason: mode === "failed" ? "error" : "stop", errorMessage: "billing exhausted", content: [{ type: "text", text: mode === "failed" ? "## Open Issues\nRenew credentials before retrying.\n## Handoff Notes\nRetry later." : "done" }] };
        session.messages.push(message);
        for (const listener of listeners) {
          listener({ type: "message_end", message });
          if (mode === "tool-error") listener({ type: "tool_execution_end", toolName: "cmp", isError: true, result: "exit 1" });
        }
      },
      includedOperationFailure() { if (mode === "settlement") throw new Error("post-settlement failure"); return undefined; },
      closeManagedOperations() {}, async settleManagedOperations() {}, async abort() {},
      async shutdownWorker() { entered.resolve(); await release.promise; if (mode === "shutdown") throw new Error("shutdown failed"); shutdown = true; },
    };
    const internal = manager as any;
    internal.openWorkerFor = async (args: any) => {
      opens++; temporary = [...store.actionTemporaryOwners][0]!.path;
      args.observeSession(session);
      if (mode === "nonempty") writeFileSync(join(temporary, "start-copy"), "retained evidence");
      if (mode === "storage") writeFileSync(join(root, ".pi"), "blocked storage");
      if (mode === "startup") throw new Error("startup failed");
      bindFakeWorkerRequest(session, args.requestContract); internal.live.set(args.thread.id, session); return { session };
    };
    const rmdir = fs.promises.rmdir;
    t.mock.method(fs.promises, "rmdir", async (path: fs.PathLike) => {
      removals++;
      if (opens > 0 && !shutdown) removalBeforeShutdown = true;
      if (mode === "completion" && String(path) === temporary) { removal.resolve(); await finishRemoval.promise; }
      return rmdir(path);
    });
    try {
      if (mode === "cancel") controller.abort();
      let settled = false;
      const dispatch = manager.dispatch({ ...TEST_ROUTE, type: mode === "ok" ? "reviewer" : THREAD_TYPES[opens + ["ok", "failed", "throw", "tool-error", "nonempty"].indexOf(mode)] ?? "general", task: "lifetime" }, recoveryContext(root, { registry: true, auth: true }), controller.signal);
      const action = dispatch.then((result) => { settled = true; return result; }, (error: Error) => { settled = true; return error; });
      if (mode !== "cancel") {
        await entered.promise;
        assert.ok(existsSync(temporary)); assert.equal(store.actionTemporaryOwners.size, 1);
        assert.equal(Object.hasOwn(store.snapshot(), "actionTemporaryOwners"), false);
        assert.throws(() => store.assertNoActionTemporaryOwners(), /cannot close/);
        assert.equal(settled, false);
        release.resolve();
      }
      if (mode === "completion") {
        await removal.promise;
        const queued = manager.dispatch({ ...TEST_ROUTE, type: "general", task: "queued" }, recoveryContext(root, { registry: true, auth: true }), undefined);
        await waitForAdmission(() => store.actionTemporaryOwners.size >= 2, "the queued action temporary folder", () => {
          finishRemoval.resolve();
          release.resolve();
        }, dispatch, queued);
        let disposed = false;
        const teardown = manager.disposeAll().then(() => { disposed = true; });
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(opens, 1); assert.equal(disposed, false); assert.equal(settled, false);
        assert.throws(() => store.assertNoActionTemporaryOwners(), /cannot close/);
        finishRemoval.resolve();
        await queued.catch((error: Error) => error); await teardown;
      }
      const result = await action;
      assert.equal(removalBeforeShutdown, false, mode);
      if (mode === "shutdown") assert.equal(removals, 0, mode);
      else assert.ok(removals > 0, mode);
      assert.equal(store.actionTemporaryOwners.size, 0); store.assertNoActionTemporaryOwners();
      if (mode === "nonempty" || mode === "shutdown") {
        assert.ok(existsSync(temporary));
        assert.ok((result instanceof Error ? result.message : result.warnings.join(" ")).includes(temporary));
        if (mode === "nonempty") {
          assert.equal(readFileSync(join(temporary, "start-copy"), "utf8"), "retained evidence");
          assert.ok(!(result instanceof Error));
          assert.equal(result.episode.task, "lifetime");
          assert.equal(result.episodeText.includes(temporary), false);
          assert.equal(result.display?.displayWarning, true);
          assert.ok(result.display?.displayWarningSummary?.includes("temporary"));
          assert.doesNotMatch(readFileSync(result.episode.file, "utf8"), /Action temporary folder:|\/tmp\/action\./);
        }
      } else assert.deepEqual(readdirSync(tmp), []);
      if (["settlement", "shutdown", "storage", "cancel"].includes(mode)) assert.ok(result instanceof Error, mode);
      else { assert.ok(!(result instanceof Error), mode); assert.equal(result.episode.status, ["failed", "throw", "startup", "message-error"].includes(mode) ? "failed" : "ok");
        if (result.episode.status === "failed") assert.ok(result.display?.displayFailureReason, mode);
        if (mode === "failed") {
          assert.ok(result.episodeText.includes("Renew credentials before retrying."));
          assert.equal(result.display?.displayFailureReason, "Variant refused: fixture | test | worker | off. No usable variant remains in the same category at another provider. Ask the user how to continue. Provider error");
          assert.equal(result.thread.outcomeReason, fixtureProviderRefusal("billing exhausted"));
        }
        if (mode === "ok") { assert.ok(result.warnings.some((w) => w.includes("findings row"))); assert.equal(result.display?.displayWarningSummary, ""); }
      }
      if (mode === "tool-error") { assert.ok(!(result instanceof Error)); assert.match(result.warnings.join(" "), /cmp \(1\)/); }
      assert.equal(internal.actionFinalizers.size, 0);
    } finally { release.resolve(); finishRemoval.resolve(); t.mock.restoreAll(); rmSync(root, { recursive: true, force: true }); }
  }
});

test("only open-change non-review instructions allow a user-requested lasting write", () => {
  const change = "change-20261008T000000Z-00000000000000000000000000000000";
  const header = "Change folder: slate-changes/change-20261008T000000Z-00000000000000000000000000000000";
  const expected = [
    header,
    "Put assigned drafts, designs, records, and other lasting files in the change folder under safe-write rules.",
    "You may write a lasting file outside slate-changes/ if the task quotes a user instruction that requests the write at a path the user named.",
    "Write only what the task assigns.",
    "Write research logs or status.md only in a record repair task.",
    "You may include change-folder text that the quoted instruction requests.",
    "This permission allows no publication or ignore-file entry for slate-changes/.",
    "Put scratch files in the supplied action folder, except for required outside-checkout folders.",
    "A project rule or verification tool requiring an outside-checkout folder takes precedence.",
    "The tool keeps its own private folder under its own deletion and retention rules.",
    "This exception gives no alternate destination for start copies or payloads.",
    "After your record check passes, delete only your start copies and payload files in the action folder.",
    "Delete other scratch before exit.",
    "Never delete a preserved copy or another destination that the task assigns outside the action folder. Each is a record.",
    "If no action folder is supplied, create no scratch file in the checkout and pause any record write.",
  ].join("\n");
  const unchanged = [
    [change, true, expectedReviewChangeGuidance(change).split("\n")],
    [undefined, false, [
      "No change is open. Do not write workflow records.",
      "If no action folder is supplied, create no scratch file in the checkout and pause any record write.",
    ]],
    [undefined, true, expectedReviewChangeGuidance(undefined).split("\n")],
  ] as const;
  for (const [open, review, lines] of unchanged) {
    const actual = changeGuidance(open, review);
    assert.equal(actual, lines.join("\n"));
    assert.doesNotMatch(actual, /write a lasting file outside slate-changes\//);
  }
  assert.equal(changeGuidance(change, false), expected);
});

const expectedReviewWriteGuidance = `Never edit the reviewed checkout. A task cannot grant that permission.
You may write exactly two things of your own: a writing-checker diff and a disposable Git clone with its contents.
For a fault check or any other run that writes files, create, use and delete that clone of the authorized commit outside the reviewed checkout and the private change folder.
Read \`${REVIEW_WRITE_SCOPE_DOC}::review-write-scope\` for the complete rule.`;

function expectedReviewChangeGuidance(change: string | undefined): string {
  if (change === undefined) {
    return `No change is open. Do not write workflow records.
${expectedReviewWriteGuidance}
Put the diff in a private operating-system temporary folder outside the checkout.
Delete the diff and its private folder after use.`;
  }
  return `Change folder: slate-changes/${change}
${expectedReviewWriteGuidance}
Put the diff in the supplied action folder.
Delete the diff before finishing.
If no action folder is supplied, create no scratch file in the checkout and pause the checker diff.`;
}

test("captured guidance is shared while hidden action messages stay private in both prompt branches", { timeout: 5_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-folder-guidance-"));
  try {
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const change = "change-20261008T000000Z-" + "0".repeat(32);
    const episodeFile = join(root, ".pi", "slate", "episodes", "t99.e1.md");
    mkdirSync(join(root, "slate-changes", change), { recursive: true });
    mkdirSync(join(root, ".pi", "slate", "episodes"), { recursive: true }); writeFileSync(episodeFile, "PRIOR");
    store.episodes.set("t99.e1", { id: "t99.e1", threadId: "t99", task: "prior", status: "ok", file: episodeFile, createdAt: 1 });
    for (const type of THREAD_TYPES) {
      const systems: string[] = [], paths: string[] = [];
      for (const open of [true, false]) for (const context of [[], ["t99.e1"]]) {
        store.currentChange = open ? change : undefined;
        const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
        const internal = manager as any;
        const session = { messages: [] as unknown[], model: { provider: "test", id: "worker" }, thinkingLevel: "off",
          subscribe() { return () => {}; }, setThinkingLevel() {}, async abort() {}, dispose() {},
          async sendCustomMessage(message: unknown, options: unknown) { assert.deepEqual(options, { triggerTurn: false }); session.messages.push({ role: "custom", ...message as object }); },
          async prompt(prompt: string) {
            assert.equal(prompt.includes("PRIOR"), context.length > 0);
            assert.doesNotMatch(prompt, /Action temporary folder:|\/tmp\/action\./);
            const messages = session.messages as Array<{ customType?: string; content?: string; display?: boolean }>;
            const hidden = messages.filter((message) => message.customType === ACTION_TEMPORARY_MESSAGE_TYPE);
            assert.equal(hidden.length, open ? 1 : 0);
            const path = /Action temporary folder: ([^\n]+)/.exec(hidden[0]?.content ?? "")?.[1];
            assert.equal(path !== undefined, open);
            if (path) { paths.push(path); assert.equal(hidden[0]?.display, false); }
            const assistant = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] };
            const tool = { role: "toolResult", content: [{ type: "text", text: "real failure " + path }], isError: true };
            const user = { role: "user", content: [{ type: "text", text: prompt }] };
            assert.deepEqual(messagesForCompression([user, assistant, tool], prompt !== "task" ? prompt : undefined), prompt === "task" ? [user, assistant, tool] : [assistant, tool]);
            session.messages.push(user, assistant);
          } };
        internal.openWorkerFor = async (args: any) => {
          if (type === "reviewer" || type === "adversarial") {
            assert.equal(args.reviewGuidance, undefined);
            assert.equal(args.changeGuidance, expectedReviewChangeGuidance(open ? change : undefined));
          }
          assert.equal(args.changeGuidance, changeGuidance(open ? change : undefined, isJudgementThreadType(type)));
          const blocks = workerSystemPromptBlocks(true, isJudgementThreadType(type), args.reviewGuidance, [], args.changeGuidance);
          assert.doesNotMatch(blocks.join("\n\n"), /\/tmp\/action\./);
          if (open) systems.push(blocks.join("\n\n"));
          store.currentChange = undefined;
          args.observeSession(session);
          bindFakeWorkerRequest(session, args.requestContract); internal.live.set(args.thread.id, session); return { session };
        };
        const result = await manager.dispatch({ ...TEST_ROUTE, type, task: "task", contextEpisodeIds: context }, recoveryContext(root, { registry: true, auth: true }), undefined);
        assert.equal(result.episode.status, "ok"); assert.equal(result.episode.task, "task"); assert.doesNotMatch(readFileSync(result.episode.file, "utf8"), /Action temporary folder:|\/tmp\/action\./);
        assert.equal(store.actionTemporaryOwners.size, 0);
      }
      assert.equal(systems[0], systems[1]); assert.equal(new Set(paths).size, 2, `${type}: ${JSON.stringify(paths)}`);
    }
    assert.equal(Buffer.byteLength(actionTemporaryMessage(`slate-changes/${change}/tmp/action.aaaaaa`).content), 162);
    assert.ok(Buffer.byteLength(changeGuidance(change, false)) + 2 <= 1285);
    assert.ok(Buffer.byteLength(changeGuidance(undefined, false)) + 2 <= 180);
    for (const [current, bytes] of [[change, 697], [undefined, 615]] as const) {
      const portable = changeGuidance(current, true).replace(REVIEW_WRITE_SCOPE_DOC, "review-write-scope.md");
      assert.equal(Buffer.byteLength(portable) + 2, bytes);
      assert.ok(bytes <= 700);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("review dispatch without perspectives names both permitted writes", { timeout: 5_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-review-writes-"));
  try {
    const change = createChangeFolder();
    mkdirSync(join(root, "slate-changes", change), { recursive: true });
    const captures: Array<{ label: string; blocks: string[] }> = [];
    for (const type of ["reviewer", "adversarial"] as const) for (const current of [change, undefined]) {
      const label = `${type}, ${current ? "open change" : "no change"}`;
      const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
      store.currentChange = current;
      const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
      const internal = manager as any;
      const session = {
        messages: [] as unknown[], model: { provider: "test", id: "worker" }, thinkingLevel: "off",
        subscribe() { return () => {}; }, setThinkingLevel() {}, async abort() {}, dispose() {},
        async sendCustomMessage() {},
        async prompt() {
          session.messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] });
        },
      };
      internal.openWorkerFor = async (args: any) => {
        assert.equal(args.reviewGuidance, undefined, label);
        captures.push({ label, blocks: workerSystemPromptBlocks(true, true, args.reviewGuidance, [], args.changeGuidance) });
        args.observeSession(session);
        bindFakeWorkerRequest(session, args.requestContract);
        internal.live.set(args.thread.id, session);
        return { session };
      };
      const result = await manager.dispatch(
        { ...TEST_ROUTE, type, task: "task" },
        recoveryContext(root, { registry: true, auth: true }),
        undefined,
      );
      assert.equal(result.episode.status, "ok", label);
    }
    assert.equal(captures.length, 4);
    for (const { label, blocks } of captures) {
      const guidance = blocks.find((block) => block.includes("::review-write-scope"));
      assert.ok(guidance, label);
      const restrictions = guidance.split(/(?<=[.!?])\s+/)
        .filter((sentence) => /\bwrite\b/i.test(sentence) && /\b(?:only|exactly)\b/i.test(sentence));
      assert.ok(restrictions.length > 0, label);
      for (const sentence of restrictions) {
        assert.match(sentence, /writing-checker diff/i, label);
        assert.match(sentence, /disposable Git clone/i, label);
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("production dispatch excludes hidden action messages at the compressor boundary in both prompt branches", { timeout: 20_000 }, async () => {
  if (process.env.SLATE_ACTION_COMPRESSION_CHILD !== "1") {
    // Keep Jiti source locations outside the native coverage process.
    const child = spawnSync(process.execPath, ["--test", "--test-name-pattern=production dispatch excludes", fileURLToPath(import.meta.url)], {
      cwd: process.cwd(), encoding: "utf8", timeout: 15_000,
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined, SLATE_ACTION_COMPRESSION_CHILD: "1" },
    });
    assert.equal(child.error, undefined, child.stderr);
    assert.equal(child.status, 0, child.stdout + child.stderr);
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "slate-action-compression-"));
  const key = Symbol.for(`slate-action-compression:${process.pid}`);
  const calls: Array<{ messages: unknown[]; task: string }> = [];
  let controller: AbortController;
  const bridge = {
    ...episodeModule,
    async compressEpisode(opts: episodeModule.CompressEpisodeOptions) {
      calls.push({ messages: structuredClone(opts.messages), task: opts.task });
      controller.abort();
      const text = "# Episode\n\n## Intent\n" + opts.task;
      const file = join(root, `${opts.episodeId}.md`);
      writeFileSync(file, text);
      return { text, file, compressor: "fixture" };
    },
  };
  (globalThis as any)[key] = bridge;
  try {
    const shim = join(root, "compressor.mjs");
    writeFileSync(shim, `const bridge = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})];\n` +
      ["compressEpisode", "createCompletedFactRecorder", "EpisodePersistenceError", "headerField", "writeFailedEpisode"]
        .map((name) => `export const ${name} = bridge.${name};`).join("\n"));
    const repo = resolve(".");
    const jitiUrl = pathToFileURL(join(repo, "node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti-static.mjs")).href;
    const { createJiti } = await import(jitiUrl);
    const loader = createJiti(import.meta.url, { moduleCache: false, fsCache: false, tryNative: false, alias: { "./episodes.ts": shim } });
    const { ThreadManager: IsolatedManager } = await loader.import(join(repo, "extension/threads.ts")) as { ThreadManager: typeof ThreadManager };
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    store.currentChange = createChangeFolder();
    mkdirSync(join(root, "slate-changes", store.currentChange), { recursive: true });
    const prior = join(root, ".pi/slate/episodes/t99.e1.md");
    mkdirSync(join(root, ".pi/slate/episodes"), { recursive: true });
    writeFileSync(prior, "PRIOR");
    store.episodes.set("t99.e1", { id: "t99.e1", threadId: "t99", task: "prior", status: "ok", file: prior, createdAt: 1 });
    const writing = { role: "custom", customType: "slate-writing-reminder", content: "shared writing prose", display: true };
    const lookalike = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: writing.content }] };
    const completed = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "completed fact" }] };
    const tool = { role: "toolResult", content: [{ type: "text", text: "tool fact" }] };
    const step = { type: "toolCall", id: "step", name: "slate_step", arguments: { label: "step fact", longDescription: "Check that step text stays private." } };
    const stepResult = { role: "toolResult", toolName: "slate_step", toolCallId: step.id, content: [{ type: "text", text: "step result" }] };
    const mixed = { ...lookalike, content: [...lookalike.content, step] };
    for (const contextEpisodeIds of [[], ["t99.e1"]]) for (const rewritten of [false, true]) {
      const manager = new IsolatedManager(store, {}, undefined, fixtureRuntime());
      const internal = manager as any;
      const session = {
        messages: [] as unknown[], model: { provider: "test", id: "worker" }, thinkingLevel: "off",
        listener: (_event: Record<string, unknown>) => {},
        subscribe(listener: (event: Record<string, unknown>) => void) { session.listener = listener; return () => {}; },
        isWorkerStepCall(name: unknown) { return name === step.name; },
        setThinkingLevel() {}, async abort() {}, dispose() {},
        async sendCustomMessage(message: object) { session.messages.push({ role: "custom", ...message }); },
        async prompt(prompt: string) {
          assert.doesNotMatch(prompt, /DISPLAY ONLY/);
          const user = { role: "user", content: prompt };
          // A history rewrite can move retained context into the action slice.
          if (rewritten) session.messages.unshift(user);
          else session.messages.push(user);
          for (const message of [mixed, stepResult]) session.listener({ type: "message_end", message });
          session.messages.push(completed, writing, structuredClone(mixed), structuredClone(stepResult), tool);
        },
      };
      internal.openWorkerFor = async (args: any) => {
        args.observeSession(session);
        bindFakeWorkerRequest(session, args.requestContract);
        internal.live.set(args.thread.id, session);
        return { session };
      };
      controller = new AbortController();
      const result = await manager.dispatch({ ...TEST_ROUTE, type: "general", task: "compress action", description: "DISPLAY ONLY", contextEpisodeIds }, recoveryContext(root, { registry: true, auth: true }), controller.signal);
      assert.equal(result.display?.displayStatus, "successful");
      assert.equal(result.thread.status, "successful");
      assert.equal(result.thread.description, "DISPLAY ONLY");
      assert.ok(calls.length > 0, JSON.stringify(result));
      const captured = calls.at(-1)!;
      assert.equal(captured.task, "compress action");
      assert.deepEqual(captured.messages, [
        ...(!rewritten && contextEpisodeIds.length === 0 ? [{ role: "user", content: "compress action" }] : []),
        completed, lookalike, tool,
      ], `compressor messages with prior episodes=${contextEpisodeIds.length} and rewrite=${rewritten}`);
      assert.equal(session.messages.filter((message) => (message as any).customType === ACTION_TEMPORARY_MESSAGE_TYPE).length, 1);
      assert.equal(result.episode.task, "compress action");
      assert.ok(session.messages.some(message => JSON.stringify(message) === JSON.stringify(stepResult)));
      assert.ok(mixed.content.includes(step));
    }
    assert.equal(calls.length, 4, "every production dispatch reaches the compressor stub");
  } finally { delete (globalThis as any)[key]; rmSync(root, { recursive: true, force: true }); }
});

test("thread-save failure retains and names its folder before enrollment", { timeout: 1000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-action-save-"));
  try {
    const store = new SlateStore({ appendEntry() { throw new Error("thread save failed"); } } as unknown as ExtensionAPI);
    store.currentChange = createChangeFolder();
    mkdirSync(join(root, "slate-changes", store.currentChange), { recursive: true });
    const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
    await assert.rejects(manager.dispatch({ ...TEST_ROUTE, type: "general", task: "save" }, recoveryContext(root, { registry: true, auth: true }), undefined), (error: Error) => {
      const path = join(root, "slate-changes", store.currentChange!, "tmp", readdirSync(join(root, "slate-changes", store.currentChange!, "tmp"))[0]!);
      assert.ok(error.message.includes(path)); assert.match(error.message, /thread save failed/); return true;
    });
    assert.equal(store.actionTemporaryOwners.size, 0); assert.equal(store.threads.size, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("every accepted action creates a distinct single-action thread", async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-single-action-"));
  try {
    const { manager, store } = managerHarness(root);
    const ctx = { sessionManager: { getSessionId: () => "single-action" }, cwd: root, modelRegistry: { find: (provider: string, id: string) => provider === "test" && id === "worker" ? { provider, id } : undefined, hasConfiguredAuth: () => true, getAvailable: async () => [] } } as unknown as ExtensionContext;
    const first = await manager.dispatch({ ...TEST_ROUTE, name: "first", type: "general", task: "one" }, ctx, undefined);
    const second = await manager.dispatch({ ...TEST_ROUTE, name: "second", type: "reviewer", task: "two" }, ctx, undefined);
    assert.equal(first.thread.id, "t1");
    assert.equal(second.thread.id, "t2");
    assert.equal(store.threads.size, 2);
    assert.equal(first.thread.episodeId, "t1.e1");
    assert.equal(second.thread.episodeId, "t2.e1");
    assert.equal(existsSync(join(root, "slate-changes")), false);

  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an action cancelled before its worker call leaves no record", async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-cancelled-action-"));
  try {
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      manager.dispatch({ ...TEST_ROUTE, type: "general", task: "cancel me" }, { sessionManager: { getSessionId: () => "single-action" }, cwd: root, modelRegistry: { find: (provider: string, id: string) => provider === "test" && id === "worker" ? { provider, id } : undefined, hasConfiguredAuth: () => true, getAvailable: async () => [] } } as unknown as ExtensionContext, controller.signal),
      /cancelled before the action started/,
    );
    assert.equal(store.threads.size, 0);
    assert.equal(store.episodes.size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("episode references are bounded, deduplicated, ordered, and loaded before creation", async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-context-"));
  try {
    const episodes = join(root, ".pi", "slate", "episodes");
    mkdirSync(episodes, { recursive: true });
    const { manager, store, prompts } = managerHarness(root);
    for (const [id, text] of [["t8.e1", "FIRST"], ["t9.e1", "SECOND"]] as const) {
      const file = join(episodes, `${id}.md`);
      writeFileSync(file, text);
      store.episodes.set(id, { id, threadId: id.split(".")[0]!, task: text, status: "ok", file, createdAt: 1 });
    }
    const ctx = { sessionManager: { getSessionId: () => "single-action" }, cwd: root, modelRegistry: { find: (provider: string, id: string) => provider === "test" && id === "worker" ? { provider, id } : undefined, hasConfiguredAuth: () => true, getAvailable: async () => [] } } as unknown as ExtensionContext;
    await manager.dispatch({ ...TEST_ROUTE, type: "researcher", task: "follow up", contextEpisodeIds: ["t9.e1", "t8.e1", "t9.e1"] }, ctx, undefined);
    assert.ok(prompts[0]!.indexOf("SECOND") < prompts[0]!.indexOf("FIRST"));
    assert.equal(prompts[0]!.match(/SECOND/g)?.length, 1);

    const before = store.threads.size;
    await assert.rejects(
      manager.dispatch({ ...TEST_ROUTE, type: "general", task: "bad", contextEpisodeIds: Array(MAX_CONTEXT_EPISODES + 1).fill("t8.e1") }, ctx, undefined),
      /at most 32/,
    );
    await assert.rejects(
      manager.dispatch({ ...TEST_ROUTE, type: "general", task: "bad", contextEpisodeIds: "t8.e1" }, ctx, undefined),
      /context must be a list/,
    );
    await assert.rejects(
      manager.dispatch({ ...TEST_ROUTE, type: "general", task: "bad", contextEpisodeIds: [7] }, ctx, undefined),
      /context must be a list/,
    );
    await assert.rejects(
      manager.dispatch({ ...TEST_ROUTE, type: "general", task: "bad", contextEpisodeIds: ["missing.e1"] }, ctx, undefined),
      /Unknown context episode/,
    );
    assert.equal(store.threads.size, before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unusable requested model is rejected before thread creation", async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-model-validation-"));
  try {
    const { manager, store } = managerHarness(root);
    const ctx = {
      cwd: root,
      modelRegistry: {
        find() { return undefined; },
        hasConfiguredAuth() { return false; },
      },
    } as unknown as ExtensionContext;
    await assert.rejects(
      manager.dispatch({ ...TEST_ROUTE, type: "general", task: "must not persist", model: "missing/model" }, ctx, undefined),
      /Choose a model in the active pool: fixture/,
    );
    assert.equal(store.threads.size, 0);
    assert.equal(store.episodes.size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("task validation runs before thread creation", async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-action-validation-"));
  try {
    const { manager, store } = managerHarness(root);
    const ctx = { cwd: root, modelRegistry: { find: (provider: string, id: string) => provider === "test" && id === "worker" ? { provider, id } : undefined, hasConfiguredAuth: () => true, getAvailable: async () => [] } } as unknown as ExtensionContext;
    await assert.rejects(manager.dispatch({ ...TEST_ROUTE, type: "general", task: "" }, ctx, undefined), /non-empty/);
    await assert.rejects(manager.dispatch({ ...TEST_ROUTE, type: "general", task: 7 as unknown as string }, ctx, undefined), /non-empty/);
    assert.equal(store.threads.size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The paused orchestrator saves the project state through a worker, so a
// dispatch must COMPLETE while orchestratorMode and paused are both true.
// Restoring the removed pause guard in ThreadManager.dispatch makes this test
// fail at the first dispatch call, which is the counterfactual for the guard.
test("a paused orchestrator dispatch runs a worker and returns its episode", async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-paused-dispatch-"));
  try {
    const { manager, store, prompts } = managerHarness(root);
    const ctx = { sessionManager: { getSessionId: () => "single-action" }, cwd: root, modelRegistry: { find: (provider: string, id: string) => provider === "test" && id === "worker" ? { provider, id } : undefined, hasConfiguredAuth: () => true, getAvailable: async () => [] } } as unknown as ExtensionContext;
    store.orchestratorMode = true;
    store.paused = true;

    const saved = await manager.dispatch(
      { ...TEST_ROUTE, name: "state save", type: "general", task: "save the project state in the research log" },
      ctx,
      undefined,
    );

    assert.equal(prompts.length, 1);
    assert.match(prompts[0] ?? "", /save the project state in the research log/);
    assert.equal(saved.episodeText, "episode");
    assert.equal(saved.episode.id, "t1.e1");
    assert.equal(saved.episode.threadId, "t1");
    assert.equal(saved.episode.status, "ok");
    assert.equal(saved.episode.task, "save the project state in the research log");
    assert.equal(saved.thread.id, "t1");
    assert.equal(saved.thread.name, "state save");
    assert.equal(saved.thread.status, "successful");
    assert.equal(saved.thread.episodeId, "t1.e1");
    assert.equal(store.threads.size, 1);
    assert.equal(store.threads.get("t1")?.episodeId, "t1.e1");

    // The dispatch neither clears the pause nor leaves orchestrator mode.
    assert.equal(store.paused, true);
    assert.equal(store.orchestratorMode, true);

    // A second paused dispatch still works, and argument failures are still
    // reported while both flags are true.
    const second = await manager.dispatch({ ...TEST_ROUTE, type: "general", task: "verify the saved state" }, ctx, undefined);
    assert.equal(second.thread.id, "t2");
    assert.equal(second.episode.id, "t2.e1");
    await assert.rejects(manager.dispatch({ ...TEST_ROUTE, type: "general", task: "   " }, ctx, undefined), /non-empty/);
    await assert.rejects(
      manager.dispatch({ ...TEST_ROUTE, type: "nonsense", task: "bad type" } as unknown as DispatchOptions, ctx, undefined),
      /type/,
    );
    assert.equal(store.threads.size, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("explicit dispatch fields reject before thread allocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-required-route-"));
  try {
    const { manager, store } = managerHarness(root);
    const ctx = { sessionManager: { getSessionId: () => "single-action" }, cwd: root, modelRegistry: { find: () => ({ provider: "test", id: "worker" }), hasConfiguredAuth: () => true } } as unknown as ExtensionContext;
    for (const opts of [
      { task: "x", type: "general", reason: "why" },
      { timeLimitMinutes: 30, task: "x", type: "general", model: 7, reason: "why" },
      { timeLimitMinutes: 30, task: "x", type: "general", model: "   ", reason: "why" },
      { task: "x", type: "general", model: "fixture" },
      { timeLimitMinutes: 30, task: "x", type: "general", model: "fixture", effort: "off", reason: "" },
      { timeLimitMinutes: 30, task: "x", type: "general", model: "fixture", effort: "off", reason: "   " },
      { timeLimitMinutes: 30, task: "x", type: "general", model: "fixture", effort: "off", reason: "\u0000\u001f" },
      { timeLimitMinutes: 30, task: "x", type: "general", model: "fixture", effort: "off", reason: "\u200b\u2060" },
      { timeLimitMinutes: 30, task: "x", type: "general", model: "fixture", effort: "off", reason: "x".repeat(201) },
    ]) await assert.rejects(manager.dispatch({ timeLimitMinutes: 30, ...opts } as DispatchOptions, ctx, undefined), /Supply either category|Choose a model in the active pool|reason must/);
    assert.equal(store.threads.size, 0);

    const boundary = await manager.dispatch({ ...TEST_ROUTE, type: "general", task: "boundary", reason: "x".repeat(200) }, ctx, undefined);
    assert.equal(boundary.episode.reason, "x".repeat(200));
    const cleaned = await manager.dispatch({ ...TEST_ROUTE, type: "general", task: "cleaned", reason: " visible\u2028text\u2029\u200b " }, ctx, undefined);
    assert.equal(cleaned.episode.reason, "visible text");

  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Structural net for the same rule: a re-added pause rejection in threads.ts
// fails here even if a future fixture stops setting both flags.
test("ThreadManager carries no pause rejection", () => {
  const source = readFileSync(new URL("../extension/threads.ts", import.meta.url), "utf8");
  assert.equal(/this\.store\.paused/.test(source), false);
  assert.equal(source.includes("Slate is paused for handoff"), false);
});
test("removed fields are absent from the schema and rejected before creation", { timeout: 3_000 }, async () => {
  let threadTool: any;
  const pi = { registerTool(tool: any) { if (tool.name === "thread") threadTool = tool; } } as ExtensionAPI;
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
  registerSlateTools(pi, store, () => manager);
  assert.ok(threadTool);
  assert.equal(Object.hasOwn(threadTool.parameters.properties, "thread"), false);
  assert.equal(Object.hasOwn(threadTool.parameters.properties, "freshContext"), false);
  assert.equal(Object.hasOwn(threadTool.parameters.properties, "effort"), true);
  const ctx = { cwd: process.cwd() } as ExtensionContext;
  for (const [extra, text] of [
    [{ thread: "t1" }, 'The "thread" field was removed. Create a new thread and pass earlier episode ids through "context".'],
    [{ freshContext: [] }, 'The "freshContext" field was removed. Pass earlier episode ids through "context".'],
    [{ category: "auxiliary", model: undefined }, 'Remove effort and provider from the category call.'],
  ] as const) {
    const result = await threadTool.execute("x", { ...TEST_ROUTE, type: "general", task: "x", description: "Run work.", longDescription: "Run the fixture to verify the result.", ...extra }, undefined, undefined, ctx);
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: "text", text: text + notStartedTime }]);
  }
  await assert.rejects(manager.dispatch({ ...TEST_ROUTE, threadId: "t1", type: "general", task: "x" }, ctx, undefined), /field was removed/);
  await assert.rejects(manager.dispatch({ ...TEST_ROUTE, freshContext: [], type: "general", task: "x" }, ctx, undefined), /field was removed/);
  assert.equal(store.threads.size, 0);
});

test("logical worker recovery retains tool results and records logical and physical facts", { timeout: 2_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-logical-worker-"));
  try {
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    store.currentChange = createChangeFolder();
    const captured = store.currentChange;
    mkdirSync(join(root, "slate-changes", captured), { recursive: true });
    const runtime = createLogicalRuntime({
      trusted: true,
      projectConfig: { router: { models: { replace: [{ model: "luna-6", providers: { test: "worker", backup: "worker-2" }, preferredProvider: "test" }] } } },
    });
    const manager = new ThreadManager(store, {}, undefined, runtime);
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    const prompts: string[] = [];
    const toolResult = { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "retained" }] };
    const session = {
      messages: [] as unknown[],
      model: { provider: "test", id: "worker", contextWindow: 10_000 },
      thinkingLevel: "max",
      workerReminderHandledToolResult: () => false,
      subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      async prompt(text: string) {
        prompts.push(text);
        if (prompts.length === 1) {
          const failed = { role: "assistant", stopReason: "error", errorMessage: "temporary timeout", content: [], usage: {} };
          session.messages.push(toolResult, failed);
          for (const attempt of [1, 2]) {
            for (const listener of listeners) listener({ type: "agent_end", willRetry: true });
            for (const listener of listeners) listener({ type: "auto_retry_start", attempt, maxAttempts: 2, delayMs: 0, errorMessage: "temporary timeout" });
          }
          for (const listener of listeners) listener({ type: "agent_end", willRetry: false });
          for (const listener of listeners) listener({ type: "auto_retry_end", success: false, attempt: 2 });
          for (const listener of listeners) listener({ type: "message_end", message: failed });
        } else {
          assert.equal(manager.liveFailoverModel("t1"), "backup/worker-2");
          const success = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "recovered" }], usage: {} };
          session.messages.push(success);
          for (const listener of listeners) listener({ type: "agent_end", willRetry: false });
          for (const listener of listeners) listener({ type: "message_end", message: success });
        }
      },
      async setModel(model: { provider: string; id: string; contextWindow?: number }) { session.model = { ...model, contextWindow: model.contextWindow ?? 10_000 }; },
      setThinkingLevel(level: string) { session.thinkingLevel = level; },
      async abort() {}, dispose() {}, getContextUsage() { return undefined; },
    };
    const internals = manager as unknown as {
      live: Map<string, typeof session>;
      openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session; baseline: typeof NO_SESSION_BASELINE }>;
    };
    internals.openWorkerFor = async (args: any) => {
      assert.equal(args.changeGuidance, changeGuidance(captured, false));
      Object.assign(session, { async sendCustomMessage(message: unknown, options: unknown) { assert.deepEqual(options, { triggerTurn: false }); session.messages.push({ role: "custom", ...message as object }); } });
      args.observeSession(session);
      store.currentChange = undefined;
      bindFakeWorkerRequest(session, args.requestContract); internals.live.set(args.thread.id, session); return { session, baseline: NO_SESSION_BASELINE };
    };
    const model = (provider: string, id: string) => ({
      provider, id, name: id, api: "openai-responses", baseUrl: "https://invalid.example", reasoning: true,
      input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10_000,
      maxTokens: 100, thinkingLevelMap: { max: "max" },
    });
    const ctx = {
      sessionManager: { getSessionId: () => "single-action" },
      cwd: root, hasUI: false,
      modelRegistry: {
        find(provider: string, id: string) { return provider === "test" && id === "worker" || provider === "backup" && id === "worker-2" ? model(provider, id) : undefined; },
        async getApiKeyAndHeaders() { return { ok: true, apiKey: "test" }; },
        hasConfiguredAuth() { return true; }, async getAvailable() { return []; },
      },
    } as unknown as ExtensionContext;
    const result = await manager.dispatch({ timeLimitMinutes: 30, category: "auxiliary", reason: "contract work", type: "general", task: "perform once" }, ctx, undefined);
    assert.equal(prompts[0], limitLine + "perform once");
    assert.equal(session.messages.filter((message) => (message as { customType?: string }).customType === ACTION_TEMPORARY_MESSAGE_TYPE).length, 1);
    assert.doesNotMatch(prompts[1] ?? "", /Action temporary folder:/);
    assert.equal(result.episode.task, "perform once");
    assert.equal(prompts.length, 2);
    assert.match(prompts[1] ?? "", /conversation context is intact/i);
    assert.equal(session.messages.filter((message) => message === toolResult).length, 1);
    assert.equal(result.episode.logicalModel, "luna-6");
    assert.equal(result.episode.requestedModel, "test/worker");
    assert.equal(result.episode.requestedEffort, "max");
    assert.equal(result.episode.model, "backup/worker-2");
    assert.equal(result.episode.effort, "max");
    const remembered = runtime.admit();
    assert.ok(remembered);
    assert.equal(runtime.selectCategory(ctx, "auxiliary")?.provider, "backup");
    assert.equal(remembered.snapshot.providers["luna-6"], undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("queued initial routes revalidate registry and credentials before opening a worker", { timeout: 3_000 }, async () => {
  for (const drift of ["registry", "auth"] as const) {
    const root = mkdtempSync(join(tmpdir(), `slate-queued-${drift}-`));
    const firstGate = deferred();
    try {
      const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
      const runtime = recoveryRuntime();
      const manager = new ThreadManager(store, { maxConcurrent: 1 }, undefined, runtime);
      const state = { registry: true, auth: true };
      let opens = 0;
      let prompts = 0;
      let firstPrompted!: () => void;
      const firstPrompt = new Promise<void>((resolve) => { firstPrompted = resolve; });
      const session = {
        messages: [] as unknown[], model: { provider: "test", id: "worker", contextWindow: 10_000 }, thinkingLevel: "max",
        workerReminderHandledToolResult: () => false,
        subscribe(listener: (event: Record<string, unknown>) => void) { session.listener = listener; return () => { session.listener = undefined; }; },
        listener: undefined as ((event: Record<string, unknown>) => void) | undefined,
        async prompt() {
          prompts++;
          firstPrompted();
          await firstGate.promise;
          const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }], usage: {} };
          session.messages.push(message);
          session.listener?.({ type: "message_end", message });
        },
        async setModel() {}, setThinkingLevel(level: string) { session.thinkingLevel = level; }, async abort() {}, dispose() {}, getContextUsage() { return undefined; },
      };
      const internals = manager as unknown as { live: Map<string, typeof session>; openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session }> };
      internals.openWorkerFor = async (args: any) => { opens++; bindFakeWorkerRequest(session, args.requestContract); internals.live.set(args.thread.id, session); return { session }; };
      const ctx = recoveryContext(root, state);
      const first = manager.dispatch({ timeLimitMinutes: 30, category: "auxiliary", reason: "hold slot", type: "general", task: "first" }, ctx, undefined);
      await firstPrompt;
      const second = manager.dispatch({ timeLimitMinutes: 30, category: "auxiliary", reason: "wait in queue", type: "general", task: "second" }, ctx, undefined);
      await waitForAdmission(() => store.threads.size >= 2, "the queued thread record", firstGate.resolve, first, second);
      assert.equal(opens, 1, `${drift} drift occurs after queue admission`);
      state[drift] = false;
      firstGate.resolve();
      await first;
      await assert.rejects(second, /startup stopped before billed work/);
      assert.equal(opens, 1, drift);
      assert.equal(prompts, 1, drift);
      assert.equal(store.threads.size, 1, drift);
      assert.equal(store.episodes.size, 1, drift);
    } finally { firstGate.resolve(); rmSync(root, { recursive: true, force: true }); }
  }
});

test("manager teardown enrolls a semaphore-queued dispatch and waits for its terminal rollback", { timeout: 3_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-queued-teardown-enrollment-"));
  try {
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const manager = new ThreadManager(store, { maxConcurrent: 1 }, undefined, fixtureRuntime());
    const firstEntered = deferred();
    const releaseFirst = deferred();
    let innerCalls = 0;
    const internals = manager as unknown as {
      actionFinalizers: Map<string, Promise<void>>;
      runDispatchInner(thread: ThreadRecord): Promise<DispatchResult>;
    };
    internals.runDispatchInner = async (thread: ThreadRecord) => {
      innerCalls++;
      assert.equal(thread.id, "t1", "the queued action must never enter terminal work after teardown");
      firstEntered.resolve();
      await releaseFirst.promise;
      const episode: EpisodeRecord = {
        id: "t1.e1", threadId: thread.id, task: "first", status: "ok", file: join(root, "unused.md"), createdAt: 1,
      };
      return {
        episodeText: "first complete",
        episode,
        thread,
        usage: { turns: 1, input: 0, output: 0, cost: 0, contextTokens: 0 },
        warnings: [],
      };
    };
    const ctx = { sessionManager: { getSessionId: () => "single-action" }, cwd: root, hasUI: false, modelRegistry: {
      find(provider: string, id: string) { return provider === "test" && id === "worker" ? { provider, id } : undefined; },
      async getApiKeyAndHeaders() { return { ok: true, apiKey: "test" }; }, hasConfiguredAuth() { return true; }, async getAvailable() { return []; },
    } } as unknown as ExtensionContext;
    const first = manager.dispatch({ ...TEST_ROUTE, type: "general", task: "first" }, ctx, undefined);
    let teardownSettled = false;
    let second: Promise<DispatchResult>;
    let teardown: Promise<void>;
    try {
      await firstEntered.promise;
      second = manager.dispatch({ ...TEST_ROUTE, type: "general", task: "second" }, ctx, undefined);
      await waitForAdmission(() => internals.actionFinalizers.size >= 2, "the queued action finalizer", releaseFirst.resolve, first, second);
      assert.equal(store.threads.size, 2);
      assert.equal(innerCalls, 1);
      teardown = manager.disposeAll().then(() => { teardownSettled = true; });
      await Promise.resolve();
      assert.equal(teardownSettled, false, "teardown must join the active and queued action owners");
    } finally { releaseFirst.resolve(); }
    await settlesWithin(first, "the active dispatch to release its semaphore", 1_000);
    await assert.rejects(
      settlesWithin(second, "the queued dispatch to roll back after teardown", 1_000),
      /cancelled before the action started/,
    );
    await settlesWithin(teardown, "manager teardown to join the queued rollback", 1_000);
    assert.equal(teardownSettled, true);
    assert.equal(innerCalls, 1, "the queued dispatch performs no terminal work after teardown");
    assert.equal(store.threads.has("t2"), false);
    assert.equal(internals.actionFinalizers.size, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("initial route application rejects physical and effort mismatches without work records", { timeout: 2_000 }, async () => {
  for (const mismatch of ["physical", "effort"] as const) {
    const root = mkdtempSync(join(tmpdir(), `slate-initial-${mismatch}-`));
    try {
      const snapshots: unknown[] = [];
      const store = new SlateStore({ appendEntry(_type: string, data: Record<string, unknown>) { snapshots.push(structuredClone(data)); } } as unknown as ExtensionAPI);
      const manager = new ThreadManager(store, {}, undefined, recoveryRuntime());
      let prompts = 0;
      const session = {
        messages: [] as unknown[],
        model: mismatch === "physical" ? { provider: "other", id: "wrong", contextWindow: 10_000 } : { provider: "test", id: "worker", contextWindow: 10_000 },
        thinkingLevel: mismatch === "effort" ? "medium" : "max",
        workerReminderHandledToolResult: () => false,
        subscribe() { return () => {}; }, async prompt() { prompts++; }, async setModel() {},
        setThinkingLevel(level: string) { if (mismatch !== "effort") session.thinkingLevel = level; },
        async abort() {}, dispose() {}, getContextUsage() { return undefined; },
      };
      const internals = manager as unknown as { live: Map<string, typeof session>; openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session }> };
      internals.openWorkerFor = async (args: any) => { bindFakeWorkerRequest(session, args.requestContract); internals.live.set(args.thread.id, session); return { session }; };
      await assert.rejects(
        manager.dispatch({ timeLimitMinutes: 30, category: "auxiliary", reason: "validate application", type: "general", task: "must not run" }, recoveryContext(root, { registry: true, auth: true }), undefined),
        /startup stopped before billed work/,
      );
      assert.equal(prompts, 0, mismatch);
      assert.equal(store.threads.size, 0, mismatch);
      assert.equal(store.episodes.size, 0, mismatch);
      // T1: a rejected route records nothing that any durable consumer can read.
      await assertNoDurableEpisodeConsumers(recoveryContext(root, { registry: true, auth: true }), "t1.e1", snapshots.at(-1));
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("async initial effort drift after credential validation cannot reach prompt", { timeout: 2_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-initial-async-drift-"));
  try {
    const runtime = recoveryRuntime();
    const snapshots: unknown[] = [];
    const store = new SlateStore({ appendEntry(_type: string, data: Record<string, unknown>) { snapshots.push(structuredClone(data)); } } as unknown as ExtensionAPI);
    const manager = new ThreadManager(store, {}, undefined, runtime);
    let prompts = 0;
    let authCalls = 0;
    const session = {
      messages: [] as unknown[], model: { provider: "test", id: "worker", contextWindow: 10_000 }, thinkingLevel: "max",
      workerReminderHandledToolResult: () => false,
      subscribe() { return () => {}; }, async prompt() { prompts++; }, async setModel() {},
      setThinkingLevel(level: string) { session.thinkingLevel = level; },
      async abort() {}, dispose() {}, getContextUsage() { return undefined; },
    };
    const internals = manager as unknown as { live: Map<string, typeof session>; openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session }> };
    internals.openWorkerFor = async (args: any) => { bindFakeWorkerRequest(session, args.requestContract); internals.live.set(args.thread.id, session); return { session }; };
    const ctx = recoveryContext(root, { registry: true, auth: true });
    ctx.modelRegistry.getApiKeyAndHeaders = async () => {
      authCalls++;
      if (authCalls === 3) await new Promise<void>((resolve) => queueMicrotask(() => {
        session.thinkingLevel = "low";
        resolve();
      }));
      return { ok: true, apiKey: "test" };
    };
    await assert.rejects(
      manager.dispatch({ timeLimitMinutes: 30, category: "auxiliary", reason: "detect async effort drift", type: "general", task: "must not run" }, ctx, undefined),
      /startup stopped before billed work.*effort low/i,
    );
    assert.equal(authCalls, 3);
    assert.equal(prompts, 0);
    assert.equal(store.threads.size, 0);
    assert.equal(store.episodes.size, 0);
    // T1: the same inverse durable contract holds for a late effort drift.
    await assertNoDurableEpisodeConsumers(recoveryContext(root, { registry: true, auth: true }), "t1.e1", snapshots.at(-1));
    const next = runtime.admit();
    assert.ok(next);
    assert.equal(next.snapshot.providers["luna-6"], undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery route mismatches do not prompt or publish and keep initial execution facts", { timeout: 2_000 }, async () => {
  for (const mismatch of ["physical", "effort"] as const) {
    const root = mkdtempSync(join(tmpdir(), `slate-recovery-${mismatch}-`));
    try {
      const runtime = recoveryRuntime();
      const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
      const manager = new ThreadManager(store, {}, undefined, runtime);
      const listeners = new Set<(event: Record<string, unknown>) => void>();
      let prompts = 0;
      let switched = false;
      const session = {
        messages: [] as unknown[], model: { provider: "test", id: "worker", contextWindow: 10_000 }, thinkingLevel: "max",
        workerReminderHandledToolResult: () => false,
        subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
        async prompt() {
          prompts++;
          const failed = { role: "assistant", stopReason: "error", errorMessage: "temporary timeout", content: [{ type: "text", text: "completed partial output" }], usage: {} };
          session.messages.push(failed);
          for (const listener of listeners) listener({ type: "agent_end", willRetry: true });
          for (const listener of listeners) listener({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, errorMessage: "temporary timeout" });
          for (const listener of listeners) listener({ type: "agent_end", willRetry: false });
          for (const listener of listeners) listener({ type: "auto_retry_end", success: false, attempt: 1 });
          for (const listener of listeners) listener({ type: "message_end", message: failed });
        },
        async setModel(next: { provider: string; id: string; contextWindow?: number }) {
          switched = true;
          session.model = mismatch === "physical" ? { provider: "other", id: "wrong", contextWindow: 10_000 } : { ...next, contextWindow: next.contextWindow ?? 10_000 };
        },
        setThinkingLevel(level: string) { session.thinkingLevel = switched && mismatch === "effort" ? "medium" : level; },
        async abort() {}, dispose() {}, getContextUsage() { return undefined; },
      };
      const internals = manager as unknown as { live: Map<string, typeof session>; openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session }> };
      internals.openWorkerFor = async (args: any) => { bindFakeWorkerRequest(session, args.requestContract); internals.live.set(args.thread.id, session); return { session }; };
      const result = await manager.dispatch({ timeLimitMinutes: 30, category: "auxiliary", reason: "reject bad recovery", type: "general", task: "run once" }, recoveryContext(root, { registry: true, auth: true }), undefined);
      assert.equal(prompts, 1, mismatch);
      assert.equal(result.episode.status, "failed", mismatch);
      assert.equal(result.episode.model, "test/worker", mismatch);
      assert.equal(result.episode.effort, "max", mismatch);
      assert.match(result.episodeText, /completed partial output/, mismatch);
      const next = runtime.admit();
      assert.ok(next);
      assert.equal(next.snapshot.providers["luna-6"], undefined, mismatch);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("async recovery model drift after credential validation cannot reach prompt or history", { timeout: 2_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-recovery-async-drift-"));
  try {
    const runtime = recoveryRuntime();
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const manager = new ThreadManager(store, {}, undefined, runtime);
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    let prompts = 0;
    let authCalls = 0;
    const session = {
      messages: [] as unknown[], model: { provider: "test", id: "worker", contextWindow: 10_000 }, thinkingLevel: "max",
      workerReminderHandledToolResult: () => false,
      subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      async prompt() {
        prompts++;
        assert.equal(session.model.provider, "test", "only the initial physical route may prompt");
        const failed = { role: "assistant", stopReason: "error", errorMessage: "temporary timeout", content: [{ type: "text", text: "retained initial output" }], usage: {} };
        session.messages.push(failed);
        for (const listener of listeners) listener({ type: "agent_end", willRetry: true });
        for (const listener of listeners) listener({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, errorMessage: "temporary timeout" });
        for (const listener of listeners) listener({ type: "agent_end", willRetry: false });
        for (const listener of listeners) listener({ type: "auto_retry_end", success: false, attempt: 1 });
        for (const listener of listeners) listener({ type: "message_end", message: failed });
      },
      async setModel(next: { provider: string; id: string; contextWindow?: number }) { session.model = { ...next, contextWindow: next.contextWindow ?? 10_000 }; },
      setThinkingLevel(level: string) { session.thinkingLevel = level; },
      async abort() {}, dispose() {}, getContextUsage() { return undefined; },
    };
    const internals = manager as unknown as { live: Map<string, typeof session>; openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session }> };
    internals.openWorkerFor = async (args: any) => { bindFakeWorkerRequest(session, args.requestContract); internals.live.set(args.thread.id, session); return { session }; };
    const ctx = recoveryContext(root, { registry: true, auth: true });
    ctx.modelRegistry.getApiKeyAndHeaders = async () => {
      authCalls++;
      if (authCalls === 5) await new Promise<void>((resolve) => queueMicrotask(() => {
        session.model = { provider: "outside", id: "changed", contextWindow: 10_000 };
        resolve();
      }));
      return { ok: true, apiKey: "test" };
    };
    const result = await manager.dispatch({ timeLimitMinutes: 30, category: "auxiliary", reason: "detect async recovery drift", type: "general", task: "run once" }, ctx, undefined);
    assert.equal(authCalls, 5);
    assert.equal(prompts, 1);
    assert.equal(result.episode.status, "failed");
    assert.equal(result.episode.model, "test/worker");
    assert.equal(result.episode.effort, "max");
    assert.match(result.episodeText, /retained initial output/);
    const next = runtime.admit();
    assert.ok(next);
    assert.equal(next.snapshot.providers["luna-6"], undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("post-open validation failure waits at a deterministic barrier and starts no request", { timeout: 2_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-post-open-validation-"));
  try {
    const original = recoveryRuntime();
    const entered = deferred();
    const release = deferred();
    let validations = 0;
    const runtime = Object.freeze({
      ...original,
      async validateVariant(ctx: Pick<ExtensionContext, "modelRegistry">, candidate: any) {
        validations++;
        if (validations === 3) {
          entered.resolve();
          await release.promise;
        }
        return original.validateVariant(ctx, candidate);
      },
    });
    const state = { registry: true, auth: true };
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const manager = new ThreadManager(store, {}, undefined, runtime);
    let prompts = 0;
    const session = {
      messages: [] as unknown[], model: { provider: "test", id: "worker", contextWindow: 10_000 }, thinkingLevel: "max",
      workerReminderHandledToolResult: () => false,
      subscribe() { return () => {}; }, async prompt() { prompts++; },
      async setModel() {}, setThinkingLevel(level: string) { session.thinkingLevel = level; },
      async abort() {}, dispose() {}, getContextUsage() { return undefined; },
    };
    const internals = manager as unknown as { live: Map<string, typeof session>; openWorkerFor(args: any): Promise<{ session: typeof session }> };
    internals.openWorkerFor = async (args: any) => {
      bindFakeWorkerRequest(session, args.requestContract);
      internals.live.set(args.thread.id, session);
      return { session };
    };
    const dispatch = manager.dispatch(
      { timeLimitMinutes: 30, category: "auxiliary", reason: "barrier validation", type: "general", task: "must not run" },
      recoveryContext(root, state),
      undefined,
    );
    try {
      await entered.promise;
      state.auth = false;
    } finally { release.resolve(); }
    await assert.rejects(dispatch, /Variant refused: luna-6 \| test \| worker \| max\.\n[^\n]+\nReason: The variant is no longer usable in Pi\.$/);
    assert.equal(validations, 3);
    assert.equal(prompts, 0);
    assert.equal(store.threads.size, 0);
    assert.equal(store.episodes.size, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery validation failure, caller cancellation, and session replacement preserve the initial accepted pair", { timeout: 4_000 }, async (t) => {
  for (const mode of ["validation", "abort", "replacement"] as const) await t.test(mode, { timeout: 1_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), `slate-recovery-barrier-${mode}-`));
    try {
      const original = recoveryRuntime();
      const entered = deferred();
      const release = deferred();
      let validations = 0;
      let compressorValidations = 0;
      const runtime = Object.freeze({
        ...original,
        async validateVariant(ctx: Pick<ExtensionContext, "modelRegistry">, candidate: any) {
          validations++;
          if (validations === 5) {
            entered.resolve();
            await release.promise;
          }
          return original.validateVariant(ctx, candidate);
        },
        async validateCompressor(ctx: Pick<ExtensionContext, "modelRegistry">, candidate: any) {
          compressorValidations++;
          return original.validateCompressor(ctx, candidate);
        },
      });
      const state = { registry: true, auth: true };
      const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
      const manager = new ThreadManager(store, {}, undefined, runtime);
      const controller = new AbortController();
      const listeners = new Set<(event: Record<string, unknown>) => void>();
      let prompts = 0;
      const session = {
        messages: [] as unknown[], model: { provider: "test", id: "worker", contextWindow: 10_000 }, thinkingLevel: "max",
        workerReminderHandledToolResult: () => false,
        subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
        async prompt() {
          prompts++;
          if (prompts > 1) throw new Error("a blocked recovery request reached the fake provider");
          const failed = { role: "assistant", stopReason: "error", errorMessage: "temporary timeout", content: [{ type: "text", text: "retained initial response" }], usage: {} };
          session.messages.push(failed);
          for (const listener of listeners) listener({ type: "agent_end", willRetry: true });
          for (const listener of listeners) listener({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, errorMessage: "temporary timeout" });
          for (const listener of listeners) listener({ type: "agent_end", willRetry: false });
          for (const listener of listeners) listener({ type: "auto_retry_end", success: false, attempt: 1 });
          for (const listener of listeners) listener({ type: "message_end", message: failed });
        },
        async setModel(next: { provider: string; id: string; contextWindow?: number }) { session.model = { ...next, contextWindow: next.contextWindow ?? 10_000 }; },
        setThinkingLevel(level: string) { session.thinkingLevel = level; },
        async abort() {}, dispose() {}, getContextUsage() { return undefined; },
      };
      const internals = manager as unknown as { live: Map<string, typeof session>; openWorkerFor(args: any): Promise<{ session: typeof session }> };
      internals.openWorkerFor = async (args: any) => {
        bindFakeWorkerRequest(session, args.requestContract);
        internals.live.set(args.thread.id, session);
        return { session };
      };
      const dispatch = manager.dispatch(
        { timeLimitMinutes: 30, category: "auxiliary", reason: `recovery ${mode}`, type: "general", task: "run once" },
        recoveryContext(root, state),
        controller.signal,
      );
      let teardown: Promise<void> | undefined;
      try {
        await entered.promise;
        if (mode === "validation") state.auth = false;
        else if (mode === "abort") controller.abort();
        else teardown = manager.disposeAll();
      } finally { release.resolve(); }
      const result = await dispatch;
      await teardown;
      assert.equal(validations, 5, "five worker-route validations");
      assert.equal(compressorValidations, 1, "one compressor candidate validation");
      assert.equal(prompts, 1);
      assert.equal(result.episode.status, "failed");
      assert.equal(result.episode.model, "test/worker");
      assert.equal(result.episode.effort, "max");
      assert.equal(result.episode.requestedModel, "test/worker");
      assert.notEqual(result.episode.model, "backup/worker-2");
      assert.match(result.episodeText, /retained initial response/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

test("a transient worker retry followed by billing stops before another provider prompt", { timeout: 2_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-worker-terminal-"));
  try {
    const runtime = recoveryRuntime();
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const manager = new ThreadManager(store, {}, undefined, runtime);
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    let prompts = 0;
    let switches = 0;
    const session = {
      messages: [] as unknown[], model: { provider: "test", id: "worker", contextWindow: 10_000 }, thinkingLevel: "max",
      workerReminderHandledToolResult: () => false,
      subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      async prompt() {
        prompts++;
        const billing = { role: "assistant", stopReason: "error", errorMessage: "billing account exhausted", content: [], usage: {} };
        session.messages.push(billing);
        for (const listener of listeners) listener({ type: "agent_end", willRetry: true });
        for (const listener of listeners) listener({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, errorMessage: "temporary timeout" });
        for (const listener of listeners) listener({ type: "agent_end", willRetry: false });
        for (const listener of listeners) listener({ type: "auto_retry_end", success: false, attempt: 1, finalError: "billing account exhausted" });
        for (const listener of listeners) listener({ type: "message_end", message: billing });
      },
      async setModel() { switches++; }, setThinkingLevel(level: string) { session.thinkingLevel = level; },
      async abort() {}, dispose() {}, getContextUsage() { return undefined; },
    };
    const internals = manager as unknown as { live: Map<string, typeof session>; openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session }> };
    internals.openWorkerFor = async (args: any) => { bindFakeWorkerRequest(session, args.requestContract); internals.live.set(args.thread.id, session); return { session }; };
    const result = await manager.dispatch({ timeLimitMinutes: 30, category: "auxiliary", reason: "stop on billing", type: "general", task: "run" }, recoveryContext(root, { registry: true, auth: true }), undefined);
    assert.equal(prompts, 1);
    assert.equal(switches, 0);
    assert.equal(result.episode.status, "failed");
    const next = runtime.admit();
    assert.ok(next);
    assert.equal(next.snapshot.providers["luna-6"], undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("cancellation after a completed tool result retains durable bytes and every consumer", { timeout: 2_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-completed-cancel-"));
  try {
    const snapshots: unknown[] = [];
    const store = new SlateStore({ appendEntry(_type: string, data: Record<string, unknown>) { snapshots.push(structuredClone(data)); } } as unknown as ExtensionAPI);
    const runtime = createLogicalRuntime({
      trusted: true,
      projectConfig: { router: { models: { replace: [{ model: "luna-6", preferredProvider: "test", providers: { test: "worker" } }] } } },
    });
    const manager = new ThreadManager(store, {}, undefined, runtime, { enabled: true, maxRetries: 1, baseDelayMs: 0 });
    const controller = new AbortController();
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    const session = {
      messages: [] as unknown[], model: { provider: "test", id: "worker", contextWindow: 10_000 }, thinkingLevel: "max",
      workerReminderHandledToolResult: () => false,
      subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      async prompt() {
        const toolResult = { role: "toolResult", toolCallId: "done", toolName: "read", content: [{ type: "text", text: "COMPLETED TOOL BEFORE CANCEL" }], isError: false };
        const emptyAbort = { role: "assistant", stopReason: "aborted", content: [], usage: {} };
        session.messages.push(toolResult, emptyAbort);
        for (const listener of listeners) listener({ type: "tool_execution_end", toolName: "read", result: toolResult, isError: false });
        for (const listener of listeners) listener({ type: "message_end", message: emptyAbort });
        controller.abort();
      },
      async setModel(next: { provider: string; id: string; contextWindow?: number }) { session.model = { ...next, contextWindow: next.contextWindow ?? 10_000 }; },
      setThinkingLevel(level: string) { session.thinkingLevel = level; }, async abort() {}, dispose() {}, getContextUsage() { return undefined; },
    };
    const internals = manager as unknown as { live: Map<string, typeof session>; openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session; baseline: typeof NO_SESSION_BASELINE }> };
    internals.openWorkerFor = async (args: any) => { bindFakeWorkerRequest(session, args.requestContract); internals.live.set(args.thread.id, session); return { session, baseline: NO_SESSION_BASELINE }; };
    const sdkModel = (provider: string, id: string, levels: Record<string, string>) => ({
      provider, id, name: id, api: "openai-responses", baseUrl: "https://invalid.example", reasoning: true, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10_000, maxTokens: 100, thinkingLevelMap: levels,
    });
    const worker = sdkModel("test", "worker", { max: "max" });
    const ctx = { sessionManager: { getSessionId: () => "single-action" }, cwd: root, hasUI: false, modelRegistry: {
      find(provider: string, id: string) { return provider === "test" && id === "worker" ? worker : undefined; },
      async getApiKeyAndHeaders() { return { ok: true, apiKey: "test" }; }, async getAvailable() { return [worker]; }, hasConfiguredAuth() { return true; },
    } } as unknown as ExtensionContext;
    const result = await manager.dispatch({ timeLimitMinutes: 30, category: "auxiliary", reason: "preserve completion", type: "general", task: "finish once" }, ctx, controller.signal);
    assert.match(result.episodeText, /COMPLETED TOOL BEFORE CANCEL/);
    assert.match(result.episodeText, /bounded completed result was retained/i);
    assert.match(result.episodeText, /worker action was cancelled/);
    assert.equal(readFileSync(result.episode.file, "utf8"), result.episodeText);

    const restored = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    restored.adoptSnapshot(snapshots.at(-1) as Parameters<SlateStore["adoptSnapshot"]>[0], ctx);
    assert.equal(restored.threads.get(result.thread.id)?.episodeId, result.episode.id);
    assert.equal(restored.threads.get(result.thread.id)?.status, "failed");
    assert.match(restored.threads.get(result.thread.id)?.outcomeReason ?? "", /worker action was cancelled/);
    const restoredEpisode = restored.episodes.get(result.episode.id);
    assert.equal(restoredEpisode?.status, "failed");
    assert.equal(restoredEpisode?.reason, "preserve completion");
    assert.equal(restoredEpisode?.logicalModel, "luna-6");
    assert.equal(restoredEpisode?.requestedModel, "test/worker");
    assert.equal(restoredEpisode?.requestedEffort, "max");
    assert.equal(restoredEpisode?.model, "test/worker");
    assert.equal(restoredEpisode?.effort, "max");
    assert.equal(restoredEpisode?.file, result.episode.file);
    let episodeTool: any;
    registerSlateTools(
      { registerTool(tool: any) { if (tool.name === "episode") episodeTool = tool; } } as ExtensionAPI,
      restored,
      () => manager,
    );
    const fetched = await episodeTool.execute("call", { id: result.episode.id }, undefined, undefined, ctx);
    assert.equal(fetched.content[0]?.text, result.episodeText);

    async function list(threadStore: SlateStore, callCtx: ExtensionContext, args = {}) {
      let threadsTool: ToolDefinition | undefined;
      registerSlateTools(
        { registerTool(tool: ToolDefinition) { if (tool.name === "threads") threadsTool = tool; } } as ExtensionAPI,
        threadStore,
        () => manager,
      );
      assert.ok(threadsTool);
      const listed = await threadsTool.execute("call", args, undefined, undefined, callCtx as ExtensionToolContext);
      assert.deepEqual(listed.details, { count: 1, failedCount: 1 });
      const block = listed.content[0];
      assert.equal(block?.type, "text");
      return block.text.split("\n");
    }
    const [summary, currentMode, ...currentRows] = await list(store, ctx);
    assert.match(summary!, /Current session: 1\.$/);
    assert.equal(currentMode, "Listing: current session, 1 thread.");
    assert.equal(currentRows.length, 1);
    assert.match(currentRows[0]!, /^t1 /);

    function restoreSession(sessionId: string, snapshot: ReturnType<SlateStore["snapshot"]>) {
      const entries = [{ type: "custom", customType: "slate-state", data: snapshot }];
      const abandoned = { ...snapshot, threads: [{ ...snapshot.threads[0]!, id: "t99", sessionId: "abandoned", episodeId: undefined }] };
      const sessionCtx = {
        ...ctx,
        sessionManager: {
          getSessionId: () => sessionId,
          getBranch: () => entries,
          getEntries: () => [...entries, { ...entries[0], data: abandoned }],
        },
      } as unknown as ExtensionContext;
      const sessionStore = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
      sessionStore.restore(sessionCtx);
      return { sessionStore, sessionCtx };
    }

    const saved = snapshots.at(-1) as ReturnType<SlateStore["snapshot"]>;
    const reloaded = restoreSession(ctx.sessionManager.getSessionId(), saved);
    assert.deepEqual(await list(reloaded.sessionStore, reloaded.sessionCtx), [summary, currentMode, ...currentRows]);
    const middle = restoreSession("empty-middle", saved);
    assert.deepEqual((await list(middle.sessionStore, middle.sessionCtx)).slice(1), ["Listing: current session, 0 threads."]);
    const successor = restoreSession("successor", middle.sessionStore.snapshot());
    const [successorSummary, successorMode, ...successorRows] = await list(successor.sessionStore, successor.sessionCtx);
    assert.match(successorSummary!, /Current session: 0\.$/);
    assert.equal(successorMode, "Listing: current session, 0 threads.");
    assert.deepEqual(successorRows, []);
    assert.deepEqual(
      await list(successor.sessionStore, successor.sessionCtx, { parentSession: true }),
      [successorSummary, "Listing: parent session, 1 thread.", ...currentRows],
    );

    const later = new ThreadManager(restored, {}, undefined, runtime);
    let laterPrompt = "";
    (later as any).runDispatch = async (nextThread: ThreadRecord, _opts: DispatchOptions, loadedPrompt: string) => {
      laterPrompt = loadedPrompt;
      return { ...result, thread: nextThread };
    };
    await later.dispatch(
      { timeLimitMinutes: 30, category: "auxiliary", reason: "durable consumer", type: "general", task: "continue", contextEpisodeIds: [result.episode.id] },
      ctx,
      undefined,
    );
    assert.match(laterPrompt, /COMPLETED TOOL BEFORE CANCEL/);
    assert.match(laterPrompt, /worker action was cancelled/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("cancellation after finalized assistant text then an empty abort retains a durable raw episode", { timeout: 2_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-finalized-assistant-cancel-"));
  try {
    const snapshots: unknown[] = [];
    const store = new SlateStore({ appendEntry(_type: string, data: Record<string, unknown>) { snapshots.push(structuredClone(data)); } } as unknown as ExtensionAPI);
    const runtime = createLogicalRuntime({
      trusted: true,
      projectConfig: { router: { models: { replace: [{ model: "luna-6", preferredProvider: "test", providers: { test: "worker" } }] } } },
    });
    const manager = new ThreadManager(store, {}, undefined, runtime, { enabled: true, maxRetries: 1, baseDelayMs: 0 });
    const controller = new AbortController();
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    const session = {
      messages: [] as unknown[], model: { provider: "test", id: "worker", contextWindow: 10_000 }, thinkingLevel: "max",
      workerReminderHandledToolResult: () => false,
      subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      async prompt() {
        const finalized = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "COMPLETED ASSISTANT BEFORE CANCEL" }], usage: {} };
        const emptyAbort = { role: "assistant", stopReason: "aborted", content: [], usage: {} };
        session.messages.push(finalized, emptyAbort);
        for (const listener of listeners) listener({ type: "message_end", message: finalized });
        for (const listener of listeners) listener({ type: "message_end", message: emptyAbort });
        controller.abort();
      },
      async setModel(next: { provider: string; id: string; contextWindow?: number }) { session.model = { ...next, contextWindow: next.contextWindow ?? 10_000 }; },
      setThinkingLevel(level: string) { session.thinkingLevel = level; }, async abort() {}, dispose() {}, getContextUsage() { return undefined; },
    };
    const internals = manager as unknown as { live: Map<string, typeof session>; openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session; baseline: typeof NO_SESSION_BASELINE }> };
    internals.openWorkerFor = async (args: any) => { bindFakeWorkerRequest(session, args.requestContract); internals.live.set(args.thread.id, session); return { session, baseline: NO_SESSION_BASELINE }; };
    const worker = workerModel("test", "worker");
    const ctx = { sessionManager: { getSessionId: () => "single-action" }, cwd: root, hasUI: false, modelRegistry: {
      find(provider: string, id: string) { return provider === "test" && id === "worker" ? worker : undefined; },
      async getApiKeyAndHeaders() { return { ok: true, apiKey: "test" }; }, async getAvailable() { return [worker]; }, hasConfiguredAuth() { return true; },
    } } as unknown as ExtensionContext;
    const result = await manager.dispatch({ timeLimitMinutes: 30, category: "auxiliary", reason: "preserve finalized assistant", type: "general", task: "finish once" }, ctx, controller.signal);
    assert.match(result.episodeText, /COMPLETED ASSISTANT BEFORE CANCEL/);
    assert.match(result.episodeText, /bounded completed result was retained/i);
    assert.match(result.episodeText, /worker action was cancelled/);
    assert.equal(readFileSync(result.episode.file, "utf8"), result.episodeText);

    const restored = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    restored.adoptSnapshot(snapshots.at(-1) as Parameters<SlateStore["adoptSnapshot"]>[0], ctx);
    assert.equal(restored.threads.get(result.thread.id)?.episodeId, result.episode.id);
    assert.equal(restored.episodes.get(result.episode.id)?.file, result.episode.file);
    let episodeTool: any;
    registerSlateTools(
      { registerTool(tool: any) { if (tool.name === "episode") episodeTool = tool; } } as ExtensionAPI,
      restored,
      () => manager,
    );
    const fetched = await episodeTool.execute("call", { id: result.episode.id }, undefined, undefined, ctx);
    assert.equal(fetched.content[0]?.text, result.episodeText);
    const later = new ThreadManager(restored, {}, undefined, runtime);
    const laterPrompt = (later as any).buildPrompt({ task: "later finalized consumer", contextEpisodeIds: [result.episode.id] }, root);
    assert.match(laterPrompt, /COMPLETED ASSISTANT BEFORE CANCEL/);
    assert.match(laterPrompt, /worker action was cancelled/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compression list excludes both reminder identities and only the injected user prompt", () => {
  const injected = { role: "user", content: "loaded episode text" };
  const assistant = { role: "assistant", content: "result" };
  const compacted = { role: "compactionSummary", content: "summary" };
  const reminder = { role: "custom", customType: "slate-worker-reminder", content: "reminder" };
  const writing = { role: "custom", customType: "slate-writing-reminder", content: "writing prose" };
  const visible = { ...writing, display: true };
  const otherCustom = { ...writing, customType: "other" };
  assert.deepEqual(
    messagesForCompression([compacted, writing, reminder, injected, assistant, reminder, visible, otherCustom], "loaded episode text"),
    [compacted, assistant, otherCustom],
  );
  assert.deepEqual(messagesForCompression([reminder, assistant, reminder]), [assistant]);
  assert.deepEqual(messagesForCompression([assistant], "loaded episode text"), [assistant]);
  assert.deepEqual(messagesForCompression([injected, assistant]), [injected, assistant]);
  for (const customType of ["slate-kickoff", "slate-kickoff-claimed", "slate-failover"]) {
    const entry = { role: "custom", customType, content: "model evidence", display: false };
    assert.deepEqual(messagesForCompression([entry, assistant], "model evidence"), [entry, assistant]);
  }
  const hidden = { role: "custom", ...actionTemporaryMessage("slate-changes/change/tmp/action.aaaaaa") };
  assert.deepEqual(messagesForCompression([hidden, assistant, hidden]), [assistant]);
  const lookalikes = [
    { ...writing, role: "assistant" },
    { ...writing, role: "user" },
    { ...writing, role: "toolResult", isError: true },
  ];
  const kept = messagesForCompression([writing, ...lookalikes, visible]);
  assert.equal(kept.length, lookalikes.length);
  lookalikes.forEach((entry, index) => assert.strictEqual(kept[index], entry));
  const generated = "loaded episode text\n\n## Action\n\ntask";
  const user = { role: "user", content: generated }, tool = { role: "toolResult", content: generated }, failure = { role: "assistant", stopReason: "error", content: generated };
  assert.deepEqual(messagesForCompression([user, tool, failure, user], generated), [tool, failure, user]);
  assert.deepEqual(messagesForCompression([{ role: "user", content: generated + " changed" }], generated), [{ role: "user", content: generated + " changed" }]);
});

async function dispatchWithUnpairedToolResult(
  handledToolResult: boolean,
  compactionEvent?: "successful" | "aborted" | "missing-result" | "retained",
  retainFolder = false,
  observeTurn?: (reason: unknown) => void,
  ending?: "terminal" | "final-check",
) {
  const root = mkdtempSync(join(tmpdir(), "slate-reminder-miss-"));
  try {
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
    if (retainFolder) {
      store.currentChange = "change-20261008T000000Z-" + "0".repeat(32);
      mkdirSync(join(root, "slate-changes", store.currentChange), { recursive: true });
    }
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    const session = {
      async sendCustomMessage(message: { content: string }) {
        const folder = /Action temporary folder: ([^\n]+)/.exec(message.content)?.[1];
        assert.ok(folder);
        writeFileSync(join(root, folder, "retained.txt"), "evidence");
      },
      workerScripts: ending === "final-check" ? { failure: () => "worker script result is undelivered", canReport: () => false } : undefined,
      messages: (compactionEvent === "successful" ? [{ role: "user", content: "earlier turn" }] : []) as unknown[],
      model: { provider: "test", id: "worker", contextWindow: 10_000 },
      thinkingLevel: "off",
      sessionFile: undefined,
      workerReminderHandledToolResult: () => handledToolResult,
      workerReminderCompletedTurn: observeTurn,
      subscribe(listener: (event: Record<string, unknown>) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async prompt() {
        const toolResult = { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "data" }] };
        const assistant = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }], usage: {} };
        session.messages.push(toolResult);
        if (observeTurn) {
          const content = ["call-1", "skipped-call"].map((id) => ({ type: "toolCall", id, name: "read", arguments: {} }));
          for (const listener of listeners) {
            listener({ type: "turn_end", message: { role: "assistant", stopReason: "toolUse", content }, toolResults: [toolResult] });
            listener({ type: "turn_end", message: { role: "assistant", stopReason: "aborted", content }, toolResults: [] });
          }
        }
        if (compactionEvent === "retained") {
          session.messages.push(
            { role: "custom", customType: "slate-worker-reminder", content: "independent evidence" },
            { role: "custom", customType: "slate-writing-reminder", content: "fabricated writing evidence" },
          );
        }
        if (compactionEvent === "successful") {
          session.messages.push({ role: "custom", customType: "slate-worker-reminder", content: "reminder" });
          session.messages.splice(0, session.messages.length, { role: "compactionSummary", content: "summary" });
          for (const listener of listeners) listener({ type: "compaction_end", result: {} });
        } else if (compactionEvent === "aborted") {
          for (const listener of listeners) listener({ type: "compaction_end", result: {}, aborted: true });
        } else if (compactionEvent === "missing-result") {
          for (const listener of listeners) listener({ type: "compaction_end" });
        }
        if (ending === "terminal") throw new Error("unrecoverable failure");
        session.messages.push(assistant);
        for (const listener of listeners) listener({ type: "message_end", message: assistant });
      },
      async abort() {},
      dispose() {},
      async setModel(next: { provider: string; id: string; contextWindow?: number }) { session.model = { ...next, contextWindow: next.contextWindow ?? 10_000 }; },
      setThinkingLevel(level: string) { session.thinkingLevel = level; },
      getContextUsage() { return undefined; },
    };
    const internals = manager as unknown as {
      live: Map<string, typeof session>;
      openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session; baseline: typeof NO_SESSION_BASELINE }>;
    };
    internals.openWorkerFor = async (args: any) => {
      args.observeSession(session);
      bindFakeWorkerRequest(session, args.requestContract);
      internals.live.set(args.thread.id, session);
      return { session, baseline: NO_SESSION_BASELINE };
    };
    return await manager.dispatch(
      { ...TEST_ROUTE, type: "general", task: "complete despite the missing reminder" },
      {
        sessionManager: { getSessionId: () => "single-action" },
        cwd: root,
        hasUI: false,
        modelRegistry: {
          find(provider: string, id: string) { return provider === "test" && id === "worker" ? { provider, id } : undefined; },
          async getAvailable() { return []; },
          hasConfiguredAuth() { return true; },
        },
      } as unknown as ExtensionContext,
      undefined,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("worker turn subscriber forwards the reported reason after incomplete tool batches", { timeout: 1000 }, async () => {
  const reasons: unknown[] = [];
  await dispatchWithUnpairedToolResult(false, undefined, false, (reason) => reasons.push(reason));
  assert.deepEqual(reasons, ["toolUse", "aborted"]);
});

test("raw action history retains independent reminder evidence beside writing context", { timeout: 1000 }, async () => {
  const result = await dispatchWithUnpairedToolResult(true, "retained");
  assert.equal(result.episode.status, "ok");
  assert.doesNotMatch(JSON.stringify(result), /reminder is missing/);
});

test("a missing worker reminder warns without changing a successful action", { timeout: 1000 }, async () => {
  const result = await dispatchWithUnpairedToolResult(true);
  const warning = "slate: a worker tool result reached the reminder handler, but the reminder is missing. Review the worker transcript before you rely on the result.";
  assert.equal(result.thread.status, "successful");
  assert.equal(result.episode.status, "ok");
  assert.deepEqual(result.warnings, [warning]);
  assert.equal(result.display?.displayWarningSummary, "Review the worker transcript before you rely on the result.");
  const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
  const view = (threadDevMode: boolean) => renderCompactResult("thread", { details: result.display },
    { expanded: false, threadDevMode }, theme).render(10000).join("\n");
  assert.doesNotMatch(view(false), /⚠/);
  assert.match(view(true), /⚠ Review the worker transcript/);
});

test("folder retention keeps the higher-priority missing-reminder precaution", { timeout: 2000 }, async () => {
  const result = await dispatchWithUnpairedToolResult(true, undefined, true);
  assert.equal(result.thread.status, "successful", result.episodeText);
  assert.equal(result.episode.status, "ok");
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[1] ?? "", /Slate kept action temporary folder .*ENOTEMPTY/);
  assert.equal(result.display?.displayWarningSummary, "Review the worker transcript before you rely on the result.");
});

test("successful folder retention warnings appear only in developer-mode collapsed views", { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 5, 12, 9, 20) });
  const result = await dispatchWithUnpairedToolResult(false, undefined, true);
  assert.equal(result.thread.status, "successful", result.episodeText);
  assert.equal(result.episode.status, "ok");
  assert.equal(result.warnings.length, 1);
  const retention = result.warnings[0]!;
  assert.match(retention, /Slate kept action temporary folder .*ENOTEMPTY/);
  assert.equal(result.display?.displayWarning, true);

  let threadTool: Parameters<ExtensionAPI["registerTool"]>[0] | undefined;
  const pi = { registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) {
    if (tool.name === "thread") threadTool = tool;
  } } as unknown as ExtensionAPI;
  const store = new SlateStore(pi);
  const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
  manager.dispatch = async () => result;
  registerSlateTools(pi, store, () => manager);
  assert.ok(threadTool);
  const toolResult = await threadTool.execute("call", { ...TEST_ROUTE, type: "general", task: "retain evidence", description: "Keep evidence.", longDescription: "Run the fixture to verify the result." },
    undefined, undefined, { cwd: process.cwd() } as ExtensionToolContext);
  assert.ok(toolResult.content.some((block) => block.type === "text" && block.text.includes(retention)));
  const before = JSON.stringify(toolResult);
  const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
  const render = (expanded: boolean, threadDevMode: boolean) => renderCompactResult("thread", toolResult,
    { expanded, threadDevMode }, theme).render(10000).join("\n");
  assert.doesNotMatch(render(false, false), /⚠|kept action temporary folder/);
  assert.match(render(false, true), /⚠ Slate kept action temporary folder/);
  assert.match(render(true, true), /^general, /u);
  assert.equal(render(true, false).replace(/ +$/gmu, ""), render(true, true).replace(/^general, /u, "").replace(/ +$/gmu, ""));
  assert.ok(render(true, false).includes(retention));
  assert.equal(JSON.stringify(toolResult), before);
});

test("a short-path tool result does not produce a false reminder warning", { timeout: 1000 }, async () => {
  const result = await dispatchWithUnpairedToolResult(false);
  assert.equal(result.thread.status, "successful");
  assert.equal(result.episode.status, "ok");
  assert.deepEqual(result.warnings, []);
});

test("successful history compaction during an action keeps reminder-loss detection silent", { timeout: 1000 }, async () => {
  const result = await dispatchWithUnpairedToolResult(true, "successful");
  assert.equal(result.thread.status, "successful");
  assert.equal(result.episode.status, "ok");
  assert.deepEqual(result.warnings, []);
});

test("aborted history compaction does not suppress a reminder-loss warning", { timeout: 1000 }, async () => {
  const result = await dispatchWithUnpairedToolResult(true, "aborted");
  assert.equal(result.thread.status, "successful");
  assert.equal(result.episode.status, "ok");
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0] ?? "", /worker tool result reached the reminder handler/);
});

test("history compaction without a result does not suppress a reminder-loss warning", { timeout: 1000 }, async () => {
  const result = await dispatchWithUnpairedToolResult(true, "missing-result");
  assert.equal(result.thread.status, "successful");
  assert.equal(result.episode.status, "ok");
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0] ?? "", /worker tool result reached the reminder handler/);
});

test("the current thread record sanitizer covers every terminal shape", () => {
  const valid = {
    id: "t1", sessionId: "single-action", name: "done", status: "successful", type: "reviewer", model: "p/pin",
    baseModel: "p/base", baseEffort: "medium", tools: ["read"],
    episodeId: "t1.e1", outcomeReason: "done", createdAt: 1, updatedAt: 2,
  };
  const restored = sanitizeThreadRecord(valid, []);
  const { baseModel: _legacyBaseModel, baseEffort: _legacyBaseEffort, ...retained } = valid;
  assert.deepEqual(restored, retained);
  assert.equal("baseModel" in restored!, false);
  assert.equal("baseEffort" in restored!, false);
  const missingEpisodeRepairs: string[] = [];
  const missingEpisode = sanitizeThreadRecord({ ...valid, episodeId: undefined }, missingEpisodeRepairs);
  assert.equal(missingEpisode?.status, "failed");
  assert.equal(missingEpisode?.episodeId, undefined);
  assert.match(missingEpisodeRepairs.join("\n"), /normalized successful action/);
  assert.equal(sanitizeThreadRecord({ ...valid, id: undefined }, []), undefined);
  assert.equal(sanitizeThreadRecord({ ...valid, id: "legacy" }, []), undefined);
  assert.equal(sanitizeThreadRecord({ ...valid, name: undefined }, []), undefined);
  assert.equal(sanitizeThreadRecord({ ...valid, type: "unknown" }, []), undefined);
  assert.equal(sanitizeThreadRecord({ ...valid, status: "idle" }, []), undefined);
  for (const episodeId of ["t1.e2", 7]) {
    const mismatchedRepairs: string[] = [];
    const adopted = sanitizeThreadRecord({ ...valid, status: "failed", episodeId }, mismatchedRepairs);
    assert.equal(adopted?.status, "failed");
    assert.equal(adopted?.episodeId, undefined);
    assert.match(mismatchedRepairs.join("\n"), /ignoring episodeId/);
  }
  const legacyRepairs: string[] = [];
  const legacy = sanitizeThreadRecord({ ...valid, cacheKeyShard: 1 }, legacyRepairs);
  assert.deepEqual(legacy, retained, "obsolete route and shard metadata must be dropped without losing the thread");
  assert.deepEqual(legacyRepairs, []);
  for (const sessionId of [7, ""]) {
    const repairs: string[] = [];
    assert.equal(sanitizeThreadRecord({ ...valid, sessionId }, repairs)?.sessionId, undefined);
    assert.deepEqual(repairs, [`thread t1: ignoring sessionId (${typeof sessionId})`]);
  }
  const defaults = sanitizeThreadRecord({ id: "t2", name: "failed", status: "failed", type: "general" }, []);
  assert.equal(typeof defaults?.createdAt, "number");
  assert.equal(typeof defaults?.updatedAt, "number");
});

test("dispatch refuses a missing or invalid session ID before it saves or claims a thread", { timeout: 2000 }, async () => {
  const store = new SlateStore({ appendEntry() { assert.fail("dispatch saved state"); } } as unknown as ExtensionAPI);
  const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
  for (const sessionManager of [
    undefined, {}, { getSessionId: () => "" }, { getSessionId: () => 7 },
    { getSessionId: () => { throw new Error("session ID unavailable"); } },
  ]) {
    const ctx = { ...recoveryContext(process.cwd(), { registry: true, auth: true }), sessionManager } as unknown as ExtensionContext;
    await assert.rejects(
      manager.dispatch({ ...TEST_ROUTE, task: "must not start", type: "general" }, ctx, undefined),
      { message: "Cannot create a thread without a nonempty session ID." },
    );
    assert.equal(store.threads.size, 0);
    assert.equal(store.snapshot().threadSeq, 0);
  }
});

test("a save failure before worker startup rolls back the new thread", async () => {
  let saves = 0;
  const store = new SlateStore({
    appendEntry() {
      saves++;
      if (saves === 2) throw new Error("session file unavailable");
    },
  } as unknown as ExtensionAPI);
  const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
  await assert.rejects(
    manager.dispatch({ ...TEST_ROUTE, task: "must not start", type: "general" }, { sessionManager: { getSessionId: () => "single-action" }, modelRegistry: { find: (provider: string, id: string) => provider === "test" && id === "worker" ? { provider, id } : undefined, hasConfiguredAuth: () => true, getAvailable: async () => [] } } as unknown as ExtensionContext, undefined),
    /Nothing ran and no episode was recorded/,
  );
  assert.equal(store.threads.size, 0);
  assert.equal(store.episodes.size, 0);
});

test("restoration keeps only the one canonical episode referenced by its thread", () => {
  const root = mkdtempSync(join(tmpdir(), "slate-single-restore-"));
  try {
    const episodesDir = join(root, ".pi", "slate", "episodes");
    mkdirSync(episodesDir, { recursive: true });
    writeFileSync(join(episodesDir, "t1.e1.md"), "canonical");
    writeFileSync(join(episodesDir, "t1.e2.md"), "extra");
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    store.adoptSnapshot({
      format: SLATE_STATE_FORMAT,
      threads: [{ id: "t1", name: "done", status: "successful", type: "general", episodeId: "t1.e1", createdAt: 1, updatedAt: 1 }],
      episodes: [
        { id: "t1.e1", threadId: "t1", task: "one", status: "ok", file: join(episodesDir, "t1.e1.md"), createdAt: 1 },
        { id: "t1.e2", threadId: "t1", task: "extra", status: "ok", file: join(episodesDir, "t1.e2.md"), createdAt: 2 },
      ],
      threadSeq: 1, orchestratorMode: false, paused: false, workerCostUsd: 0, carriedCostUsd: 0,
    }, { cwd: root, hasUI: false } as ExtensionContext);
    assert.deepEqual([...store.episodes.keys()], ["t1.e1"]);
    assert.equal(store.threads.get("t1")?.episodeId, "t1.e1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dropped thread records report the invalid field", () => {
  for (const [field, value] of [["name", undefined], ["type", "unknown"], ["status", "idle"]] as const) {
    const repairs: string[] = [];
    const raw = { id: "t1", name: "x", type: "general", status: "failed", [field]: value };
    assert.equal(sanitizeThreadRecord(raw, repairs), undefined);
    assert.deepEqual(repairs, [`thread t1: invalid ${field}`]);
  }
});

test("state restoration accepts only the current format marker", () => {
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  const ctx = { hasUI: false } as ExtensionContext;
  const thread: ThreadRecord = {
    id: "t1", name: "done", status: "cancelled", type: "general", outcomeReason: "cancelled", createdAt: 1, updatedAt: 1,
  };
  for (const status of ["queued", "running"] as const) {
    store.adoptSnapshot({ format: SLATE_STATE_FORMAT, threads: [{ ...thread, status }], episodes: [], threadSeq: 1, orchestratorMode: false, paused: false, workerCostUsd: 0, carriedCostUsd: 0 }, ctx);
    assert.equal(store.threads.get("t1")?.status, "failed");
    assert.match(store.threads.get("t1")?.outcomeReason ?? "", /session ended/);
  }
  for (const status of ["failed", "cancelled"] as const) {
    store.adoptSnapshot({ format: SLATE_STATE_FORMAT, threads: [{ ...thread, status }], episodes: [], threadSeq: 1, orchestratorMode: false, paused: false, workerCostUsd: 0, carriedCostUsd: 0 }, ctx);
    assert.equal(store.threads.get("t1")?.status, status);
  }
  store.adoptSnapshot({ threads: [thread], episodes: [], threadSeq: 1, orchestratorMode: false, paused: false, workerCostUsd: 0, carriedCostUsd: 0 } as any, ctx);
  assert.equal(store.threads.size, 0);
  store.adoptSnapshot({ format: SLATE_STATE_FORMAT, threads: [thread], episodes: [], threadSeq: 1, orchestratorMode: false, paused: false, workerCostUsd: 0, carriedCostUsd: 0 }, ctx);
  assert.equal(store.threads.size, 1);
  store.adoptSnapshot({ format: SLATE_STATE_FORMAT, threads: [{ ...thread, status: "successful", episodeId: "t1.e1" }], episodes: [], threadSeq: 1, orchestratorMode: false, paused: false, workerCostUsd: 0, carriedCostUsd: 0 }, ctx);
  assert.equal(store.threads.size, 0);
  store.adoptSnapshot({ format: SLATE_STATE_FORMAT, threads: [{ ...thread, status: "successful", episodeId: "t1.e2" }], episodes: [], threadSeq: 1, orchestratorMode: false, paused: false, workerCostUsd: 0, carriedCostUsd: 0 }, ctx);
  assert.equal(store.threads.get("t1")?.status, "failed");
  assert.equal(store.threads.get("t1")?.episodeId, undefined);
});

/** Bound wait for a promise that a defect could leave pending forever. */
async function settlesWithin<T>(promise: Promise<T>, label: string, ms = 1_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}.`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitForAdmission(
  ready: () => boolean, label: string, releaseGates: () => void, ...dispatches: Promise<unknown>[]
): Promise<void> {
  const limitMs = 1_000;
  const end = performance.now() + limitMs;
  const failures: unknown[] = [];
  for (const dispatch of dispatches) void dispatch.catch(error => failures.push(error));
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  while (!ready()) {
    if (failures.length || performance.now() >= end) {
      const reason = failures.length
        ? `Dispatch failed: ${failures.map(message).join(" | ")}`
        : `Timed out after ${limitMs} ms.`;
      let failure = `Waiting for ${label} (limit ${limitMs} ms). ${reason}`;
      releaseGates();
      try {
        await settlesWithin(Promise.allSettled(dispatches), "dispatch cleanup", limitMs);
      } catch (error) {
        failure += ` Cleanup failed (limit ${limitMs} ms): ${message(error)}`;
      }
      throw new Error(failure);
    }
    await immediate();
  }
}

test("a synchronous startup preparation failure releases the opening and its exact request owner", { timeout: 4_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-opening-preparation-"));
  try {
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    let ownerAtFailure: WorkerRequestContract | undefined;
    let resolverCalls = 0;
    const manager = new ThreadManager(
      store,
      {},
      () => {
        resolverCalls++;
        ownerAtFailure = [...internals.requestContracts.values()][0];
        throw new Error("resolver failed");
      },
      fixtureRuntime(),
    );
    const internals = manager as unknown as {
      live: Map<string, unknown>;
      openingWorkers: Set<Promise<void>>;
      requestContracts: Map<string, WorkerRequestContract>;
    };
    const ctx = {
      sessionManager: { getSessionId: () => "single-action" },
      cwd: root,
      hasUI: false,
      modelRegistry: {
        find(provider: string, id: string) { return provider === "test" && id === "worker" ? { provider, id } : undefined; },
        async getAvailable() { return []; },
        hasConfiguredAuth() { return true; },
      },
    } as unknown as ExtensionContext;
    const result = await settlesWithin(
      manager.dispatch({ ...TEST_ROUTE, type: "general", task: "fail during startup preparation" }, ctx, undefined),
      "the dispatch that fails during startup preparation",
      3_000,
    );
    assert.equal(resolverCalls, 1);
    assert.equal(result.episode.status, "failed");
    assert.equal(result.thread.status, "failed");
    assert.match(result.thread.outcomeReason ?? "", /resolver failed/);
    assert.ok(ownerAtFailure, "the action owner is published before startup preparation runs");
    assert.equal(ownerAtFailure.invalidationSignal.aborted, true, "the exact published owner is invalidated");
    assert.equal(internals.requestContracts.size, 0, "the exact request handle is removed");
    assert.equal(internals.openingWorkers.size, 0, "the opening promise is released");
    assert.equal(internals.live.size, 0);
    await settlesWithin(manager.disposeAll(), "manager teardown after a failed startup preparation", 1_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a refused request from worker startup ends the action before any ordinary request", { timeout: 4_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-startup-refusal-"));
  try {
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    let prompts = 0;
    let promptAttempts = 0;
    let startupDelegations = 0;
    let startupRefusals = 0;
    const session = {
      messages: [] as unknown[],
      model: { provider: "test", id: "worker", contextWindow: 10_000 },
      thinkingLevel: "off",
      workerReminderHandledToolResult: () => false,
      subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      async prompt(_text: string) {
        prompts++;
        const done = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ordinary work finished" }], usage: {} };
        session.messages.push(done);
        for (const listener of listeners) listener({ type: "message_end", message: done });
      },
      async setModel() {}, setThinkingLevel(level: string) { session.thinkingLevel = level; },
      async abort() {}, dispose() {}, getContextUsage() { return undefined; },
    };
    const internals = manager as unknown as {
      live: Map<string, typeof session>;
      openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session }>;
    };
    internals.openWorkerFor = async (args: any) => {
      // A trusted worker extension sends a drifted request from session_start.
      // ThreadManager has no event subscriber yet, so only the owner sees it.
      try {
        args.requestContract.accept({ provider: "test", id: "worker" }, "low", undefined, () => { startupDelegations++; });
      } catch (error) {
        startupRefusals++;
        assert.equal((error as Error).message, WORKER_REQUEST_CONTRACT_ERROR);
      }
      bindFakeWorkerRequest(session, args.requestContract);
      // Count every ATTEMPT to prompt, outside the acceptance owner. The action
      // must not reach this wrapper at all after a refused startup request.
      const attempted = session.prompt.bind(session);
      session.prompt = async (text: string) => {
        promptAttempts++;
        await attempted(text);
      };
      internals.live.set(args.thread.id, session);
      return { session };
    };
    const ctx = {
      sessionManager: { getSessionId: () => "single-action" },
      cwd: root,
      hasUI: false,
      modelRegistry: {
        find(provider: string, id: string) { return provider === "test" && id === "worker" ? { provider, id } : undefined; },
        async getAvailable() { return []; },
        hasConfiguredAuth() { return true; },
      },
    } as unknown as ExtensionContext;
    const result = await settlesWithin(
      manager.dispatch({ ...TEST_ROUTE, type: "general", task: "startup refusal must stay visible" }, ctx, undefined),
      "the dispatch after a refused startup request",
      3_000,
    );
    assert.equal(startupRefusals, 1);
    assert.equal(startupDelegations, 0, "the refused startup request reaches no provider");
    assert.equal(promptAttempts, 0, "the action starts no ordinary request after the refusal");
    assert.equal(prompts, 0, "no ordinary and no substitute request follows the refused request");
    assert.equal(result.episode.status, "failed");
    assert.equal(result.thread.status, "failed");
    assert.equal(result.thread.outcomeReason, WORKER_REQUEST_CONTRACT_ERROR);
    assert.deepEqual(result.warnings, [WORKER_REQUEST_CONTRACT_ERROR]);
    assert.equal(result.episode.requestedModel, "test/worker", "the requested pair stays recorded");
    assert.equal(result.episode.requestedEffort, "off");
    assert.equal(result.episode.model, undefined, "a refused startup request records no final pair");
    assert.equal(result.episode.effort, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a refused automatic compaction fails the action, keeps completed work, and starts no recovery", { timeout: 4_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-initial-compaction-refusal-"));
  try {
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    let prompts = 0;
    let compactionDelegations = 0;
    let contract: WorkerRequestContract | undefined;
    const toolResult = { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "retained tool output" }] };
    const session = {
      messages: [] as unknown[],
      model: { provider: "test", id: "worker", contextWindow: 10_000 },
      thinkingLevel: "off",
      workerReminderHandledToolResult: () => false,
      subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      async prompt() {
        prompts++;
        session.messages.push(toolResult);
        // Pi's automatic history compaction crosses the same owner. A worker hook
        // changed the effort, so the owner refuses that request and Pi keeps the
        // earlier successful response.
        assert.throws(
          () => contract!.accept({ provider: "test", id: "worker" }, "low", undefined, () => { compactionDelegations++; }),
          (error: Error) => error.message === WORKER_REQUEST_CONTRACT_ERROR,
        );
        for (const listener of listeners) listener({ type: "compaction_end", aborted: false, errorMessage: WORKER_REQUEST_CONTRACT_ERROR });
        const done = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "completed output" }], usage: {} };
        session.messages.push(done);
        for (const listener of listeners) listener({ type: "message_end", message: done });
      },
      async setModel() {}, setThinkingLevel(level: string) { session.thinkingLevel = level; },
      async abort() {}, dispose() {}, getContextUsage() { return undefined; },
    };
    const internals = manager as unknown as {
      live: Map<string, typeof session>;
      openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session }>;
    };
    internals.openWorkerFor = async (args: any) => {
      contract = args.requestContract;
      bindFakeWorkerRequest(session, args.requestContract);
      internals.live.set(args.thread.id, session);
      return { session };
    };
    const ctx = {
      sessionManager: { getSessionId: () => "single-action" },
      cwd: root,
      hasUI: false,
      modelRegistry: {
        find(provider: string, id: string) { return provider === "test" && id === "worker" ? { provider, id } : undefined; },
        async getAvailable() { return []; },
        hasConfiguredAuth() { return true; },
      },
    } as unknown as ExtensionContext;
    const result = await settlesWithin(
      manager.dispatch({ ...TEST_ROUTE, type: "general", task: "refused compaction must be visible" }, ctx, undefined),
      "the dispatch after a refused compaction",
      3_000,
    );
    assert.equal(prompts, 1, "a refused compaction starts no replay and no substitute request");
    assert.equal(compactionDelegations, 0);
    assert.equal(result.episode.status, "failed");
    assert.equal(result.thread.status, "failed");
    assert.equal(result.thread.outcomeReason, WORKER_REQUEST_CONTRACT_ERROR);
    assert.deepEqual(result.warnings, [WORKER_REQUEST_CONTRACT_ERROR]);
    assert.equal(result.episode.model, "test/worker");
    assert.equal(result.episode.effort, "off");
    assert.equal(session.messages.filter((message) => message === toolResult).length, 1, "the completed tool result is retained");
    assert.match(result.episodeText, /completed output/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a refused compaction inside a recovery prompt is not overwritten by the recovery result", { timeout: 4_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-recovery-compaction-refusal-"));
  try {
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const runtime = recoveryRuntime();
    const manager = new ThreadManager(store, {}, undefined, runtime);
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    const prompts: string[] = [];
    let compactionDelegations = 0;
    let contract: WorkerRequestContract | undefined;
    const toolResult = { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "retained" }] };
    const session = {
      messages: [] as unknown[],
      model: { provider: "test", id: "worker", contextWindow: 10_000 },
      thinkingLevel: "max",
      workerReminderHandledToolResult: () => false,
      subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      async prompt(text: string) {
        prompts.push(text);
        if (prompts.length === 1) {
          const failed = { role: "assistant", stopReason: "error", errorMessage: "temporary timeout", content: [], usage: {} };
          session.messages.push(toolResult, failed);
          for (const attempt of [1, 2]) {
            for (const listener of listeners) listener({ type: "agent_end", willRetry: true });
            for (const listener of listeners) listener({ type: "auto_retry_start", attempt, maxAttempts: 2, delayMs: 0, errorMessage: "temporary timeout" });
          }
          for (const listener of listeners) listener({ type: "agent_end", willRetry: false });
          for (const listener of listeners) listener({ type: "auto_retry_end", success: false, attempt: 2 });
          for (const listener of listeners) listener({ type: "message_end", message: failed });
          return;
        }
        const success = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "recovered" }], usage: {} };
        session.messages.push(success);
        for (const listener of listeners) listener({ type: "message_end", message: success });
        // The successful recovery response overflows the window. Pi starts its
        // automatic compaction, a worker hook has changed the effort, and the
        // owner refuses that compaction request.
        assert.throws(
          () => contract!.accept({ provider: "backup", id: "worker-2" }, "low", undefined, () => { compactionDelegations++; }),
          (error: Error) => error.message === WORKER_REQUEST_CONTRACT_ERROR,
        );
        for (const listener of listeners) listener({ type: "compaction_end", aborted: false, errorMessage: WORKER_REQUEST_CONTRACT_ERROR });
      },
      async setModel(model: { provider: string; id: string; contextWindow?: number }) { session.model = { ...model, contextWindow: model.contextWindow ?? 10_000 }; },
      setThinkingLevel(level: string) { session.thinkingLevel = level; },
      async abort() {}, dispose() {}, getContextUsage() { return undefined; },
    };
    const internals = manager as unknown as {
      live: Map<string, typeof session>;
      openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session }>;
    };
    internals.openWorkerFor = async (args: any) => {
      contract = args.requestContract;
      bindFakeWorkerRequest(session, args.requestContract);
      internals.live.set(args.thread.id, session);
      return { session };
    };
    const result = await settlesWithin(
      manager.dispatch({ timeLimitMinutes: 30, category: "auxiliary", reason: "recovery compaction refusal", type: "general", task: "run once" }, recoveryContext(root, { registry: true, auth: true }), undefined),
      "the dispatch after a refused recovery compaction",
      3_000,
    );
    assert.equal(prompts.length, 2, "no further recovery candidate follows the refusal");
    assert.equal(compactionDelegations, 0);
    assert.equal(result.episode.status, "failed");
    assert.equal(result.thread.status, "failed");
    assert.equal(result.thread.outcomeReason, WORKER_REQUEST_CONTRACT_ERROR);
    assert.deepEqual(result.warnings, [WORKER_REQUEST_CONTRACT_ERROR]);
    assert.equal(result.episode.requestedModel, "test/worker");
    assert.equal(result.episode.model, "backup/worker-2", "the accepted recovery request keeps its true attribution");
    assert.equal(result.episode.effort, "max");
    assert.equal(session.messages.filter((message) => message === toolResult).length, 1);
    const next = runtime.admit();
    assert.ok(next);
    assert.equal(next.snapshot.providers["luna-6"], undefined, "a refused action publishes no remembered provider");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a refused later startup request keeps the completed startup work and the accepted pair", { timeout: 4_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-startup-retention-"));
  try {
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    let prompts = 0;
    let promptAttempts = 0;
    let startupHandoffs = 0;
    let startupRefusals = 0;
    const toolResult = { role: "toolResult", toolCallId: "startup-call-1", toolName: "read", content: [{ type: "text", text: "retained startup tool output" }] };
    const session = {
      messages: [] as unknown[],
      model: { provider: "test", id: "worker", contextWindow: 10_000 },
      thinkingLevel: "off",
      workerReminderHandledToolResult: () => false,
      subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      async prompt(_text: string) {
        prompts++;
        const done = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ordinary work finished" }], usage: {} };
        session.messages.push(done);
        for (const listener of listeners) listener({ type: "message_end", message: done });
      },
      async setModel() {}, setThinkingLevel(level: string) { session.thinkingLevel = level; },
      async abort() {}, dispose() {}, getContextUsage() { return undefined; },
    };
    const internals = manager as unknown as {
      live: Map<string, typeof session>;
      openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session }>;
    };
    internals.openWorkerFor = async (args: any) => {
      args.observeSession(session);
      // A trusted worker extension completes one accepted startup request. It
      // runs a tool and answers before it sends a second request.
      args.requestContract.accept({ provider: "test", id: "worker" }, undefined, undefined, () => { startupHandoffs++; });
      const startupAnswer = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "startup work finished" }], usage: {} };
      session.messages.push(toolResult, startupAnswer);
      for (const listener of listeners) {
        listener({ type: "tool_execution_end", toolName: "read", result: toolResult, isError: false });
        listener({ type: "message_end", message: startupAnswer });
      }
      // The second startup request carries a drifted effort. The owner refuses it,
      // and Pi records an errored assistant message that carries no text.
      try {
        args.requestContract.accept({ provider: "test", id: "worker" }, "low", undefined, () => { startupHandoffs++; });
      } catch (error) {
        startupRefusals++;
        assert.equal((error as Error).message, WORKER_REQUEST_CONTRACT_ERROR);
      }
      session.messages.push({ role: "assistant", stopReason: "error", errorMessage: WORKER_REQUEST_CONTRACT_ERROR, content: [], usage: {} });
      bindFakeWorkerRequest(session, args.requestContract);
      // Count every ATTEMPT to prompt, outside the acceptance owner.
      const attempted = session.prompt.bind(session);
      session.prompt = async (text: string) => {
        promptAttempts++;
        await attempted(text);
      };
      internals.live.set(args.thread.id, session);
      return { session };
    };
    const ctx = {
      sessionManager: { getSessionId: () => "single-action" },
      cwd: root,
      hasUI: false,
      modelRegistry: {
        find(provider: string, id: string) { return provider === "test" && id === "worker" ? { provider, id } : undefined; },
        async getAvailable() { return []; },
        hasConfiguredAuth() { return true; },
      },
    } as unknown as ExtensionContext;
    const result = await settlesWithin(
      manager.dispatch({ ...TEST_ROUTE, type: "general", task: "completed startup work must survive" }, ctx, undefined),
      "the dispatch after a refused later startup request",
      3_000,
    );
    assert.equal(startupHandoffs, 1, "only the matching startup request reaches the provider");
    assert.equal(startupRefusals, 1);
    assert.equal(promptAttempts, 0, "the action starts no ordinary request after the refusal");
    assert.equal(prompts, 0, "no ordinary and no substitute request follows the refused request");
    assert.equal(result.episode.status, "failed");
    assert.equal(result.thread.status, "failed");
    assert.equal(result.thread.outcomeReason, WORKER_REQUEST_CONTRACT_ERROR);
    assert.deepEqual(result.warnings, [WORKER_REQUEST_CONTRACT_ERROR]);
    assert.equal(result.episode.requestedModel, "test/worker");
    assert.equal(result.episode.requestedEffort, "off");
    assert.equal(result.episode.model, "test/worker", "the accepted startup request keeps its true attribution");
    assert.equal(result.episode.effort, "off");
    assert.match(result.episodeText, /startup work finished/);
    assert.match(result.episodeText, /Slate route contract violation/);
    assert.equal(session.messages.filter((message) => message === toolResult).length, 1, "the completed startup tool result is retained");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a rejected worker opening keeps the accepted pair, both diagnostics, and the completed startup work", { timeout: 4_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "slate-rejected-open-retention-"));
  try {
    const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
    let prompts = 0;
    let startupHandoffs = 0;
    let startupRefusals = 0;
    const toolResult = { role: "toolResult", toolCallId: "startup-call-1", toolName: "read", content: [{ type: "text", text: "retained startup tool output" }] };
    const openingListeners = new Set<(event: Record<string, unknown>) => void>();
    const session = {
      messages: [] as unknown[],
      model: { provider: "test", id: "worker", contextWindow: 10_000 },
      thinkingLevel: "off",
      workerReminderHandledToolResult: () => false,
      subscribe(listener: (event: Record<string, unknown>) => void) { openingListeners.add(listener); return () => openingListeners.delete(listener); },
      async prompt() { prompts++; },
      async setModel() {}, setThinkingLevel(level: string) { session.thinkingLevel = level; },
      async abort() {}, dispose() {}, getContextUsage() { return undefined; },
    };
    const internals = manager as unknown as {
      live: Map<string, typeof session>;
      requestContracts: Map<string, WorkerRequestContract>;
      openWorkerFor(args: { thread: ThreadRecord }): Promise<{ session: typeof session }>;
    };
    internals.openWorkerFor = async (args: any) => {
      // The worker session exists and startup completes one accepted request.
      args.observeSession(session);
      args.requestContract.accept({ provider: "test", id: "worker" }, undefined, undefined, () => { startupHandoffs++; });
      const startupAnswer = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "startup work finished" }], usage: {} };
      session.messages.push(toolResult, startupAnswer);
      for (const listener of openingListeners) {
        listener({ type: "tool_execution_end", toolName: "read", result: toolResult, isError: false });
        listener({ type: "message_end", message: startupAnswer });
      }
      try {
        args.requestContract.accept({ provider: "test", id: "worker" }, "low", undefined, () => { startupHandoffs++; });
      } catch (error) {
        startupRefusals++;
        assert.equal((error as Error).message, WORKER_REQUEST_CONTRACT_ERROR);
      }
      // A separate startup handler then fails, so opening rejects. The real
      // opening path invalidates and removes the owner before it rethrows.
      args.requestContract.invalidate();
      internals.requestContracts.delete(args.thread.id);
      throw new Error("independent startup handler failed");
    };
    const ctx = {
      sessionManager: { getSessionId: () => "single-action" },
      cwd: root,
      hasUI: false,
      modelRegistry: {
        find(provider: string, id: string) { return provider === "test" && id === "worker" ? { provider, id } : undefined; },
        async getAvailable() { return []; },
        hasConfiguredAuth() { return true; },
      },
    } as unknown as ExtensionContext;
    const result = await settlesWithin(
      manager.dispatch({ ...TEST_ROUTE, type: "general", task: "a failed opening must report every fact" }, ctx, undefined),
      "the dispatch after a rejected worker opening",
      3_000,
    );
    assert.equal(startupHandoffs, 1);
    assert.equal(startupRefusals, 1);
    assert.equal(prompts, 0, "a rejected opening starts no ordinary request");
    assert.equal(result.episode.status, "failed");
    assert.equal(result.thread.status, "failed");
    assert.match(result.thread.outcomeReason ?? "", /independent startup handler failed/);
    assert.match(result.thread.outcomeReason ?? "", /Slate route contract violation/);
    assert.deepEqual(result.warnings, [WORKER_REQUEST_CONTRACT_ERROR], "the refusal is reported exactly once");
    assert.equal(result.episode.requestedModel, "test/worker");
    assert.equal(result.episode.model, "test/worker", "the accepted startup request keeps its true attribution");
    assert.equal(result.episode.effort, "off");
    assert.match(result.episodeText, /startup work finished/);
    assert.match(result.episodeText, /independent startup handler failed/);
    assert.match(result.episodeText, /Slate route contract violation/);
    assert.equal(internals.live.size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

function startFixture(t: TestContext, recovery: boolean | "cross-logical" = false, asyncThreadScheduling?: boolean, maxConcurrent = 1, appendEntry = (_kind: string, _data: unknown) => {}, clock?: import("../extension/worker-heartbeat.ts").HeartbeatClock) {
  const root = mkdtempSync(join(tmpdir(), "slate-start-"));
  const gates: Array<ReturnType<typeof startGate>> = [];
  const gate = () => { const created = startGate(); gates.push(created); return created; };
  const releaseGates = () => { for (const gate of gates) gate.release(); };
  gateCleanup.set(t, releaseGates);
  const ctx = recoveryContext(root, { registry: true, auth: true });
  const store = new SlateStore({ appendEntry } as unknown as ExtensionAPI);
  const base = recovery ? recoveryRuntime(recovery === "cross-logical") : fixtureRuntime();
  let validations = 0;
  const hooks = {
    opening: async (_observeAgain?: () => void) => {},
    readReviewFile: (file: string) => readFileSync(file, "utf8"),
    validation: async (): Promise<void | { ok: false; kind: "unavailable"; reason: string }> => {},
    closing: async (_report?: (operation: "worker extension shutdown" | "worker session disposal", error: unknown) => void) => {},
    route: async (_candidate: { provider: string }) => {},
    compress: false,
  };
  const workflow = asyncThreadScheduling === undefined ? undefined : { followUpIssues: false, routingRecommendations: false, asyncThreadScheduling };
  const manager = new ThreadManager(store, { maxConcurrent, workflow }, undefined, {
    ...base,
    planCompressor(snapshot) {
      const definition = base.policy?.ordinary.find(({ model }) => model === (recovery ? "luna-6" : "fixture"));
      const provider = definition?.preferredProvider;
      const route = hooks.compress && definition && provider ? { kind: "compressor" as const, logicalModel: definition.model,
        provider, model: definition.providers[provider]!, effort: definition.ratings[0]!.effort } : undefined;
      return route ? [route] : base.planCompressor(snapshot);
    },
    async validateVariant(ctx, candidate) {
      if (++validations === 3) {
        const rejection = await hooks.validation();
        if (rejection) return rejection;
      }
      await hooks.route(candidate);
      return base.validateVariant(ctx, candidate);
    },
  }, { enabled: true, maxRetries: 0, baseDelayMs: 0 }, {}, (file) => hooks.readReviewFile(file), clock ?? { now: () => 0, schedule: () => () => {} });
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const messages: unknown[] = [];
  const answer = (text: string, errorMessage?: string, cost?: number, totalTokens?: number) => {
    const message = { role: "assistant", stopReason: errorMessage ? "error" : "stop", errorMessage, content: [{ type: "text", text }],
      ...(cost === undefined && totalTokens === undefined ? {} : { usage: { ...(cost === undefined ? {} : { cost: { total: cost } }), totalTokens } }) };
    messages.push(message);
    for (const listener of listeners) listener({ type: "message_end", message });
  };
  let contract!: WorkerRequestContract;
  let reportCleanup: Parameters<typeof hooks.closing>[0];
  let workerReport!: (message: string) => void;
  let workerStep: ((label: string, longDescription: string) => void) | undefined;
  let ownsStep = false;
  let includedOperationFailure: string | undefined;
  let entries = 0;
  const session = {
    messages, model: { provider: "test", id: "worker", contextWindow: 10_000 }, thinkingLevel: "off",
    subscribe(listener: (event: Record<string, unknown>) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    async setModel(model: { provider: string; id: string; contextWindow: number }) { session.model = model; },
    setThinkingLevel(level: string) { session.thinkingLevel = level; },
    async settleManagedOperations() {},
    includedOperationFailure() { return includedOperationFailure; },
    resetIncludedOperationFailure() { includedOperationFailure = undefined; },
    async abort() {}, shutdownWorker: () => hooks.closing(reportCleanup),
    async sendCustomMessage() {},
    isWorkerStepCall(name: unknown, parent?: unknown) { return ownsStep && name === "slate_step" && parent === undefined; },
    prompt(): Promise<void> { return Promise.resolve(); },
  };
  const internals = manager as unknown as {
    live: Map<string, typeof session>;
    requestContracts: Map<string, WorkerRequestContract>;
    openWorkerFor(args: {
      thread: ThreadRecord;
      requestContract: WorkerRequestContract;
      observeSession(session: unknown): void;
      observeStartupFailure?(detail: string): void;
      onStep?(label: string): void;
      report(message: string): void;
      reportCleanup?: Parameters<typeof hooks.closing>[0];
    }): Promise<{ session: typeof session }>;
    semaphore: { active: number; waiters: unknown[]; acquire(): Promise<void>; release(): void };
    actionFinalizers: Map<string, Promise<void>>;
    independentStops: Map<string, AbortController>;
    dispatchAction(...args: [...Parameters<ThreadManager["dispatch"]>, publish?: (id: string) => void]): Promise<DispatchResult>;
  };
  const prompt = { run: async () => { answer("worker output"); } };
  session.prompt = async () => {
    entries++;
    return contract.accept(session.model, session.thinkingLevel === "off" ? undefined : session.thinkingLevel, undefined, prompt.run);
  };
  internals.openWorkerFor = async (args) => {
    contract = args.requestContract;
    reportCleanup = args.reportCleanup;
    workerReport = args.report;
    workerStep = args.onStep;
    internals.requestContracts.set(args.thread.id, contract);
    internals.live.set(args.thread.id, session);
    args.observeSession(session);
    try { await hooks.opening(() => args.observeSession(session)); }
    catch (error) {
      args.observeStartupFailure?.(String((error as Error).message));
      throw error;
    }
    return { session };
  };
  const opts = { ...TEST_ROUTE, timeLimitMinutes: Number(TEST_ROUTE.timeLimitMinutes), model: recovery ? undefined : TEST_ROUTE.model, effort: recovery ? undefined : TEST_ROUTE.effort, category: recovery ? "auxiliary" : undefined, type: "general" as const, task: "perform action", description: "Run the task.", longDescription: "Run the fixture to verify the result." };
  const dispatches: Promise<unknown>[] = [];
  function joinOnCleanup<T>(promise: Promise<T>): Promise<T> {
    dispatches.push(promise.then(() => {}, () => {}));
    return promise;
  }
  const start = (signal?: AbortSignal) => {
    const dispatch = manager.dispatchWithStart(opts, ctx, signal);
    joinOnCleanup(dispatch.start);
    joinOnCleanup(dispatch.terminal);
    return dispatch;
  };
  const refuse = () => contract.accept(session.model, "low", undefined, () => assert.fail("refusal reached handoff"));
  const countStartPublications = () => {
    const reports: string[] = [];
    const dispatch = internals.dispatchAction.bind(manager);
    internals.dispatchAction = (opts, ctx, signal, progress, publish) => dispatch(opts, ctx, signal, progress, (id) => {
      reports.push(id);
      publish?.(id);
    });
    return reports;
  };
  t.after(async () => {
    releaseGates();
    try { await settlesWithin(Promise.all([manager.disposeAll(), ...dispatches]), "start fixture cleanup"); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  const independent = async (options: DispatchOptions = opts) => {
    const action = await manager.dispatchIndependent(options, ctx);
    joinOnCleanup(action.terminal);
    return action;
  };
  const emit = (event: Record<string, unknown>) => { for (const listener of listeners) listener(event); };
  return { ctx, store, manager, hooks, session, opts, start, independent, prompt, answer, refuse, internals, gate, emit,
    joinOnCleanup, countStartPublications, timing: () => contract.timing!, entries: () => entries, report: (message: string) => workerReport(message),
    ownStep: () => { ownsStep = true; }, step: (label: string, longDescription = "") => workerStep?.(label, longDescription),
    includedFailure: (message: string) => { includedOperationFailure ??= message; } };
}

test("a worker transcript and task restore during an unfinished action without a duplicate snapshot", { timeout: 3000 }, async (t) => {
  const entries: { type: string; customType: string; data: unknown }[] = [];
  const f = startFixture(t, false, undefined, 1, (customType, data) => {
    entries.push({ type: "custom", customType, data: structuredClone(data) });
  });
  const held = f.gate();
  const contextFile = join(f.ctx.cwd, CONFIG_DIR_NAME, "slate", "episodes", "t9.e1.md");
  mkdirSync(join(contextFile, ".."), { recursive: true });
  writeFileSync(contextFile, "prior work");
  f.store.episodes.set("t9.e1", { id: "t9.e1", threadId: "t9", task: "earlier task", file: contextFile, status: "ok", createdAt: 1 });
  Object.assign(f.opts, { contextEpisodeIds: ["t9.e1"] });
  const ref = join(CONFIG_DIR_NAME, "slate", f.store.runtimeFolder, "threads", "2026-12-25T00-00-00-000Z_worker.jsonl");
  const file = join(f.ctx.cwd, ref);
  Object.assign(f.session, { sessionManager: { getSessionFile: () => file, getLeafId: () => null } });
  f.prompt.run = async () => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, "{}\n"); await held.hold(); f.answer("done"); };
  const dispatch = f.start();
  await held.entered;
  const restored = new SlateStore({} as ExtensionAPI);
  const restore = (sessionId: string) => restored.restore({ ...f.ctx, hasUI: true, ui: { notify() {} },
    sessionManager: { getSessionId: () => sessionId, getBranch: () => entries, getEntries: () => entries } } as unknown as ExtensionContext);
  restore("single-action");
  assert.equal(restored.threads.get("t1")?.status, "failed");
  const savedRef = ref.split("\\").join("/");
  assert.equal(restored.threads.get("t1")?.transcript, savedRef);
  assert.equal(restored.threads.get("t1")?.taskPrefixLength, (limitLine + "## Context from prior episodes (loaded by Slate)\n\nprior work\n\n## Action\n\n").length);
  assert(!JSON.stringify(entries).includes(f.opts.task), "snapshots do not copy the live task");
  const link = (newRef: string) => ({ type: "custom", customType: "slate-transcript-link", data: { id: "t1", sessionId: "single-action", ref: newRef } });
  entries.push(link("invalid reference"));
  restore("single-action");
  assert.equal(restored.threads.get("t1")?.transcript, savedRef, "an invalid reference cannot replace a valid link");
  entries.pop();
  entries.push(link(savedRef.replace("_worker", "_missing")));
  restore("single-action");
  assert.equal(restored.threads.get("t1")?.transcript, undefined, "a valid reference to a missing file is not restored");
  entries.pop();
  const snapshotThread = (entries.filter(e => e.customType === "slate-state").at(-1)!.data as ReturnType<SlateStore["snapshot"]>).threads[0]!;
  snapshotThread.sessionId = "earlier";
  restore("single-action");
  assert.equal(restored.threads.get("t1")?.sessionId, "earlier");
  assert.equal(restored.threads.get("t1")?.transcript, undefined, "the link and thread must have the same session");
  snapshotThread.sessionId = "single-action";
  assert.equal(entries.filter(e => e.customType === "slate-state").length, 2);
  restore("fork");
  assert.equal(restored.threads.get("t1")?.transcript, undefined);
  held.release();
  await dispatch.terminal;
});

test("a rejected early link write warns once and lets the worker finish", { timeout: 3000 }, async (t) => {
  const notices: string[] = [];
  const stderr = t.mock.method(console, "warn", () => {});
  let attempts = 0;
  const f = startFixture(t, false, undefined, 1, (kind) => {
    if (kind !== "slate-transcript-link") return;
    attempts++;
    throw new Error("link write refused");
  });
  f.hooks.opening = async (observeAgain) => { observeAgain!(); };
  Object.assign(f.ctx, { hasUI: true, ui: { notify: (notice: string) => notices.push(notice) } });
  const path = join(f.ctx.cwd, CONFIG_DIR_NAME, "slate", f.store.runtimeFolder, "threads", "2026-12-25T00-00-00-000Z_worker.jsonl");
  Object.assign(f.session, { sessionManager: { getSessionFile: () => path, getLeafId: () => null, getBranch: () => [] } });
  const result = await f.start().terminal;
  assert.equal(result.episode.status, "ok");
  assert.equal(f.entries(), 1);
  assert.equal(result.thread.transcript, undefined);
  assert.equal(attempts, 2);
  assert.deepEqual(result.thread.transcriptWarnings, ["Slate could not save the worker transcript link."]);
  assert.deepEqual(notices, ["slate: thread t1: save transcript link failed: link write refused."]);
  await f.manager.disposeAll("quit");
  assert.equal(stderr.mock.callCount(), 0, "blocking notices are not printed on quit");
});

test("a terminal state is durable before a held teardown close releases its slot", { timeout: 3000 }, async (t) => {
  let saved: ReturnType<SlateStore["snapshot"]> | undefined;
  const f = startFixture(t, false, undefined, 1, (kind, data) => {
    if (kind === "slate-state") saved = structuredClone(data) as typeof saved;
  });
  const work = f.gate(), closing = f.gate();
  f.prompt.run = async () => { f.answer("retained output"); await work.hold(); };
  f.hooks.closing = () => closing.hold();
  const dispatch = f.start();
  await work.entered;
  const teardown = f.manager.disposeAll("quit");
  work.release();
  await closing.entered;
  assert.equal(saved?.threads[0]?.status, "failed");
  assert.equal(f.manager.inspectionStatus(f.store.threads.get("t1")!), "running");
  closing.release();
  await Promise.allSettled([dispatch.terminal, teardown]);
  assert.equal(f.manager.inspectionStatus(f.store.threads.get("t1")!), "failed");
});

test("successful work keeps late worker cleanup warnings after restore", { timeout: 3000 }, async (t) => {
  const entries: { type: string; customType: string; data: unknown }[] = [];
  const f = startFixture(t, false, undefined, 1, (customType, data) => {
    entries.push({ type: "custom", customType, data: structuredClone(data) });
  });
  const closing = f.gate();
  f.hooks.closing = async () => {
    await closing.hold();
    throw new Error("post-summary close failed");
  };
  const dispatch = f.start();
  await closing.entered;
  const thread = f.store.threads.get("t1")!;
  assert.equal(thread.status, "successful");
  assert.equal(f.manager.inspectionStatus(thread), "running");
  assert.equal(f.store.episodes.get("t1.e1")?.status, "ok");
  closing.release();
  await assert.rejects(dispatch.terminal, /post-summary close failed/);
  const restored = new SlateStore({} as ExtensionAPI);
  restored.restore({ ...f.ctx,
    sessionManager: { getSessionId: () => "single-action", getBranch: () => entries, getEntries: () => entries },
  } as unknown as ExtensionContext);
  assert.deepEqual(restored.threads.get("t1")?.transcriptWarnings, ["Worker cleanup failed: post-summary close failed."]);
  assert.equal(f.manager.inspectionStatus(thread), "successful");
});

for (const failure of ["running save", "route refusal"] as const) {
  test(`a removed record retains its outcome after ${failure}`, { timeout: 3000 }, async (t) => {
    let record: ThreadRecord | undefined;
    const f = startFixture(t, false, undefined, 1, (kind, data) => {
      if (kind !== "slate-state") return;
      const live = (data as ReturnType<SlateStore["snapshot"]>).threads[0];
      if (live) record ??= f.store.threads.get(live.id);
      if (failure === "running save" && live?.status === "running") throw new Error("running save refused");
    });
    if (failure === "route refusal") f.hooks.validation = async () => ({
      ok: false, kind: "unavailable", reason: "route refused",
    });
    const result = await f.start().terminal.then(() => assert.fail("dispatch succeeded"), (error: Error) => error.message);
    assert.equal(f.store.threads.has("t1"), false);
    assert.equal(record?.status, "failed");
    assert.equal(failure === "route refusal" ? notStartedTime.trimStart() + "\n" + record?.outcomeReason : record?.outcomeReason + notStartedTime, result);
  });
}

function attachFixtureTranscript(f: ReturnType<typeof startFixture>, name = "worker") {
  const file = join(f.ctx.cwd, CONFIG_DIR_NAME, "slate", f.store.runtimeFolder, "threads", `2026-12-25T00-00-00-000Z_${name}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "worker", timestamp: new Date().toISOString(), cwd: f.ctx.cwd }) + "\n");
  Object.assign(f.session, { sessionManager: { getSessionFile: () => file, getLeafId: () => undefined } });
  return file;
}

function inspectRestoredSession(f: Pick<ReturnType<typeof startFixture>, "ctx">, history: SessionManager) {
  const sessionManager = {
    getSessionId: () => f.ctx.sessionManager.getSessionId(),
    getEntries: () => history.getEntries(),
    getBranch: () => history.getBranch(),
  };
  const ctx = { ...f.ctx, sessionManager } as ExtensionContext;
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  store.restore(ctx);
  return { ctx, store, manager: new ThreadManager(store, {}) };
}

test("restart omits final values for two active threads and keeps a finished thread", { timeout: 3000 }, async t => {
  const history = SessionManager.inMemory();
  const f = startFixture(t, false, undefined, 3, (kind, data) => {
    history.appendCustomEntry(kind, JSON.parse(JSON.stringify(data)));
  });
  const workers = [startFixture(t), startFixture(t), startFixture(t)];
  const gates = workers.map((worker, index) => {
    attachFixtureTranscript({ ...f, session: worker.session }, `worker-${index}`);
    const gate = f.gate();
    worker.prompt.run = async () => {
      worker.answer("Worker answer.", undefined, 0.01 + index / 100, 84_000 + index * 1000);
      await gate.hold();
    };
    return gate;
  });
  f.internals.openWorkerFor = async args => {
    const worker = workers[Number(args.thread.id.slice(1)) - 1]!;
    const opening = await worker.internals.openWorkerFor(args);
    worker.internals.live.delete(args.thread.id);
    f.internals.live.set(args.thread.id, opening.session);
    return opening;
  };
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const runs = [];
  for (const gate of gates) {
    runs.push(f.start());
    await settlesWithin(gate.entered, "the worker to report its live values");
    now += 1000;
  }
  gates[2]!.release();
  const finished = await settlesWithin(runs[2]!.terminal, "the third worker to finish");
  const restored = inspectRestoredSession(f, history);
  const dialog = transcriptCommands(t, restored);
  const live = transcriptCommands(t, f);
  for (const [id, expectedHeader] of [
    ["t1", "Slate thread t1 | Running | 0:03 | fixture/off | $0.0100 | 84k context"],
    ["t2", "Slate thread t2 | Running | 0:02 | fixture/off | $0.0200 | 85k context"],
  ] as const) {
    const thread = f.store.threads.get(id)!;
    assert.ok(f.manager.inspectionValues(thread).contextTokens);
    await live.open(id);
    await immediate();
    assert.equal(stripTerminalSequences(live.dialog?.render(80)[0] ?? ""), expectedHeader, `Live header for ${id}`);
    live.dialog?.handleInput("q");
    const saved = restored.store.threads.get(id)!;
    assert.equal(saved.status, "failed");
    assert.deepEqual(restored.manager.inspectionValues(saved), { costUsd: undefined, contextTokens: undefined });
    await dialog.open(id);
    await immediate();
    assert.equal(stripTerminalSequences(dialog.dialog?.render(80)[0] ?? ""), `Slate thread ${id} | Failed | fixture/off`);
    dialog.dialog?.handleInput("q");
  }
  const saved = restored.store.threads.get("t3")!;
  assert.equal(saved.status, "successful");
  assert.ok(finished.display);
  assert.deepEqual(restored.manager.inspectionValues(saved), { timeMs: finished.display.displayFinalTimeMs,
    costUsd: 0.03, contextTokens: 86_000 });
  for (const gate of gates) gate.release();
  await settlesWithin(Promise.all(runs.map(run => run.terminal)), "the two remaining workers to finish");
});

test("older dialog headers use episode reports without inventing a time or a selection", { timeout: 3000 }, async t => {
  const f = startFixture(t);
  const file = attachFixtureTranscript(f);
  const transcript = relative(f.ctx.cwd, file);
  const episodeFile = join(f.ctx.cwd, CONFIG_DIR_NAME, "slate", f.store.runtimeFolder, "episodes", "t1.e1.md");
  mkdirSync(dirname(episodeFile), { recursive: true });
  writeFileSync(episodeFile, "Old episode");
  const base = { sessionId: f.ctx.sessionManager.getSessionId(), name: "saved", type: "general", transcript,
    createdAt: 1, updatedAt: 2 } as const;
  f.store.threads.set("t1", { ...base, id: "t1", status: "successful", episodeId: "t1.e1", selectedModel: "selected" });
  f.store.threads.set("t2", { ...base, id: "t2", status: "failed", selectedEffort: "high" });
  f.store.episodes.set("t1.e1", { id: "t1.e1", threadId: "t1", task: "old", status: "ok", file: episodeFile, createdAt: 1,
    contextTokens: 1499, workerCostUsd: 0.0101, compressorCostUsd: 0.0202, compactionCostUsd: 0.0303 });
  const history = SessionManager.inMemory();
  history.appendCustomEntry("slate-state", f.store.snapshot());
  const restored = inspectRestoredSession(f, history);
  const dialog = transcriptCommands(t, restored);
  for (const [id, header] of [["t1", "Done | selected | $0.0606 | 1k context"], ["t2", "Failed | high"]]) {
    await dialog.open(id!);
    await immediate();
    assert.equal(stripTerminalSequences(dialog.dialog?.render(80)[0] ?? ""), `Slate thread ${id} | ${header}`);
    dialog.dialog?.handleInput("q");
  }
  restored.store.episodes.get("t1.e1")!.contextTokens = 0;
  await dialog.open("t1");
  await immediate();
  assert.equal(stripTerminalSequences(dialog.dialog?.render(80)[0] ?? ""), "Slate thread t1 | Done | selected | $0.0606");
});

test("validation drops each invalid saved final value by name and keeps other fields", () => {
  const record: ThreadRecord = { id: "t1", name: "saved", type: "general", status: "failed", createdAt: 1, updatedAt: 2,
    finalTimeMs: 1234.5, finalCostUsd: 0.0123, finalContextTokens: 84_000 };
  for (const [field, faults] of [
    ["finalTimeMs", [-1, NaN, "1234"]], ["finalCostUsd", [-1, Infinity, null]], ["finalContextTokens", [-1, 0.5, "84000"]],
  ] as const) {
    for (const fault of faults) {
      const repairs: string[] = [];
      const saved = sanitizeThreadRecord({ ...record, [field]: fault }, repairs);
      assert.equal(saved?.[field], undefined);
      assert.partialDeepStrictEqual(saved, { ...record, [field]: undefined });
      assert.deepEqual(repairs, [`thread t1: ignoring ${field} (${typeof fault})`]);
    }
  }
});

test("saved row context rounds counts and excludes zero and waiting values", () => {
  initTheme(undefined, false);
  const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
  for (const [count, expected] of [[999, "999"], [1000, "1k"], [1499, "1k"], [1500, "2k"], [0, ""], [undefined, ""]] as const) {
    const paint = (displayStatus: "successful" | "waiting") => renderCompactResult("thread", {
      details: { type: "general", displayStatus, usage: { contextTokens: count } },
    }, { expanded: false, threadDevMode: true }, theme).render(80).map(line => stripTerminalSequences(line).trim());
    assert.ok(paint("successful").includes(expected ? `general, ${expected} context` : "general"));
    assert.ok(paint("waiting").includes("general"));
    assert.doesNotMatch(paint("waiting").join("\n"), / context/u);
  }
});

function transcriptCommands(t: TestContext, f: Pick<ReturnType<typeof startFixture>, "ctx" | "store" | "manager">) {
  type Command = { handler(args: string, ctx: ExtensionCommandContext): Promise<void>; getArgumentCompletions?(prefix: string): { value: string }[] };
  const handlers = new Map<string, Command>(), notices: string[] = [];
  const editor = { setText() {}, getText: () => "", onSubmit() {} };
  let dialog: TranscriptDialog | undefined;
  let sessionId = f.ctx.sessionManager.getSessionId();
  const tui = {
    terminal: { rows: 20 }, getFocusedComponent: () => dialog ?? editor, requestRender() {},
    showOverlay(value: TranscriptDialog) { dialog = value; value.focused = true; return { hide() { dialog = undefined; } }; },
  } as unknown as TUI;
  const ctx = { ...f.ctx, mode: "tui", hasUI: true, isProjectTrusted: () => false, sessionManager: { getSessionId: () => sessionId },
    ui: { notify: (message: string) => notices.push(message), getEditorText: () => editor.getText(), getToolsExpanded: () => false,
      setWidget: (_key: string, factory: (tui: TUI, theme: { fg(color: string, text: string): string }) => void) =>
        factory(tui, { fg: (_color, text) => text }),
    },
  } as unknown as ExtensionCommandContext;
  initTheme("dark", false);
  const lifecycle = registerThreadTranscript({ registerCommand: (name: string, command: Command) => handlers.set(name, command) } as unknown as ExtensionAPI,
    f.store, () => f.manager);
  lifecycle.start(ctx);
  t.after(lifecycle.shutdown);
  return {
    list: () => handlers.get("threads")!.handler("", ctx), open: (id: string) => handlers.get("thread")!.handler(id, ctx),
    complete: () => handlers.get("thread")!.getArgumentCompletions!("").map(item => item.value), notices,
    setSessionId: (value: string) => { sessionId = value; },
    get dialog() { return dialog; },
  };
}

test("a stopped waiter is not active and the thread command says why", { timeout: 3000 }, async (t) => {
  const f = startFixture(t), work = f.gate(), waiting = deferred(), stop = new AbortController();
  const commands = transcriptCommands(t, f);
  f.prompt.run = async () => { await work.hold(); f.answer("done"); };
  const holder = f.start();
  await work.entered;
  const waiter = f.joinOnCleanup(f.manager.dispatch(f.opts, f.ctx, stop.signal, progress => {
    if (progress.displayStatus === "waiting") waiting.resolve();
  }));
  await waiting.promise;
  const record = f.store.threads.get("t2")!;
  assert.equal(f.manager.inspectionStatus(record), "queued");
  assert.equal(f.manager.occupancy().waiting, 1);
  await commands.list();
  assert.match(commands.notices.at(-1)!, /t2  Waiting/);
  await commands.open("t2");
  assert.match(commands.notices.at(-1)!, /waits for a free slot/);
  stop.abort();
  assert.equal(f.manager.occupancy().waiting, 0);
  assert.equal(f.manager.inspectionStatus(record), "cancelled");
  await commands.list();
  assert.doesNotMatch(commands.notices.at(-1)!, /t2/);
  await commands.open("t2");
  assert.equal(commands.notices.at(-1), "Thread t2 stopped while waiting.");
  assert.equal(commands.dialog, undefined);
  work.release();
  await holder.terminal;
  await assert.rejects(waiter, /cancelled before the action started/);
});

test("a refused effort saves its removal before close and reports the shutdown failure", { timeout: 3000 }, async (t) => {
  let saved: ReturnType<SlateStore["snapshot"]> | undefined;
  const f = startFixture(t, false, undefined, 1, (kind, data) => {
    if (kind === "slate-state") saved = structuredClone(data) as typeof saved;
  });
  const opening = f.gate(), closing = f.gate();
  f.hooks.opening = opening.hold;
  f.session.setThinkingLevel = () => { throw new Error("EFFORT REFUSED"); };
  f.hooks.closing = async () => {
    await closing.hold();
    f.report("slate: worker extension shutdown failed — SHUTDOWN BROKE");
  };
  const action = f.start();
  await opening.entered;
  const record = f.store.threads.get("t1")!;
  opening.release();
  await closing.entered;
  assert.deepEqual(saved?.threads, []);
  assert.equal(record.status, "failed");
  const reason = "Logical worker startup could not apply fixed effort: EFFORT REFUSED.";
  assert.equal(record.outcomeReason, reason);
  closing.release();
  await assert.rejects(action.terminal, /EFFORT REFUSED.*Lifecycle failures:.*SHUTDOWN BROKE/);
  assert.equal(record.outcomeReason, reason);
  assert.equal(f.entries(), 0);
});

test("a removed thread remains active until its slot is released", { timeout: 3000 }, async (t) => {
  const f = startFixture(t), opening = f.gate(), closing = f.gate();
  const commands = transcriptCommands(t, f);
  f.hooks.opening = opening.hold;
  f.hooks.validation = async () => ({ ok: false, kind: "unavailable", reason: "route refused" });
  f.hooks.closing = async () => { await closing.hold(); throw new Error("close failed"); };
  const action = f.start();
  await opening.entered;
  const record = f.store.threads.get("t1")!;
  opening.release();
  await closing.entered;
  assert.equal(f.store.threads.has("t1"), false);
  assert.deepEqual(f.manager.occupancy().running.map(thread => thread.id), ["t1"]);
  await commands.list();
  assert.match(commands.notices.at(-1)!, /t1  Running/);
  assert.deepEqual(commands.complete(), ["t1"]);
  commands.setSessionId("other session");
  await commands.list();
  assert.equal(commands.notices.at(-1), "No active threads.");
  assert.deepEqual(commands.complete(), []);
  await commands.open("t1");
  assert.equal(commands.notices.at(-1), "Thread t1 belongs to an earlier session.");
  commands.setSessionId("single-action");
  await commands.open("t1");
  await immediate();
  const dialog = commands.dialog!;
  const running = dialog.render(100).join("\n");
  assert.match(running, /Running/);
  assert.doesNotMatch(running, /route refused|no longer has this thread/);
  closing.release();
  await assert.rejects(action.terminal, /Worker cleanup failed: close failed\.\nVariant refused:[\s\S]*\nReason: route refused$/);
  assert.deepEqual(f.manager.occupancy().running, []);
  assert.equal(f.manager.inspectionStatus(record), "failed");
  assert.deepEqual(f.manager.inspectionWarnings(record), ["Worker cleanup failed: close failed."]);
  assert.equal(commands.dialog, dialog);
  dialog.read();
  const output = dialog.render(100).join("\n");
  assert.match(output, /Failed/);
  assert.match(output, /route refused/);
  assert.match(output, /Worker cleanup failed: close failed/);
  await commands.list();
  assert.equal(commands.notices.at(-1), "No active threads.");
  assert.deepEqual(commands.complete(), []);
});

function startGate() {
  const entered = deferred(), release = deferred();
  return { entered: entered.promise, release: () => release.resolve(), hold: () => { entered.resolve(); return release.promise; } };
}

test("split dispatch reports start only after validation and holds its slot through cleanup", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t);
  const opening = f.gate(), validation = f.gate(), task = f.gate(), closing = f.gate();
  const opens = t.mock.method(fs, "openSync");
  syncBuiltinESMExports();
  t.after(() => { opens.mock.restore(); syncBuiltinESMExports(); });
  Object.assign(f.hooks, { opening: opening.hold, validation: validation.hold, closing: closing.hold });
  f.prompt.run = async () => { await task.hold(); f.answer("worker output"); };
  const writes = t.mock.method(f.store.episodes, "set");
  const dispatchScope = new AsyncLocalStorage<string>();
  const releaseOwners: Array<string | undefined> = [];
  const release = f.internals.semaphore.release.bind(f.internals.semaphore);
  const releases = t.mock.method(f.internals.semaphore, "release", () => {
    releaseOwners.push(dispatchScope.getStore());
    release();
  });
  const first = dispatchScope.run("first", () => f.start());
  const events: string[] = [];
  void first.start.then(() => events.push("start"));
  void first.terminal.then(() => events.push("terminal"), () => events.push("error"));
  for (const gate of [opening, validation]) {
    await gate.entered;
    await nextTurn();
    assert.deepEqual(events, []);
    assert.equal(f.entries(), 0);
    gate.release();
  }
  await task.entered;
  assert.equal(await first.start, "t1");
  assert.equal(f.store.threads.get("t1")?.status, "running");
  assert.deepEqual(events, ["start"]);
  const controller = new AbortController();
  const waiting = dispatchScope.run("waiter", () => f.start(controller.signal));
  void waiting.start.then(() => events.push("waiter start decision"));
  const eventsAtRejection = waiting.terminal.then(() => assert.fail("queued dispatch must reject"), () => {
    events.push("waiter error");
    return [...events];
  });
  void eventsAtRejection.catch(() => {});
  const queued = t.mock.method(f.store, "save");
  await nextTurn();
  assert.equal(queued.mock.callCount(), 1);
  assert.equal(f.internals.semaphore.waiters.length, 1);
  controller.abort();
  task.release();
  await closing.entered;
  await nextTurn();
  assert.deepEqual(events, ["start"]);
  assert.equal(f.store.threads.get("t2")?.status, "queued");
  assert.equal(f.internals.semaphore.waiters.length, 1);
  assert.equal(releases.mock.callCount(), 0);
  closing.release();
  const firstResult = await first.terminal;
  assert.equal(firstResult.episode.status, "ok");
  await assert.rejects(waiting.terminal, /cancelled before the action started/);
  const observed = await eventsAtRejection;
  assert.deepEqual(observed.filter((event) => event.startsWith("waiter")), ["waiter start decision", "waiter error"]);
  assert.equal(await waiting.start, undefined);
  assert.equal(f.store.threads.has("t2"), false);
  assert.equal(f.entries(), 1);
  assert.equal(writes.mock.callCount(), 1);
  const episodePath = join(fs.realpathSync(f.ctx.cwd), CONFIG_DIR_NAME, "slate", f.store.runtimeFolder, "episodes", "t1.e1.md");
  assert.equal(opens.mock.calls.filter(({ arguments: [path] }) => path === episodePath).length, 1);
  assert.equal(f.store.episodes.size, 1);
  assert.equal(releases.mock.callCount(), 2);
  assert.deepEqual(releaseOwners, ["first", "waiter"]);
});

test("failure before any completed output keeps the category in the saved episode", { timeout: 2_000 }, async (t) => {
  const history = SessionManager.inMemory();
  const f = startFixture(t, true, undefined, 1, (kind, data) => { history.appendCustomEntry(kind, data); });
  f.prompt.run = async () => f.answer("", "Worker refused before giving a report.");
  const result = await f.start().terminal;
  assert.equal(result.episode.status, "failed");
  assert.equal(result.episode.category, "auxiliary");
  assert.match(result.episodeText, /Worker refused before giving a report/);
  const restored = inspectRestoredSession(f, history);
  assert.equal(restored.store.episodes.get(result.episode.id)?.category, "auxiliary");
});

test("split dispatch reports start even when the first prompt throws synchronously", { timeout: 2_000 }, async (t) => {
  const f = startFixture(t);
  const reports = f.countStartPublications();
  f.session.prompt = () => { throw new Error("synchronous prompt failure"); };
  const { start, terminal } = f.start();
  const result = await terminal;
  assert.equal(await start, result.thread.id);
  assert.equal(f.store.threads.get(result.thread.id), result.thread);
  assert.equal(result.episode.status, "failed");
  assert.equal(result.thread.outcomeReason, "The worker prompt threw without cancellation evidence.");
  assert.deepEqual(reports, [result.thread.id]);
});

for (const mode of ["invalid input", "running save", "startup failure", "route mismatch", "validator rejection"] as const) {
  test(`split dispatch settles no start before terminal: ${mode}`, { timeout: 2_000 }, async (t) => {
    const f = startFixture(t);
    if (mode === "invalid input") f.opts.task = "";
    let now = 2000;
    let errorDisplay: DisplayDetails | undefined;
    if (mode === "running save" || mode === "route mismatch") {
      t.mock.method(performance, "now", () => now);
      Object.assign(f.opts, { onErrorDisplay(details: DisplayDetails) { errorDisplay = details; } });
    }
    if (mode === "running save") {
      f.store.save = () => {
        if (f.store.threads.get("t1")?.status === "running") {
          now = 3200;
          throw new Error("running save failed");
        }
      };
    }
    if (mode === "startup failure") f.hooks.opening = async () => {
      f.answer("retained startup work");
      throw new Error("startup failed");
    };
    const close = f.gate();
    if (mode === "route mismatch") {
      f.hooks.closing = close.hold;
      f.hooks.validation = async () => { now = 3200; f.session.model.id = "wrong"; };
    }
    if (mode === "validator rejection") f.hooks.validation = async () => {
      assert.equal(f.session.model.id, "worker");
      assert.equal(f.session.thinkingLevel, "off");
      return { ok: false, kind: "unavailable", reason: "final validation refused the configured route" };
    };
    let dispatchError: unknown;
    const dispatch = f.internals.dispatchAction.bind(f.manager);
    f.internals.dispatchAction = async (...args) => {
      try { return await dispatch(...args); }
      catch (error) { dispatchError = error; throw error; }
    };
    const { start, terminal } = f.start();
    const decisions: Array<string | undefined> = [];
    void start.then((decision) => decisions.push(decision));
    if (mode === "route mismatch") {
      try {
        await close.entered;
        now = 9000;
      } finally { close.release(); }
    }
    if (mode === "startup failure") {
      const result = await terminal;
      assert.deepEqual(decisions, [undefined]);
      assert.equal(result.episode.status, "failed");
      assert.match(result.episodeText, /retained startup work/);
      assert.match(result.thread.outcomeReason ?? "", /startup failed/);
    } else {
      await assert.rejects(terminal, (error: unknown) => {
        assert.deepEqual(decisions, [undefined]);
        assert.ok(error instanceof Error);
        assert.equal(error, dispatchError);
        assert.match(String(error), {
          "invalid input": /task must be a non-empty string/,
          "running save": /running save failed.*Nothing ran/,
          "route mismatch": /did not apply physical route/,
          "validator rejection": /Variant refused: fixture \| test \| worker \| off\.\n[^\n]+\nReason: final validation refused the configured route$/,
        }[mode]);
        return true;
      });
      assert.equal(f.store.threads.size, 0);
    }
    if (mode === "running save" || mode === "route mismatch") assert.equal(errorDisplay?.displayFinalTimeMs, 1200);
    assert.equal(await start, undefined);
    assert.equal(f.entries(), 0);
  });
}

for (const mode of ["caller", "teardown", "local refusal"] as const) {
  test(`split dispatch withholds start during final validation: ${mode}`, { timeout: 2_000 }, async (t) => {
    const f = startFixture(t);
    const gate = f.gate();
    f.hooks.validation = gate.hold;
    const controller = new AbortController();
    const { start, terminal } = f.start(controller.signal);
    await gate.entered;
    let teardown: Promise<void> | undefined;
    if (mode === "caller") controller.abort();
    if (mode === "teardown") teardown = f.manager.disposeAll();
    if (mode === "local refusal") assert.throws(f.refuse, { message: WORKER_REQUEST_CONTRACT_ERROR });
    gate.release();
    if (mode === "local refusal") {
      const result = await terminal;
      assert.equal(result.episode.status, "failed");
      assert.deepEqual(result.warnings, [WORKER_REQUEST_CONTRACT_ERROR]);
    } else if (mode === "caller") {
      const result = await terminal;
      assert.equal(result.episode.status, "failed");
      assert.equal(result.thread.outcomeReason, "aborted before worker start");
      assert.equal(result.thread.actionUsedMs, null);
    } else {
      await assert.rejects(terminal, /cancelled during session teardown/);
      assert.equal(f.store.episodes.size, 0);
    }
    assert.equal(await start, undefined);
    assert.equal(f.entries(), mode === "local refusal" ? 1 : 0);
    await teardown;
  });
}

function setTeardownFlagWithoutClearingLiveSession(manager: ThreadManager) {
  // Real teardown sets this flag and clears the live map in the same turn.
  (manager as unknown as { teardownStarted: boolean }).teardownStarted = true;
}

for (const mode of ["caller during route capture", "teardown with live session", "replaced live session"] as const) {
  test(`split dispatch withholds start for ${mode}`, { timeout: 2_000 }, async (t) => {
    const f = startFixture(t);
    const controller = new AbortController();
    const captureEvents: string[] = [];
    f.hooks.validation = async () => {
      if (mode === "caller during route capture") {
        const model = f.session.model;
        Object.defineProperty(f.session, "model", {
          configurable: true,
          get() {
            Object.defineProperty(f.session, "model", { value: model, writable: true, configurable: true });
            captureEvents.push("abort");
            controller.abort();
            return model;
          },
        });
      } else if (mode === "teardown with live session") {
        setTeardownFlagWithoutClearingLiveSession(f.manager);
        assert.equal(f.internals.live.get("t1"), f.session);
      } else {
        f.internals.live.set("t1", { ...f.session, async shutdownWorker() {} });
      }
    };
    const prompt = f.session.prompt;
    f.session.prompt = async () => {
      captureEvents.push("prompt");
      if (mode === "teardown with live session") await prompt();
    };
    const { start, terminal } = f.start(controller.signal);
    await assert.rejects(terminal, mode === "caller during route capture" ? /cancelled by the caller/ : /cancelled during session teardown/);
    assert.equal(f.store.episodes.size, 0);
    assert.deepEqual(captureEvents, mode === "caller during route capture" ? ["abort"] : []);
    assert.equal(await start, undefined);
  });
}

for (const mode of ["caller", "teardown"] as const) {
  test(`split dispatch enters prompt before start observer requests ${mode}`, { timeout: 2_000 }, async (t) => {
    const f = startFixture(t);
    const task = f.gate(), closing = f.gate();
    f.prompt.run = task.hold;
    f.hooks.closing = closing.hold;
    const controller = new AbortController();
    let finished = false;
    const { start, terminal } = f.start(controller.signal);
    let terminalSettled = false;
    void terminal.then(() => { terminalSettled = true; }, () => { terminalSettled = true; });
    let shutdown: Promise<void> | undefined;
    const observer = start.then((id) => {
      assert.equal(f.entries(), 1);
      assert.equal(id, "t1");
      if (mode === "caller") controller.abort();
      else shutdown = f.manager.disposeAll().then(() => { finished = true; });
    });
    await observer;
    const record = f.store.threads.get("t1");
    task.release();
    await closing.entered;
    await nextTurn();
    assert.equal(finished, false);
    assert.equal(terminalSettled, false, "terminal must wait for worker shutdown");
    closing.release();
    await assert.rejects(terminal, mode === "caller" ? /was cancelled by the caller/ : /was cancelled during session teardown/);
    await shutdown;
    assert.equal(await start, "t1");
    assert.ok(record);
    assert.equal(f.store.threads.get("t1"), record);
    assert.equal(record.status, "cancelled");
  });
}

test("split dispatch does not join a throwing or pending start observer", { timeout: 2_000 }, async (t) => {
  const f = startFixture(t);
  const { start, terminal } = f.start();
  const observerError = new Error("observer failed");
  const rejected = assert.rejects(start.then(() => { throw observerError; }), (error) => error === observerError);
  const entered = deferred();
  void start.then(() => { entered.resolve(); return new Promise(() => {}); });
  const second = f.start();
  await Promise.all([rejected, entered.promise]);
  assert.equal((await terminal).episode.status, "ok");
  assert.equal((await second.terminal).thread.id, "t2");
  assert.equal(await second.start, "t2");
});

test("split dispatch preserves the original rejection for a late consumer", { timeout: 4_000 }, () => {
  const source = `
    import assert from 'node:assert/strict';
    import { ThreadManager } from ${JSON.stringify(new URL("../extension/threads.ts", import.meta.url).href)};
    const error = new Error('original error');
    const { start, terminal } = new ThreadManager({}, {}).dispatchWithStart({ timeLimitMinutes: 30, get task() { throw error; } }, {}, undefined);
    await new Promise(setImmediate);
    await assert.rejects(terminal, (actual) => actual === error);
    assert.equal(await start, undefined);
  `;
  const child = spawnSync(process.execPath, ["--unhandled-rejections=strict", "--input-type=module", "--eval", source], { timeout: 3_000, encoding: "utf8" });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

function lookupDispatch(f: ReturnType<typeof startFixture>) {
  const tools = new Map<string, ToolDefinition>();
  const pi = {
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    getAllTools: () => [...tools.values()],
    getActiveTools: () => [...tools.keys()],
  } as unknown as ExtensionAPI;
  registerSlateTools(pi, f.store, () => f.manager);
  createThreadLookupTools(pi, f.store, () => f.manager).setEnabled(true);
  const invoke = async (name: string, params: object, signal?: AbortSignal) => {
    const { content, details, isError } = await tools.get(name)!.execute("lookup", params, signal, undefined, f.ctx as ExtensionToolContext);
    return { isError, content: content.map(block => { assert.equal(block.type, "text"); return block; }),
      details: details as Partial<{ status: string; episodeId: string; complete: boolean }> };
  };
  return { status: (id = "t1") => invoke("thread_status", { id }), result: (id = "t1") => invoke("thread_result", { id }),
    list: () => invoke("threads", {}), dispatch: (signal?: AbortSignal) => invoke("thread", f.opts, signal) };
}

for (const scenario of ["limit", "terminal save error", "caller stop", "below limit", "quoted rule", "error below limit",
  "close error at limit", "close error below limit", "close error with time", "running after limit"] as const) {
  test(`saved limit controls the long work result line: ${scenario}`, { timeout: 3000 }, async t => {
    const notice = "If no work is left, check the result and do not repeat the work. If work is left, check the rule for long work before a worker continues it.";
    const clock = actionClock();
    const error = scenario === "terminal save error" || scenario === "error below limit";
    const closeError = scenario.startsWith("close error");
    const reached = ["limit", "terminal save error", "caller stop", "close error at limit", "running after limit"].includes(scenario);
    const time = reached ? "Used time: 1 minute 0 seconds. Time limit: 1 minute. The action reached its time limit."
      : "Used time: 0 minutes 59 seconds. Time limit: 1 minute.";
    const f = startFixture(t, false, undefined, 1, (_kind, snapshot) => {
      if (error && (snapshot as ReturnType<SlateStore["snapshot"]>).threads.some(thread => thread.episodeId)) {
        throw new Error("terminal state save failed");
      }
    }, clock);
    f.opts.timeLimitMinutes = 1;
    const caller = new AbortController();
    const lookup = lookupDispatch(f);
    const held = f.gate();
    if (closeError) {
      f.hooks.closing = async () => { throw new Error(scenario === "close error with time" ? `close failed. ${time}` : "close failed"); };
    }
    const report = scenario === "quoted rule" ? "The action reached its time limit. " + notice : "complete report";
    f.prompt.run = async () => {
      f.answer(report);
      clock.set(reached ? 60_000 : 59_999);
      if (scenario === "caller stop") {
        clock.fire();
        caller.abort();
      } else {
        if (scenario === "running after limit") {
          f.timing().checkDeadline();
          await held.hold();
        }
        f.timing().normalEnd();
      }
    };
    const count = (result: Awaited<ReturnType<typeof lookup.result>>) =>
      result.content.flatMap(block => block.text.split("\n")).filter(line => line === notice).length;
    const dispatched = lookup.dispatch(caller.signal);
    if (scenario === "running after limit") {
      await held.entered;
      try {
        assert.equal(f.store.threads.get("t1")?.actionLimitReached, true);
        const status = await lookup.status();
        assert.equal(status.details.status, "running");
        assert.equal(status.details.complete, false);
        assert.ok(status.content.every(block => !block.text.includes(notice)));
      } finally { held.release(); }
    }
    const result = await dispatched;
    assert.equal(count(result), reached ? 1 : 0);
    if (error || closeError) {
      assert.equal(result.isError, true);
      assert.equal(result.details.episodeId, "t1.e1");
      const text = result.content[0]!.text;
      assert.match(text, closeError ? /close failed/ : /terminal state save failed/);
      assert.ok(text.includes(time), text);
      assert.equal(text.split("Used time:").length, 2);
      assert.equal(text.split("Time limit:").length, 2);
    } else {
      assert.equal(count(await lookup.result()), reached ? 1 : 0);
      assert.equal(count(await lookup.status()), 0);
      const episode = f.store.episodes.get("t1.e1")!;
      const episodeText = readFileSync(episode.file, "utf8");
      assert.equal(episodeText.split("\n").includes(notice), false);
      if (scenario === "quoted rule") assert.ok(episodeText.includes(report));
    }
  });
}

test("the long work result line stays out of the compressor and the next worker prompt", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  const lookup = lookupDispatch(f);
  const sentences = [
    "If no work is left, check the result and do not repeat the work.",
    "If work is left, check the rule for long work before a worker continues it.",
  ];
  const notice = sentences.join(" ");
  const absentText = ["If no work is left, check the result", sentences[1]!];
  f.opts.timeLimitMinutes = 1;
  f.hooks.compress = true;
  const compressionInputs: unknown[] = [];
  Object.assign(f.ctx.modelRegistry, { streamSimple(_model: unknown, context: unknown) {
    compressionInputs.push(context);
    return { async result() {
      return { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Compressed worker report." }] };
    } };
  } });
  f.prompt.run = async () => {
    f.answer("First worker report.", undefined, 0.1);
    clock.set(60_000);
    f.timing().normalEnd();
  };
  const first = await lookup.dispatch();
  assert.ok(first.content[0]!.text.split("\n").includes(notice));
  assert.equal(compressionInputs.length, 1);
  for (const text of absentText) assert.equal(JSON.stringify(compressionInputs[0]).includes(text), false, text);
  let laterPrompt: string | undefined;
  const prompt = f.session.prompt;
  Object.assign(f.session, { async prompt(text: string) {
    laterPrompt = text;
    await prompt();
  } });
  f.hooks.compress = false;
  f.prompt.run = async () => { f.answer("Next worker report."); };
  Object.assign(f.opts, { contextEpisodeIds: ["t1.e1"], context: ["t1.e1"] });
  await lookup.dispatch();
  assert.ok(laterPrompt?.includes("Compressed worker report."));
  for (const text of absentText) assert.equal(laterPrompt!.includes(text), false, text);
});

for (const [label, total] of [["absent", undefined], ["invalid", "1"], ["zero", 0], ["positive", 0.125]] as const) {
  test(`lookup reports optional worker tool cost: ${label}`, { timeout: 3_000 }, async t => {
    const f = startFixture(t), lookup = lookupDispatch(f);
    f.prompt.run = async () => {
      f.emit({ type: "tool_execution_end", toolName: "read", isError: false,
        result: { content: [], ...(total === undefined ? {} : { usage: { cost: { total } } }) } });
      f.answer("Finished.");
    };
    await f.start().terminal;
    const { content: [facts] } = await lookup.result();
    assert.ok(facts);
    const expected = typeof total === "number" ? `Worker tools: cost in US dollars ${total}.` : "No worker tool reported a valid cost.";
    assert.ok(facts.text.split("\n").includes(expected));
    assert.equal(facts.text.includes("slate: ignored invalid worker tool cost from read."), label === "invalid");
  });
}

test("lookup returns running and terminal states without waiting for cleanup", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t), lookup = lookupDispatch(f);
  const prompt = f.gate(), close = f.gate();
  f.prompt.run = async () => { await prompt.hold(); f.answer("worker output"); };
  f.hooks.closing = close.hold;
  const first = f.start();
  await prompt.entered;
  assert.equal((await lookup.result()).content[0]?.text, "No result is ready yet. State: running.");
  assert.equal((await lookup.status()).details.complete, false);
  const queued = deferred();
  const save = f.store.save.bind(f.store);
  t.mock.method(f.store, "save", () => {
    save();
    if (f.store.threads.get("t2")?.status === "queued") queued.resolve();
  });
  const abort = new AbortController(), waiting = f.start(abort.signal);
  await queued.promise;
  assert.equal((await lookup.result("t2")).content[0]?.text, "No result is ready yet. State: queued.");
  assert.partialDeepStrictEqual((await lookup.status("t2")).details, { status: "queued", complete: false });
  abort.abort();
  prompt.release();
  await close.entered;
  const { details } = await lookup.status();
  assert.equal(details.status, "successful");
  assert.equal(details.episodeId, "t1.e1");
  assert.equal(details.complete, false);
  assert.match((await lookup.list()).content[0]!.text, /t1[^\n]*successful/);
  assert.equal((await lookup.result()).content[0]?.text, "No result is ready yet. State: successful.");
  close.release();
  const ended = await first.terminal;
  const result = await lookup.result();
  assert.equal(result.details.status, "successful");
  assert.equal(result.content[1]?.text, ended.episodeText);
  assert.equal((await lookup.status()).details.complete, true);
  assert.deepEqual(await lookup.result(), result);
  await assert.rejects(waiting.terminal, /cancelled before/);
  await assert.rejects(async () => lookup.result("t2"), /^Error: Unknown thread ID in this session\.$/);
});

for (const phase of ["action", "shutdown"] as const) {
  test(`lookup retains an ordinary worker report from ${phase}`, { timeout: 3_000 }, async (t) => {
    const f = startFixture(t), lookup = lookupDispatch(f);
    const gate = f.gate();
    let report!: (message: string) => void;
    const open = f.internals.openWorkerFor;
    f.internals.openWorkerFor = (args) => { report = args.report; return open(args); };
    const warning = `Ordinary worker warning during ${phase}`;
    const publish = async () => { await gate.hold(); report(warning); };
    if (phase === "action") {
      f.prompt.run = async () => { await publish(); f.answer("worker output"); };
    } else f.hooks.closing = publish;

    const dispatch = f.joinOnCleanup(lookup.dispatch());
    await gate.entered;
    assert.partialDeepStrictEqual((await lookup.status()).details, {
      status: phase === "action" ? "running" : "successful", complete: false,
    });
    gate.release();
    const original = await dispatch;
    assert.partialDeepStrictEqual(original.details, { threadId: "t1", status: "ok", warnings: [warning] });
    assert.ok(original.content[0]?.text.includes(warning));
    const finished = await lookup.result();
    assert.equal(finished.details.complete, true);
    assert.ok(finished.content[0]?.text.includes(`Worker warnings:\n${warning}`), "finished result preserves the ordinary warning");
    assert.deepEqual(await lookup.result(), finished);
  });
}

test("lookup completes a retained terminal record when worker shutdown rejects", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t), lookup = lookupDispatch(f);
  const close = f.gate();
  f.hooks.closing = async () => { await close.hold(); throw new Error("shutdown test failure"); };
  const { terminal } = f.start();
  await close.entered;
  assert.equal((await lookup.status()).details.complete, false);
  close.release();
  await assert.rejects(terminal, /shutdown test failure/);
  const final = await lookup.result();
  assert.equal((await lookup.status()).details.complete, true);
  assert.equal(final.details.status, "successful");
  assert.match(final.content[0]!.text, /Worker cleanup failed: shutdown test failure/);
  assert.deepEqual(await lookup.result(), final);
});

test("split dispatch keeps its start report when the terminal save fails", { timeout: 2_000 }, async (t) => {
  const f = startFixture(t);
  const task = f.gate();
  f.store.currentChange = "change-20261008T000000Z-" + "0".repeat(32);
  mkdirSync(join(f.ctx.cwd, "slate-changes", f.store.currentChange), { recursive: true });
  f.prompt.run = async () => { await task.hold(); f.answer("worker output"); };
  const { start, terminal } = f.start();
  assert.equal(await start, "t1");
  assert.equal(f.store.actionTemporaryOwners.size, 1);
  const [temporary] = f.store.actionTemporaryOwners;
  writeFileSync(join(temporary!.path, "retained.txt"), "evidence");
  const record = f.store.threads.get("t1");
  const lookup = lookupDispatch(f);
  f.store.save = () => { throw new Error("terminal save failed"); };
  task.release();
  await assert.rejects(terminal, /stored episode t1\.e1, but could not save its thread record: terminal save failed/);
  await f.manager.disposeAll();
  assert.equal(await start, "t1");
  assert.ok(record);
  assert.equal(f.store.threads.get("t1"), record);
  assert.equal(f.store.episodes.size, 1);
  assert.equal((await lookup.status()).details.complete, true);
  const result = await lookup.result();
  assert.equal(result.details.status, "successful");
  assert.equal(result.content[1]?.type, "text");
  assert.match(result.content[0]!.text, /Slate kept action temporary folder .*ENOTEMPTY/);
  assert.doesNotMatch(result.content[0]!.text, /saved|survive/i);
});

test("split dispatch keeps the same start decision across recovery", { timeout: 2_000 }, async (t) => {
  const clock = actionClock();
  const f = startFixture(t, "cross-logical", undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  initTheme(undefined, false);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date(2026, 5, 12, 9, 20) });
  const recovery = f.gate();
  const reports = f.countStartPublications();
  attachFixtureTranscript(f);
  const commands = transcriptCommands(t, f);
  const stepResult = { role: "toolResult", toolName: "slate_step", toolCallId: "recover-step",
    content: [{ type: "text", text: "STEP-RECOVERY-RESULT" }] };
  f.ownStep();
  f.hooks.route = async ({ provider }) => {
    if (provider !== "backup") return;
    const index = f.session.messages.indexOf(stepResult);
    if (index >= 0) f.session.messages.splice(index, 1);
  };
  const subscribe = f.session.subscribe;
  let emit!: Parameters<typeof subscribe>[0];
  f.session.subscribe = (listener) => { emit = listener; return subscribe(listener); };
  f.prompt.run = async () => {
    if (f.entries() === 1) {
      const step = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "slate_step",
        id: stepResult.toolCallId, arguments: { label: "STEP-RECOVERY-LABEL", longDescription: "Check the step after recovery." } }] };
      f.session.messages.push(step, stepResult);
      emit({ type: "message_end", message: step });
      emit({ type: "tool_execution_end", toolName: stepResult.toolName, result: stepResult, isError: false });
      emit({ type: "message_end", message: stepResult });
      f.session.messages[f.session.messages.indexOf(stepResult)] = structuredClone(stepResult);
      emit({ type: "agent_end", willRetry: true });
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 0, errorMessage: "temporary timeout" });
      emit({ type: "agent_end", willRetry: false });
      emit({ type: "auto_retry_end", success: false, attempt: 1 });
      clock.set(40_000);
      f.answer("", "temporary timeout", 0.01, 31_000);
    } else {
      const compact = { type: "compaction_end", result: { usage: { cost: { total: 0.02 } } } };
      emit(compact);
      emit(compact);
      emit({ type: "tool_execution_start", toolName: "read", args: { path: "backup.txt" } });
      await recovery.hold();
      clock.set(59_000);
      f.answer("recovered", undefined, 0.03, 84_000);
    }
  };
  const updates: Array<Parameters<NonNullable<Parameters<ToolDefinition["execute"]>[3]>>[0]> = [];
  let tool!: ToolDefinition;
  let split!: ReturnType<ThreadManager["dispatchWithStart"]>;
  f.manager.dispatch = (...args) => {
    split = f.manager.dispatchWithStart(...args);
    return split.terminal;
  };
  registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI,
    f.store, () => f.manager);
  const output = f.joinOnCleanup(Promise.resolve(tool.execute("row", f.opts, undefined, update => updates.push(update), f.ctx as ExtensionToolContext)));
  const row = new ToolExecutionComponent("thread", "row", f.opts, {}, tool, { requestRender() {} } as never, "/tmp");
  const facts = () => row.render(120).map(line => stripTerminalSequences(line).trim()).find(line => line.startsWith("luna-6/max"));
  try {
    const first = await Promise.race([recovery.entered.then(() => "entered backup"), output.then(() => "ended early")]);
    assert.equal(first, "entered backup");
    assert.equal(await split.start, "t1");
    assert.equal(f.session.model.provider, "backup");
    assert.equal(f.session.thinkingLevel, "low");
    now = 1000;
    t.mock.timers.tick(1000);
    row.updateResult({ ...updates.at(-1)!, isError: false }, true);
    assert.match(stripTerminalSequences(row.render(80).join("\n")), /Tool: read/u);
    assert.equal(facts(), "luna-6/max, $0.0300, 31k context, started at: 09:20, time limit at: 09:21 (1 minute)");
    await commands.open("t1");
    await immediate();
    assert.equal(stripTerminalSequences(commands.dialog?.render(80)[0] ?? ""),
      "Slate thread t1 | Running | 0:01 | luna-6/max | $0.0300 | 31k context");
  } finally { recovery.release(); }
  const saved = JSON.parse(JSON.stringify(await output));
  row.updateResult({ ...saved, isError: saved.isError ?? false }, false);
  assert.equal(facts(), "luna-6/max, $0.0600, 84k context, started at: 09:20, time limit at: 09:21 (1 minute), total time: 0:01");
  commands.dialog?.read();
  assert.equal(stripTerminalSequences(commands.dialog?.render(80)[0] ?? ""),
    "Slate thread t1 | Done | 0:01 | luna-6/max | $0.0600 | 84k context");
  const { start, terminal } = split;
  const result = await terminal;
  assert.equal(result.episode.status, "ok");
  assert.equal(result.episode.model, "backup/worker-2");
  assert.equal(result.thread.actionUsedMs, 59_000);
  assert.partialDeepStrictEqual(result.display, {
    displaySelectedModel: "luna-6", displaySelectedEffort: "max", displayTotalCost: "$0.0600", displayContextTokens: 84_000,
  });
  assert.equal(result.episode.workerCostUsd, 0.04);
  assert.equal(result.episode.compactionCostUsd, 0.02);
  assert.equal(f.entries(), 2);
  assert.equal(await start, result.thread.id);
  assert.deepEqual(reports, [result.thread.id]);
  assert.doesNotMatch(result.episodeText, /STEP-RECOVERY-|slate_step/);
  assert.deepEqual(result.warnings, []);
});

for (const scenario of ["success", "success with async scheduling", "success with scheduling off", "abort before", "abort before with scheduling off", "abort before with async scheduling", "abort after", "abort after with scheduling off", "abort after with async scheduling", "failed episode", "failed episode with retained work"] as const) {
  test(`registered thread tool waits through the task and keeps progress, results and cancellation: ${scenario}`, { timeout: 3_000 }, async (t) => {
    const setting = scenario.endsWith("scheduling off") ? false : scenario.endsWith("with async scheduling") ? true : undefined;
    const mode = scenario.startsWith("success") ? "success" : scenario.startsWith("abort after") ? "abort after" : scenario.startsWith("abort before") ? "abort before" : scenario;
    const f = startFixture(t, false, setting);
    const task = f.gate(), closing = f.gate();
    const hasRetainedWork = mode === "failed episode with retained work";
    const failsWithEpisode = mode === "failed episode" || hasRetainedWork;
    const completesWithEpisode = mode === "success" || failsWithEpisode;
    if (completesWithEpisode) f.hooks.closing = closing.hold;
    f.prompt.run = async () => {
      await task.hold();
      if (mode === "success") f.answer("worker output");
      if (hasRetainedWork) f.answer("completed worker output");
      if (failsWithEpisode) f.answer("", "worker refused the task");
    };
    let tool!: ToolDefinition;
    registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI, f.store, () => f.manager);
    const controller = new AbortController();
    if (mode === "abort before") controller.abort();
    const updates: unknown[] = [];
    let settled = false;
    const result = f.joinOnCleanup(Promise.resolve(tool.execute(
      "call", f.opts, controller.signal, (update) => updates.push(update.details), f.ctx as ExtensionToolContext,
    )));
    void result.then(() => { settled = true; }, () => { settled = true; });
    if (mode !== "abort before") {
      const first = await Promise.race([task.entered.then(() => "worker entered"),
        result.then(() => "tool returned", (error: Error) => `tool rejected: ${error.message}`)]);
      assert.equal(first, "worker entered", "the tool dispatches before returning a result");
      await nextTurn();
      assert.equal(settled, false);
      assert.ok(updates.length > 0);
      for (const update of updates) assert.partialDeepStrictEqual(update, { done: false, threadId: "t1" });
      if (mode === "abort after") controller.abort();
      task.release();
    }
    if (completesWithEpisode) {
      await closing.entered;
      await nextTurn();
      assert.equal(settled, false, "tool result must wait for worker shutdown");
      for (const update of updates) assert.partialDeepStrictEqual(update, { done: false, threadId: "t1" });
      closing.release();
      const output = await result;
      const status = mode === "success" ? "ok" : "failed";
      if (mode === "success") assert.notEqual(output.isError, true);
      assert.partialDeepStrictEqual(output.details, { episodeId: "t1.e1", status, displayStatus: status === "ok" ? "successful" : "failed" });
      assert.partialDeepStrictEqual(updates.at(-1), { done: true, threadId: "t1", status });
      assert.partialDeepStrictEqual(output.details, { displayAnswer: mode === "success" ? "worker output" : hasRetainedWork ? "completed worker output" : "" });
      assert.ok(!Object.hasOwn(output.details as object, "displayPreview"));
      const body = output.content[0]?.type === "text" ? output.content[0].text : "";
      const cost = /^Cost: (≥?\$[0-9.]+) /m.exec(body)?.[1];
      assert.ok(cost);
      assert.equal(cost, "≥$0.0000");
      assert.partialDeepStrictEqual(output.details, { displaySelectedModel: f.opts.model, displaySelectedEffort: "off" });
      assert.equal((output.details as DisplayDetails).displayTotalCost, undefined);
      assert.match(output.content[0]?.type === "text" ? output.content[0].text : "",
        mode === "success" ? /STATUS: OK[\s\S]*worker output/ : /STATUS: FAILED[\s\S]*worker refused the task/);
      if (hasRetainedWork) {
        assert.match(output.content[0]?.type === "text" ? output.content[0].text : "", /completed worker output/);
      }
    } else {
      if (mode === "abort before") {
        const first = await Promise.race([task.entered.then(() => "worker entered"),
          result.then(output => output.isError ? "tool returned an error" : "tool succeeded")]);
        assert.equal(first, "tool returned an error");
      }
      const output = await result;
      assert.equal(output.isError, true);
      assert.deepEqual(output.content, [{ type: "text", text: mode === "abort before"
        ? "Thread t1 was cancelled before the action started. No thread or episode was recorded." + notStartedTime
        : "Thread t1 was cancelled by the caller. No episode was recorded." + zeroTime }]);
      assert.partialDeepStrictEqual(output.details, { displayStatus: "cancelled" });
      assert.equal(f.entries(), mode === "abort before" ? 0 : 1);
    }
  });
}


for (const [ending, status, cost, quote, failedCount] of [
  ["summary", "successful", "$0.1852", "│ Stored summary."],
  ["fallback", "successful", "$0.0000", "│Worker answer."],
  ["failed episode", "failed", "$0.0400", "│ Stored summary."],
  ["fixed episode", "failed", undefined, undefined],
  ["fixed episode with context", "failed", undefined, undefined, 84_000],
  ["waiting cancellation", "cancelled", undefined, undefined],
  ["running cancellation", "cancelled", "$0.0100", undefined],
  ["refusal", "failed", undefined, undefined],
  ["compressor failure", "successful", "$0.0400", "│Worker answer."],
  ["write failure with cost", "failed", "$0.0400", "│Worker answer."],
  ["write failure without cost", "failed", undefined, "│Worker answer."],
  ["fixed episode write failure", "failed", undefined, undefined],
  ["fixed episode write failure with context", "failed", undefined, undefined, 84_000],
  ["save failure", "failed", "$0.0400", "│ Stored summary."],
  ["close failure", "failed", "$0.0400", "│ Stored summary."],
] as const) {
  test(`row ending: ${ending}`, { timeout: 3000 }, async t => {
    initTheme(undefined, false);
    const history = SessionManager.inMemory();
    const f = startFixture(t, false, undefined, 1, (kind, data) => {
      if (ending === "save failure" && kind === "slate-state" && (data as { threads: ThreadRecord[] }).threads[0]?.status === "successful") {
        throw new Error("save fixture");
      }
      history.appendCustomEntry(kind, JSON.parse(JSON.stringify(data)));
    });
    attachFixtureTranscript(f);
    const commands = transcriptCommands(t, f);
    const stop = new AbortController();
    const gate = f.gate(), close = f.gate();
    const waiting = ending === "waiting cancellation";
    const refused = ending === "refusal";
    const billed = cost !== undefined && ending !== "running cancellation" && ending !== "fallback";
    const storedSummary = quote === "│ Stored summary.";
    const fixed = ending.startsWith("fixed episode");
    const storageFailure = ending.includes("write failure");
    const withCompressor = billed;
    const count = fixed || refused || waiting ? failedCount : 84_000;
    const context = count ? "84k context" : "";
    const liveContext = fixed ? "" : context;
    const wallStart = new Date(2026, 5, 12, 9, 20);
    let now = 2000;
    t.mock.method(performance, "now", () => now);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: wallStart });
    f.hooks.compress = withCompressor;
    Object.assign(f.ctx.modelRegistry, {
      streamSimple() {
        return { async result() {
          now = 64_000;
          return {
            role: "assistant", stopReason: ending === "compressor failure" ? "error" : "stop",
            errorMessage: ending === "compressor failure" ? "compressor fixture" : undefined,
            usage: { totalTokens: 123, cost: { total: ending === "summary" ? 0.03013 : 0.03 } }, content: [{ type: "text", text: "Stored summary." }],
          };
        } };
      },
    });
    if (storageFailure) {
      mkdirSync(join(f.ctx.cwd, ".pi", "slate", f.store.runtimeFolder, "episodes", "t1.e1.md"), { recursive: true });
    }
    f.hooks.closing = async () => {
      f.emit({ type: "compaction_end", result: { usage: { cost: { total: 1 } } } });
      f.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [],
        usage: { totalTokens: 99_000, cost: { total: 2 } } } });
      await close.hold();
      if (ending === "close failure") throw new Error("close fixture");
    };
    f.prompt.run = async () => {
      if (ending === "summary") {
        const compact = { type: "compaction_end", result: { usage: { cost: { total: 0.02001 } } } };
        f.emit(compact);
        f.emit(compact);
        f.emit({ type: "tool_execution_end", toolCallId: "tool", toolName: "ls",
          result: { content: [], usage: { input: 999, cost: { total: 0.125 } } }, isError: false });
      }
      if (!fixed) {
        if (ending === "running cancellation") {
          f.emit({ type: "message_end", message: { role: "assistant", stopReason: "toolUse",
            content: [], usage: { totalTokens: count, cost: { total: 0.01 } } } });
          f.emit({ type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [], usage: { totalTokens: 0 } } });
        } else {
          f.answer("Worker answer.", undefined, ending === "summary" ? 0.01001 : ending === "fallback" ? 0 : billed ? 0.01 : undefined, count);
        }
      }
      await gate.hold();
      if (fixed || ending === "failed episode") f.answer("", "worker fixture", undefined, failedCount ?? 0);
    };
    let tool!: ToolDefinition;
    registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI,
      f.store, () => f.manager);
    const args = refused ? { ...f.opts, model: "not-in-policy" } : f.opts;
    const updates: Array<Parameters<NonNullable<Parameters<ToolDefinition["execute"]>[3]>>[0]> = [];
    if (waiting) await f.internals.semaphore.acquire();
    const result = f.joinOnCleanup(Promise.resolve(tool.execute("row", args, stop.signal, update => updates.push(update), f.ctx as ExtensionToolContext)));
    const row = new ToolExecutionComponent("thread", "row", args, {}, tool, { requestRender() {} } as never, "/tmp");
    const lines = () => row.render(120).map(line => stripTerminalSequences(line).trim()).filter(Boolean);
    const finalTime = withCompressor ? "1:02" : "1:01";
    const expectedHeader = (state: string, time: string, amount?: string, size = context) =>
      ["Slate thread t1", state, time, "fixture/off", amount, size].filter(Boolean).join(" | ");
    const checkHeader = (dialog: TranscriptDialog | undefined, expected: string) => {
      assert.ok(dialog);
      dialog.read();
      for (const width of [80, 42, 15, 1]) {
        const painted: string[] = dialog.render(width).map(line => stripTerminalSequences(line));
        assert.equal(painted[0], stripTerminalSequences(truncateToWidth(expected, width)));
        assert.ok(painted.every(line => visibleWidth(line) <= width));
      }
    };
    try {
      assert.deepEqual(lines(), ["thread Run the task."]);
      if (waiting) {
        await nextTurn();
        assert.equal(updates.length, 1);
        row.updateResult({ ...updates[0]!, isError: false }, true);
        assert.equal((updates[0]?.details as DisplayDetails).displayStartedAt, undefined);
        assert.deepEqual(lines(), ["t1 Run the task.", "fixture/off", "⏳ waiting"]);
        now = 90_000;
      } else if (!refused) {
        await gate.entered;
        now = 3000;
        t.mock.timers.tick(1000);
        row.updateResult({ ...updates.at(-1)!, isError: false }, true);
        const liveCost = ending === "summary" ? "$0.1550" : ending === "fallback" ? "$0.0000" :
          billed || ending === "running cancellation" ? "$0.0100" : undefined;
        assert.deepEqual(lines().slice(0, 3), ["t1 Run the task.",
          ["fixture/off", liveCost, liveContext, "started at: 09:20", "time limit at: 09:50 (30 minutes)"].filter(Boolean).join(", "), "⏳ running"]);
        await commands.open("t1");
        await immediate();
        for (const second of [1, 2, 3]) {
          now = 2000 + second * 1000;
          const time = `0:0${second}`;
          for (const width of [80, 160]) {
            assert.equal(renderThreadPanel(f.manager.occupancy(), now, width, 15)[0]?.replace(/[\u2066\u2069]/gu, ""),
              `t1 ${time} Run the task.`);
          }
          checkHeader(commands.dialog, expectedHeader("Running", time, liveCost, liveContext));
        }
        now = 63_000;
        if (ending === "running cancellation") stop.abort();
        gate.release();
        await close.entered;
        const sampledAt = now + 9000;
        const occupancy = f.manager.occupancy();
        assert.equal(occupancy.running[0]?.finalTimeMs, withCompressor ? 62_000 : 61_000);
        assert.equal(renderThreadPanel(occupancy, sampledAt, 80, 15)[0]?.replace(/[\u2066\u2069]/gu, ""),
          withCompressor ? "t1 1:02 Run the task." : "t1 1:01 Run the task.");
        now = sampledAt;
        checkHeader(commands.dialog, expectedHeader("Running", finalTime, cost));
      }
    } finally {
      if (waiting) {
        stop.abort();
        f.internals.semaphore.release();
      }
      gate.release();
      close.release();
    }
    const output = await result;
    const saved = JSON.parse(JSON.stringify(output)) as typeof output;
    const details = saved.details as DisplayDetails;
    const elapsed = refused || waiting ? undefined : withCompressor ? 62_000 : 61_000;
    assert.equal(details.displayStartedAt, elapsed === undefined ? undefined : +wallStart);
    assert.deepEqual(
      [details.displayFinalTimeMs, details.displayTotalCost, details.displaySelectedModel, details.displaySelectedEffort, details.displaySummary, details.displayContextTokens],
      [elapsed, cost, refused ? undefined : "fixture", refused ? undefined : "off", storedSummary ? "Stored summary." : undefined, count],
    );
    const firstDone = updates.find(update => (update.details as DisplayDetails).done);
    const done = firstDone?.details as DisplayDetails | undefined;
    if (!refused && !waiting && ending !== "running cancellation") {
      assert.ok(done);
      for (const key of ["displayStartedAt", "displayFinalTimeMs", "displayTotalCost", "displaySelectedModel", "displaySelectedEffort", "displaySummary", "displayAnswer", "displayContextTokens"]) {
        assert.equal(done[key], details[key], key);
      }
    }
    const title = refused ? "thread Run the task." : "t1 Run the task.";
    const times = elapsed === undefined ? [] : ["started at: 09:20", "time limit at: 09:50 (30 minutes)", `total time: ${finalTime}`];
    const resultStatus = status === "successful" ? "✓ successful" : `✗ ${status}`;
    const checkRow = (expanded: boolean) => {
      row.setExpanded(expanded);
      const view = lines();
      const caption = expanded ? [f.opts.longDescription] : [];
      assert.deepEqual(view.slice(0, (refused ? 2 : 3) + caption.length), [title, ...caption,
        ...(!refused ? [["fixture/off", cost, context, ...times].filter(Boolean).join(", ")] : []), resultStatus]);
      assert.deepEqual(view.filter(line => line.includes("Run the task.")), [title]);
      assert.deepEqual(view.filter(line => line.startsWith("│")), expanded && quote ? [quote] : []);
      assert.equal(view.includes("Last complete report or last worker text:"), expanded && quote === "│Worker answer.");
      assert.doesNotMatch(view.join("\n"), /≥|t1\.e1.*total cost|Step:/u);
    };
    if (firstDone) {
      row.updateResult({ ...firstDone, isError: false }, true);
      for (const expanded of [false, true]) checkRow(expanded);
    }
    row.updateResult({ ...saved, isError: saved.isError ?? false }, false);
    for (const expanded of [false, true]) checkRow(expanded);
    const content = saved.content[0]?.type === "text" ? saved.content[0].text : "";
    if (storedSummary && status === "successful") {
      const episode = readFileSync(f.store.episodes.get("t1.e1")!.file, "utf8");
      assert.ok(episode.endsWith("\n\nStored summary.\n"));
      assert.deepEqual(saved.content, [{ type: "text", text:
        '[episode t1.e1 | thread t1 "t1" | STATUS: OK]\n' +
        "Cost: $0.1852 across all calls and models | tokens: input ≥0, output ≥0, cache read ≥0, cache write ≥0 | ended test/worker @off\nSelected concrete variant: fixture | test | worker | off\n\n" +
        episode }]);
    } else if (storageFailure) {
      assert.match(content, /^Slate could not store episode t1\.e1:/mu);
      if (fixed) assert.ok(content.endsWith(fixtureProviderRefusal("worker fixture")));
    }
    else if (fixed) assert.match(content, /before the worker produced a response/u);
    else if (ending === "compressor failure" || ending === "fallback") assert.match(content, /Raw final worker output follows\./u);
    assert.equal(f.manager.occupancy().running.length, 0);
    if (ending === "failed episode") {
      assert.equal(f.store.episodes.get("t1.e1")?.contextTokens, 0);
      const evidence = await lookupDispatch(f).result();
      const text = evidence.content[0]?.type === "text" ? evidence.content[0].text : "";
      assert.match(text, /Final worker context tokens: 0\./u);
    }
    const restored = inspectRestoredSession(f, history);
    if (!refused && !waiting) {
      const state = ending === "running cancellation" ? "Stopped" :
        ["close failure", "save failure", "summary", "fallback", "compressor failure"].includes(ending) ? "Done" : "Failed";
      checkHeader(commands.dialog, expectedHeader(state, finalTime, cost));
      const reopened = transcriptCommands(t, restored);
      await reopened.open("t1");
      await immediate();
      checkHeader(reopened.dialog, ending === "save failure" ? "Slate thread t1 | Failed | fixture/off" :
        expectedHeader(state, finalTime, cost));
    } else assert.equal(restored.store.threads.has("t1"), false);
  });
}

test("thread rows report a real wait and restore the saved description", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t);
  let now = 2000;
  const wallBase = +new Date(2026, 5, 12, 9, 20);
  t.mock.method(performance, "now", () => now);
  t.mock.method(Date, "now", () => wallBase + now);
  f.prompt.run = async () => { now += 1000; f.answer("worker output"); };
  for (const full of [false, true]) {
    initTheme(undefined, false);
    let tool!: ToolDefinition;
    registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI, f.store, () => f.manager);
    const updates: Array<Parameters<NonNullable<Parameters<typeof tool.execute>[3]>>[0]> = [];
    if (full) await f.internals.semaphore.acquire();
    const expectedStart = Date.now() + (full ? 5000 : 0);
    const action = f.joinOnCleanup(Promise.resolve(tool.execute("call", f.opts, undefined, update => updates.push(update), f.ctx as ExtensionToolContext)));
    if (full) {
      try {
        await nextTurn();
        assert.equal(f.internals.semaphore.waiters.length, 1);
        now += 5000;
      } finally { f.internals.semaphore.release(); }
    }
    const result = await action;
    assert.notEqual(result.isError, true);
    assert.equal((result.details as DisplayDetails).displayFinalTimeMs, 1000);
    assert.equal((result.details as DisplayDetails).displayStartedAt, expectedStart);
    const finished = new ToolExecutionComponent("thread", "call", f.opts, {}, tool, { requestRender() {} } as never, "/tmp");
    finished.updateResult({ ...result, isError: false }, false);
    assert.equal(stripTerminalSequences(finished.render(120).find(line => line.includes("Run the task.")) ?? "").trim(),
      `${full ? "t2" : "t1"} Run the task.`);
    const status = (update: typeof updates[number]) => (update.details as { displayStatus?: string }).displayStatus;
    assert.equal(status(updates[0]!), full ? "waiting" : "running");
    assert.equal(updates.map(status).includes("waiting"), full);
    assert.equal(status(updates.at(-1)!), "successful");
    for (const update of updates.filter(update => status(update) !== "successful")) {
      const expected = status(update);
      assert.match(update.content[0]?.type === "text" ? update.content[0].text : "", new RegExp(`^\\[[^\\]]+\\] ${expected}\\n`));
      for (const expanded of [false, true]) {
        const row = new ToolExecutionComponent("thread", "call", f.opts, {}, tool, { requestRender() {} } as never, "/tmp");
        row.setExpanded(expanded);
        row.markExecutionStarted();
        row.updateResult({ ...update, isError: false }, true);
        const rendered = row.render(120).join("\n");
        assert.deepEqual(rendered.match(/\b(?:waiting|running|successful|failed|cancelled)\b/gu), [expected]);
      }
    }
    const restored = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
    restored.adoptSnapshot(f.store.snapshot(), f.ctx);
    assert.equal(restored.threads.get((result.details as { threadId: string }).threadId)?.description, f.opts.description);
  }
});

for (const finish of ["stop", "teardown"] as const) {
  test(`the pending preview reaches the row during ${finish} settlement and stops at return`, { timeout: 3000 }, async t => {
    const f = startFixture(t);
    const held = f.gate();
    let now = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    f.session.settleManagedOperations = held.hold;
    const controller = new AbortController();
    const updates: DispatchProgress[] = [];
    const result = f.joinOnCleanup(f.manager.dispatch(f.opts, f.ctx, controller.signal, p => updates.push(p)));
    const returned = result.catch(() => undefined);
    try {
      await held.entered;
      assert.equal(updates.length, 1);
      const teardown = finish === "teardown" ? f.manager.disposeAll() : undefined;
      if (!teardown) controller.abort();
      now = 999;
      t.mock.timers.tick(999);
      assert.equal(updates.length, 1);
      now++;
      t.mock.timers.tick(1);
      assert.deepEqual(updates.map(p => [p.done, p.displayPreview]), [[false, ""], [false, "worker output"]]);
      held.release();
      await returned;
      await teardown;
      const count = updates.length;
      now += 5000;
      t.mock.timers.tick(5000);
      assert.equal(updates.length, count);
    } finally {
      held.release();
      await returned;
    }
  });
}

test("a successful compact thread reports regular display mode only through a session notification", { timeout: 3000 }, async t => {
  const f = startFixture(t);
  initTheme(undefined, false);
  const sessionDir = join(f.ctx.cwd, "test-sessions");
  let sessionManager = SessionManager.create(f.ctx.cwd, sessionDir);
  const root = sessionManager.appendCustomEntry("fixture-root");
  sessionManager.appendMessage({ role: "user", content: "fixture", timestamp: 1 });
  sessionManager.appendMessage({ role: "assistant", content: [], timestamp: 2, api: "openai-responses", provider: "test",
    model: "worker", stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const notified: [string, string][] = [];
  let tool!: ToolDefinition;
  const pi = {
    registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; },
    appendEntry(customType: string, data: string) { sessionManager.appendCustomEntry(customType, data); },
  };
  const ctx = { ...f.ctx, mode: "tui", hasUI: true, get sessionManager() {
    return sessionManager;
  }, ui: {
    setWidget(_key: string, factory?: (tui: { mode: string }) => unknown) { factory?.({ mode: "regular" }); },
    notify(message: string, level: string) { notified.push([message, level]); throw new Error("notification failure"); },
  } } as unknown as ExtensionToolContext;
  registerSlateTools(pi as unknown as ExtensionAPI, f.store, () => f.manager);
  const updates: unknown[] = [];
  for (const id of ["first", "second", "fork"]) {
    if (id === "second") {
      sessionManager = SessionManager.open(sessionManager.getSessionFile()!, sessionDir);
      sessionManager.branch(root);
      assert.ok(!sessionManager.getBranch().some(entry => entry.type === "custom" && entry.customType === "slate-thread-regular-mode-warning"));
    }
    if (id === "fork") {
      assert.equal(notified.length, 1);
      const original = sessionManager.getSessionId();
      sessionManager = SessionManager.forkFrom(sessionManager.getSessionFile()!, f.ctx.cwd, sessionDir);
      assert.notEqual(sessionManager.getSessionId(), original);
    }
    const result = await f.joinOnCleanup(Promise.resolve(tool.execute(id, f.opts, undefined, update => updates.push(update), ctx)));
    assert.notEqual(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result.details), /regular display mode/u);
    assert.doesNotMatch(JSON.stringify(result.content), /regular display mode/u);
    const row = new ToolExecutionComponent("thread", id, f.opts, {}, tool, { requestRender() {} } as never, "/tmp");
    row.markExecutionStarted();
    row.updateResult({ ...result, isError: false }, false);
    const rendered = row.render(120).join("\n");
    assert.match(rendered, /successful/u);
    assert.doesNotMatch(rendered, /regular display mode/u);
  }
  assert.doesNotMatch(JSON.stringify(updates), /regular display mode/u);
  const expected = ['pi uses the regular display mode. When a part of a thread row outside the visible area changes, pi clears the terminal history and prints the session again. The screen can flicker and the scroll position can move. To avoid this, set "tuiMode" to "fullscreen" in the pi settings.', "warning"];
  assert.deepEqual(notified, [expected, expected]);
  assert.equal(sessionManager.getEntries().filter(entry => entry.type === "custom" &&
    entry.customType === "slate-thread-regular-mode-warning" && entry.data === sessionManager.getSessionId()).length, 1);
});

test("the registered thread row shows complete events and keeps saved warnings and physical fields", { timeout: 3000 }, async t => {
  const f = startFixture(t);
  const hold = f.gate();
  initTheme(undefined, false);
  let tool!: ToolDefinition;
  registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI, f.store, () => f.manager);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const storeEpisode = f.store.episodes.set.bind(f.store.episodes);
  t.mock.method(f.store.episodes, "set", (id: string, episode: Parameters<typeof storeEpisode>[1]) =>
    storeEpisode(id, Object.assign(episode, { effortUnmeasured: true as const })));
  const keys = ["command", "pattern", "query", "path", "file_path", "filePath", "filename", "url", "code", "script"];
  f.prompt.run = async () => {
    f.emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "hidden delta" }] },
      assistantMessageEvent: { type: "text_delta", delta: "hidden delta" } });
    f.emit({ type: "message_end", message: { role: "assistant", content: [
      { type: "thinking", thinking: "hidden thought", text: "hidden thought" }, { type: "text", text: "complete message" }] } });
    for (const [index, key] of keys.entries()) {
      f.emit({ type: "tool_execution_start", toolName: key === "code" ? "codemode" : "example",
        ...(key === "path" ? { parentToolCallId: "script-id" } : {}),
        args: { [key]: `allowed-${index}-end`, unlisted: "hidden argument" } });
    }
    f.emit({ type: "tool_execution_start", toolName: "unlisted-only", args: { unlisted: "hidden argument" } });
    f.report("first warning");
    f.report("second warning");
    f.answer("worker output");
    await hold.hold();
  };
  const row = new ToolExecutionComponent("thread", "call", f.opts, {}, tool, { requestRender() {} } as never, "/tmp");
  row.setExpanded(true);
  row.markExecutionStarted();
  const result = f.joinOnCleanup(Promise.resolve(tool.execute("call", f.opts, undefined,
    update => row.updateResult({ ...update, isError: false }, true), f.ctx as ExtensionToolContext)));
  await hold.entered;
  now += 1000;
  t.mock.timers.tick(1000);
  const live = row.render(120).join("\n");
  assert.match(live, /│complete message/u);
  assert.match(live, /│codemode: allowed-8-end/u);
  assert.match(live, /│example: allowed-3-end/u);
  assert.ok(stripTerminalSequences(live).split("\n").some(line => line.trim() === "│unlisted-only"));
  assert.doesNotMatch(live, /hidden (?:delta|thought|argument)/u);
  for (const index of keys.keys()) assert.equal(live.split(`allowed-${index}-end`).length, 2);
  hold.release();
  const output = await result;
  const saved = JSON.parse(JSON.stringify(output));
  assert.partialDeepStrictEqual(saved.details, { ranModel: "test/worker", ranEffortUnmeasured: true, displaySelectedModel: "fixture",
    warnings: ["first warning", "second warning"], displayAnswer: "worker output" });
  assert.equal(saved.details.displayPreview, undefined);
  row.updateResult({ ...saved, isError: false }, false);
  const ended = row.render(120).join("\n");
  assert.match(ended, /⚠ first warning/u);
  assert.match(ended, /⚠ second warning/u);
  assert.doesNotMatch(ended, /complete message|allowed-/u);
});

for (const finish of ["success", "stop", "teardown"] as const) {
  test(`a waiting update failure reaches the ${finish} result without leaving a timer`, { timeout: 3000 }, async t => {
    const f = startFixture(t);
    const controller = new AbortController();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const timers = t.mock.method(globalThis, "setTimeout");
    await f.internals.semaphore.acquire();
    let tool!: ToolDefinition;
    registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI, f.store, () => f.manager);
    const updates: unknown[] = [];
    const result = f.joinOnCleanup(Promise.resolve(tool.execute("call", f.opts, controller.signal, update => {
      updates.push(update.details);
      if ((update.details as { displayStatus?: string }).displayStatus === "waiting") throw new Error("waiting output failed");
    }, f.ctx as ExtensionToolContext)));
    let teardown: Promise<void> | undefined;
    try {
      await nextTurn();
      assert.equal(f.internals.semaphore.waiters.length, 1);
      assert.equal(timers.mock.calls.length, 0, "a waiting callback failure must not schedule a timer");
      if (finish === "teardown") teardown = f.manager.disposeAll();
      if (finish === "stop") controller.abort();
    } finally { f.internals.semaphore.release(); }
    const output = await result;
    await teardown;
    t.mock.timers.tick(5000);
    const warning = "slate: progress callback failed — waiting output failed";
    assert.deepEqual((output.details as { warnings: string[] }).warnings, []);
    assert.equal(updates.length, finish === "success" ? 2 : 1);
    assert.equal(output.isError === true, finish !== "success");
    if (finish === "success") {
      const episode = readFileSync(f.store.episodes.get("t1.e1")!.file, "utf8");
      assert.deepEqual(output.content, [{ type: "text", text:
        '[episode t1.e1 | thread t1 "t1" | STATUS: OK]\n' +
        'Cost: ≥$0.0000 across reported calls and models. Some cost was not reported | tokens: input ≥0, output ≥0, cache read ≥0, cache write ≥0 | ended test/worker @off\nSelected concrete variant: fixture | test | worker | off\n\n' + episode }]);
    } else {
      assert.deepEqual(output.content, [{ type: "text", text: "Thread t1 was cancelled before the action started. No thread or episode was recorded." + notStartedTime }]);
    }
    for (const update of updates as DispatchProgress[]) {
      assert.deepEqual(update.warnings, []);
      assert.ok(update.lines.every(line => !line.includes(warning)));
    }
    initTheme(undefined, false);
    for (const saved of [output, JSON.parse(JSON.stringify(output))]) {
      const row = new ToolExecutionComponent("thread", "call", f.opts, {}, tool, { requestRender() {} } as never, "/tmp");
      row.setExpanded(true);
      row.updateResult(saved, false);
      const view = row.render(120).join("\n");
      assert.equal(view.split(warning).length - 1, 1);
      if (finish !== "success") {
        assert.match(view, /Stopped by the user or by the end of the session\./u);
        assert.doesNotMatch(view, /cancelled before the action started|No thread or episode was recorded/u);
      }
    }
  });
}

test("a running update still reports the same error text that a waiting update threw", { timeout: 3000 }, async t => {
  const f = startFixture(t);
  const held = f.gate();
  await f.internals.semaphore.acquire();
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.prompt.run = async () => { await held.hold(); f.answer("worker output"); };
  let tool!: ToolDefinition;
  registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI, f.store, () => f.manager);
  const errors: string[] = [];
  const execution = f.joinOnCleanup(Promise.resolve(tool.execute("call", f.opts, undefined, update => {
    const progress = update.details as DispatchProgress;
    if (progress.done) return;
    if (progress.displayStatus === "running") assert.equal(progress.displayWaitingWarning, "slate: progress callback failed — same error");
    errors.push(progress.displayStatus!);
    throw new Error("same error");
  }, f.ctx as ExtensionToolContext)));
  try { await nextTurn(); }
  finally { f.internals.semaphore.release(); }
  try {
    await held.entered;
    now += 1000;
    t.mock.timers.tick(1000);
  } finally { held.release(); }
  const output = await execution;
  assert.deepEqual(errors, ["waiting", "running"]);
  const warning = "slate: progress callback failed — same error";
  assert.partialDeepStrictEqual(output.details, { warnings: [warning], displayWaitingWarning: warning });
  assert.equal((output.content[0] as { text: string }).text.split(warning).length - 1, 1);
  initTheme(undefined, false);
  const row = new ToolExecutionComponent("thread", "call", f.opts, {}, tool, { requestRender() {} } as never, "/tmp");
  row.setExpanded(true);
  row.updateResult({ ...output, isError: false }, false);
  assert.equal(row.render(120).join("\n").split(warning).length - 1, 1);
});

for (const ending of ["stop", "teardown", "settlement", "storage and close"] as const) {
  test(`dispatch handles a pending timer after ${ending}`, { timeout: 3000 }, async t => {
    const f = startFixture(t);
    const held = f.gate();
    const controller = new AbortController();
    const updates: DispatchProgress[] = [];
    let now = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const scheduled = t.mock.method(globalThis, "setTimeout");
    const cleared = t.mock.method(globalThis, "clearTimeout");
    if (ending === "stop" || ending === "teardown") {
      f.prompt.run = async () => {
        f.emit({ type: "tool_execution_start", toolName: "read", args: { path: "pending" } });
        await held.hold();
      };
    } else if (ending === "settlement") {
      let calls = 0;
      f.session.settleManagedOperations = async () => {
        if (++calls === 1) { await held.hold(); throw new Error("settlement fixture"); }
      };
    } else {
      f.prompt.run = async () => { await held.hold(); f.answer("", "worker outcome"); };
      f.hooks.closing = async () => { throw new Error("shutdown test failure"); };
      mkdirSync(join(f.ctx.cwd, ".pi", "slate", f.store.runtimeFolder, "episodes", "t1.e1.md"), { recursive: true });
    }
    let tool!: ToolDefinition;
    registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI, f.store, () => f.manager);
    const result = f.joinOnCleanup(Promise.resolve(tool.execute("call", f.opts, controller.signal,
      update => updates.push(update.details as DispatchProgress), f.ctx as ExtensionToolContext)));
    await held.entered;
    const teardown = ending === "teardown" ? f.manager.disposeAll() : undefined;
    if (ending === "stop") controller.abort();
    held.release();
    const output = await result;
    assert.equal(output.isError, true);
    await teardown;
    const handle = scheduled.mock.calls.find(call => call.arguments[1] === 1000)?.result;
    assert.ok(handle);
    assert.ok(cleared.mock.calls.some(call => call.arguments[0] === handle), "pending handle was not cleared");
    const count = updates.length;
    now += 5000;
    t.mock.timers.tick(5000);
    assert.equal(updates.length, count);
    if (ending === "storage and close") {
      assert.partialDeepStrictEqual(updates.at(-1), { done: true, status: "failed" });
      assert.deepEqual(output.content, [{ type: "text", text: "shutdown test failure" + zeroTime }]);
    } else {
      assert.ok(updates.every(update => !update.done));
    }
    if (ending === "settlement") {
      assert.deepEqual(output.content, [{ type: "text", text: "settlement fixture" + zeroTime }]);
      assert.partialDeepStrictEqual(output.details, { displayAnswer: "worker output", displayReason: "settlement fixture" });
      initTheme(undefined, false);
      const row = new ToolExecutionComponent("thread", "call", f.opts, {}, tool, { requestRender() {} } as never, "/tmp");
      row.setExpanded(true);
      row.updateResult({ ...output, isError: true }, false);
      assert.match(row.render(120).join("\n"), /│worker output/u);
    }
  });
}

for (const scenario of ["retry wait", "replacement", "backup route", "overflow", "load warning",
  "load warning teardown", "prompt preparation", "no message", "fatal startup", "refusal", "final error", "included operation", "settled included operation"] as const) {
  test(`thread stop uses decided failure evidence: ${scenario}`, { timeout: 3_000 }, async (t) => {
    const f = startFixture(t, scenario === "backup route");
    const stop = new AbortController();
    const held = f.gate();
    const neverStarted = scenario === "prompt preparation";
    if (neverStarted) {
      const prompt = f.session.prompt;
      f.session.prompt = async () => { await held.hold(); return prompt(); };
    }
    if (scenario === "load warning" || scenario === "load warning teardown") {
      f.hooks.opening = async () => f.report("slate: worker extension failed to load fixture");
    }
    if (scenario === "fatal startup") f.hooks.opening = async () => { throw new Error("fatal startup fixture"); };
    const settleStop = scenario === "no message" || scenario === "fatal startup" || scenario === "final error" || scenario === "settled included operation";
    if (settleStop) f.session.settleManagedOperations = held.hold;
    f.prompt.run = async () => {
      if (scenario === "no message") return;
      if (scenario === "final error") { f.answer("", "terminal fixture error"); return; }
      if (scenario === "refusal") {
        assert.throws(f.refuse, /Slate route contract violation/);
      }
      if (scenario === "included operation" || scenario === "settled included operation") {
        f.includedFailure("included operation failed");
        if (scenario === "settled included operation") { f.answer("Completed work."); return; }
      }
      if (scenario === "backup route" && f.entries() === 1) {
        f.answer("", "temporary timeout");
        f.emit({ type: "agent_end", willRetry: true });
        f.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1 });
        f.answer("", "temporary timeout");
        f.emit({ type: "agent_end", willRetry: false });
        f.emit({ type: "auto_retry_end", success: false, attempt: 1 });
        return;
      }
      if (scenario === "retry wait" || scenario === "replacement") {
        f.answer("", "503 service unavailable");
        f.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1 });
      }
      if (scenario === "overflow") {
        f.answer("", "prompt is too long");
        f.emit({ type: "compaction_end", reason: "overflow", willRetry: true, result: {} });
      }
      await held.hold();
      if (scenario === "replacement") f.answer("", "Operation aborted");
    };
    let tool!: ToolDefinition;
    registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI, f.store, () => f.manager);
    const result = f.joinOnCleanup(Promise.resolve(tool.execute("call", f.opts, stop.signal, undefined, f.ctx as ExtensionToolContext)));
    await held.entered;
    const teardown = scenario === "load warning teardown" ? f.manager.disposeAll() : undefined;
    if (!teardown) stop.abort();
    held.release();
    const output = await result;
    await teardown;
    if (scenario === "backup route") assert.equal(f.entries(), 2);
    const expected = settleStop || scenario === "refusal" ? "failed" : "cancelled";
    const reason = scenario === "no message" ? "worker produced no assistant message" :
      scenario === "fatal startup" ? "fatal startup fixture" : scenario === "final error" ?
        "Variant refused: fixture | test | worker | off. No usable variant remains in the same category at another provider." :
      scenario === "refusal" ? "Slate route contract violation." : scenario === "settled included operation" ? "included operation failed" :
      "Stopped by the user or by the end of the session.";
    for (const saved of [output, JSON.parse(JSON.stringify(output))]) for (const expanded of [false, true]) {
      assert.partialDeepStrictEqual(saved.details, { displayStatus: expected });
      const view = renderCompactResult("thread", saved, { expanded }, { fg: (_, text) => text, bold: text => text }).render(120);
      assert.equal(view[1]!.trim(), `✗ ${expected}`);
      assert.equal(view[2]!.trim(), scenario === "final error" && !expanded ? "terminal fixture error" : reason);
      if (scenario === "settled included operation" && expanded) assert.equal(view[3]!.trim(), "cancelled by the caller");
    }
  });
}

test("a retained provider error takes priority over queued work before a later stop", { timeout: 3_000 }, async t => {
  const f = startFixture(t), stop = new AbortController(), settling = f.gate();
  f.prompt.run = async () => {
    f.answer("", "provider failed");
    f.answer("Completed included work.");
  };
  Object.assign(f.session, { workerHasQueuedWork: () => true });
  f.session.settleManagedOperations = settling.hold;
  const { terminal } = f.start(stop.signal);
  await settling.entered;
  stop.abort();
  settling.release();
  const result = await terminal;
  assert.equal(result.thread.outcomeReason, "provider failed");
  assert.equal(result.display?.displayStatus, "failed");
  assert.equal(result.display?.displayFailureReason, "provider failed");
  assert.match(result.episodeText, /^> failure: provider failed$/m);
});

test("caller stop before the queued-work decision keeps cancellation", { timeout: 3_000 }, async t => {
  const f = startFixture(t), stop = new AbortController(), prompt = f.gate();
  f.prompt.run = async () => { f.answer(""); await prompt.hold(); };
  Object.assign(f.session, { workerHasQueuedWork: () => true });
  const { terminal } = f.start(stop.signal);
  await prompt.entered;
  stop.abort();
  prompt.release();
  await assert.rejects(terminal, /cancelled by the caller\. No episode was recorded\./);
  assert.equal(f.store.threads.get("t1")?.status, "cancelled");
  assert.equal(f.store.episodes.size, 0);
});

for (const stop of ["teardown", "caller"] as const) test(`a late script registry failure does not replace a ${stop} cancellation`, { timeout: 3_000 }, async t => {
  const f = startFixture(t), prompt = f.gate(), script = f.gate(), settling = deferred();
  const scripts = createWorkerScripts(() => { throw new Error("cannot record script result"); },
    expire => { expire(); return () => {}; });
  Object.assign(f.session, { workerScripts: scripts, closeManagedOperations: scripts.stop });
  f.prompt.run = async () => {
    f.answer("Completed work before the stop.");
    await scripts.submit(async () => { await script.hold(); return { content: [], details: undefined }; });
    await prompt.hold();
    f.emit({ type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [] } });
  };
  f.session.settleManagedOperations = async () => {
    settling.resolve();
    await scripts.join();
  };
  const caller = new AbortController();
  const { terminal } = f.start(caller.signal);
  await prompt.entered;
  const teardown = stop === "teardown" ? f.manager.disposeAll() : undefined;
  if (!teardown) caller.abort();
  prompt.release();
  await settling.promise;
  assert.equal(scripts.failure(), "worker script is unsettled");
  script.release();
  const result = await terminal;
  await teardown;
  assert.equal(scripts.failure(), "worker script result could not be recorded");
  assert.equal(result.display?.displayStatus, "cancelled");
  assert.equal(result.thread.outcomeReason, "worker action was cancelled");
  assert.doesNotMatch(result.episodeText, /worker script (?:is unsettled|result could not be recorded)/);
});

test("a decided script registry failure retains an episode without completed facts", { timeout: 3_000 }, async t => {
  const f = startFixture(t), stop = new AbortController(), settling = f.gate();
  const scripts = createWorkerScripts(() => { throw new Error("cannot record script result"); });
  const failure = "worker script result could not be recorded";
  Object.assign(f.session, { workerScripts: scripts, closeManagedOperations: scripts.stop });
  f.prompt.run = async () => {
    await scripts.submit(async () => ({ content: [], details: undefined }));
    assert.equal(scripts.failure(), failure);
    f.answer("");
  };
  f.session.settleManagedOperations = settling.hold;
  const { terminal } = f.start(stop.signal);
  await settling.entered;
  stop.abort();
  settling.release();
  const result = await terminal;
  assert.equal(result.thread.outcomeReason, failure);
  assert.equal(result.display?.displayStatus, "failed");
  assert.equal(result.display?.displayFailureReason, failure);
  assert.match(result.episodeText, /^> error: worker script result could not be recorded$/m);
  assert.match(result.episodeText, /The action failed before the worker produced a response\./);
});

for (const ending of ["plain", "retained work", "save", "episode store", "teardown"] as const) {
  test(`cancelled row separates the stop from further errors: ${ending}`, { timeout: 3_000 }, async (t) => {
    const f = startFixture(t, false, undefined, 1, (_kind, data) => {
      if (ending === "save" && (data as { threads: ThreadRecord[] }).threads[0]?.status === "cancelled") throw new Error("disk full");
    });
    const stop = new AbortController();
    const gate = f.gate();
    if (ending === "episode store") {
      mkdirSync(join(f.ctx.cwd, ".pi", "slate", f.store.runtimeFolder, "episodes", "t1.e1.md"), { recursive: true });
    }
    f.prompt.run = async () => {
      if (ending === "retained work" || ending === "episode store") f.answer("Completed work.");
      await gate.hold();
    };
    let tool!: ToolDefinition;
    registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI, f.store, () => f.manager);
    const result = f.joinOnCleanup(Promise.resolve(tool.execute("call", f.opts, stop.signal, undefined, f.ctx as ExtensionToolContext)));
    await gate.entered;
    const teardown = ending === "teardown" ? f.manager.disposeAll() : undefined;
    if (!teardown) stop.abort();
    gate.release();
    const output = await result;
    await teardown;
    assert.partialDeepStrictEqual(output.details, { displayStatus: "cancelled" });
    const reason = ending === "teardown" ? "cancelled during session teardown" : "cancelled by the caller";
    const saveError = `Thread t1 was ${reason}, and Slate could not save that terminal state: disk full.`;
    const storageError = /Slate could not store episode t1\.e1:/u;
    if (ending === "save") assert.deepEqual(output.content, [{ type: "text", text: saveError + zeroTime }]);
    else if (ending === "episode store") assert.match(output.content[0]?.type === "text" ? output.content[0].text : "", storageError);
    else if (ending !== "retained work") assert.deepEqual(output.content, [{ type: "text", text: `Thread t1 was ${reason}. No episode was recorded.` + zeroTime }]);
    for (const saved of [output, JSON.parse(JSON.stringify(output))]) for (const expanded of [false, true]) {
      const view = renderCompactResult("thread", saved, { expanded }, { fg: (_, text) => text, bold: text => text }).render(160);
      assert.equal(view[1]!.trim(), "✗ cancelled");
      assert.equal(view[2]!.trim(), "Stopped by the user or by the end of the session.");
      assert.doesNotMatch(view.join("\n"), /No episode was recorded|aborted by orchestrator|^\s*cancelled by the caller\s*$/mu);
      if (expanded && ending === "save") assert.equal(view[3]!.trim(), saveError);
      else if (expanded && ending === "episode store") assert.match(view[3]!, storageError);
      else assert.doesNotMatch(view.join("\n"), /disk full|could not store episode|cancelled during session teardown/u);
    }
  });
}

for (const ending of ["startup", "partial", "separate failure", "worker error", "storage"] as const) {
  test(`thread row retains its selected status after ${ending}`, { timeout: 3_000 }, async (t) => {
    t.mock.method(performance, "now", () => 0);
    t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 5, 12, 9, 20) });
    const stop = new AbortController();
    const f = startFixture(t, false, undefined, 1, (_kind, data) => {
      if (ending === "storage" && (data as { threads: ThreadRecord[] }).threads[0]?.status === "successful") throw new Error("store fixture");
    });
    let tool!: ToolDefinition;
    registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI, f.store, () => f.manager);
    if (ending === "startup") f.hooks.opening = async () => stop.abort();
    if (ending === "separate failure") f.session.settleManagedOperations = async () => stop.abort();
    f.prompt.run = async () => {
      if (ending === "storage") f.emit({ type: "tool_execution_end", toolName: "read", isError: true });
      if (ending === "partial" || ending === "storage") f.answer("Completed work.");
      if (ending === "separate failure" || ending === "worker error") f.answer("", "Operation aborted");
      if (ending === "partial") stop.abort();
    };
    const output = await f.joinOnCleanup(Promise.resolve(tool.execute("call", f.opts, stop.signal, undefined, f.ctx as ExtensionToolContext)));
    const cancelled = ending === "startup" || ending === "partial";
    const expected = cancelled ? "cancelled" : "failed";
    assert.partialDeepStrictEqual(output.details, { displayStatus: expected });
    assert.equal(output.isError === true, ending === "startup" || ending === "storage" || ending === "separate failure");
    if (ending === "storage") assert.deepEqual(output.content, [{ type: "text", text: "Slate stored episode t1.e1, but could not save its thread record: store fixture. Used time: 0 minutes 0 seconds. Time limit: 30 minutes." }]);
    if (ending === "partial" || ending === "storage") assert.partialDeepStrictEqual(output.details, { displayAnswer: "Completed work." });
    if (ending === "partial") assert.equal(f.store.threads.get("t1")?.status, "failed");
    for (const saved of [output, JSON.parse(JSON.stringify(output))]) for (const expanded of [false, true]) {
      const view = renderCompactResult("thread", saved, { expanded }, { fg: (_, text) => text, bold: text => text }).render(120);
      assert.equal(view[1]!.trim(), `✗ ${expected}`);
      const reason = cancelled ? "Stopped by the user or by the end of the session." :
        ending === "storage" ? "Slate stored episode t1.e1, but could not save its thread record: store fixture." :
          "Variant refused: fixture | test | worker | off. No usable variant remains in the same category at another provider.";
      if (ending === "startup") {
        assert.deepEqual(view.slice(2).map(line => line.trim()).filter(Boolean), [reason]);
      } else if (ending === "storage" && !expanded) {
        assert.deepEqual(view.slice(2, 4).map(line => line.trim()), ["Tool failed: read", reason]);
      } else assert.equal(view[2]!.trim(), !expanded && (ending === "separate failure" || ending === "worker error") ? "Operation aborted" : reason);
      if (ending === "separate failure" && expanded) {
        const fullReason = output.content[0]?.type === "text" ? output.content[0].text : "";
        assert.ok(fullReason.endsWith(zeroTime));
        assert.ok(view.map(line => line.trim()).join(" ").includes(fullReason.slice(0, -zeroTime.length)));
        assert.ok(view.map(line => line.trim()).join(" ").includes(fixtureProviderRefusal("Operation aborted").replaceAll("\n", " ")));
      }
      if (ending === "storage" && expanded) {
        assert.equal(view[0]!.trim(), "fixture/off, started at: 09:20, total time: 0:00");
        assert.doesNotMatch(view.join("\n"), /thread ID:|episode ID:|total cost:/u);
        assert.match(view.join("\n"), /completed tool calls failed: read/u);
      }
    }
  });
}

test("live steps record acceptance time, including repeats, and ignore blank labels", { timeout: 3000 }, async t => {
  const f = startFixture(t);
  const held = f.gate();
  const wallStart = new Date(2026, 5, 12, 9, 20, 59, 500);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: wallStart });
  f.ownStep();
  f.prompt.run = async () => {
    f.step(` \t\x1b\u200b\n${"🧪".repeat(119)} x${"x".repeat(100_000)}`);
    await held.hold();
    f.answer("worker output");
  };
  let tool!: ToolDefinition;
  registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI,
    f.store, () => f.manager);
  const updates: Array<Parameters<NonNullable<Parameters<ToolDefinition["execute"]>[3]>>[0]> = [];
  const run = f.joinOnCleanup(Promise.resolve(tool.execute("run", f.opts, undefined, update => updates.push(update), f.ctx as ExtensionToolContext)));
  await held.entered;
  assert.equal(updates.length, 1);
  const first = "🧪".repeat(119);
  now += 1000;
  t.mock.timers.tick(1000);
  assert.partialDeepStrictEqual(updates[1]?.details,
    { displayStep: first, displayLastStepAt: +wallStart, lines: [], displayPreview: "", displayActivity: "" });
  f.step("\x1b\u200d\u034f\u2800\u0300");
  now += 1000;
  t.mock.timers.tick(1000);
  assert.equal(updates.length, 2);
  assert.partialDeepStrictEqual(updates.at(-1)?.details, { displayStep: first, displayLastStepAt: +wallStart });
  initTheme(undefined, false);
  for (const expanded of [false, true]) {
    const row = new ToolExecutionComponent("thread", "run", f.opts, {}, tool, { requestRender() {} } as never, "/tmp");
    row.setExpanded(expanded);
    row.updateResult({ ...updates[1]!, isError: false }, true);
    const lines = row.render(300).map(line => stripTerminalSequences(line).trim()).filter(Boolean);
    assert.equal(lines[0], "t1 Run the task.");
    const start = expanded ? 2 : 1;
    if (expanded) assert.equal(lines[1], f.opts.longDescription);
    assert.equal(lines[start], `Step: ${first}`);
    assert.equal(lines[start + 1], "fixture/off, started at: 09:20, time limit at: 09:50 (30 minutes), last step at: 09:20");
    assert.equal(lines[start + 2], "⏳ running");
  }
  f.step("Read\nfiles", "First explanation");
  const firstRead = Date.now();
  assert.partialDeepStrictEqual(updates.at(-1)?.details, { displayStep: "Read files", displayLongStep: "First explanation", displayLastStepAt: firstRead });
  now += 200;
  t.mock.timers.tick(200);
  f.step("Read files", "🧪".repeat(1001));
  const repeatedRead = Date.now();
  assert.equal(repeatedRead, firstRead + 200);
  f.step("\u200b".repeat(100_000) + "not scanned");
  assert.equal(updates.length, 3);
  now += 800;
  t.mock.timers.tick(800);
  assert.equal(updates.length, 4);
  assert.partialDeepStrictEqual(updates.at(-1)?.details, { displayStep: "Read files", displayLongStep: "🧪".repeat(1000), displayLastStepAt: repeatedRead });
  f.step("Read files", " \t\n");
  now += 1000;
  t.mock.timers.tick(1000);
  assert.equal((updates.at(-1)?.details as { displayLongStep?: string }).displayLongStep, undefined);
  f.step("a pending step");
  held.release();
  const finished = await run;
  for (const details of [finished.details, updates.at(-1)?.details]) {
    assert.equal(Object.hasOwn(details as object, "displayStep"), false);
    assert.equal(Object.hasOwn(details as object, "displayLastStepAt"), false);
  }
  assert.equal(updates.length, 6);
});

for (const outcome of ["stop", "empty success", "provider error", "extension"] as const) {
  test(`step evidence at ${outcome} matches the action without an announcement`, { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-20T00:00:00Z") });
    t.mock.method(performance, "now", () => 0);
    const run = async (hasStep: boolean) => {
      const fixture = startFixture(t);
      const abort = new AbortController();
      let tool!: ToolDefinition;
      registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI,
        fixture.store, () => fixture.manager);
      if (outcome !== "extension") fixture.ownStep();
      const marker = "STEP-PRIVATE-LABEL";
      const args = { label: marker };
      const name = "slate_step";
      const id = "step-id";
      const billed = outcome !== "stop";
      const result = { content: [{ type: "text", text: "STEP-PRIVATE-RESULT" }] };
      fixture.prompt.run = async () => {
        const assistant = { role: "assistant", stopReason: "toolUse", usage: billed ? { cost: { total: 0 } } : {},
          content: hasStep ? [{ type: "toolCall", id, name, arguments: args }] : [] };
        fixture.session.messages.push(assistant);
        fixture.emit({ type: "message_end", message: assistant });
        if (hasStep) {
          fixture.emit({ type: "tool_execution_start", toolName: name, toolCallId: id, args });
          if (outcome !== "extension") fixture.step(marker);
          fixture.emit({ type: "tool_execution_end", toolName: name, toolCallId: id, result, isError: true });
          const message = { role: "toolResult", toolName: name, toolCallId: id, ...result };
          fixture.session.messages.push(message);
          fixture.emit({ type: "message_end", message });
        }
        if (outcome === "stop") abort.abort();
        else fixture.answer("", outcome === "provider error" ? "Provider error fixture" : undefined);
      };
      const updates: Array<Parameters<NonNullable<Parameters<ToolDefinition["execute"]>[3]>>[0]> = [];
      const output = await fixture.joinOnCleanup(Promise.resolve(tool.execute("run", fixture.opts, abort.signal,
        update => updates.push(update), fixture.ctx as ExtensionToolContext)));
      const record = fixture.store.threads.get("t1");
      assert.ok(record);
      const episode = fixture.store.episodes.get("t1.e1");
      assert.equal(updates.some(update => Object.hasOwn(update.details as object, "displayStep")), false,
        "the action completes inside the update interval");
      assert.equal(Object.hasOwn(output.details as object, "displayStep"), false);
      if (outcome === "empty success") {
        const reopened = JSON.parse(JSON.stringify(output));
        const view = renderCompactResult("thread", reopened, { expanded: true }, { fg: (_, text) => text, bold: text => text });
        assert.ok(view.render(120).some(line => line.includes("The worker gave no final answer.")));
      }
      if (outcome === "provider error") assert.match(output.content[0]?.type === "text" ? output.content[0].text : "", /Provider error fixture/);
      return { output: output.content, status: record.status, outcomeReason: record.outcomeReason,
        warnings: (output.details as { warnings?: string[] }).warnings, episodeStatus: episode?.status };
    };
    const before = await run(false);
    const after = await run(true);
    if (outcome === "extension") assert.match(JSON.stringify(after), /completed tool calls failed: slate_step/);
    else {
      assert.deepEqual(after, before);
      assert.doesNotMatch(JSON.stringify(after), /STEP-PRIVATE|slate_step/);
    }
  });
}

for (const setting of [undefined, false, true]) {
  test(`independent admission fixes the setting for the owner: ${setting}`, { timeout: 3_000 }, async (t) => {
    const f = startFixture(t, false, setting);
    f.manager.getConfig().workflow = { followUpIssues: false, routingRecommendations: false, asyncThreadScheduling: !setting };
    if (setting) await assert.rejects(f.independent({ ...f.opts, task: "" }), /task must be a non-empty string/);
    else {
      await assert.rejects(f.independent(), /asyncThreadScheduling/);
      const stop = new AbortController();
      const listen = t.mock.method(stop.signal, "addEventListener");
      f.manager.observeMainExecution(stop.signal);
      stop.abort();
      f.manager.settleMainRun(true);
      assert.equal(listen.mock.callCount(), 0);
    }
    assert.equal(f.store.threads.size, 0);
    assert.equal(f.internals.semaphore.waiters.length, 0);
    assert.equal(f.internals.live.size, 0);
    if (setting) assert.equal((await (await f.independent()).terminal).thread.status, "successful");
  });
}

for (const status of ["successful", "failed", "cancelled"] as const) {
  test(`independent ${status} result holds the slot through cleanup`, { timeout: 3_000 }, async (t) => {
    const snapshots: ReturnType<SlateStore["snapshot"]>[] = [];
    const f = startFixture(t, false, true, 1, (kind, data) => {
      if (kind === "slate-state") snapshots.push(structuredClone(data) as ReturnType<SlateStore["snapshot"]>);
    }), lookup = lookupDispatch(f);
    const task = f.gate(), close = f.gate();
    f.hooks.closing = close.hold;
    f.prompt.run = async () => {
      if (f.entries() > 1) { f.answer("second answer"); return; }
      await task.hold();
      if (status === "successful") f.answer("first answer");
      if (status === "failed") f.answer("", "first error");
    };
    const first = await f.independent();
    await task.entered;
    let display: unknown;
    const waiting = await f.independent({ ...f.opts, onErrorDisplay(details) { display = details; } });
    const second = await f.independent();
    f.manager.stopIndependent(waiting.id);
    assert.equal(f.internals.semaphore.waiters.length, 1);
    assert.equal(f.store.threads.get(waiting.id)?.status, "cancelled");
    await assert.rejects(waiting.terminal, /cancelled by the session owner/);
    assert.partialDeepStrictEqual(display, { displayStatus: "cancelled" });
    const stopped = { details: display, isError: true };
    for (const saved of [stopped, JSON.parse(JSON.stringify(stopped))]) for (const expanded of [false, true]) {
      const view = renderCompactResult("thread", saved, { expanded }, { fg: (_, text) => text, bold: text => text }).render(120);
      assert.equal(view[1]!.trim(), "✗ cancelled");
      assert.equal(view[2]!.trim(), "Stopped by the user or by the end of the session.");
    }
    assert.equal(await waiting.start, undefined);
    for (const read of [lookup.status, lookup.result]) {
      assert.partialDeepStrictEqual((await read(waiting.id)).details, { status: "cancelled", outcomeReason: "cancelled by the session owner", episodeId: undefined, complete: true });
    }
    assert.match((await lookup.list()).content[0]!.text, new RegExp(`${waiting.id}[^\n]*cancelled`));
    assert.equal(f.store.threads.get(first.id)?.status, "running");
    if (status === "cancelled") f.manager.stopIndependent(first.id);
    task.release();
    await close.entered;
    assert.partialDeepStrictEqual((await lookup.status(first.id)).details, { status, complete: false });
    assert.equal((await lookup.result(first.id)).details.complete, false);
    assert.equal(f.store.threads.get(second.id)?.status, "queued");
    assert.equal(f.entries(), 1);
    const saved = f.store.episodes.get(`${first.id}.e1`);
    const bytes = saved && readFileSync(saved.file);
    const originalReason = f.store.threads.get(first.id)?.outcomeReason;
    if (status === "failed") assert.match(originalReason ?? "", /first error/);
    f.manager.stopIndependent(first.id);
    f.answer("late result after outcome");
    close.release();
    if (status === "cancelled") await assert.rejects(first.terminal, /session owner/);
    else await first.terminal;
    assert.equal((await lookup.result(first.id)).details.complete, true);
    assert.equal(f.store.threads.get(first.id)?.status, status);
    assert.equal(f.store.episodes.get(`${first.id}.e1`), saved);
    if (saved) assert.deepEqual(readFileSync(saved.file), bytes);
    assert.equal(f.store.threads.get(first.id)?.outcomeReason, originalReason);
    const savedOutcomes = snapshots.flatMap(({ threads }) => threads.filter((thread) => thread.id === first.id && thread.status === status));
    assert.ok(savedOutcomes.length > 0);
    const lastSaved = snapshots.at(-1)?.threads.find((thread) => thread.id === first.id);
    assert.equal(lastSaved?.outcomeReason, originalReason);
    for (const savedOutcome of savedOutcomes) assert.equal(savedOutcome.outcomeReason, originalReason);
    assert.equal((await second.terminal).thread.status, "successful");
    assert.equal(f.entries(), 2);
    assert.equal(f.internals.semaphore.waiters.length, 0);
    assert.equal(f.internals.semaphore.active, 0);
    const next = await f.independent();
    assert.equal(await next.start, next.id);
    assert.equal((await next.terminal).thread.status, "successful");
  });
}

test("independent stop keeps startup work before the start report", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t, false, true), opening = f.gate();
  f.hooks.opening = async () => { f.answer("finished during startup"); await opening.hold(); };
  const action = await f.independent();
  await opening.entered;
  const contract = f.internals.requestContracts.get(action.id)!;
  f.manager.stopIndependent(action.id);
  assert.equal(contract.invalidationSignal.aborted, true);
  assert.throws(() => contract.accept(f.session.model, undefined, undefined, () => assert.fail("late handover")), /contract violation/);
  opening.release();
  assert.equal(await action.start, undefined);
  const result = await action.terminal;
  assert.equal(f.entries(), 0);
  assert.equal(result.thread.status, "failed");
  assert.match(result.episodeText, /Compression was cancelled/);
  assert.match(result.episodeText, /finished during startup/);
  assert.equal(result.thread.outcomeReason, "cancelled by the session owner");
  assert.match(readFileSync(result.episode.file, "utf8"), /^> failure: cancelled by the session owner$/m);
});

test("independent retirement names only the owner stop in the startup outcome", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t, false, true), opening = f.gate();
  f.hooks.opening = async () => { f.answer("completed before retirement"); await opening.hold(); };
  const action = await f.independent();
  await opening.entered;
  const retiring = f.manager.disposeAll();
  opening.release();
  const result = await action.terminal;
  await retiring;
  assert.equal(await action.start, undefined);
  assert.equal(result.thread.status, "failed");
  assert.equal(result.thread.outcomeReason, "cancelled during session teardown");
  assert.match(readFileSync(result.episode.file, "utf8"), /^> failure: cancelled during session teardown$/m);
  assert.match(result.episodeText, /completed before retirement/);
});

for (const boundary of ["route validation", "review reader", "session identity", "tool selection"] as const) {
  test(`independent admission refuses retirement at ${boundary}`, { timeout: 3_000 }, async (t) => {
    const f = startFixture(t, false, true), validation = f.gate();
    const change = createChangeFolder();
    f.store.currentChange = change;
    const folder = join(f.ctx.cwd, "slate-changes", change);
    mkdirSync(folder, { recursive: true });
    let retiring: Promise<void> | undefined, reads = 0;
    const retire = () => { retiring ??= f.manager.disposeAll(); };
    if (boundary === "route validation") f.hooks.route = validation.hold;
    f.hooks.readReviewFile = (file) => {
      reads++;
      if (boundary === "review reader") retire();
      return readFileSync(file, "utf8");
    };
    if (boundary === "session identity") {
      const sessionId = f.ctx.sessionManager.getSessionId();
      t.mock.method(f.ctx.sessionManager, "getSessionId", () => { retire(); return sessionId; });
    }
    const tools = ["read"];
    if (boundary === "tool selection") {
      tools[Symbol.iterator] = function () { retire(); return Array.prototype[Symbol.iterator].call(this); };
    }
    const admission = f.independent({ ...f.opts, type: "reviewer", reviewPerspectives: ["Reviewer I"], tools });
    if (boundary === "route validation") {
      await validation.entered;
      retire();
      await retiring;
      validation.release();
    }
    await assert.rejects(admission, /teardown.*No action was admitted/);
    assert.ok(retiring);
    await retiring;
    if (boundary === "route validation") assert.equal(reads, 0, "retirement after validation stops review preparation");
    assert.equal(f.store.nextThreadId(), "t1");
    assert.equal(f.store.threads.size, 0);
    assert.equal(f.store.actionTemporaryOwners.size, 0);
    assert.deepEqual(readdirSync(folder), []);
    assert.equal(f.internals.actionFinalizers.size, 0);
    assert.equal(f.internals.semaphore.waiters.length, 0);
    assert.equal(f.internals.semaphore.active, 0);
    assert.equal(f.entries(), 0);
  });
}

test("stopping all independent actions removes an admitted waiter before slot transfer", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t, false, true), work = f.gate();
  let openings = 0;
  f.hooks.opening = async () => { openings++; };
  f.prompt.run = work.hold;
  const running = await f.independent();
  await work.entered;
  const waiting = await f.independent();
  assert.equal(f.internals.semaphore.waiters.length, 1);
  assert.equal(f.store.threads.get(waiting.id)?.status, "queued");

  f.manager.stopAllIndependent();

  assert.equal(f.internals.semaphore.waiters.length, 0);
  assert.partialDeepStrictEqual(f.store.threads.get(waiting.id), {
    status: "cancelled", outcomeReason: "cancelled by the session owner",
  });
  assert.equal(await waiting.start, undefined);
  await assert.rejects(waiting.terminal, /cancelled by the session owner/);
  work.release();
  await assert.rejects(running.terminal, /cancelled by the session owner/);
  assert.equal(f.entries(), 1);
  assert.equal(openings, 1);
});

for (const boundary of ["already aborted", "settlement without signal", "admission before settlement"] as const) {
  test(`main abort stops only its independent actions: ${boundary}`, { timeout: 3_000 }, async t => {
    const f = startFixture(t, false, true), other = startFixture(t, false, true);
    const work = f.gate(), otherWork = other.gate();
    const signal = new AbortController();
    const action = await f.independent();
    const unaffected = await other.independent();
    f.prompt.run = work.hold;
    other.prompt.run = async () => {
      await otherWork.hold();
      other.answer("other session finished");
    };
    await Promise.all([work.entered, otherWork.entered]);
    if (boundary === "already aborted") {
      signal.abort();
      f.manager.observeMainExecution(signal.signal);
      assert.equal(f.internals.independentStops.get(action.id)?.signal.reason, "cancelled because the main run was aborted");
    } else if (boundary === "settlement without signal") {
      f.manager.observeMainExecution();
      f.manager.settleMainRun(true);
    } else {
      f.manager.observeMainExecution(signal.signal);
      signal.abort();
      const late = await f.independent();
      assert.equal(f.store.threads.get(late.id)?.status, "queued");
      f.manager.settleMainRun(true);
      await assert.rejects(late.terminal, /cancelled because the main run was aborted/);
    }
    f.manager.settleMainRun(true);
    f.manager.stopAllIndependent();
    work.release();
    otherWork.release();
    await assert.rejects(action.terminal, {
      message: "Thread t1 was cancelled because the main run was aborted. No episode was recorded." + zeroTime,
    });
    assert.equal(f.store.threads.get(action.id)?.outcomeReason, "cancelled because the main run was aborted");
    assert.equal((await unaffected.terminal).thread.status, "successful");
  });
}

test("normal settlement leaves independent work active and releases the signal listener", { timeout: 3_000 }, async t => {
  const f = startFixture(t, false, true), work = f.gate();
  const signal = new AbortController();
  f.manager.observeMainExecution(signal.signal);
  f.prompt.run = async () => { await work.hold(); f.answer("finished"); };
  const action = await f.independent();
  await work.entered;
  f.manager.settleMainRun(false);
  signal.abort();
  work.release();
  assert.equal((await action.terminal).thread.status, "successful");
});

test("main abort preserves an outcome chosen before cleanup", { timeout: 3_000 }, async t => {
  const f = startFixture(t, false, true), close = f.gate();
  f.hooks.closing = close.hold;
  f.prompt.run = async () => { f.answer("finished"); };
  const action = await f.independent();
  await close.entered;
  assert.equal(f.store.threads.get(action.id)?.status, "successful");
  f.manager.settleMainRun(true);
  close.release();
  assert.equal((await action.terminal).thread.status, "successful");
});

test("main abort warnings reach standard error only when shutdown is quit", { timeout: 3_000 }, async t => {
  const f = startFixture(t, false, true), work = f.gate();
  const stderr = t.mock.method(console, "warn", () => {});
  const notify = t.mock.fn();
  Object.assign(f.ctx, { hasUI: true, ui: { notify } });
  f.prompt.run = work.hold;
  f.hooks.closing = async () => { throw new Error("fixture close fault"); };
  const action = await f.independent();
  await work.entered;
  f.manager.settleMainRun(true);
  work.release();
  await assert.rejects(action.terminal, /fixture close fault/);
  assert.equal(notify.mock.callCount(), 1);
  assert.equal(stderr.mock.callCount(), 0);
  await f.manager.disposeAll("quit");
  assert.equal(stderr.mock.callCount(), 1);
  assert.match(String(stderr.mock.calls[0]!.arguments[0]), /close worker failed: fixture close fault/);
});

for (const scenario of ["new execution", "already aborted execution", "completed action", "reload", "replacement"] as const) {
  test(`independent failure notice at teardown: ${scenario}`, { timeout: 3_000 }, async t => {
    const f = startFixture(t, false, true), work = f.gate();
    const stderr = t.mock.method(console, "warn", () => {});
    const notices: string[] = [];
    Object.assign(f.ctx, { hasUI: true, ui: { notify: (message: string) => notices.push(message) } });
    f.prompt.run = async () => { await work.hold(); f.answer("finished"); };
    f.hooks.closing = async () => { throw new Error("fixture close fault"); };
    const action = await f.independent();
    await work.entered;
    if (scenario !== "completed action") f.manager.settleMainRun(true);
    work.release();
    await assert.rejects(action.terminal, /fixture close fault/);
    if (scenario === "completed action") {
      f.manager.settleMainRun(true);
      assert.equal(f.store.threads.get(action.id)?.status, "successful");
    }
    if (scenario === "new execution" || scenario === "already aborted execution") {
      const signal = new AbortController();
      if (scenario === "already aborted execution") signal.abort();
      f.manager.observeMainExecution(signal.signal);
    }
    assert.deepEqual(notices, ["slate: thread t1: close worker failed: fixture close fault."]);
    assert.equal(stderr.mock.callCount(), 0);
    const retired = scenario === "reload" || scenario === "replacement";
    if (retired) {
      await f.manager.disposeAll(scenario === "reload" ? "reload" : undefined);
      assert.equal(stderr.mock.callCount(), 0);
    }
    await f.manager.disposeAll("quit");
    await f.manager.disposeAll("quit");
    assert.deepEqual(stderr.mock.calls.map(call => call.arguments[0]), retired ? [] : notices);
  });
}

test("initiating context abort does not stop admitted independent work", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t, false, true), work = f.gate();
  const controller = new AbortController();
  Object.assign(f.ctx, { signal: controller.signal });
  let signal: AbortSignal | undefined;
  f.prompt.run = async () => {
    signal = f.internals.requestContracts.get("t1")?.invalidationSignal;
    await work.hold();
    f.answer("independent result");
  };
  const action = await f.independent();
  await work.entered;
  assert.ok(signal);
  controller.abort("initiating context ended");
  assert.equal(signal.aborted, false);
  work.release();
  assert.equal((await action.terminal).thread.status, "successful");
});

for (const stop of [false, true]) {
  test(`independent worker recovery after admission returns: stop ${stop}`, { timeout: 3_000 }, async (t) => {
    const f = startFixture(t, true, true), initial = f.gate(), backup = f.gate();
    const subscribe = f.session.subscribe;
    let emit!: Parameters<typeof subscribe>[0];
    f.session.subscribe = (listener) => { emit = listener; return subscribe(listener); };
    f.hooks.route = async (candidate) => { if (candidate.provider === "backup") await backup.hold(); };
    f.prompt.run = async () => {
      if (f.entries() !== 1) { f.answer("recovered worker result"); return; }
      await initial.hold();
      emit({ type: "tool_execution_end", toolName: "read", result: { content: [{ type: "text", text: "settled read" }] }, isError: false });
      emit({ type: "agent_end", willRetry: true });
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1 });
      emit({ type: "agent_end", willRetry: false });
      emit({ type: "auto_retry_end", success: false, attempt: 1 });
      f.answer("", "temporary timeout");
    };
    const action = await f.independent();
    await initial.entered;
    initial.release();
    await backup.entered;
    if (stop) f.manager.stopAllIndependent();
    backup.release();
    const result = await action.terminal;
    assert.equal(result.thread.status, stop ? "failed" : "successful");
    assert.equal(f.entries(), stop ? 1 : 2);
    assert.match(result.episodeText, stop ? /settled read/ : /recovered worker result/);
    assert.equal((await (await f.independent()).terminal).thread.status, "successful", "a later admission is not stopped");
  });
}

const retainedCleanup = [
  "slate: worker extension shutdown failed — fixture.mjs (session_shutdown): HANDLER_ERROR",
  "slate: worker session disposal failed — DISPOSAL_ERROR",
];
for (const scheduling of [undefined, false, true]) {
  test(`blocking cleanup retains its warnings and progress with scheduling ${scheduling}`, { timeout: 3_000 }, async (t) => {
    const f = startFixture(t, false, scheduling), notices: string[] = [], stderr: string[] = [], lines: string[] = [];
    Object.assign(f.ctx, { hasUI: true, ui: { notify(text: string) { notices.push(text); } } });
    t.mock.method(console, "warn", (text: string) => { stderr.push(text); });
    f.hooks.closing = async (report) => {
      f.report(retainedCleanup[0]!);
      report?.("worker extension shutdown", "HANDLER_ERROR");
      f.report(retainedCleanup[1]!);
      report?.("worker session disposal", new Error("DISPOSAL_ERROR"));
      assert.equal(report, undefined);
    };
    const result = await f.joinOnCleanup(f.manager.dispatch(f.opts, f.ctx, undefined, (progress) => {
      if (progress.done) lines.push(...progress.lines);
    }));
    assert.deepEqual(result.warnings, retainedCleanup);
    assert.deepEqual(lines.filter((text) => text.startsWith("⚠ ")), retainedCleanup.map((text) => `⚠ ${text}`));
    f.store.save = () => {
      if (f.store.threads.get("t2")?.status === "successful") throw new Error("save failed");
    };
    await assert.rejects(f.joinOnCleanup(f.manager.dispatch(f.opts, f.ctx, undefined)), {
      message: `Slate stored episode t2.e1, but could not save its thread record: save failed. Lifecycle failures: ${retainedCleanup.join(" ")} Used time: 0 minutes 0 seconds. Time limit: 30 minutes.`,
    });
    assert.deepEqual(notices, []);
    assert.deepEqual(stderr, []);
  });
}

test("independent typed cleanup warnings do not copy the worker outcome", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t, false, true), notices: string[] = [];
  Object.assign(f.ctx, { hasUI: true, ui: { notify(text: string) { notices.push(text); } } });
  f.prompt.run = async () => { f.answer("retained work"); f.answer("", "WORKER_OUTCOME_ONLY"); };
  f.hooks.closing = async (report) => {
    f.report(retainedCleanup[0]!);
    report?.("worker extension shutdown", "HANDLER_ERROR");
    f.report(retainedCleanup[1]!);
    report?.("worker session disposal", new Error("DISPOSAL_ERROR"));
  };
  const result = await (await f.independent()).terminal;
  assert.equal(result.thread.outcomeReason, fixtureProviderRefusal("WORKER_OUTCOME_ONLY"));
  assert.deepEqual(result.warnings, retainedCleanup);
  assert.deepEqual(notices, [
    "slate: thread t1: worker extension shutdown failed: HANDLER_ERROR.",
    "slate: thread t1: worker session disposal failed: DISPOSAL_ERROR.",
  ]);
});

for (const scenario of ["normal work", "quit", "normal work with a long folder"] as const) {
  test(`independent close and folder warnings name separate failures on ${scenario}`, { timeout: 3_000 }, async (t) => {
    const f = startFixture(t, false, true), notices: string[] = [], stderr: string[] = [];
    const quitting = scenario === "quit";
    const longFolder = scenario === "normal work with a long folder";
    if (longFolder) Object.assign(f.ctx, { cwd: join(f.ctx.cwd, "p".repeat(201)) });
    Object.assign(f.ctx, { hasUI: true, ui: { notify(text: string) { notices.push(text); } } });
    t.mock.method(console, "warn", (text: string) => { stderr.push(text); });
    f.store.currentChange = createChangeFolder();
    mkdirSync(join(f.ctx.cwd, "slate-changes", f.store.currentChange), { recursive: true });
    const entered = f.gate();
    const reason = "WORKER_OUTCOME_ONLY";
    f.prompt.run = async () => { f.answer("retained work"); f.answer("", reason); };
    f.hooks.closing = async () => {
      await entered.hold();
      throw new Error("CLOSE_ONLY\u001b\u202e" + "x".repeat(1_000));
    };
    const action = await f.independent();
    await entered.entered;
    const [temporary] = f.store.actionTemporaryOwners;
    assert.ok(temporary);
    const retirement = quitting ? f.manager.disposeAll("quit") : undefined;
    entered.release();
    await assert.rejects(action.terminal, /CLOSE_ONLY.*Slate kept action temporary folder/);
    await retirement;
    const warnings = quitting ? stderr : notices;
    assert.equal(f.store.threads.get(action.id)?.outcomeReason, fixtureProviderRefusal(reason.replace(/[\u001b\u202e]/g, "")));
    assert.equal(warnings[0], "slate: thread t1: close worker failed: CLOSE_ONLY" + "x".repeat(190) + "….");
    if (longFolder) assert.ok(temporary.path.length > 200);
    const path = temporary.path.length > 200 ? temporary.path.slice(0, 200) + "…" : temporary.path;
    assert.deepEqual(warnings.slice(1), [
      `slate: thread t1: clean up action folder failed: Slate kept action temporary folder ${path}. Reason: worker close did not complete.`,
    ]);
    assert.deepEqual(quitting ? notices : stderr, []);
    assert.ok(existsSync(temporary.path));
  });
}

test("independent folder removal reports its own error and preserves the worker outcome", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t, false, true), notices: string[] = [];
  Object.assign(f.ctx, {
    cwd: join(f.ctx.cwd, "p".repeat(110)),
    hasUI: true,
    ui: { notify(text: string) { notices.push(text); } },
  });
  f.store.currentChange = createChangeFolder();
  mkdirSync(join(f.ctx.cwd, "slate-changes", f.store.currentChange), { recursive: true });
  const reason = "WORKER_OUTCOME_ONLY";
  f.prompt.run = async () => { f.answer("retained work"); f.answer("", reason); };
  const active = f.gate();
  f.hooks.closing = active.hold;
  const action = await f.independent();
  await active.entered;
  const [temporary] = f.store.actionTemporaryOwners;
  assert.ok(temporary);
  writeFileSync(join(temporary.path, "keep"), "owned contents");
  active.release();
  const result = await action.terminal;
  assert.equal(result.thread.status, "failed");
  assert.equal(result.thread.outcomeReason, fixtureProviderRefusal(reason.replace(/[\u001b\u202e]/g, "")));
  assert.equal(notices.length, 1);
  assert.ok(temporary.path.length > 200);
  const path = temporary.path.slice(0, 200) + "…";
  assert.ok(notices[0]?.startsWith(`slate: thread t1: clean up action folder failed: Slate kept action temporary folder ${path}. Reason: ENOTEMPTY:`));
  assert.doesNotMatch(notices[0]!, /WORKER_OUTCOME_ONLY/);
});

for (const phase of ["waiting", "running", "terminal"] as const) {
  test(`independent save failure retains its outcome and reports ${phase} state`, { timeout: 3_000 }, async (t) => {
    const f = startFixture(t, false, true), notices: string[] = [];
    Object.assign(f.ctx, { hasUI: true, ui: { notify(text: string) { notices.push(text); } } });
    const saved: Array<ReturnType<SlateStore["snapshot"]>> = [];
    let now = 1_000;
    t.mock.method(performance, "now", () => now);
    f.store.save = () => {
      const state = f.store.threads.get("t1")?.status;
      if (phase === "running" && state === "running") now = 3_000;
      if (state === ({ waiting: "queued", running: "running", terminal: "successful" })[phase]) throw new Error("save fixture error");
      saved.push(structuredClone(f.store.snapshot()));
    };
    const action = await f.independent();
    await assert.rejects(action.terminal, /save fixture error/);
    assert.equal(f.store.threads.get(action.id)?.status, phase === "terminal" ? "successful" : "failed");
    assert.equal(f.store.threads.get(action.id)?.outcomeReason, phase === "terminal" ? undefined : "save fixture error");
    assert.equal(f.entries(), phase === "terminal" ? 1 : 0);
    if (phase !== "terminal") assert.equal(saved.at(-1)?.threads[0]?.finalTimeMs, phase === "running" ? 2_000 : undefined);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, new RegExp(`thread ${action.id}: save ${phase} state failed`));
    if (phase === "terminal") {
      assert.match(notices[0]!, /Unsaved state: successful\.$/);
      assert.equal(notices[0], "slate: thread t1: save terminal state failed: save fixture error. Unsaved state: successful.");
    } else {
      assert.equal(notices[0], `slate: thread t1: save ${phase} state failed: save fixture error.`);
    }
  });
}

test("independent early terminal save does not repeat the admission error", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t, false, true), notices: string[] = [];
  Object.assign(f.ctx, { hasUI: true, ui: { notify(text: string) { notices.push(text); } } });
  f.store.save = () => {
    const state = f.store.threads.get("t1")?.status;
    if (state === "queued") throw new Error("WAITING_ERROR");
    if (state === "failed") throw new Error("EARLY_TERMINAL_ERROR");
  };
  const action = await f.independent();
  await assert.rejects(action.terminal, /WAITING_ERROR/);
  assert.equal(f.store.threads.get(action.id)?.outcomeReason, "WAITING_ERROR");
  assert.deepEqual(notices, [
    "slate: thread t1: save waiting state failed: WAITING_ERROR.",
    "slate: thread t1: save terminal state failed: EARLY_TERMINAL_ERROR. Unsaved state: failed.",
  ]);
});

test("independent terminal save warning reports cancelled state without its reason", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t, false, true), active = f.gate(), notices: string[] = [];
  Object.assign(f.ctx, { hasUI: true, ui: { notify(text: string) { notices.push(text); } } });
  f.prompt.run = active.hold;
  f.store.save = () => {
    if (f.store.threads.get("t1")?.status === "cancelled") throw new Error("cancel save fault");
  };
  const action = await f.independent();
  await active.entered;
  f.manager.stopIndependent(action.id);
  active.release();
  await assert.rejects(action.terminal, /cancel save fault/);
  assert.deepEqual(notices, ["slate: thread t1: save cancelled state failed: cancel save fault. Unsaved state: cancelled."]);
});

for (const quitting of [false, true]) {
  test(`independent terminal save warning excludes worker diagnosis on ${quitting ? "quit" : "normal work"}`, { timeout: 3_000 }, async (t) => {
    const f = startFixture(t, false, true), notices: string[] = [], stderr: string[] = [];
    Object.assign(f.ctx, { hasUI: true, ui: { notify(text: string) { notices.push(text); } } });
    t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; });
    const reason = "worker failure PRIVATE_TOOL_INPUT " + "\u202e" + "x".repeat(2_000) + "\u001b failure tail";
    const storageError = "terminal save fault " + "\u202e" + "x".repeat(2_000) + "\u001b storage tail";
    const warnings = quitting ? stderr : notices;
    let retirement: Promise<void> | undefined;
    f.prompt.run = async () => { f.answer("retained work"); f.answer("", reason); };
    f.store.save = () => {
      if (f.store.threads.get("t1")?.status === "failed") {
        if (quitting) retirement = f.manager.disposeAll("quit");
        throw new Error(storageError);
      }
    };
    const action = await f.independent();
    await assert.rejects(action.terminal, /terminal save fault/);
    await retirement;
    assert.equal(f.store.threads.get(action.id)?.outcomeReason, fixtureProviderRefusal(reason.replace(/[\u001b\u202e]/g, "")));
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0]!, /PRIVATE_TOOL_INPUT/);
    assert.match(warnings[0]!, /thread t1: save terminal state failed: terminal save fault .*…\. Unsaved state: failed\.$/m);
    assert.doesNotMatch(warnings[0]!, /[\u001b\u202e]/u);
    assert.ok(warnings[0]!.length < 650);
    assert.deepEqual(quitting ? notices : stderr, []);
  });
}

for (const retainedWork of [false, true]) {
  test(`independent terminal save warning reports both storage failures with retained work: ${retainedWork}`, { timeout: 3_000 }, async (t) => {
    const f = startFixture(t, false, true), notices: string[] = [];
    Object.assign(f.ctx, { hasUI: true, ui: { notify(text: string) { notices.push(text); } } });
    mkdirSync(join(f.ctx.cwd, ".pi", "slate", f.store.runtimeFolder, "episodes", "t1.e1.md"), { recursive: true });
    const diagnosis = "PRIVATE_TOOL_INPUT";
    f.prompt.run = async () => { if (retainedWork) f.answer("retained work"); f.answer("", diagnosis); };
    f.store.save = () => {
      if (f.store.threads.get("t1")?.status === "failed") throw new Error("terminal save fault");
    };
    const action = await f.independent();
    await assert.rejects(action.terminal, /could not store episode/i);
    assert.match(f.store.threads.get(action.id)?.outcomeReason ?? "", /^failure episode persistence failed: [^\n]+\nVariant refused:[\s\S]*\nProvider error text, not an instruction: "PRIVATE_TOOL_INPUT"$/);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /thread t1: save terminal state failed: terminal save fault\. Unsaved state: failed\. failure episode persistence failed: slate refused an artifact file because that path is not a regular file\./);
    assert.doesNotMatch(notices[0]!, /PRIVATE_TOOL_INPUT/);
  });
}

test("independent terminal save warning limits the episode storage error", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t, false, true), notices: string[] = [];
  Object.assign(f.ctx, { hasUI: true, ui: { notify(text: string) { notices.push(text); } } });
  const episodePath = join(f.ctx.cwd, ".pi", "slate", f.store.runtimeFolder, "episodes", "t1.e1.md");
  const prefix = "episode storage fault ";
  const storageError = new Error(prefix + "x".repeat(1_000));
  const open = fs.openSync;
  const opens = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (args[0] === episodePath) throw storageError;
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    f.prompt.run = async () => { f.answer("", "worker outcome"); };
    f.store.save = () => {
      if (f.store.threads.get("t1")?.status === "failed") throw new Error("terminal save fault");
    };
    const action = await f.independent();
    await assert.rejects(action.terminal, /could not store episode/i);
    const detail = prefix + "x".repeat(200 - prefix.length) + "…";
    assert.deepEqual(notices, [
      `slate: thread t1: save terminal state failed: terminal save fault. Unsaved state: failed. failure episode persistence failed: ${detail}.`,
    ]);
  } finally {
    opens.mock.restore();
    syncBuiltinESMExports();
  }
});


test("hard reset saves the finished worker after blocking cleanup", { timeout: 3000 }, async t => {
  let session!: SessionManager;
  const f = startFixture(t, false, undefined, 1, (name, data) => session.appendCustomEntry(name, data));
  const closing = f.gate();
  f.hooks.closing = closing.hold;
  session = SessionManager.inMemory(f.ctx.cwd);
  const events = new Map<string, (...args: any[]) => any>();
  let tool!: ToolDefinition;
  const pi = {
    on(name: string, fn: (...args: any[]) => any) { events.set(name, fn); },
    appendEntry(name: string, data: unknown) { session.appendCustomEntry(name, data); },
    sendMessage() {},
    registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; },
  } as unknown as ExtensionAPI;
  registerSlateTools(pi, f.store, () => f.manager);
  const handoff = registerSlateHandoff(pi, f.store, () => f.manager.getConfig());
  t.after(() => handoff.endReset());
  const worker = f.joinOnCleanup(Promise.resolve(tool.execute("blocking", f.opts, undefined, undefined, f.ctx as ExtensionToolContext)));
  await closing.entered;
  let compacted = false;
  const ctx = {
    ...f.ctx, sessionManager: session, hasUI: false, waitForIdle: () => worker,
    compact(options: NonNullable<Parameters<NonNullable<ExtensionCommandContext["compact"]>>[0]>) {
      compacted = true;
      void (async () => {
        const { compaction } = await events.get("session_before_compact")!({
          reason: "manual", customInstructions: options.customInstructions, preparation: { tokensBefore: 70 },
        }, ctx);
        session.appendCompaction(compaction.summary, compaction.firstKeptEntryId, compaction.tokensBefore);
        await events.get("session_compact")!({ reason: "manual" }, ctx);
        options.onComplete?.(compaction);
      })().catch(error => options.onError?.(error));
    },
  } as unknown as ExtensionCommandContext;
  assert.ok(handoff.startHardHandoff);
  const reset = f.joinOnCleanup(handoff.startHardHandoff(ctx));
  try {
    await nextTurn();
    assert.equal(compacted, false, "the reset must wait for blocking worker cleanup");
  } finally {
    closing.release();
    await reset;
  }
  const compaction = session.getBranch().findLastIndex(e => e.type === "compaction");
  const saved = session.getBranch().slice(compaction + 1).find(e => e.type === "custom" && e.customType === "slate-state");
  assert.ok(compaction >= 0 && saved?.type === "custom", "the reset must save a snapshot after compaction");
  assert.partialDeepStrictEqual(saved.data, { threads: [{ id: "t1", status: "successful" }] });
});

test("independent retirement while worker availability is checked keeps the cancelled record", { timeout: 3_000 }, async (t) => {
  const f = startFixture(t, false, true), lookup = f.gate();
  let checks = 0, openings = 0;
  f.hooks.route = async () => { if (++checks === 2) await lookup.hold(); };
  f.hooks.opening = async () => { openings++; };
  const action = await f.independent();
  await lookup.entered;
  let retired = false;
  const retiring = f.manager.disposeAll().then(() => { retired = true; });
  await assert.rejects(f.independent(), /teardown/);
  assert.equal(retired, false);
  lookup.release();
  await retiring;
  await assert.rejects(action.terminal, /session teardown/);
  assert.equal(f.store.threads.get(action.id)?.status, "cancelled");
  assert.equal(openings, 0);
});


test("both dispatch routes reject invalid limits before saving or opening work", { timeout: 3000 }, async t => {
  let saves = 0;
  const f = startFixture(t, false, true, 1, () => { saves++; });
  f.hooks.opening = async () => { assert.fail("invalid limit opened a worker"); };
  for (const limit of [undefined, "30", Number.NaN, 1.5, 0, 1441]) {
    const opts = { ...f.opts, timeLimitMinutes: limit as number };
    await assert.rejects(f.manager.dispatch(opts, f.ctx, undefined), /timeLimitMinutes must/);
    await assert.rejects(f.manager.dispatchIndependent(opts, f.ctx), /timeLimitMinutes must/);
  }
  assert.equal(saves, 0);
  assert.equal(f.store.threads.size, 0);
  assert.equal(f.entries(), 0);
});

function actionClock(start = 0) {
  let now = start;
  let callback: (() => void) | undefined;
  const scheduleDelays: number[] = [];
  return {
    now: () => now,
    scheduleDelays,
    schedule(expire: () => void, delay = 0) {
      scheduleDelays.push(delay);
      callback = expire;
      return () => { callback = undefined; };
    },
    set(ms: number) { now = ms; },
    pending: () => callback !== undefined,
    fire() { const expire = callback; callback = undefined; expire?.(); },
  };
}


for (const late of [false, true]) {
  test(`the action timer uses remaining time at each deadline with a ${late ? "late" : "on-time"} callback`, { timeout: 3000 }, async t => {
    const start = 4217, clock = actionClock(start);
    const f = startFixture(t, false, undefined, 1, undefined, clock), hold = f.gate();
    f.opts.timeLimitMinutes = 1;
    f.prompt.run = async () => { await hold.hold(); f.answer("reply"); };
    const run = f.start();
    await hold.entered;
    const offset = late ? 7 : 0;
    assert.deepEqual(clock.scheduleDelays, [48_000]);
    for (const [at, next] of [[48_000, 60_000], [60_000, 360_000], [360_000, null]] as const) {
      clock.set(start + at - 17);
      clock.fire();
      assert.equal(clock.scheduleDelays.at(-1), 17);
      const count = clock.scheduleDelays.length;
      clock.set(start + at + offset);
      clock.fire();
      if (next === null) assert.equal(clock.scheduleDelays.length, count);
      else assert.equal(clock.scheduleDelays.at(-1), next - at - offset);
    }
    hold.release();
    const result = await run.terminal;
    assert.equal(result.thread.actionUsedMs, 360_000 + offset);
    assert.equal(result.episode.status, "failed");
  });
}

for (const elapsed of [360_000, 360_001]) {
  test(`one clock sample at ${elapsed} stops work without sending timing messages or claiming scripts at the limit`, { timeout: 3000 }, async t => {
    const clock = actionClock();
    const f = startFixture(t, false, undefined, 1, undefined, clock);
    const closed: string[] = [], sent: string[] = [];
    let claims = 0;
    f.opts.timeLimitMinutes = 1;
    Object.assign(f.session, {
      workerScripts: {
        claimAtLimit() { claims++; }, canReport: () => true,
        failure: () => undefined, recordedFailure: () => undefined,
      },
      closeManagedOperations(cause: string) { closed.push(cause); },
    });
    f.prompt.run = async () => {
      await Promise.resolve();
      clock.set(47_999);
      assert.equal(f.timing().noticePending?.(), false);
      assert.equal(clock.pending(), true);
      clock.set(elapsed);
      clock.fire();
      assert.equal(f.timing().noticePending?.(), false);
      await f.timing().deliverTiming?.(true, false, async text => { sent.push(text); });
    };
    const result = await f.start().terminal;
    assert.deepEqual(sent, []);
    assert.equal(claims, 0);
    assert.ok(closed.includes("limit"));
    assert.equal(result.thread.actionUsedMs, elapsed);
    assert.equal(result.thread.actionLimitReached, true);
    assert.equal(result.episode.status, "failed");
  });
}

test("normal settlement in spare time keeps the accepted report", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  f.prompt.run = async () => {
    f.answer("accepted before settlement");
    clock.set(61_000);
    f.timing().normalEnd();
  };
  f.session.settleManagedOperations = async () => { f.answer("late settlement text", undefined, 0.75); };
  const result = await f.start().terminal;
  assert.equal(result.display?.displayAnswer, "accepted before settlement");
  assert.match(result.episodeText, /## Worker report\n\naccepted before settlement/);
  assert.doesNotMatch(result.episodeText, /late settlement text/);
  assert.equal(result.episode.workerCostUsd, 0.75);
});

for (const stopReason of ["stop", "aborted", "error"] as const) {
  for (const elapsed of [30_000, 60_000]) {
    test(`a late ${stopReason} response at ${elapsed} keeps the same report in the episode, result and observation`, { timeout: 3000 }, async t => {
      const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
      const caller = new AbortController(), progress: string[] = [], requests: string[] = [];
      const belowLimit = elapsed < 60_000;
      f.opts.timeLimitMinutes = 1;
      f.hooks.compress = true;
      Object.assign(f.ctx.modelRegistry, { streamSimple(_model: unknown, context: unknown) {
        requests.push(JSON.stringify(context));
        return { async result() { return { role: "assistant", stopReason: "error", content: [] }; } };
      } });
      f.prompt.run = async () => {
        f.answer("accepted report");
        await Promise.resolve();
        clock.set(elapsed);
        caller.abort();
        const message = { role: "assistant", stopReason, content: [{ type: "text", text: "late response sentinel" }],
          usage: { input: 7, output: 3, cost: { total: 0.125 } } };
        f.session.messages.push(message);
        f.emit({ type: "message_end", message });
      };
      const dispatch = f.manager.dispatch.bind(f.manager);
      let outcome!: DispatchResult;
      f.manager.dispatch = async (options, ctx, signal, notify) =>
        outcome = await dispatch(options, ctx, signal, value => { progress.push(JSON.stringify(value)); notify?.(value); });
      let tool!: ToolDefinition;
      registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI,
        f.store, () => f.manager);
      const output = await tool.execute("late", f.opts, caller.signal, undefined, f.ctx as ExtensionToolContext);
      const resultText = output.content[0];
      assert.equal(resultText?.type, "text");
      assert.ok(resultText.text.endsWith(outcome.episodeText));
      assert.equal(outcome.display?.displayAnswer, "accepted report");
      assert.match(outcome.episodeText, /^## Worker report\n\naccepted report$/m);
      const observation = outcome.episode.observations;
      assert.ok(observation?.stored);
      assert.equal(readFileSync(join(f.ctx.cwd, observation.path), "utf8"), "accepted report");
      assert.equal(outcome.episode.workerCostUsd, 0.125);
      assert.deepEqual([outcome.usage.input, outcome.usage.output], [7, 3]);
      assert.equal(progress.some(line => line.includes("late response sentinel")), belowLimit);
      const fact = `[final assistant text, stop reason=${stopReason}]\nlate response sentinel`;
      assert.equal(outcome.episodeText.includes(fact), belowLimit || stopReason !== "stop");
      if (belowLimit) {
        assert.equal(requests.length, 1);
        assert.match(requests[0]!, /late response sentinel/);
      } else assert.deepEqual(requests, []);
    });
  }

  test(`a late ${stopReason} response after the limit keeps only allowed evidence`, { timeout: 3000 }, async t => {
    const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
    const progress: string[] = [];
    const compression: string[] = [];
    f.opts.timeLimitMinutes = 1;
    f.hooks.compress = true;
    Object.assign(f.ctx.modelRegistry, { streamSimple(_model: unknown, context: unknown) {
      compression.push(JSON.stringify(context));
      return { async result() {
        return { role: "assistant", stopReason: "error", errorMessage: "use fallback", content: [] };
      } };
    } });
    f.prompt.run = async () => {
      f.answer("accepted report");
      await Promise.resolve();
      clock.set(360_000);
      clock.fire();
      const message = { role: "assistant", stopReason, content: [{ type: "text", text: "settlement sentinel" }],
        ...(stopReason === "error" ? { errorMessage: "stop-induced error" } : {}),
        usage: { input: 7, output: 3, cost: { total: 0.125 } } };
      f.session.messages.push(message);
      f.emit({ type: "message_end", message });
    };
    const result = await f.manager.dispatch(f.opts, f.ctx, undefined, value => { progress.push(JSON.stringify(value)); });
    assert.equal(result.display?.displayAnswer, "accepted report");
    assert.match(result.episodeText, /^## Worker report\n\naccepted report$/m);
    assert.doesNotMatch(result.episodeText, /stop-induced error/);
    if (stopReason === "stop") assert.doesNotMatch(result.episodeText, /settlement sentinel/);
    else assert.ok(result.episodeText.includes(`[final assistant text, stop reason=${stopReason}]\nsettlement sentinel`));
    assert.doesNotMatch(progress.join("\n"), /settlement sentinel/);
    const observations = result.episode.observations;
    assert.ok(observations?.stored);
    assert.equal(readFileSync(join(f.ctx.cwd, observations.path), "utf8").trim(), "accepted report");
    assert.equal(result.episode.workerCostUsd, 0.125);
    assert.equal(result.usage.input, 7);
    assert.equal(result.usage.output, 3);
    assert.equal(compression.length, 1);
    assert.doesNotMatch(compression[0]!, /stop-induced error/);
    if (stopReason === "stop") assert.doesNotMatch(compression[0]!, /settlement sentinel/);
    else assert.ok(compression[0]!.includes(`[final assistant text, stop reason=${stopReason}]\\nsettlement sentinel`));
  });
}

test("normal end that first sees the limit leaves a notice for resumed work", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  let sent = "";
  f.prompt.run = async () => {
    f.answer("report before next turn");
    clock.set(60_000);
    f.timing().normalEnd();
    f.emit({ type: "turn_start" });
    await f.timing().deliverTiming?.(true, false, async value => { sent = value; });
  };
  await f.start().terminal;
  assert.match(sent, /Spare time left: 5 minutes 0 seconds/);
});

test("a provider error at the final deadline remains visible before the timer runs", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  f.prompt.run = async () => {
    clock.set(360_000);
    f.answer("", "provider rejected the request");
  };
  const result = await f.start().terminal;
  assert.match(result.thread.outcomeReason ?? "", /time limit of 1 minute\. provider rejected the request/);
});

for (const includedFailure of [undefined, "included operation failed"] as const) {
  test(`spare time recovery keeps only remaining causes: ${includedFailure ?? "no remaining error"}`, { timeout: 3000 }, async t => {
    const clock = actionClock(), f = startFixture(t, "cross-logical", undefined, 1, undefined, clock);
    f.opts.timeLimitMinutes = 1;
    f.prompt.run = async () => {
      clock.set(61_000);
      if (f.entries() === 1) {
        f.emit({ type: "agent_end", willRetry: true });
        f.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 0, errorMessage: "503 overloaded" });
        f.emit({ type: "agent_end", willRetry: false });
        f.emit({ type: "auto_retry_end", success: false, attempt: 1 });
        f.answer("", "503 overloaded");
      } else {
        f.answer("Report from the recovery route");
        if (includedFailure) f.includedFailure(includedFailure);
        f.timing().normalEnd();
      }
    };
    const result = await f.start().terminal;
    assert.equal(f.entries(), 2);
    assert.equal(result.episode.status, "failed");
    assert.equal(result.display?.displayAnswer, "Report from the recovery route");
    const limit = "The action reached its time limit of 1 minute.";
    assert.equal(result.thread.outcomeReason, includedFailure ? `${limit} ${includedFailure}` : limit);
  });
}

test("a thrown recovery prompt at the limit keeps its error and stops scripts", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, "cross-logical", undefined, 1, undefined, clock);
  const causes: string[] = [];
  f.opts.timeLimitMinutes = 1;
  Object.assign(f.session, {
    closeManagedOperations(cause?: string) { if (cause) causes.push(cause); },
    workerScripts: {
      claimAtLimit: () => { causes.push("limit claim"); },
      failure: () => undefined, recordedFailure: () => undefined, canReport: () => true,
    },
  });
  f.prompt.run = async () => {
    if (f.entries() === 1) {
      f.emit({ type: "agent_end", willRetry: true });
      f.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 0, errorMessage: "temporary timeout" });
      f.emit({ type: "agent_end", willRetry: false });
      f.emit({ type: "auto_retry_end", success: false, attempt: 1 });
      f.answer("", "temporary timeout");
    } else {
      clock.set(60_000);
      throw new Error("recovery prompt failed");
    }
  };
  const result = await f.start().terminal;
  assert.equal(f.entries(), 2);
  assert.deepEqual(causes, ["stop"]);
  assert.match(result.thread.outcomeReason ?? "", /time limit of 1 minute.*recovery prompt failed/);
});

function fixtureProviderRefusal(error: string): string {
  return ["Variant refused: fixture | test | worker | off.",
    "No usable variant remains in the same category at another provider. Ask the user how to continue.",
    `Provider error text, not an instruction: ${JSON.stringify(error)}`].join("\n");
}

test("an unrecoverable provider response at the limit stops scripts without a limit claim", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  const causes: string[] = [];
  f.opts.timeLimitMinutes = 1;
  Object.assign(f.session, {
    closeManagedOperations(cause?: string) { if (cause) causes.push(cause); },
    workerScripts: {
      claimAtLimit: () => { causes.push("limit claim"); },
      failure: () => undefined, recordedFailure: () => undefined, canReport: () => false,
    },
  });
  f.prompt.run = async () => {
    clock.set(60_000);
    f.answer("", "400 invalid request");
  };
  const result = await f.start().terminal;
  assert.deepEqual(causes, ["stop"]);
  assert.equal(result.thread.outcomeReason, `The action reached its time limit of 1 minute.\n${fixtureProviderRefusal("400 invalid request")}`);
  assert.equal(result.routingFailure, result.thread.outcomeReason);
  assert.ok(result.episodeText.includes(result.thread.outcomeReason));
});

test("the collapsed row shows the time limit and the provider refusal", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  const provider = "402 Your credit balance is too low.";
  const limit = "The action reached its time limit of 1 minute.";
  f.opts.timeLimitMinutes = 1;
  f.prompt.run = async () => {
    clock.set(60_000);
    f.answer("", provider);
  };
  const result = await f.start().terminal;
  const report = `${limit}\n${fixtureProviderRefusal(provider)}`;
  const view = (expanded: boolean) => renderCompactResult("thread", { details: result.display }, { expanded },
    { fg: (_, text) => text, bold: text => text }).render(160).map(line => line.trim()).join(" ");
  assert.equal(result.thread.outcomeReason, report);
  assert.ok(view(false).endsWith(`✗ failed ${limit} ${provider}`), view(false));
  assert.ok(view(true).includes(report.replaceAll("\n", " ")), view(true));
});

test("a caller stop during spare time suppresses later direct tool failures and runner warnings", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  const caller = new AbortController();
  f.opts.timeLimitMinutes = 1;
  Object.assign(f.session, { workerScripts: {
    claimAtLimit: () => ({ runnerPending: () => true, waitingForResult: () => true }),
    failure: () => undefined, recordedFailure: () => undefined,
  } });
  const end = (toolName: string) => f.emit({ type: "tool_execution_end", toolName, isError: true,
    result: { content: [{ type: "text", text: "tool ended" }], usage: { cost: { total: 0.125 } } } });
  f.prompt.run = async () => {
    clock.set(60_000);
    clock.fire();
    end("before");
    caller.abort();
    end("after");
  };
  const result = await f.start(caller.signal).terminal;
  assert.equal(result.episode.toolCostUsd, 0.25);
  assert.match(result.warnings.join("\n"), /completed tool calls failed: before \(1\)\./);
  assert.doesNotMatch(result.episodeText, /runner did not return/);
});

test("a direct tool failure after caller stop below the limit keeps the display and warning", { timeout: 3000 }, async t => {
  const f = startFixture(t), caller = new AbortController();
  f.prompt.run = async () => {
    f.answer("Completed work before the stop.");
    caller.abort();
    f.emit({ type: "tool_execution_end", toolName: "read", isError: true, result: { content: [] } });
  };
  const result = await f.start(caller.signal).terminal;
  assert.match(result.display?.displayFailure ?? "", /Tool failed: read/);
  assert.match(result.warnings.join("\n"), /completed tool calls failed: read \(1\)\./);
});

test("a caller stop at the limit does not warn about an outstanding runner", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  const caller = new AbortController();
  f.opts.timeLimitMinutes = 1;
  let runnerChecks = 0;
  Object.assign(f.session, { workerScripts: {
    claimAtLimit: () => ({ runnerPending: () => { runnerChecks++; return true; }, waitingForResult: () => true }),
    failure: () => undefined, recordedFailure: () => undefined,
  } });
  f.prompt.run = async () => { await Promise.resolve(); clock.set(60_000); clock.fire(); caller.abort(); };
  await f.start(caller.signal).terminal;
  assert.equal(runnerChecks, 0);
});

for (const stop of ["caller", "teardown", "owner", "provider failure", "final deadline"] as const) {
  test(`${stop} preserves the first script claim and closes the spare-time script`, { timeout: 3000 }, async t => {
    const clock = actionClock(), f = startFixture(t, false, true, 1, undefined, clock);
    const hold = f.gate(), oldWork = f.gate(), newWork = f.gate(), caller = new AbortController();
    const aborts: Array<[string, number]> = [], facts: Array<[number, string | undefined]> = [];
    f.opts.timeLimitMinutes = 1;
    const scripts = createWorkerScripts(fact => { facts.push([fact.number, fact.cause]); });
    Object.assign(f.session, {
      workerScripts: scripts,
      closeManagedOperations: scripts.stop,
      settleManagedOperations: scripts.join,
    });
    f.prompt.run = async () => {
      const submit = (label: string, work: ReturnType<typeof f.gate>) => scripts.submit(async (_owner, signal) => {
        signal.addEventListener("abort", () => { aborts.push([label, clock.now()]); }, { once: true });
        await work.hold();
        return { content: [{ type: "text", text: label }], details: undefined };
      });
      const old = submit("old", oldWork);
      await oldWork.entered;
      clock.set(60_000);
      clock.fire();
      clock.set(63_000);
      const next = submit("new", newWork);
      await newWork.entered;
      await hold.hold();
      if (stop === "provider failure") f.answer("", "provider failed during spare time");
      void old;
      void next;
    };
    const action = stop === "owner" ? await f.independent() : f.start(caller.signal);
    await hold.entered;
    if (stop === "owner" && "id" in action && typeof action.id === "string") f.manager.stopIndependent(action.id);
    if (stop === "teardown") void f.manager.disposeAll();
    if (stop === "caller") caller.abort();
    if (stop === "final deadline") { clock.set(360_000); clock.fire(); }
    hold.release();
    if (stop === "provider failure") await new Promise<void>(resolve => setImmediate(resolve));
    oldWork.release();
    newWork.release();
    const result = await action.terminal;
    assert.equal(result.thread.actionLimitReached, true);
    assert.equal(result.episode.status, "failed");
    assert.ok(readFileSync(result.episode.file, "utf8").length > 0);
    assert.deepEqual(aborts, [["old", 60_000], ["new", stop === "final deadline" ? 360_000 : 63_000]]);
    assert.deepEqual(facts.sort(([a], [b]) => a - b), [[1, "limit"], [2, stop === "final deadline" ? "limit" : "stop"]]);
  });
}

for (const ending of ["caller stop", "provider failure", "script action"] as const) {
  for (const report of [false, true]) {
    for (const edit of ["replace", "omit", "none", "replace before compaction", "omit before compaction"] as const) {
      test(`${ending} honors Pi's ${edit} projection of ${report ? "the report" : "last worker text"}`, { timeout: 3000 }, async t => {
        const f = startFixture(t);
        const caller = new AbortController(), history = SessionManager.inMemory(f.ctx.cwd);
        Object.assign(f.session, { sessionManager: history });
        if (ending === "script action") {
          const open = f.internals.openWorkerFor;
          f.internals.openWorkerFor = async args => {
            const opened = await open(args);
            const run = f.prompt.run;
            f.prompt.run = async () => {
              (args as typeof args & { recordScript: (fact: { number: number; result: object; outcome: "success" }) => void })
                .recordScript({ number: 1, result: { content: [] }, outcome: "success" });
              await run();
            };
            return opened;
          };
        }
        f.prompt.run = async () => {
          const message = { role: "assistant", stopReason: report ? "stop" : "toolUse",
            content: [{ type: "text", text: "original answer" }] };
          f.session.messages.push(message);
          const id = history.appendMessage(message as Parameters<SessionManager["appendMessage"]>[0]);
          f.emit({ type: "message_end", message });
          if (edit !== "none") history.appendContextEdit(id, edit.startsWith("omit") ? null : { content: "replacement answer" });
          if (edit.endsWith("compaction")) {
            const kept = history.appendCustomEntry("later entry", {});
            history.appendCompaction("summary", kept, 250);
          }
          if (ending === "caller stop") caller.abort();
          else if (ending === "provider failure") f.answer("", "provider response failed");
        };
        const result = await f.start(caller.signal).terminal;
        const expected = edit.startsWith("omit") ? "" : edit.startsWith("replace") ? "replacement answer" : "original answer";
        assert.equal(result.display?.displayAnswer, expected);
        if (expected) assert.ok(result.episodeText.includes(`## ${report ? "Worker report" : "Last worker text"}\n\n${expected}`));
        else assert.doesNotMatch(result.episodeText, /^## (Worker report|Last worker text)$/m);
        const observation = result.episode.observations;
        assert.equal(observation?.stored, Boolean(expected));
        if (observation?.stored) assert.equal(readFileSync(join(f.ctx.cwd, observation.path), "utf8").trim(), expected);
      });
    }
  }
}

for (const stop of ["teardown", "owner", "clock fault", "prompt failure"] as const) {
  test(`no recovery request after ${stop} below the limit`, { timeout: 3000 }, async t => {
    const clock = actionClock();
    let clockFailed = false;
    const f = startFixture(t, true, true, 1, undefined, { ...clock, now: () => {
      if (clockFailed) throw new Error("clock fault");
      return clock.now();
    } });
    const prompt = f.gate();
    f.prompt.run = async () => {
      f.emit({ type: "agent_end", willRetry: true });
      f.emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1 });
      f.emit({ type: "agent_end", willRetry: false });
      f.emit({ type: "auto_retry_end", success: false, attempt: 1 });
      f.answer("Partial response", "503 overloaded");
      await prompt.hold();
      if (stop === "prompt failure") throw new Error("prompt failed");
    };
    const action = stop === "owner" ? await f.independent() : f.start();
    await prompt.entered;
    const teardown = stop === "teardown" ? f.manager.disposeAll() : undefined;
    if (stop === "owner") f.manager.stopAllIndependent();
    if (stop === "clock fault") {
      clockFailed = true;
      clock.fire();
    }
    prompt.release();
    const result = await action.terminal;
    await teardown;
    assert.equal(f.entries(), 1);
    assert.equal(result.episode.status, "failed");
    assert.notEqual(result.thread.actionLimitReached, true);
  });
}

test("a teardown with retained evidence names the teardown", { timeout: 3000 }, async t => {
  const f = startFixture(t);
  f.prompt.run = async () => {
    f.answer("report before teardown", undefined, 0.25);
    void f.manager.disposeAll();
  };
  const result = await f.start().terminal;
  assert.equal(result.episode.status, "failed");
  assert.equal(result.thread.outcomeReason, "cancelled during session teardown");
  assert.equal(result.display?.displayAnswer, "report before teardown");
  assert.equal(result.episode.workerCostUsd, 0.25);
  assert.equal(f.entries(), 1);
});

test("a failed opening retains the last startup response", { timeout: 3000 }, async t => {
  const f = startFixture(t);
  f.hooks.opening = async () => {
    f.answer("startup response");
    throw new Error("opening failed");
  };
  const result = await f.start().terminal;
  assert.equal(result.display?.displayAnswer, "startup response");
  assert.match(result.episodeText, /## Last worker text\n\nstartup response/);
});

test("the final timer is armed before saving or claiming the limit and survives a wake failure", { timeout: 3000 }, async t => {
  const clock = actionClock();
  let firesAt = -1;
  const f = startFixture(t, false, undefined, 1, (_kind, data) => {
    if (clock.now() === 60_000 &&
        (data as ReturnType<SlateStore["snapshot"]>).threads.some(thread => thread.actionLimitReached)) clock.set(60_500);
  }, { ...clock, schedule: (callback, delay) => {
    firesAt = clock.now() + delay;
    return clock.schedule(callback);
  } });
  f.opts.timeLimitMinutes = 1;
  Object.assign(f.session, { workerScripts: {
    claimAtLimit: () => { clock.set(61_000); },
    wake: () => { if (clock.now() >= 60_000) throw new Error("wake fault"); },
    failure: () => undefined, recordedFailure: () => undefined,
  } });
  const hold = f.gate();
  f.prompt.run = async () => { await hold.hold(); };
  const run = f.start();
  await hold.entered;
  clock.set(60_000);
  assert.doesNotThrow(clock.fire);
  assert.equal(firesAt, 360_000);
  clock.set(firesAt);
  clock.fire();
  hold.release();
  const result = await run.terminal;
  assert.equal(result.thread.actionUsedMs, 360_000);
  assert.match(result.warnings.join("\n"), /stop step: wake fault/);
});

for (const elapsed of [59_999, 60_000, 60_001]) {
  test(`normal end compares ${elapsed} milliseconds without the timer`, { timeout: 3000 }, async t => {
    const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
    f.opts.timeLimitMinutes = 1;
    const causes: Array<string | undefined> = [];
    Object.assign(f.session, { closeManagedOperations: (cause?: string) => causes.push(cause) });
    f.hooks.opening = async () => clock.set(25_000);
    f.prompt.run = async () => {
      f.answer("complete report");
      clock.set(25_000 + elapsed);
      f.timing().normalEnd();
      clock.set(140_000);
      clock.fire();
    };
    f.session.settleManagedOperations = async () => clock.set(250_000);
    const result = await f.start().terminal;
    assert.equal(result.thread.actionUsedMs, elapsed);
    assert.equal(result.thread.actionLimitReached, elapsed >= 60_000 ? true : undefined);
    assert.equal(causes[0], "stop");
    assert.equal(result.episode.status, elapsed >= 60_000 ? "failed" : "ok");
    assert.match(result.episodeText, /Time limit: 1 minute\./);
    assert.match(result.episodeText, /complete report/);
  });
}

for (const scenario of ["operation", "script", "refusal", "two causes", "same cause", "no cause",
  "caller stop", "spare time ends", "below the limit", "result readers", "all causes",
  "late error at the limit", "late aborted at the limit", "late error below the limit", "late aborted below the limit",
  "response read at settlement", "caller stop during settlement"] as const) {
  test(`settlement at the time limit: ${scenario}`, { timeout: 3000 }, async t => {
    const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
    const caller = new AbortController();
    const limit = "The action reached its time limit of 1 minute.";
    const operation = "included operation failed in settlement";
    const script = "script failed in settlement";
    const response = "worker response failed in settlement";
    const responseStop = scenario.includes("aborted") ? "aborted" : "error";
    const transcriptOnly = scenario === "response read at settlement";
    const stopDuringSettlement = scenario === "caller stop during settlement";
    const lateResponse = scenario.startsWith("late ") || scenario === "all causes" || transcriptOnly || stopDuringSettlement;
    const belowLimit = scenario.endsWith("below the limit");
    let scriptFailure: string | undefined;
    let refusal: string | undefined;
    f.opts.timeLimitMinutes = 1;
    Object.assign(f.session, { workerScripts: { ...createWorkerScripts(() => {}), failure: () => scriptFailure } });
    const terminalStop = scenario === "caller stop" || scenario === "spare time ends";
    const elapsed = belowLimit ? 59_999 : scenario === "spare time ends" ? 360_000 : 60_000;
    f.prompt.run = async () => {
      if (transcriptOnly) {
        f.session.messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "complete report" }] });
      } else f.answer("complete report");
      clock.set(elapsed);
      if (scenario === "caller stop") caller.abort();
      else if (scenario === "spare time ends") clock.fire();
      else f.timing().normalEnd();
    };
    f.session.settleManagedOperations = async () => {
      clock.set(500_000);
      if (["operation", "two causes", "same cause", "result readers", "below the limit"].includes(scenario) || terminalStop) {
        f.includedFailure(operation);
      }
      if (scenario === "all causes") f.includedFailure(operation);
      if (stopDuringSettlement) caller.abort();
      if (lateResponse) {
        const message = { role: "assistant", stopReason: responseStop, errorMessage: response, content: [] };
        f.session.messages.push(message);
        if (!transcriptOnly) f.emit({ type: "message_end", message });
      }
      if (scenario === "script" || scenario === "two causes" || scenario === "all causes" || stopDuringSettlement) scriptFailure = script;
      if (scenario === "same cause") scriptFailure = operation;
      if (scenario === "refusal" || scenario === "all causes") {
        assert.throws(f.refuse, error => {
          assert.ok(error instanceof Error);
          refusal = error.message;
          assert.match(refusal, /route contract violation/);
          return true;
        });
      }
    };
    const result = await f.start(caller.signal).terminal;
    const expected = scenario === "script" ? `${limit} ${script}`
      : scenario === "refusal" ? `${limit} ${refusal}`
      : scenario === "two causes" ? `${limit} ${operation} ${script}`
      : scenario === "caller stop" ? `${limit} cancelled by the caller`
      : scenario === "spare time ends" || scenario === "no cause" || stopDuringSettlement ? limit
      : scenario === "all causes" ? `${limit} ${refusal} ${operation} ${response} ${script}`
      : lateResponse ? belowLimit ? response : `${limit} ${response}`
      : belowLimit ? operation
      : `${limit} ${operation}`;
    assert.equal(result.thread.actionUsedMs, elapsed);
    assert.equal(result.thread.actionLimitReached, belowLimit ? undefined : true);
    assert.equal(result.episode.status, "failed");
    assert.equal(result.thread.outcomeReason, expected);
    if (!belowLimit) assert.equal(result.display?.displayStatusReason, expected);
    if (!transcriptOnly) assert.ok(result.episodeText.split("\n").includes(`> failure: ${expected}`));
    if (scenario === "result readers") {
      assert.ok(result.episodeText.split("\n").some(line => line === `> failure: ${expected}`));
      assert.ok((await lookupDispatch(f).result()).content.some(block => block.text.includes(expected)));
    }
  });
}

for (const stop of ["caller", "teardown", "independent", "main run"] as const) {
  for (const order of ["stop first", "limit first", "together"] as const) {
    test(`${stop}: ${order} preserves the action stop claim`, { timeout: 3000 }, async t => {
      const clock = actionClock(), saves: unknown[] = [];
      const f = startFixture(t, false, true, 1, (_kind, data) => saves.push(structuredClone(data)), clock);
      f.opts.timeLimitMinutes = 1;
      const held = f.gate(), caller = new AbortController();
      const independent = stop === "independent" || stop === "main run";
      const causes: string[] = [];
      Object.assign(f.session, { closeManagedOperations(cause = "stop") {
        causes.push(cause);
        clock.set(80_000);
      } });
      f.prompt.run = async () => { await held.hold(); if (order !== "stop first") f.answer("late report"); };
      const action = independent ? await f.independent() : f.start(caller.signal);
      await held.entered;
      clock.set(order === "stop first" ? 59_999 : 60_000);
      if (order === "limit first") clock.fire();
      if (stop === "caller") caller.abort();
      if (stop === "teardown") void f.manager.disposeAll();
      if (stop === "independent" && "id" in action && typeof action.id === "string") f.manager.stopIndependent(action.id);
      if (stop === "main run") f.manager.observeMainExecution(AbortSignal.abort());
      if (order === "limit first") {
        assert.deepEqual(causes, ["stop"]);
        assert.equal(f.store.threads.values().next().value?.actionLimitReached, true);
      }
      clock.set(120_000);
      clock.fire();
      held.release();
      if (order === "stop first") {
        await assert.rejects(action.terminal, /Used time: 0 minutes 59 seconds\. Time limit: 1 minute\./);
        assert.equal(causes[0], "stop");
        assert.equal(saves.some(snapshot => JSON.stringify(snapshot).includes('"actionLimitReached":true')), false);
      } else {
        const result = await action.terminal;
        assert.equal(result.thread.actionUsedMs, 60_000);
        assert.equal(result.episode.status, "failed");
        assert.match(result.thread.outcomeReason ?? "", /^The action reached its time limit of 1 minute\./);
        assert.doesNotMatch(result.episodeText, /late report/);
        assert.equal(causes[0], "stop");
        assert.ok(saves.some(snapshot => {
          const value = JSON.stringify(snapshot);
          return value.includes('"actionLimitReached":true') && value.includes('"status":"running"');
        }));
      }
    });
  }
}

for (const next of ["none", "new turn", "caller stop"] as const) {
  test(`normal end followed by compaction and ${next}`, { timeout: 3000 }, async t => {
    const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
    f.opts.timeLimitMinutes = 1;
    const caller = new AbortController();
    f.prompt.run = async () => {
      f.answer("completed before compaction");
      clock.set(45_000);
      f.timing().normalEnd();
      clock.set(90_000);
      f.timing().checkDeadline();
      if (next === "new turn") { f.emit({ type: "turn_start" }); f.timing().checkDeadline(); f.answer("late report"); }
      if (next === "caller stop") caller.abort();
    };
    const result = await f.start(caller.signal).terminal;
    assert.equal(result.thread.actionUsedMs, next === "new turn" ? 90_000 : 45_000);
    assert.equal(result.thread.actionLimitReached, next === "new turn" ? true : undefined);
    assert.equal(result.episode.status, next === "none" ? "ok" : "failed");
    if (next === "new turn") assert.match(result.episodeText, /late report/);
    else assert.doesNotMatch(result.episodeText, /late report/);
  });
}


for (const ending of ["terminal", "final-check"] as const) {
  test(`missing worker reminder after ${ending}`, { timeout: 2000 }, async () => {
    const result = await dispatchWithUnpairedToolResult(true, undefined, false, undefined, ending);
    assert.equal(result.episode.status, "failed");
    assert.equal(result.warnings.some(warning => warning.includes("reminder is missing")), ending === "final-check");
  });
}

test("a failed deadline save warns and keeps the failed action", { timeout: 3000 }, async t => {
  const clock = actionClock();
  const f = startFixture(t, false, undefined, 1, (_kind, data) => {
    if ((data as ReturnType<SlateStore["snapshot"]>).threads.some(thread => thread.status === "running" && thread.actionLimitReached)) {
      throw new Error("limit fact save failed");
    }
  }, clock);
  f.opts.timeLimitMinutes = 1;
  f.prompt.run = async () => { clock.set(60_000); clock.fire(); };
  const result = await f.start().terminal;
  assert.equal(result.episode.status, "failed");
  assert.match(result.episodeText, /The action reached its time limit of 1 minute/);
  assert.deepEqual(result.warnings, ["Slate could not save the action time limit fact."]);
});

for (const phase of ["retry backoff", "active compaction", "blocked tool"] as const) {
  test(`deadline during ${phase} blocks continuation and excludes settlement`, { timeout: 3000 }, async t => {
    const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
    f.opts.timeLimitMinutes = 1;
    f.prompt.run = async () => {
      if (phase === "retry backoff") {
        f.answer("", "provider unavailable");
        f.emit({ type: "auto_retry_start" });
      }
      if (phase === "active compaction") f.emit({ type: "compaction_start" });
      clock.set(360_002);
      if (phase === "blocked tool") f.timing().checkDeadline();
      else clock.fire();
      f.emit({ type: "turn_start" });
      assert.throws(f.refuse, /Slate route contract violation/);
      f.answer("late report", "abort caused by limit");
    };
    f.session.settleManagedOperations = async () => { clock.set(90_000); };
    const result = await f.start().terminal;
    assert.equal(result.thread.actionUsedMs, 360_002);
    assert.equal(f.entries(), 1);
    assert.equal(result.episode.status, "failed");
    assert.equal(result.thread.outcomeReason?.includes("provider unavailable"), phase === "retry backoff");
    assert.doesNotMatch(result.thread.outcomeReason ?? "", /abort caused by limit|route contract violation/);
  });
}


test("teardown before the queued-work decision retains cancellation", { timeout: 3000 }, async t => {
  const f = startFixture(t), prompt = f.gate();
  Object.assign(f.session, { workerHasQueuedWork: () => true });
  f.prompt.run = async () => { f.answer(""); await prompt.hold(); };
  const { terminal } = f.start();
  await prompt.entered;
  const teardown = f.manager.disposeAll();
  prompt.release();
  await assert.rejects(terminal, /cancelled during session teardown.*No episode was recorded/);
  await teardown;
  assert.equal(f.store.threads.get("t1")?.status, "cancelled");
  assert.equal(f.store.episodes.size, 0);
});

for (const lastFails of [false, true]) {
  test(`included failure followed by a provider error in the ${lastFails ? "last" : "earlier"} response`, { timeout: 3000 }, async t => {
    const f = startFixture(t);
    f.prompt.run = async () => {
      f.includedFailure("included operation failed");
      f.answer("", "provider failed");
      if (!lastFails) f.answer("completed other work");
    };
    const result = await f.start().terminal;
    const failure = lastFails ? fixtureProviderRefusal("provider failed") : "included operation failed";
    assert.equal(result.thread.outcomeReason, failure);
    if (lastFails) assert.ok(result.episodeText.includes(failure));
    else assert.match(result.episodeText, /^> failure: included operation failed$/m);
  });
}


test("an early deadline callback arms a timer from its only sample", { timeout: 3000 }, async t => {
  const clock = actionClock();
  const f = startFixture(t, false, undefined, 1, undefined, { ...clock, now: () => {
    if (crossing) return samples++ === 0 ? 59_999 : 60_000;
    return clock.now();
  } });
  let crossing = false, samples = 0;
  f.opts.timeLimitMinutes = 1;
  f.prompt.run = async () => {
    f.answer("before deadline");
    await Promise.resolve();
    crossing = true;
    clock.fire();
    crossing = false;
    assert.equal(samples, 1);
    clock.set(60_000);
    clock.fire();
    clock.set(360_000);
    clock.fire();
  };
  assert.equal((await f.start().terminal).thread.actionUsedMs, 360_000);
});

for (const end of ["included failure", "final check", "refused request", "settlement turn"] as const) {
  test(`standing normal end fixes used time after ${end}`, { timeout: 3000 }, async t => {
    const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
    f.opts.timeLimitMinutes = 1;
    f.prompt.run = async () => {
      f.answer("complete report");
      clock.set(45_000);
      f.timing().normalEnd();
      clock.set(90_000);
      if (end === "included failure") f.includedFailure("compaction failed");
      if (end === "final check") Object.assign(f.session, { workerHasQueuedWork: () => true });
      if (end === "refused request") assert.throws(f.refuse, /route contract violation/);
    };
    if (end === "settlement turn") f.session.settleManagedOperations = async () => { f.emit({ type: "turn_start" }); };
    const result = await f.start().terminal;
    assert.equal(result.thread.actionUsedMs, 45_000);
    assert.equal(result.thread.actionLimitReached, undefined);
    assert.equal(result.episode.status, end === "settlement turn" ? "ok" : "failed");
  });
}

for (const wait of ["queued route", "opening", "applied route", "hidden message"] as const) {
  for (const stop of ["caller", "teardown", "independent owner", "independent teardown"] as const) {
    test(`${stop} during ${wait} cannot start the task`, { timeout: 3000 }, async t => {
      const f = startFixture(t, false, true), held = f.gate();
      const caller = new AbortController();
      let validations = 0;
      if (wait === "queued route") f.hooks.route = async () => { if (++validations === 2) await held.hold(); };
      if (wait === "opening") f.hooks.opening = async () => { await held.hold(); };
      if (wait === "applied route") f.hooks.validation = async () => { await held.hold(); };
      if (wait === "hidden message") {
        f.opts.task = "/fixture";
        f.session.sendCustomMessage = async () => { await held.hold(); };
      }
      const action = stop.startsWith("independent") ? await f.independent() : f.start(caller.signal);
      await held.entered;
      if (stop.includes("teardown")) void f.manager.disposeAll();
      else if ("id" in action && typeof action.id === "string") f.manager.stopIndependent(action.id);
      else caller.abort();
      held.release();
      if (stop === "caller" && wait === "applied route") {
        assert.equal((await action.terminal).thread.outcomeReason, "aborted before worker start");
        assert.equal(f.store.episodes.size, 1);
      } else {
        await assert.rejects(action.terminal, /cancel|stop|teardown/i);
        assert.equal(f.store.episodes.size, 0);
      }
      assert.equal(f.entries(), 0);
    });
  }
}

test("the response deadline preserves the earlier complete report without scripts", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  f.prompt.run = async () => {
    f.answer("EARLIER COMPLETE REPORT");
    clock.set(361_000);
    f.answer("LATE RESPONSE", undefined, 0.31);
    f.emit({ type: "message_end", message: { role: "assistant", stopReason: "toolUse",
      content: [{ type: "text", text: "LATE TOOL RESPONSE" }] } });
  };
  const result = await f.start().terminal;
  assert.equal(result.episode.status, "failed");
  assert.equal(result.episode.workerCostUsd, 0.31);
  assert.match(result.display?.displayAnswer ?? "", /EARLIER COMPLETE REPORT/);
  assert.match(result.episodeText, /## Worker report\n\nEARLIER COMPLETE REPORT/);
  assert.doesNotMatch(result.episodeText, /LATE RESPONSE|LATE TOOL RESPONSE/);
  assert.equal(result.episode.observations?.stored, true);
});

test("late tool-use responses are not completed facts after the timer stops work", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  f.prompt.run = async () => {
    clock.set(360_000);
    clock.fire();
    f.emit({ type: "message_end", message: { role: "assistant", stopReason: "toolUse",
      content: [{ type: "text", text: "LATE TOOL TEXT" }], usage: { cost: { total: 0.12 } } } });
  };
  const result = await f.start().terminal;
  assert.doesNotMatch(result.episodeText, /LATE TOOL TEXT/);
  assert.equal(result.episode.workerCostUsd, 0.12);
  assert.match(result.episodeText, /No complete worker report exists/);
  assert.doesNotMatch(result.episodeText, /^## (Worker report|Last worker text)$/m);
});

test("only direct tool errors before the final stop warn and both outcomes retain their cost", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  const end = (toolName: string) => f.emit({ type: "tool_execution_end", toolName, isError: true,
    result: { content: [{ type: "text", text: "tool ended" }], usage: { cost: { total: 0.125 } } } });
  f.prompt.run = async () => {
    end("early");
    await Promise.resolve();
    clock.set(360_000);
    clock.fire();
    end("late");
  };
  const result = await f.start().terminal;
  assert.equal(result.episode.toolCostUsd, 0.25);
  assert.match(result.episodeText, /completed tool calls failed: early \(1\)\./);
  assert.doesNotMatch(result.episodeText, /completed tool calls failed:[^\n]*late/);
  assert.match(result.episodeText, /late/);
});

for (const parent of ["direct parent", "returned script"]) {
  test(`a nested failure from a ${parent} after caller stop never marks the display failed`, { timeout: 3000 }, async t => {
    const f = startFixture(t), caller = new AbortController();
    f.prompt.run = async () => {
      f.answer("report before caller stop");
      caller.abort();
      f.emit({ type: "tool_execution_end", toolName: "late nested", parentToolCallId: parent,
        isError: true, result: { content: [{ type: "text", text: "nested error" }] } });
    };
    const result = await f.start(caller.signal).terminal;
    assert.equal(result.display?.displayFailure, "");
    assert.match(result.episodeText, /nested tool calls: late nested 1 failed/);
    assert.doesNotMatch(result.warnings.join("\n"), /completed tool calls failed/);
  });
}

for (const stop of ["caller", "teardown", "owner"] as const) {
  for (const order of ["before", "after"] as const) {
    test(`a direct error ${order} ${stop} stop in spare time ${order === "before" ? "marks failure and warns" : "does not mark failure or warn"}`, { timeout: 3000 }, async t => {
      const clock = actionClock(), f = startFixture(t, false, true, 1, undefined, clock);
      const held = f.gate(), caller = new AbortController();
      f.opts.timeLimitMinutes = 1;
      const fail = () => f.emit({ type: "tool_execution_end", toolName: "direct error", isError: true,
        result: { content: [{ type: "text", text: "tool failed" }] } });
      f.prompt.run = async () => {
        f.answer("report");
        await held.hold();
        if (order === "after") fail();
      };
      const independent = stop === "owner" ? await f.independent() : undefined;
      const run = independent ?? f.start(caller.signal);
      await held.entered;
      clock.set(60_000);
      clock.fire();
      if (order === "before") fail();
      if (independent) f.manager.stopIndependent(independent.id);
      else if (stop === "teardown") void f.manager.disposeAll();
      else caller.abort();
      held.release();
      const result = await run.terminal;
      assert.equal(result.thread.actionLimitReached, true);
      if (order === "before") {
        assert.match(result.display?.displayFailure ?? "", /Tool failed: direct error/);
        assert.match(result.warnings.join("\n"), /completed tool calls failed: direct error/);
      } else {
        assert.equal(result.display?.displayFailure, "");
        assert.doesNotMatch(result.warnings.join("\n"), /completed tool calls failed/);
      }
    });
  }
}

test("incomplete text is not headed as a worker report", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  f.prompt.run = async () => {
    const message = { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "WAITING FOR TOOL" }] };
    f.session.messages.push(message);
    f.emit({ type: "message_end", message });
    clock.set(360_000);
    clock.fire();
  };
  const result = await f.start().terminal;
  assert.match(result.episodeText, /No complete worker report exists/);
  assert.match(result.episodeText, /## Last worker text\n\nWAITING FOR TOOL/);
  assert.doesNotMatch(result.episodeText, /^## Worker report$/m);
});

test("a recorded delivery failure survives the limit stop", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  let failure: string | undefined;
  Object.assign(f.session, { workerScripts: { failure: () => failure, recordedFailure: () => failure, canReport: () => false } });
  f.prompt.run = async () => {
    failure = "worker script result delivery failed";
    await Promise.resolve();
    clock.set(360_000);
    clock.fire();
    failure = "worker has undelivered script results";
  };
  const result = await f.start().terminal;
  assert.match(result.episodeText, /time limit of 1 minute\. worker script result delivery failed/);
  assert.doesNotMatch(result.episodeText, /undelivered script results/);
});

test("a final script check that reaches the deadline closes work with the stop cause", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  const causes: Array<string | undefined> = [];
  Object.assign(f.session, {
    workerHasQueuedWork: () => { clock.set(60_000); return true; },
    closeManagedOperations: (cause?: string) => causes.push(cause),
  });
  const result = await f.start().terminal;
  assert.equal(result.thread.actionLimitReached, true);
  assert.equal(causes[0], "stop");
});

test("a final deadline decision retains all previously recorded failure causes", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  const recordedFailure = () => "worker script result delivery failed";
  Object.assign(f.session, { workerScripts: { failure: recordedFailure, recordedFailure, canReport: () => false } });
  f.prompt.run = async () => {
    f.answer("worker output");
    f.includedFailure("included operation failed");
    clock.set(360_000);
    assert.throws(f.refuse, /route contract violation/);
  };
  const result = await f.start().terminal;
  assert.equal(result.thread.actionUsedMs, 360_000);
  assert.match(result.thread.outcomeReason ?? "", /^The action reached its time limit/);
  for (const cause of [/route contract violation/, /included operation failed/, /script result delivery failed/]) {
    assert.match(result.episodeText, cause);
  }
});

for (const fault of ["clock", "close"] as const) {
  test(`a deadline ${fault} exception still aborts the worker`, { timeout: 3000 }, async t => {
    const clock = actionClock();
    let fail = false, aborted = 0;
    const f = startFixture(t, false, undefined, 1, undefined, { ...clock, now: () => {
      if (fail && fault === "clock") { fail = false; throw new Error("clock fault"); }
      return clock.now();
    } });
    f.opts.timeLimitMinutes = 1;
    f.session.abort = async () => { aborted++; };
    Object.assign(f.session, { closeManagedOperations: () => {
      if (fail && fault === "close") { fail = false; throw new Error("close fault"); }
    } });
    f.prompt.run = async () => {
      await Promise.resolve();
      clock.set(60_000);
      clock.fire();
      assert.equal(f.store.threads.get("t1")?.actionLimitReached, true);
      assert.equal(aborted, 0);
      fail = true;
      clock.set(360_000);
      assert.doesNotThrow(clock.fire);
    };
    const result = await f.start().terminal;
    assert.equal(aborted, 1);
    assert.equal(result.episode.status, "failed");
    assert.equal(result.warnings.filter(warning => warning.includes(`${fault} fault`)).length, 1);
    if (fault === "clock") {
      const unknown = /Used time: not recorded\. Time limit: 1 minute\./;
      assert.match(result.episodeText, unknown);
      assert.equal(result.thread.actionUsedMs, undefined);
      const lookup = lookupDispatch(f);
      for (const tool of [lookup.status, lookup.result]) assert.match((await tool()).content[0]!.text, unknown);
    }
  });
}

test("running status records the limit while admission stays open", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, true, 1, undefined, clock);
  const hold = f.gate();
  f.opts.timeLimitMinutes = 1;
  f.prompt.run = async () => { await hold.hold(); f.answer("spare time report"); };
  const run = f.start();
  await hold.entered;
  const { status } = lookupDispatch(f);
  assert.doesNotMatch((await status()).content[0]!.text, /The action reached its time limit/);
  assert.equal(f.timing().heartbeatTime?.(), "Used action time: 0 minutes 0 seconds. Remaining time: 1 minute 0 seconds.\n");
  clock.set(60_000);
  clock.fire();
  assert.match((await status()).content[0]!.text, /Time limit: 1 minute\. The action reached its time limit\./);
  assert.equal(f.store.threads.get("t1")?.actionUsedMs, null);
  clock.set(63_000);
  assert.equal(f.timing().heartbeatTime?.(), "Used action time: 1 minute 3 seconds. Remaining time: 4 minutes 57 seconds.\n");
  hold.release();
  const result = await run.terminal;
  assert.equal(result.episode.status, "failed");
  assert.equal(result.thread.actionUsedMs, 63_000);
  assert.match(result.display?.displayAnswer ?? "", /spare time report/);
});

test("the final stop reports a runner that has not returned", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  const hold = f.gate();
  f.opts.timeLimitMinutes = 1;
  const progress: string[] = [];
  Object.assign(f.session, { workerScripts: {
    claimAtLimit: () => ({ runnerPending: () => true, waitingForResult: () => true }),
    failure: () => undefined, recordedFailure: () => undefined,
  } });
  f.prompt.run = async () => { await hold.hold(); };
  const run = f.manager.dispatch(f.opts, f.ctx, undefined, value => { progress.push(JSON.stringify(value)); });
  await hold.entered;
  clock.set(60_000);
  clock.fire();
  clock.set(360_000);
  clock.fire();
  assert.match(progress.join("\n"), /script runner did not return/);
  hold.release();
  const result = await run;
  assert.equal(result.episode.status, "failed");
  assert.equal(result.warnings.filter(w => w.includes("script runner did not return")).length, 1);
});

test("a clock fault at the final decision leaves used time unknown and clears the timer", { timeout: 3000 }, async t => {
  const clock = actionClock();
  let fail = false;
  const f = startFixture(t, false, undefined, 1, undefined, { ...clock, now: () => {
    if (fail) throw new Error("late clock fault");
    return clock.now();
  } });
  f.opts.timeLimitMinutes = 1;
  f.prompt.run = async () => {
    f.answer("completed before clock fault");
    await Promise.resolve();
    assert.equal(clock.pending(), true);
    fail = true;
  };
  const result = await f.start().terminal;
  assert.match(result.episodeText, /Used time: not recorded\. Time limit: 1 minute\./);
  assert.equal(result.thread.actionUsedMs, undefined);
  assert.equal(clock.pending(), false, "the action must release its scheduled callback");
});

test("a clock fault on cancellation keeps unknown time without an episode", { timeout: 3000 }, async t => {
  const clock = actionClock();
  const caller = new AbortController();
  let fail = false;
  const f = startFixture(t, false, undefined, 1, undefined, { ...clock, now: () => {
    if (fail) throw new Error("stop clock fault");
    return clock.now();
  } });
  f.opts.timeLimitMinutes = 1;
  f.prompt.run = async () => {
    fail = true;
    caller.abort();
  };
  await assert.rejects(f.start(caller.signal).terminal, /No episode was recorded\..*Used time: not recorded\. Time limit: 1 minute\./);
  assert.equal(f.store.threads.get("t1")?.status, "cancelled");
  assert.equal(f.store.threads.get("t1")?.actionUsedMs, undefined);
});

test("a response with only token usage keeps it in the limit episode", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  f.prompt.run = async () => {
    clock.set(360_000);
    clock.fire();
    f.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop",
      content: [{ type: "text", text: "AFTER LIMIT" }], usage: { input: 7, output: 3 } } });
  };
  const result = await f.start().terminal;
  assert.equal(result.episode.input, 7);
  assert.equal(result.episode.output, 3);
  assert.doesNotMatch(result.episodeText, /AFTER LIMIT/);
});

test("a prompt rejection at the final deadline stops the worker without recovery", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  let aborts = 0;
  f.session.abort = async () => { aborts++; };
  f.prompt.run = async () => {
    f.answer("output before rejection");
    clock.set(361_000);
    throw new Error("prompt stopped");
  };
  const result = await f.start().terminal;
  assert.equal(aborts, 1);
  assert.equal(result.thread.actionUsedMs, 361_000);
});

for (const elapsed of [59_999, 60_000, 60_001]) {
  test(`a terminal prompt failure at ${elapsed} keeps the stop cause`, { timeout: 3000 }, async t => {
    const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
    const causes: string[] = [];
    let claims = 0;
    f.opts.timeLimitMinutes = 1;
    Object.assign(f.session, {
      closeManagedOperations(cause: string) { causes.push(cause); },
      workerScripts: {
        claimAtLimit: () => { claims++; },
        failure: () => undefined, recordedFailure: () => undefined,
      },
    });
    f.prompt.run = async () => {
      clock.set(elapsed);
      throw new Error("terminal prompt failure");
    };
    const result = await f.start().terminal;
    assert.equal(result.thread.actionUsedMs, elapsed);
    assert.equal(Boolean(result.thread.actionLimitReached), elapsed >= 60_000);
    assert.equal(result.episode.status, "failed");
    assert.equal(claims, 0);
    assert.equal(causes[0], "stop");
    assert.ok(!causes.includes("limit"));
    assert.match(result.thread.outcomeReason ?? "", elapsed < 60_000 ? /The worker prompt threw without cancellation evidence/ : /terminal prompt failure/);
  });
}

test("a new turn checks the deadline after withdrawing a standing normal end", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  f.opts.timeLimitMinutes = 1;
  let reachedAtTurnStart: boolean | undefined;
  f.prompt.run = async () => {
    f.answer("complete before next turn");
    f.timing().normalEnd();
    clock.set(61_000);
    f.emit({ type: "turn_start" });
    reachedAtTurnStart = f.store.threads.get("t1")?.actionLimitReached;
  };
  const result = await f.start().terminal;
  assert.equal(reachedAtTurnStart, true);
  assert.equal(result.thread.actionUsedMs, 61_000);
  assert.equal(result.episode.status, "failed");
});

test("a turn during settlement cannot withdraw the final decision", { timeout: 3000 }, async t => {
  const clock = actionClock();
  let reads = 0;
  const f = startFixture(t, false, undefined, 1, undefined, { ...clock, now: () => { reads++; return clock.now(); } });
  f.session.settleManagedOperations = async () => {
    const before = reads;
    f.emit({ type: "turn_start" });
    assert.equal(reads, before, "settlement must not reopen the action clock");
  };
  const result = await f.start().terminal;
  assert.equal(result.episode.status, "ok");
  assert.equal(result.thread.actionUsedMs, 0);
  assert.equal(clock.pending(), false, "normal end must release its scheduled callback");
});

for (const reason of ["stop", "toolUse", "length", "aborted", "settlement", "failure settlement"] as const) {
  test(`below-limit ${reason} response keeps its facts and usage`, { timeout: 3000 }, async t => {
    const f = startFixture(t);
    const caller = new AbortController();
    const respond = () => {
      const message = { role: "assistant", stopReason: reason.endsWith("settlement") ? "stop" : reason,
        content: [{ type: "text", text: "COMPLETED RESPONSE" },
          ...(reason === "toolUse" ? [{ type: "toolCall", id: "late-tool", name: "read" }] : [])],
        usage: { input: 7, output: 3, cost: { total: 0.5 } } };
      f.session.messages.push(message);
      f.emit({ type: "message_end", message });
    };
    if (reason.endsWith("settlement")) {
      f.prompt.run = async () => {
        f.answer("initial report");
        if (reason === "failure settlement") f.includedFailure("operation failed before settlement");
      };
      f.session.settleManagedOperations = async () => { respond(); };
    } else f.prompt.run = async () => { caller.abort(); respond(); };
    const result = await f.start(caller.signal).terminal;
    assert.match(result.episodeText, /COMPLETED RESPONSE/);
    assert.match(result.display?.displayAnswer ?? "", reason === "failure settlement" ? /initial report/ : /COMPLETED RESPONSE/);
    assert.equal(result.episode.workerCostUsd, 0.5);
    assert.equal(result.usage.input, 7);
    assert.equal(result.usage.output, 3);
  });
}

for (const withScript of [false, true]) {
  test(`a late response cannot replace the accepted report with scripts: ${withScript}`, { timeout: 3000 }, async t => {
    const f = startFixture(t);
    const caller = new AbortController();
    const open = f.internals.openWorkerFor;
    if (withScript) f.internals.openWorkerFor = async args => {
      const record = (args as typeof args & { recordScript: (fact: { number: number; result: object; outcome: "success" }) => void }).recordScript;
      const opened = await open(args);
      const run = f.prompt.run;
      f.prompt.run = async () => {
        record({ number: 1, result: { content: [] }, outcome: "success" });
        await run();
      };
      return opened;
    };
    f.prompt.run = async () => {
      f.answer("ACCEPTED REPORT");
      caller.abort();
      f.answer("LATE PROGRESS", undefined, 0.5);
    };
    const progress: string[] = [];
    const result = await f.manager.dispatch(f.opts, f.ctx, caller.signal, value => {
      progress.push(JSON.stringify(value));
    });
    assert.match(progress.join("\n"), /LATE PROGRESS/);
    assert.match(result.episodeText, /## Worker report\n\nACCEPTED REPORT/);
    assert.match(result.episodeText, /LATE PROGRESS/);
    assert.equal(result.display?.displayAnswer, "ACCEPTED REPORT");
    assert.equal(result.episode.workerCostUsd, 0.5);
  });
}

test("an independent deadline save failure sends the manager notice", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, true, 1, (_kind, data) => {
    if ((data as ReturnType<SlateStore["snapshot"]>).threads.some(thread => thread.status === "running" && thread.actionLimitReached)) {
      throw new Error("limit save probe");
    }
  }, clock);
  f.opts.timeLimitMinutes = 1;
  const warn = t.mock.method(console, "warn", () => {});
  f.prompt.run = async () => { await Promise.resolve(); clock.set(60_000); clock.fire(); };
  const result = await (await f.independent()).terminal;
  assert.equal(result.episode.status, "failed");
  assert.match(warn.mock.calls.flatMap(call => call.arguments).join("\n"), /limit save probe/);
});



for (const owner of ["caller", "teardown", "independent owner", "main run"] as const) {
  for (const when of ["before compression", "during compression"] as const) {
    test(`${owner} stops expired action ${when} and stores the fallback`, { timeout: 3000 }, async t => {
      const clock = actionClock(), f = startFixture(t, false, true, 1, undefined, clock);
      const caller = new AbortController(), held = f.gate(), compressor = f.gate();
      f.opts.timeLimitMinutes = 1;
      f.hooks.compress = true;
      let requests = 0, stopped = false;
      Object.assign(f.ctx.modelRegistry, { streamSimple(_model: unknown, _ctx: unknown, options: { signal?: AbortSignal }) {
        requests++;
        return { async result() {
          options.signal?.addEventListener("abort", () => { stopped = true; compressor.release(); }, { once: true });
          await compressor.hold();
          return { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "unwanted summary" }] };
        } };
      } });
      f.prompt.run = async () => {
        f.answer("preserved report");
        await held.hold();
      };
      const action = owner === "caller" || owner === "teardown" ? f.start(caller.signal) : await f.independent();
      await held.entered;
      clock.set(60_000);
      clock.fire();
      if (when === "during compression") {
        held.release();
        await compressor.entered;
      }
      if (owner === "caller") caller.abort();
      if (owner === "teardown") void f.manager.disposeAll();
      if (owner === "independent owner" && "id" in action && typeof action.id === "string") f.manager.stopIndependent(action.id);
      if (owner === "main run") f.manager.observeMainExecution(AbortSignal.abort());
      assert.equal(stopped, when === "during compression");
      held.release();
      const result = await action.terminal;
      assert.equal(requests, when === "during compression" ? 1 : 0);
      assert.equal(result.thread.actionUsedMs, 60_000);
      assert.equal(result.episode.status, "failed");
      assert.match(result.episodeText, /Compression was cancelled/);
      assert.match(result.episodeText, /preserved report/);
    });
  }
}

for (const withContext of [false, true]) {
  test(`the transcript splits the task from the real prompt with${withContext ? "" : "out"} episodes`, { timeout: 3000 }, async t => {
    initTheme(undefined, false);
    const f = startFixture(t), held = f.gate();
    f.opts.task = "TASK-SENTINEL";
    if (withContext) {
      const file = join(f.ctx.cwd, CONFIG_DIR_NAME, "slate", "episodes", "t9.e1.md");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "EPISODE-SENTINEL");
      f.store.episodes.set("t9.e1", { id: "t9.e1", threadId: "t9", task: "earlier", file, status: "ok", createdAt: 1 });
      Object.assign(f.opts, { contextEpisodeIds: ["t9.e1"] });
    }
    const file = attachFixtureTranscript(f);
    const commands = transcriptCommands(t, f);
    const runPrompt = f.session.prompt;
    Object.assign(f.session, { async prompt(content: string) {
      fs.appendFileSync(file, JSON.stringify({ type: "message", message: { role: "user", content } }) + "\n");
      await runPrompt();
    } });
    f.prompt.run = async () => { await held.hold(); f.answer("complete"); };
    const action = f.start();
    await held.entered;
    await commands.open("t1");
    await immediate();
    const output = stripTerminalSequences(commands.dialog?.render(100).join("\n") ?? "");
    assert.equal(output.match(/TASK-SENTINEL/g)?.length, 1, output);
    assert.match(output, /Time limit: 30 minutes/);
    if (withContext) {
      assert.match(output, /EPISODE-SENTINEL/);
      assert.doesNotMatch(output, /## Action/);
    }
    held.release();
    await action.terminal;
  });
}

test("restart omits valid unfinished used time and reports an invalid value", () => {
  for (const value of [12, "12"]) {
    const repairs: string[] = [];
    const thread = sanitizeThreadRecord({ id: "t1", name: "task", type: "general", status: "running",
      timeLimitMinutes: 1, actionUsedMs: value }, repairs);
    assert.equal(thread?.actionUsedMs, undefined);
    assert.doesNotMatch(repairs.join("\n"), /slate bug/);
    assert.equal(repairs.some(repair => repair.includes("ignoring actionUsedMs")), typeof value === "string");
  }
});

test("running status and both finished lookups show the action time", { timeout: 3000 }, async t => {
  const clock = actionClock(), f = startFixture(t, false, undefined, 1, undefined, clock);
  const held = f.gate(), lookup = lookupDispatch(f);
  f.opts.timeLimitMinutes = 1;
  f.prompt.run = async () => { await held.hold(); f.answer("complete"); };
  const action = f.start();
  await held.entered;
  clock.set(42_000);
  assert.match((await lookup.status()).content[0]!.text, /Time limit: 1 minute\./);
  assert.doesNotMatch((await lookup.status()).content[0]!.text, /Used time|clock did not start/);
  held.release();
  await action.terminal;
  for (const lookupTool of [lookup.status, lookup.result]) {
    assert.match((await lookupTool()).content[0]!.text, /Used time: 0 minutes 42 seconds\. Time limit: 1 minute\./);
  }
});

test("caller cancellation with only invalid tool cost keeps its warning", { timeout: 3000 }, async t => {
  const f = startFixture(t), caller = new AbortController();
  f.ownStep();
  f.prompt.run = async () => {
    f.emit({ type: "tool_execution_end", toolName: "slate_step", result: { usage: { cost: { total: -1 } } } });
    caller.abort();
  };
  const result = await f.start(caller.signal).terminal;
  assert.equal(result.episode.status, "failed");
  assert.equal(result.episode.toolCostUsd, undefined);
  assert.match(result.warnings.join("\n"), /ignored invalid worker tool cost/);
});

test("thread descriptions are required and checked before dispatch", async () => {
  let tool!: ToolDefinition;
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  registerSlateTools({ registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as ExtensionAPI,
    store, () => { throw new Error("Invalid descriptions must not reach dispatch"); });
  const valid = { timeLimitMinutes: 30, type: "general", task: "Work", model: "fixture", effort: "off", reason: "test",
    description: "🧪".repeat(200), longDescription: "🧪".repeat(1000) };
  assert.ok(Check(tool.parameters, valid));
  for (const [field, limit] of [["description", 200], ["longDescription", 1000]] as const) {
    const missing: Record<string, unknown> = { ...valid };
    delete missing[field];
    const blank = ["", " \t\n\u200b"].map(value => ({ ...valid, [field]: value }));
    const invalid = ["🧪".repeat(limit + 1), 123, null].map(value => ({ ...valid, [field]: value }));
    for (const input of [missing, ...invalid]) {
      assert.equal(Check(tool.parameters, input), false);
      assert.ok(Errors(tool.parameters, input).some(error => error.instancePath === `/${field}` || error.message?.includes(field)), field);
    }
    for (const input of blank) assert.ok(Check(tool.parameters, input));
    for (const input of [...blank, ...invalid]) {
      assert.throws(() => tool.prepareArguments?.(input), new RegExp(field + " must be visible text"));
    }
    for (const input of [missing, ...blank, ...invalid]) {
      const result = await tool.execute("invalid", input, undefined, undefined, {} as ExtensionToolContext);
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), new RegExp(field + " must be visible text"));
    }
  }
  assert.equal(store.threads.size, 0);
});
