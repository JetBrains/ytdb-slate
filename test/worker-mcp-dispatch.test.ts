import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ModelRegistry, ModelRuntime, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, getCurrentTools, type AssistantMessage } from "@earendil-works/pi-ai";
import { loadConfig } from "../extension/config.ts";
import { headerField } from "../extension/episodes.ts";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { sanitizeForNotify } from "../extension/notify.ts";
import { protectDisplay } from "../extension/render.ts";
import { SlateStore } from "../extension/state.ts";
import { ThreadManager } from "../extension/threads.ts";
import { registerSlateTools } from "../extension/tools.ts";
import type { openWorkerSession } from "../extension/worker.ts";
import { emptyObservations, fixture, sessionTimeout } from "./fixtures/worker-mcp-session.ts";

const provider = "dispatch-fixture";
const probe = "mcp__local__probe";
const other = "mcp__local__other";
const args = { task: "Run a fixture call", type: "general", model: "fixture", reason: "Test the dispatch path", tools: ["read"] };
const request = { mcpServers: ["local", "local"] };
const unavailable = (server: string, quoted: string, reason: string) => `slate: MCP server ${server} tool ${quoted} is unavailable: ${reason}.`;
type Stop = "stop" | "toolUse" | "error";
type Step = () => void | Promise<void>;

async function harness(t: TestContext) {
  const f = await fixture(t);
  const replacement = join(f.cwd, "replacement");
  const local = f.local("local", { toolExposure: { "start\nend": "hidden", "*": "deferred" } }, true);
  f.files({ mcpServers: {
    local: { ...local, env: { ...local.env, SLATE_TEST_REPLACEMENT: replacement } },
    unrequested: f.local("unrequested"), unpermitted: f.local("unpermitted"),
  } });
  writeFileSync(join(f.agentDir, "slate.json"), JSON.stringify({ workerMcp: {
    local: ["probe", "bad<", "start*end", "echo_ok"], unrequested: ["*"], missing: ["*"],
  } }));
  const config = loadConfig(f.cwd, true, assert.fail);
  const forward = join(f.cwd, "forward.mjs");
  writeFileSync(forward, `export default pi => pi.registerTool({
    name: 'forward', label: 'Forward', description: 'Forward a test call',
    parameters: { type: 'object', properties: { target: { type: 'string' } } },
    execute: (_id, args, _signal, _update, ctx) => ctx.executeTool(args.target, {}),
  });`);
  const host = await ModelRuntime.create({ authPath: join(f.agentDir, "auth.json"), modelsPath: null,
    modelsStorePath: join(f.agentDir, "models-store.json"), allowModelNetwork: false, refreshOnCreate: false });
  const declared: string[][] = [];
  const listed: number[] = [];
  const results: { tool: string; error?: boolean }[][] = [];
  const steps: { content: AssistantMessage["content"]; stopReason: Stop; before?: Step }[] = [];
  let fixtureError: unknown;
  host.registerProvider(provider, { api: provider, apiKey: "fabricated", baseUrl: "http://127.0.0.1:9",
    models: [{ id: "worker", name: "Worker", reasoning: false, input: ["text"], contextWindow: 100_000, maxTokens: 1000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context) {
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
  function dispatch(settings = config) {
    let tool!: ToolDefinition;
    const api = { appendEntry() {}, registerTool(item: ToolDefinition) { if (item.name === "thread") tool = item; } } as unknown as ExtensionAPI;
    const store = new SlateStore(api);
    const manager = new ThreadManager(store, settings, () => ({ paths: [forward], units: [], toolNames: ["forward"] }), runtime);
    registerSlateTools(api, store, () => manager);
    t.after(() => manager.disposeAll(), { timeout: 5000 });
    return { store, manager, async execute(params: object = {}) {
      const result = await tool.execute("call", tool.prepareArguments!({ ...args, ...params }), undefined, undefined, ctx);
      if (fixtureError) throw fixtureError;
      assert.deepEqual(steps, []);
      return result;
    } };
  }
  return { ...f, replacement, dispatch, declared, listed, results, call, ctx, fail: () => steps.push({ content: [], stopReason: "error" as const }) };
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

test("dispatch rejects an unpermitted server and calls only the permitted tool", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  const d = f.dispatch();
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
  assert.deepEqual(f.startRows().map(row => row.args[1]), ["local"]);
  assert.deepEqual(f.observations().effects, [["local", "token-local"]]);
  assertStopped(f);
});

test("dispatch leaves the worker tool set unchanged with no MCP request", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  await f.dispatch({}).execute();
  const baseline = f.declared[0];
  assert.ok(baseline);
  assert.ok(baseline.includes("read"));
  assert.ok(baseline.includes("forward"));
  for (const params of [{}, { mcpServers: [] }]) {
    const index = f.declared.length;
    const result = await f.dispatch().execute(params);
    assert.deepEqual(f.declared[index], baseline);
    assert.match(resultText(result), /STATUS: OK/);
    assert.doesNotMatch(resultText(result), /MCP server/);
    assert.deepEqual(f.observations(), emptyObservations);
    assert.deepEqual(f.calls(), []);
  }
});

for (const fail of [false, true]) {
  test(`dispatch reports hidden and undeclarable tools on ${fail ? "failure" : "success"}`, { timeout: sessionTimeout }, async t => {
    const f = await harness(t);
    f.call(probe);
    f.call("forward", { target: "mcp__local__start_end" });
    f.call("forward", { target: "mcp__local__bad" });
    if (fail) f.fail();
    const result = await f.dispatch().execute({ mcpServers: ["local", "missing"] });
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
  const f = await harness(t);
  const d = f.dispatch();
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
  const f = await harness(t);
  f.call(probe);
  f.call(probe, {}, async () => {
    const [pid] = f.liveChildren();
    assert.ok(pid);
    writeFileSync(f.replacement, "");
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 100 && f.liveChildren().includes(pid); i++) await delay(20);
    assert.deepEqual(f.liveChildren(), []);
  });
  // The transport can observe the old process exit after the second probe starts.
  // This permitted call completes the reconnect if the second probe did not.
  f.call("mcp__local__echo_ok_a466c7a5");
  f.call("forward", { target: probe });
  f.call("mcp__local__added");
  const result = await f.dispatch().execute(request);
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

test("manager reads the caller's MCP request once and keeps its validated copy", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  const { manager } = f.dispatch();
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
