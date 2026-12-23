import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  createAgentSessionFromServices, createAgentSessionServices, createMcpExtension, ModelRegistry, ModelRuntime,
  SessionManager, SettingsManager, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import slateExtension from "../extension/index.ts";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage } from "@earendil-works/pi-ai";
import { loadSessionConfig } from "../extension/config.ts";
import { prepareWorkerMcpPermissions } from "../extension/worker-mcp-definitions.ts";
import { headerField } from "../extension/episodes.ts";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { sanitizeForNotify } from "../extension/notify.ts";
import { protectDisplay } from "../extension/render.ts";
import { SlateStore } from "../extension/state.ts";
import { ThreadManager } from "../extension/threads.ts";
import { registerSlateTools } from "../extension/tools.ts";
import type { openWorkerSession } from "../extension/worker.ts";
import { emptyObservations, fixture, observeMcpDisconnect, sessionTimeout, waitForMcp } from "./fixtures/worker-mcp-session.ts";

const provider = "dispatch-fixture";
const probe = "mcp__local__probe";
const other = "mcp__local__other";
const args = { task: "Run a fixture call", type: "general", model: "fixture", reason: "Test the dispatch path", tools: ["read"] };
const request = { mcpServers: ["local", "local"] };
const unavailable = (server: string, quoted: string, reason: string) => `slate: MCP server ${server} tool ${quoted} is unavailable: ${reason}.`;
type Stop = "stop" | "toolUse" | "error";
type Step = () => void | Promise<void>;
type Opened = Awaited<ReturnType<typeof openWorkerSession>>;
type Opening = (args: unknown) => Promise<{ session: Opened }>;

function observeOpening(t: TestContext, manager: ThreadManager, observe: (session: Opened) => void | Promise<void>) {
  const owner = manager as unknown as { openWorkerFor: Opening };
  const open = owner.openWorkerFor.bind(owner);
  t.mock.method(owner, "openWorkerFor", async (options: unknown) => {
    const opened = await open(options);
    await observe(opened.session);
    return opened;
  });
}

async function harness(t: TestContext, missing = false) {
  const f = await fixture(t);
  const replacement = join(f.cwd, "replacement");
  const local = f.local("local", { toolExposure: { "start\nend": "hidden", "*": "deferred" } }, true);
  const base = {
    local: { ...local, env: { ...local.env, SLATE_TEST_REPLACEMENT: replacement } },
    unrequested: f.local("unrequested"), unpermitted: f.local("unpermitted"),
  };
  f.files({ mcpServers: missing ? { ...base, missing: f.local("missing") } : base });
  writeFileSync(join(f.agentDir, "slate.json"), JSON.stringify({ workerMcp: {
    local: ["probe", "bad<", "start*end", "echo_ok"], unrequested: ["*"], missing: ["*"],
  } }));
  const forward = join(f.cwd, "forward.mjs");
  writeFileSync(forward, `export default pi => pi.registerTool({
    name: 'forward', label: 'Forward', description: 'Forward a test call',
    parameters: { type: 'object', properties: { target: { type: 'string' } } },
    execute: (_id, args, _signal, _update, ctx) => ctx.executeTool(args.target, {}),
  });`);
  const host = await ModelRuntime.create({ authPath: join(f.agentDir, "auth.json"), modelsPath: null,
    modelsStorePath: join(f.agentDir, "models-store.json"), allowModelNetwork: false, refreshOnCreate: false });
  const declared: string[][] = [];
  const prompts: (string | undefined)[] = [];
  const listed: number[] = [];
  const results: { tool: string; error?: boolean }[][] = [];
  const steps: { content: AssistantMessage["content"]; stopReason: Stop; before?: Step }[] = [];
  let fixtureError: unknown;
  host.registerProvider(provider, { api: provider, apiKey: "fabricated", baseUrl: "http://127.0.0.1:9",
    models: [{ id: "worker", name: "Worker", reasoning: false, input: ["text"], contextWindow: 100_000, maxTokens: 1000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context) {
      prompts.push(getCurrentSystemPrompt(context.messages));
      declared.push(getCurrentTools(context.messages).map(tool => tool.name).sort());
      listed.push(f.wire().filter(row => row.method === "tools/list").length);
      results.push(context.messages.filter(message => message.role === "toolResult")
        .map(message => ({ tool: message.toolName, error: message.isError })));
      const { content, stopReason, before } = steps.shift() ?? { content: [{ type: "text", text: "complete" }], stopReason: "stop" };
      const stream = createAssistantMessageEventStream();
      const base = { role: "assistant" as const, api: model.api, provider: model.provider, model: model.id, content, timestamp: 1,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      void Promise.resolve().then(before).then(() => {
        if (stopReason === "error") stream.push({ type: "error", reason: "error", error: { ...base, stopReason, errorMessage: "fixture billing account exhausted" } });
        else stream.push({ type: "done", reason: stopReason, message: { ...base, stopReason } });
      }, error => {
        fixtureError = error;
        stream.push({ type: "error", reason: "error", error: { ...base, stopReason: "error", errorMessage: "Fixture setup failed" } });
      }).finally(() => stream.end());
      return stream;
    },
  });
  const ctx = { cwd: f.cwd, model: host.getModel(provider, "worker"), modelRegistry: new ModelRegistry(host),
    sessionManager: { getSessionId: () => "mcp-dispatch" }, hasUI: false, isProjectTrusted: () => true } as unknown as ExtensionToolContext;
  const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { include: [], add: [{
    model: "fixture", preferredProvider: provider, providers: { [provider]: "worker" }, effort: "off",
    capabilityRating: 50, costRating: 50, guidelines: [], cautions: [],
  }] }, compressor: { models: [{ model: "fixture", effort: "off" }] } } } });
  let id = 0;
  const call = (name: string, parameters = {}, before?: Step) => steps.push({
    content: [{ type: "toolCall", id: `call-${id++}`, name, arguments: parameters }], stopReason: "toolUse", before,
  });
  const finish = (before?: Step) => steps.push({ content: [{ type: "text" as const, text: "complete" }], stopReason: "stop", before });
  async function dispatch(settings?: object) {
    const { config, homeMcp, projectMcp } = loadSessionConfig(f.cwd, true, assert.fail);
    const permission = await prepareWorkerMcpPermissions(ctx, false, homeMcp, projectMcp, assert.fail);
    if (missing) f.files({ mcpServers: base });
    let tool!: ToolDefinition;
    const api = { appendEntry() {}, registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as unknown as ExtensionAPI;
    const store = new SlateStore(api);
    const manager = new ThreadManager(store, settings ?? config, () => ({ paths: [forward], units: [], toolNames: ["forward"] }),
      runtime, undefined, undefined, undefined, permission);
    registerSlateTools(api, store, () => manager);
    t.after(() => manager.disposeAll(), { timeout: 5000 });
    const finalLines: string[] = [];
    return { store, manager, finalLines, async execute(params: object = {}) {
      const result = await tool.execute("call", tool.prepareArguments!({ ...args, ...params }), undefined, update => {
        const details = update.details as { done: boolean; lines: string[] };
        if (details.done) finalLines.push(...details.lines);
      }, ctx);
      if (fixtureError) throw fixtureError;
      assert.deepEqual(steps, []);
      return result;
    } };
  }
  return { ...f, replacement, dispatch, declared, listed, results, call, ctx, host, prompts, finish, fail: () => steps.push({ content: [], stopReason: "error" as const }) };
}

function resultText(result: Awaited<ReturnType<ToolDefinition["execute"]>>) {
  const part = result.content[0];
  assert.equal(part?.type, "text");
  return part.text;
}

function assertStopped(f: Awaited<ReturnType<typeof harness>>) {
  assert.deepEqual(f.liveChildren(), [], "worker shutdown recorded every server exit");
  for (const { pid } of f.startRows()) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

function assertReport(result: Awaited<ReturnType<ToolDefinition["execute"]>>, warning: string) {
  assert.match(resultText(result), /\[episode .* STATUS: (OK|FAILED)\]/);
  assert.ok(resultText(result).split("\n").includes(`⚠ ${warning}`), warning);
}

test("real pi session start shares the default MCP permission with guidance, dispatch and the opener", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  writeFileSync(join(f.agentDir, "slate.json"), JSON.stringify({
    orchestratorModeDefault: true,
    router: { models: { include: [], add: [{
      model: "fixture", preferredProvider: provider, providers: { [provider]: "worker" },
      effort: "off", capabilityRating: 50, costRating: 50, guidelines: [], cautions: [],
    }] }, compressor: { models: [{ model: "fixture", effort: "off" }] } },
  }));
  f.files({ mcpServers: { local: f.local("local", { exposure: "direct" }, true), disabled: f.local("disabled", { enabled: false }) } });
  const services = await createAgentSessionServices({
    cwd: f.cwd, agentDir: f.agentDir, modelRuntime: f.host,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: true }),
    resourceLoaderOptions: { noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [
      slateExtension, { name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension() },
    ] },
  });
  const { session } = await createAgentSessionFromServices({ services, model: f.ctx.model!, sessionManager: SessionManager.inMemory(f.cwd) });
  try {
    await session.bindExtensions({ mode: "tui" });
    await waitForMcp(() => f.startRows().length === 1, "pi did not start the main server");
    f.call("thread", { ...args, mcpServers: ["local"] });
    f.call(probe);
    await session.prompt("Run the worker.");
    assert.match(f.prompts[0] ?? "", /servers the action needs: local\./);
    assert.deepEqual(f.calls(), ["probe"]);
    assert.deepEqual(f.startRows().map(row => row.args[1]), ["local", "local"]);
  } finally {
    await session.dispose();
  }
});

test("dispatch rejects an unpermitted server and calls only the permitted tool", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  const d = await f.dispatch();
  for (const model of [args.model, "unknown"]) {
    await assert.rejects(d.execute({ model, mcpServers: ["local", "unpermitted"] }), /cannot request MCP server "unpermitted".*No worker started\./);
  }
  assert.equal(d.store.threads.size, 0);
  assert.deepEqual(f.declared, []);
  assert.deepEqual(f.observations(), emptyObservations);
  f.call(probe);
  f.call(other);
  f.call("forward", { target: other });
  f.call("forward", { target: probe });
  const result = await d.execute(request);
  assert.match(resultText(result), /STATUS: OK/);
  assert.deepEqual(f.results.find(rows => rows.length === 4), [
    { tool: probe, error: false }, { tool: other, error: true },
    { tool: "forward", error: true }, { tool: "forward", error: false },
  ]);
  assert.deepEqual(f.calls(), ["probe", "probe"]);
  assert.ok(Array.from<string[]>(f.declared).every(names => !names.includes(other)), JSON.stringify(f.declared));
  assert.deepEqual(f.startRows().map(row => row.args[1]), ["local"]);
  assert.deepEqual(f.observations().effects, [["local", "token-local"]]);
  assertStopped(f);
});

test("dispatch leaves the worker tool set unchanged with no MCP request", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  await (await f.dispatch({})).execute();
  const baseline = f.declared[0];
  assert.ok(baseline);
  assert.ok(baseline.includes("read"));
  assert.ok(baseline.includes("forward"));
  for (const params of [{}, { mcpServers: [] }]) {
    const index = f.declared.length;
    const result = await (await f.dispatch()).execute(params);
    assert.deepEqual(f.declared[index], baseline);
    assert.match(resultText(result), /STATUS: OK/);
    assert.doesNotMatch(resultText(result), /MCP server/);
    assert.deepEqual(f.observations(), emptyObservations);
    assert.deepEqual(f.calls(), []);
  }
});

for (const fail of [false, true]) {
  test(`dispatch reports hidden and undeclarable tools on ${fail ? "failure" : "success"}`, { timeout: sessionTimeout }, async t => {
    const f = await harness(t, true);
    f.call(probe);
    f.call("forward", { target: "mcp__local__start_end" });
    f.call("forward", { target: "mcp__local__bad" });
    if (fail) f.fail();
    const result = await (await f.dispatch()).execute({ mcpServers: ["local", "missing"] });
    assert.match(resultText(result), fail ? /STATUS: FAILED/ : /STATUS: OK/);
    assertReport(result, unavailable("local", '"start\\nend"', "hidden"));
    assertReport(result, unavailable("local", '"bad<"', "not declarable"));
    assert.doesNotMatch(resultText(result), /MCP server missing|not defined/);
    assert.deepEqual(f.results.find(rows => rows.length === 3), [
      { tool: probe, error: false }, { tool: "forward", error: true }, { tool: "forward", error: true },
    ]);
    assert.deepEqual(f.calls(), ["probe"]);
    assert.deepEqual(f.startRows().map(row => row.args[1]), ["local"]);
    assertStopped(f);
  });
}

test("dispatch quotes an unmapped original tool name in the caller result", { timeout: sessionTimeout }, async t => {
  const f = await harness(t, true);
  const d = await f.dispatch();
  type Opening = (args: unknown) => Promise<{ session: Awaited<ReturnType<typeof openWorkerSession>> }>;
  const owner = d.manager as unknown as { openWorkerFor: Opening };
  const open = owner.openWorkerFor.bind(owner);
  const tool = 'quote"backslash\\newline\ncontrols\u007f\u0085line\u2028paragraph\u2029bidi\u202eannotation\ufff9end';
  t.mock.method(owner, "openWorkerFor", async (options: unknown) => {
    const opened = await open(options);
    const mcp = opened.session.workerMcp;
    assert.ok(mcp);
    assert.deepEqual(mcp.outcomes(), [{ server: "missing", category: "not defined" }]);
    t.mock.method(mcp, "unavailableTools", () => [{ server: "local", tool, reason: "name not mapped" }]);
    return opened;
  });
  f.call(probe);
  const result = await d.execute({ mcpServers: ["local", "missing"] });
  const quoted = String.raw`"quote\"backslash\\newline\ncontrols\u007f\u0085line\u2028paragraph\u2029bidi\u202eannotation\ufff9end"`;
  const warning = unavailable("local", quoted, "name not mapped");
  assertReport(result, warning);
  assert.equal(JSON.parse(quoted), tool);
  assert.equal(headerField(warning, warning.length), warning);
  assert.equal(sanitizeForNotify(warning, warning.length), warning);
  assert.equal(protectDisplay(warning, true), warning);
  assert.deepEqual(f.calls(), ["probe"]);
  assertStopped(f);
});

test("dispatch reports a tool demoted on reconnect and does not declare it again", { timeout: sessionTimeout }, async t => {
  const disconnected = await observeMcpDisconnect(t);
  const f = await harness(t);
  f.call(probe);
  f.call(probe, {}, async () => {
    const [pid] = f.liveChildren();
    assert.ok(pid);
    writeFileSync(f.replacement, "");
    process.kill(pid, "SIGTERM");
    await waitForMcp(() => disconnected() && !f.liveChildren().includes(pid), "Pi did not observe the first server exit");
    assert.deepEqual(f.liveChildren(), []);
  });
  f.call("mcp__local__echo_ok_a466c7a5");
  f.call("forward", { target: probe });
  f.call("mcp__local__added");
  const result = await (await f.dispatch()).execute(request);
  assert.match(resultText(result), /STATUS: OK/);
  assertReport(result, unavailable("local", '"probe"', "not declarable"));
  assert.ok(f.declared[0]?.includes(probe));
  const refreshed = f.listed.indexOf(2);
  assert.ok(refreshed >= 2 && refreshed <= 3, JSON.stringify(f.listed));
  assert.ok(f.declared[refreshed]?.includes("read"));
  assert.ok(f.declared.slice(refreshed).every(names => !names.includes(probe)), JSON.stringify({ declared: f.declared, listed: f.listed, wire: f.wire() }));
  assert.deepEqual(f.results.find(rows => rows.length === 5)?.slice(2), [
    { tool: "mcp__local__echo_ok_a466c7a5", error: false },
    { tool: "forward", error: true }, { tool: "mcp__local__added", error: true },
  ]);
  assert.deepEqual(f.calls(), refreshed === 2 ? ["probe", "probe", "echo_ok"] : ["probe", "echo_ok"]);
  assert.deepEqual(f.startRows().map(row => row.args[1]), ["local", "local"]);
  assertStopped(f);
});

for (const late of ["hidden", "not declarable"] as const) {
  test(`dispatch reports ${late} tools that arrive during compression`, { timeout: sessionTimeout }, async t => {
    const f = await harness(t);
    const list = f.orderedLists("local", late === "hidden" ? { exposure: "hidden" } : {});
    const toolNames = late === "hidden" ? ["probe", "other"] : ["probe"];
    f.files({ mcpServers: { local: list.config } });
    writeFileSync(join(f.agentDir, "slate.json"), JSON.stringify({ workerMcp: { local: ["*"] } }));
    if (late === "not declarable") list.send([{ tools: ["probe", "other"] }]);
    const d = await f.dispatch();
    let state: Opened["workerMcp"];
    observeOpening(t, d.manager, session => { state = session.workerMcp; });
    if (late === "not declarable") f.call(probe);
    f.finish();
    f.finish(async () => {
      assert.deepEqual(state?.unavailableTools(), []);
      await list.wait(1);
      if (late === "hidden") list.send([{ tools: toolNames }]);
      else list.send([{ tools: ["probe", "other"] }, { tools: [["probe", true], "other"] }], 1);
      await waitForMcp(() => state?.unavailableTools().length === toolNames.length, "Late reports did not arrive");
    });
    const result = await d.execute(request);
    const warnings = toolNames.map(name => `⚠ ${unavailable("local", JSON.stringify(name), late)}`);
    assert.deepEqual(resultText(result).split("\n").filter(line => line.startsWith("⚠ slate: MCP")), warnings);
    assert.deepEqual(d.finalLines.filter(line => line.startsWith("⚠ slate: MCP")), warnings);
    assert.deepEqual(f.calls(), late === "hidden" ? [] : ["probe"]);
    assertStopped(f);
  });
}

test("dispatch reports late tools on an unbilled worker failure", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  const list = f.orderedLists("local", { exposure: "hidden" });
  f.files({ mcpServers: { local: list.config } });
  const d = await f.dispatch();
  observeOpening(t, d.manager, session => {
    t.mock.method(session, "prompt", async () => { throw Error("Fixture prompt failed before billing"); });
    const shutdown = session.shutdownWorker.bind(session);
    t.mock.method(session, "shutdownWorker", async () => {
      try {
        assert.deepEqual(session.workerMcp?.unavailableTools(), []);
        await list.wait(1);
        list.send([{ tools: ["probe"] }]);
        await waitForMcp(() => session.workerMcp?.unavailableTools().length === 1, "Late report did not arrive");
      } finally {
        await shutdown();
      }
    });
  });
  const result = await d.execute(request);
  assert.deepEqual(f.declared, []);
  assert.match(resultText(result), /STATUS: FAILED/);
  const warning = unavailable("local", '"probe"', "hidden");
  assertReport(result, warning);
  assert.ok(d.finalLines.includes(`⚠ ${warning}`));
  assertStopped(f);
});

function observeShutdown(t: TestContext, session: Opened, before: Step) {
  const shutdown = session.shutdownWorker.bind(session);
  t.mock.method(session, "shutdownWorker", async () => {
    try {
      await before();
    } finally {
      await shutdown();
    }
  });
}

for (const failure of ["thread record", "early episode"] as const) {
  test(`dispatch reports unavailable tools when it cannot store the ${failure}`, { timeout: sessionTimeout }, async t => {
    const f = await harness(t);
    const list = f.orderedLists("local", { exposure: "hidden" });
    f.files({ mcpServers: { local: list.config } });
    const d = await f.dispatch();
    if (failure === "thread record") {
      list.send([{ tools: ["probe"] }]);
      const save = d.store.save.bind(d.store);
      t.mock.method(d.store, "save", () => {
        if (d.store.episodes.size) throw Error("Fixture thread save failed");
        save();
      });
    } else {
      mkdirSync(join(f.cwd, ".pi", "slate", d.store.runtimeFolder, "episodes", "t1.e1.md"), { recursive: true });
    }
    observeOpening(t, d.manager, async session => {
      if (failure === "early episode") {
        t.mock.method(session, "prompt", async () => { throw Error("Fixture prompt failed before billing"); });
        observeShutdown(t, session, async () => {
          assert.deepEqual(session.workerMcp?.unavailableTools(), []);
          await list.wait(1);
          list.send([{ tools: ["probe"] }]);
          await waitForMcp(() => session.workerMcp?.unavailableTools().length === 1, "Hidden tool did not register");
        });
      } else {
        await waitForMcp(() => session.workerMcp?.unavailableTools().length === 1, "Hidden tool did not register");
      }
    });
    await assert.rejects(d.execute(request), failure === "early episode"
      ? /could not store episode t1\.e1: slate refused an artifact file because that path is not a regular file\./
      : /stored episode t1\.e1, but could not save its thread record: Fixture thread save failed\./);
    assertStopped(f);
    const warning = `⚠ ${unavailable("local", '"probe"', "hidden")}`;
    assert.deepEqual(d.finalLines, failure === "thread record" ? ["complete", warning] : [warning]);
  });
}

test("dispatch reports a tool demoted during successful worker shutdown", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  const list = f.orderedLists("local");
  const first = { tools: ["probe"] };
  list.send([first]);
  f.files({ mcpServers: { local: list.config } });
  const d = await f.dispatch();
  let observed = false;
  observeOpening(t, d.manager, session => {
    observeShutdown(t, session, async () => {
      assert.deepEqual(session.workerMcp?.unavailableTools(), []);
      list.send([first, { tools: [["probe", true]] }], 1);
      await waitForMcp(() => session.workerMcp?.unavailableTools().length === 1, "Tool was not demoted during shutdown");
      observed = true;
    });
  });
  f.call(probe);
  const result = await d.execute(request);
  assert.equal(observed, true);
  assert.match(resultText(result), /STATUS: OK/);
  const warning = `⚠ ${unavailable("local", '"probe"', "not declarable")}`;
  assert.deepEqual(resultText(result).split("\n").filter(line => line.startsWith("⚠ slate: MCP")), [warning]);
  assert.deepEqual(d.finalLines.filter(line => line.startsWith("⚠ slate: MCP")), [warning]);
  assert.deepEqual(f.calls(), ["probe"]);
  assertStopped(f);
});

test("dispatch bounds and escapes each server report", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  const local = f.orderedLists("local", { exposure: "hidden" });
  const second = f.orderedLists("second", { exposure: "hidden" });
  const third = f.orderedLists("third", { exposure: "hidden" });
  const special = "probe-\u200b\u00ad\ufe0f\u180e\u{e0020}";
  const eighty = "a".repeat(80);
  local.send([{ tools: [eighty, "b".repeat(81), special, "c".repeat(9000), "fifth", ...Array.from({ length: 30 }, (_, i) => `extra-${i}`)] }]);
  second.send([{ tools: ["one", "two", "three", "four", "five", "six"] }]);
  third.send([{ tools: ["a", "b", "c", "d", "e"] }]);
  f.files({ mcpServers: { local: local.config, second: second.config, third: third.config } });
  writeFileSync(join(f.agentDir, "slate.json"), JSON.stringify({ workerMcp: { local: ["*"], second: ["*"], third: ["*"] } }));
  f.finish();
  const d = await f.dispatch();
  observeOpening(t, d.manager, session =>
    waitForMcp(() => session.workerMcp?.unavailableTools().length === 46, "Hidden tool lists did not arrive"));

  const result = await d.execute({ mcpServers: ["local", "second", "third"] });
  const rows = resultText(result).split("\n").filter(line => line.startsWith("⚠ slate: MCP"));
  const perServer = (server: string) => rows.filter(line => line.startsWith(`⚠ slate: MCP server ${server} `));
  assert.deepEqual(perServer("local"), [
    `⚠ ${unavailable("local", JSON.stringify(eighty), "hidden")}`,
    `⚠ ${unavailable("local", '"' + "b".repeat(80) + '" (shortened)', "hidden")}`,
    `⚠ ${unavailable("local", String.raw`"probe-\u200b\u00ad\ufe0f\u180e\udb40\udc20"`, "hidden")}`,
    `⚠ ${unavailable("local", '"' + "c".repeat(80) + '" (shortened)', "hidden")}`,
    `⚠ ${unavailable("local", '"fifth"', "hidden")}`,
    "⚠ slate: MCP server local has 30 more unavailable permitted tools.",
  ]);
  assert.deepEqual(perServer("second"), [
    ...["one", "two", "three", "four", "five"].map(name => `⚠ ${unavailable("second", JSON.stringify(name), "hidden")}`),
    "⚠ slate: MCP server second has 1 more unavailable permitted tool.",
  ]);
  assert.deepEqual(perServer("third"), ["a", "b", "c", "d", "e"].map(name => `⚠ ${unavailable("third", JSON.stringify(name), "hidden")}`));
  assert.equal(rows.length, 17);
  assert.deepEqual(d.finalLines.filter(line => line.startsWith("⚠ slate: MCP")), rows);
  assertStopped(f);
});

test("manager reads the caller's MCP request once and keeps its validated copy", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  const { manager } = await f.dispatch();
  const names = ["local"];
  let reads = 0;
  const action = manager.dispatch({ ...args, type: "general", get mcpServers() { reads++; return names; } }, f.ctx, undefined);
  names[0] = "unpermitted";
  const result = await action;
  assert.equal(reads, 1);
  assert.equal(result.episode.status, "ok");
  assert.deepEqual(f.startRows().map(row => row.args[1]), ["local"]);
  assertStopped(f);
});
