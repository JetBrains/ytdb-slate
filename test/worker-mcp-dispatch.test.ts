import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, createMcpExtension, DefaultResourceLoader,
  ModelRegistry, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionFactory,
  type ExtensionToolContext, type ToolDefinition,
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
const stock = { provider: "openai", id: "gpt-6.2-sol", model: "sol-6.2" };
const probe = "mcp__local__probe";
const other = "mcp__local__other";
const args = { task: "Run a fixture call", type: "general", model: "fixture", reason: "Test the dispatch path", tools: ["read"] };
const request = { mcpServers: ["local", "local"] };
const unavailable = (server: string, quoted: string, reason: string) => `slate: MCP server ${server} tool ${quoted} is unavailable: ${reason}.`;
type Stop = "stop" | "toolUse" | "error";
type Step = () => void | Promise<void>;
type Opened = Awaited<ReturnType<typeof openWorkerSession>>;
type Opening = (args: unknown) => Promise<{ session: Opened }>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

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
  let callSignal: AbortSignal | undefined;
  const model = { id: "worker", name: "Worker", reasoning: false, input: ["text" as const], contextWindow: 100_000, maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const registration: Parameters<ModelRuntime["registerProvider"]>[1] = {
    api: provider, apiKey: "fabricated", baseUrl: "http://127.0.0.1:9", models: [model],
    streamSimple(model, context, options) {
      callSignal = options?.signal;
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
  };
  host.registerProvider(provider, registration);
  host.registerProvider(stock.provider, { ...registration,
    models: [{ ...model, id: stock.id, reasoning: true }] });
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
  return { ...f, replacement, dispatch, declared, listed, results, call, ctx, host, prompts, finish, callSignal: () => callSignal, fail: () => steps.push({ content: [], stopReason: "error" as const }) };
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

type Manner = "builtin" | "setting" | "flag" | "replacement" | "host" | "project" | "project-flag" | "late";

async function mainSession(t: TestContext, f: Awaited<ReturnType<typeof harness>>, manner: Manner = "builtin", trusted = true, slate = slateExtension) {
  const warnings: string[] = [];
  const starts: string[] = [];
  const replace: ExtensionFactory = pi => { pi.registerCommand("mcp", { handler: async () => {} }); };
  const { parseArgs } = await import(new URL("./cli/args.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href) as
    { parseArgs(args: string[]): { noMcp?: boolean } };
  const cli = parseArgs(manner === "flag" || manner === "project-flag" ? ["--no-mcp"] : []);
  const capture: ExtensionFactory = pi => {
    pi.on("session_start", event => { starts.push(event.reason); });
    if (manner === "late") pi.on("session_start", replace.bind(undefined, pi));
  };
  if (["setting", "project", "project-flag"].includes(manner)) {
    writeFileSync(join(f.agentDir, "settings.json"), '{"extensions":["-builtin:mcp"]}');
  }
  if (manner === "project" || manner === "project-flag") {
    writeFileSync(join(f.cwd, ".pi", "settings.json"), '{"extensions":["+builtin:mcp"]}');
  }
  const runtime = await createAgentSessionRuntime(async ({ sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd: f.cwd, agentDir: f.agentDir, modelRuntime: f.host,
      settingsManager: SettingsManager.create(f.cwd, f.agentDir, { projectTrusted: trusted }),
      resourceLoaderOptions: { noSkills: true, noPromptTemplates: true, noThemes: true,
        disabledBuiltinExtensions: cli.noMcp ? ["mcp"] : undefined,
        extensionFactories: [
          ...(manner === "host" ? [createMcpExtension()] : [{ name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension() }]),
          ...(manner === "replacement" ? [replace] : []), slate, capture,
        ],
      },
    });
    const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent,
      model: f.host.getModel(stock.provider, stock.id), thinkingLevel: "off" });
    return { ...created, services, diagnostics: services.diagnostics };
  }, { cwd: f.cwd, agentDir: f.agentDir, sessionManager: SessionManager.create(f.cwd, join(f.agentDir, "sessions")) });
  const bind = async (session: typeof runtime.session) => {
    await session.bindExtensions({ mode: "tui",
      uiContext: { ...session.extensionRunner.getUIContext(), notify: message => warnings.push(message) },
      onError: error => assert.fail(JSON.stringify(error)),
    });
  };
  runtime.setRebindSession(bind);
  t.after(() => runtime.dispose(), { timeout: 5000 });
  await bind(runtime.session);
  const guide = async () => {
    const first = f.prompts.length;
    await runtime.session.prompt("Read the worker server guidance.");
    return /servers the action needs: ([^.]+)\./.exec(f.prompts[first] ?? "")?.[1]?.split(", ") ?? [];
  };
  const enable = () => runtime.session.prompt("/slate on");
  async function dispatch(mcpServers?: string[], onUpdate?: (update: { details: unknown }) => void) {
    const runner = runtime.session.extensionRunner;
    const thread = runner.getToolDefinition("thread");
    assert.ok(thread);
    return resultText(await thread.execute("request", thread.prepareArguments!({
      ...args, model: stock.model, ...(mcpServers ? { mcpServers } : {}),
    }), undefined, onUpdate, runner.createToolContext("request", undefined)));
  }
  return { runtime, warnings, starts, guide, enable, dispatch };
}

const setList = (directory: string, workerMcp?: unknown) => {
  const path = join(directory, "slate.json");
  if (workerMcp === undefined) rmSync(path, { force: true });
  else writeFileSync(path, JSON.stringify({ workerMcp }));
};
const assertRefused = (main: Awaited<ReturnType<typeof mainSession>>, server = "local") => assert.rejects(
  main.dispatch([server]), error => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes(`cannot request MCP server "${server}"`));
    assert.match(error.message, /not available at session start or a setting closes access/);
    assert.match(error.message, /missing, disabled, or rejected by pi.*too long.*permission list.*off or replaced.*only an extension.*settings may be invalid.*failed to prepare/);
    assert.match(error.message, /Check the MCP status in pi and the Slate warnings from session start. Reload after correcting the problem. No worker started./);
    return true;
  },
);
const effectsSince = (f: Awaited<ReturnType<typeof harness>>) => {
  const protocolCalls = () => f.observations().http.filter(row => row.method !== "GET").length;
  const before = { starts: f.startRows().length, commands: f.effectRows().length, http: protocolCalls() };
  return (labels: string[], remote?: { credential: string; path: string }) => {
    assert.deepEqual(f.startRows().slice(before.starts).map(row => row.args[1]), labels);
    assert.deepEqual(f.effectRows().slice(before.commands), remote ? [...labels, remote.credential] : labels);
    if (remote) {
      assert.ok(protocolCalls() > before.http);
      assert.ok(f.observations().http.some(row => row.path === `/${remote.path}` && row.method === "tools/list"));
    } else assert.equal(protocolCalls(), before.http);
  };
};

for (const [manner, active, homeOptions] of [
  ["builtin", true, [undefined, {}]], ["setting", false, [undefined, {}, { local: ["*"] }]],
  ["flag", false, [undefined, {}, { local: ["*"] }]], ["replacement", false, [undefined, { local: ["*"] }]],
  ["host", false, [undefined, { local: ["*"] }]], ["project", true, [undefined]],
  ["project-flag", false, [undefined, { local: ["*"] }]], ["late", true, [undefined]],
] as const) {
  test(`real main MCP selection: ${manner}`, { timeout: sessionTimeout }, async t => {
    for (const home of homeOptions) {
      for (const projectOnly of home === undefined && !active ? [false, true] : [false]) {
        await t.test(JSON.stringify({ home, projectOnly }), async t => {
          const f = await harness(t);
          f.files({ mcpServers: { local: f.local("local", { exposure: "direct" }), disabled: f.local("disabled", { enabled: false }) } });
          setList(f.agentDir, home);
          if (projectOnly) setList(join(f.cwd, ".pi"), { local: ["*"] });
          const main = await mainSession(t, f, manner);
          await main.enable();
          const allowed = home === undefined ? active : "local" in home;
          assert.deepEqual(await main.guide(), allowed ? ["local"] : []);
          const effects = effectsSince(f);
          await assertRefused(main, "disabled");
          if (allowed) {
            f.call(probe);
            assert.match(await main.dispatch(["local"]), /STATUS: OK/);
            assert.deepEqual(f.calls(), ["probe"]);
          } else await assertRefused(main);
          effects(allowed ? ["local"] : []);
        });
      }
    }
  });
}

test("real main MCP trust controls guidance, dispatch and worker start", { timeout: sessionTimeout }, async t => {
  for (const trusted of [true, false]) for (const home of [undefined, { local: ["*"], project: ["*"] }]) {
    await t.test(JSON.stringify({ trusted, home }), async t => {
      const f = await harness(t);
      const direct = { exposure: "direct" };
      f.files({ mcpServers: { local: f.local("user", direct) } }, { mcpServers: {
        local: f.local("replacement", direct), project: f.local("project", direct),
      } });
      setList(f.agentDir, home);
      setList(join(f.cwd, ".pi"), { local: ["probe"], project: ["probe"] });
      const main = await mainSession(t, f, "builtin", trusted);
      await main.enable();
      assert.deepEqual(await main.guide(), trusted ? ["local", "project"] : ["local"]);
      const effects = effectsSince(f);
      f.call(probe);
      assert.match(await main.dispatch(["local"]), /STATUS: OK/);
      if (trusted) {
        f.call("mcp__project__probe");
        assert.match(await main.dispatch(["project"]), /STATUS: OK/);
      } else await assertRefused(main, "project");
      assert.deepEqual(f.calls(), trusted ? ["probe", "probe"] : ["probe"]);
      effects(trusted ? ["replacement", "project"] : ["user"]);
    });
  }
});

test("real main MCP lists grant only their shared tool calls", { timeout: sessionTimeout }, async t => {
  for (const mode of ["match", "disjoint", "hidden", "home-empty", "project-empty", "flag-project-empty", "home-invalid", "project-invalid", "settings-only"]) {
    await t.test(mode, async t => {
      const f = await harness(t);
      f.files({ mcpServers: { local: f.local("local", mode === "hidden" ? { exposure: "hidden" } : {}),
        denied: f.local("denied"), ["x".repeat(65)]: f.local("long") } });
      const home = { local: ["probe", 7], denied: "not a list" };
      const project = { local: [mode === "disjoint" ? "other" : "probe", null], denied: ["*"] };
      setList(f.agentDir, mode === "home-empty" || mode === "settings-only" ? {} : mode === "home-invalid" ? null : home);
      setList(join(f.cwd, ".pi"), mode.endsWith("project-empty") ? {} : mode === "project-invalid" ? [] :
        mode === "match" ? { ...project, denied: false } : project);
      const main = await mainSession(t, f, mode.startsWith("flag") ? "flag" : "builtin");
      await main.enable();
      const allowed = ["match", "disjoint", "hidden"].includes(mode);
      assert.deepEqual(await main.guide(), allowed ? ["local"] : []);
      const usedMain = !mode.startsWith("flag");
      if (usedMain) await waitForMcp(() => f.wire().filter(row => row.method === "tools/list").length === 3, "Main servers did not finish listing tools");
      const effects = effectsSince(f);
      await assertRefused(main, "denied");
      if (allowed) {
        const first = f.declared.length;
        if (mode === "match") f.call(probe);
        if (mode === "hidden") f.finish(() => waitForMcp(() =>
          f.wire().filter(row => row.label === "local" && row.method === "tools/list").length === 2, "Hidden worker did not list tools"));
        assert.match(await main.dispatch(["local"]), /STATUS: OK/);
        assert.deepEqual(f.declared[first]?.filter(name => name.startsWith("mcp__")), mode === "match" ? [probe] : []);
        assert.deepEqual(f.calls(), mode === "match" ? ["probe"] : []);
        assert.equal(main.warnings.filter(row => row.includes('must be a list of tool entries')).length, mode === "match" ? 2 : 1);
        assert.equal(main.warnings.filter(row => row.includes('ignored tool entry 2 for "local"')).length, 2);
      } else await assertRefused(main);
      if (mode.endsWith("invalid")) assert.equal(main.warnings.filter(row => row.includes("must map server names")).length, 1);
      if (!mode.startsWith("flag")) assert.equal(main.warnings.filter(row => row.includes("name longer than 64 characters")).length, 1);
      effects(allowed ? ["local"] : []);
    });
  }
});

test("real main MCP startup warns only when Slate owns composition reporting", { timeout: sessionTimeout }, async t => {
  for (const manner of ["builtin", "flag", "replacement"] as const) {
    await t.test(manner, async t => {
      const f = await harness(t);
      f.files({ mcpServers: { local: f.local("local"), rejected: { enabled: "secret-entry-marker" } } },
        '{"mcpServers":{"local":{"enabled":false}},"secret-file-marker":');
      setList(f.agentDir, { local: ["*"], rejected: ["*"] });
      const main = await mainSession(t, f, manner);
      await main.enable();
      assert.deepEqual(await main.guide(), ["local"]);
      const warnings = main.warnings.filter(row => row.startsWith("slate:"));
      for (const text of ["Skipped a worker MCP server file", "Rejected a worker MCP definition"]) {
        assert.equal(warnings.filter(row => row.includes(text)).length, manner === "builtin" ? 0 : 1);
      }
      assert.doesNotMatch(warnings.join("\n"), /secret-(file|entry)-marker/);
      if (manner === "builtin") await waitForMcp(() =>
        main.warnings.some(row => row.startsWith("MCP servers need attention:") && row.includes("mcp.json") && row.includes("rejected")),
        "Pi did not report both composition problems");
      const effects = effectsSince(f);
      await assertRefused(main, "rejected");
      f.call(probe);
      assert.match(await main.dispatch(["local"]), /STATUS: OK/);
      effects(["local"]);
    });
  }
});

test("real main MCP startup closes access on an unexpected composition failure", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  f.files({ mcpServers: { local: f.local("local") } });
  setList(f.agentDir, { local: ["*"] });
  const reload = DefaultResourceLoader.prototype.reload;
  let injected = 0;
  t.mock.method(DefaultResourceLoader.prototype, "reload", function (this: DefaultResourceLoader, options?: Parameters<typeof reload>[0]) {
    if (Reflect.get(this, "systemPromptSource") === "") {
      injected++;
      throw Error("secret-composition-marker");
    }
    return reload.call(this, options);
  });
  const main = await mainSession(t, f, "flag");
  await main.enable();
  assert.deepEqual(await main.guide(), []);
  await assertRefused(main);
  assert.deepEqual(f.observations(), emptyObservations);
  assert.equal(injected, 1);
  assert.deepEqual(main.warnings.filter(message => message.startsWith("slate: Could not prepare worker MCP")), [
    "slate: Could not prepare worker MCP definitions at session start. Worker MCP access is closed.",
  ]);
  assert.doesNotMatch(main.warnings.join("\n"), /secret-composition-marker/);
});

test("real main MCP detection failure closes access without blocking ordinary dispatch", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  f.files({ mcpServers: { local: f.local("local") } });
  setList(f.agentDir, { local: ["*"] });
  const main = await mainSession(t, f, "flag", true, pi => slateExtension({
    ...pi,
    getCommands() { throw Error("fabricated detection fault"); },
  }));
  await main.enable();
  f.finish();
  assert.match(await main.dispatch(), /STATUS: OK/);
  await assertRefused(main);
  assert.deepEqual(main.warnings.filter(message => message.startsWith("slate: Could not prepare worker MCP")), [
    "slate: Could not prepare worker MCP definitions at session start. Worker MCP access is closed.",
  ]);
  assert.deepEqual(f.observations(), emptyObservations);
});

test("real main invalid Slate settings block dispatch without a server request", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  setList(f.agentDir, { local: ["*"] });
  writeFileSync(join(f.cwd, ".pi", "slate.json"), "{bad");
  const main = await mainSession(t, f, "flag");
  await assert.rejects(main.dispatch(), /router must be an object/);
  assert.ok(main.warnings.some(row => row.includes("policy is blocked")));
  assert.deepEqual(f.observations(), emptyObservations);
});

test("real main MCP blocks a change in a number that JSON serialization cannot preserve", { timeout: sessionTimeout }, async t => {
  for (const [initial, revised] of [["1e400", "null"], ["-1e400", '"-Infinity"'], ["-0", "0"]] as const) {
    await t.test(`${initial} to ${revised}`, async t => {
      const f = await harness(t);
      const local = f.local("local", { auth: { unused: "fixture-number" } });
      const config = (value: string) => JSON.stringify({ mcpServers: { local } }).replace('"fixture-number"', value);
      f.files(config(initial));
      setList(f.agentDir, { local: ["*"] });
      const main = await mainSession(t, f, "flag");
      await main.enable();
      assert.deepEqual(await main.guide(), ["local"]);
      const effects = effectsSince(f);
      f.files(config(revised));
      f.finish();
      assert.match(await main.dispatch(["local"]), /STATUS: OK/);
      effects([]);
    });
  }
});

test("real main MCP blocks changed definitions until reload", { timeout: sessionTimeout }, async t => {
  for (const field of ["default command", "listed command", "hidden override", "argument", "environment", "cwd", "URL", "header", "auth", "order"]) {
    await t.test(field, async t => {
      const f = await harness(t);
      const local = f.local("local", { exposure: "direct" });
      const remote = f.remote("remote");
      const target = ["URL", "header", "auth"].includes(field) ? remote : field === "order" ?
        { ...local, toolExposure: { "p*": "hidden", "*e": "direct" } } : local;
      const control = f.local("control", { exposure: "direct" });
      const doc = (local: unknown) => ({ mcpServers: { local, control } });
      f.files(doc(target), field === "hidden override" ? { mcpServers: { local: { toolExposure: { probe: "hidden" } } } } : undefined);
      setList(f.agentDir, field === "default command" ? undefined : { local: ["*"], control: ["*"] });
      const main = await mainSession(t, f, field === "default command" ? "builtin" : "flag");
      await main.enable();
      assert.deepEqual(await main.guide(), ["local", "control"]);
      const effects = effectsSince(f);
      const project = (value: unknown) => ({ mcpServers: { local: value } });
      switch (field) {
        case "default command":
        case "listed command": {
          const command = join(f.cwd, "revised-node");
          symlinkSync(process.execPath, command);
          f.files(doc(local), project({ ...local, command }));
          break;
        }
        case "hidden override": f.files(doc(local), "{bad"); break;
        case "argument": f.files(doc({ ...local, args: [...local.args, "changed"] })); break;
        case "environment": f.files(doc({ ...local, env: { ...local.env, SLATE_TEST_ENV: "${SLATE_TEST_STARTS}" } })); break;
        case "cwd": f.files(doc({ ...local, cwd: f.agentDir })); break;
        case "URL": f.files(doc({ ...remote, url: f.remote("revised").url })); break;
        case "header": f.files(doc({ ...remote, headers: { ...remote.headers, "X-Fixture-Changed": "revised" } })); break;
        case "auth": f.files(doc({ ...remote, auth: { provider: stock.provider } })); break;
        case "order": f.files(doc({ ...local, toolExposure: { "*e": "direct", "p*": "hidden" } })); break;
        default: assert.fail(field);
      }
      f.call("mcp__control__probe");
      assert.match(await main.dispatch(["local", "control"]), /STATUS: OK/);
      effects(["control"]);
      assert.deepEqual(f.calls(), ["probe"]);
      await main.runtime.session.reload();
      assert.equal(main.starts.at(-1), "reload");
      assert.deepEqual(await main.guide(), ["local", "control"]);
      const afterReload = effectsSince(f);
      f.call(probe);
      assert.match(await main.dispatch(["local"]), /STATUS: OK/);
      const remoteTarget = ["URL", "header", "auth"].includes(field);
      afterReload(remoteTarget ? [] : ["local"],
        remoteTarget ? { credential: "remote", path: field === "URL" ? "revised" : "remote" } : undefined);
      assert.equal(f.results.findLast(rows => rows.some(row => row.tool === probe))?.at(-1)?.error, false);
      const init = f.observations().http.find(row => row.method === "initialize");
      if (field === "auth") assert.equal(init?.headers.authorization, "Bearer fabricated");
      if (field === "header") assert.equal(init?.headers["x-fixture-changed"], "revised");
      if (field === "cwd") assert.equal(f.startRows().at(-1)?.cwd, f.agentDir);
      if (field === "argument") assert.equal(f.startRows().at(-1)?.args.at(-1), "changed");
      if (field === "environment") assert.match(f.startRows().at(-1)?.env ?? "", /\/starts$/);
    });
  }
});

test("real main MCP ignores other servers and formatting in the comparison", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  const local = f.local("local");
  f.files({ mcpServers: { local } });
  setList(f.agentDir, { local: ["*"] });
  const main = await mainSession(t, f, "flag");
  for (const unrelated of [f.local("added"), f.local("changed"), undefined]) {
    f.files({ mcpServers: { local, unrelated } });
    const effects = effectsSince(f);
    f.call(probe);
    assert.match(await main.dispatch(["local"]), /STATUS: OK/);
    effects(["local"]);
  }
  f.files(JSON.stringify({ mcpServers: { local } }, null, 4));
  const effects = effectsSince(f);
  f.call(probe);
  assert.match(await main.dispatch(["local"]), /STATUS: OK/);
  effects(["local"]);
  assert.deepEqual(f.calls(), ["probe", "probe", "probe", "probe"]);
});

test("real main MCP reload admits added, enabled and repaired servers", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  const names = ["added", "enabled", "repaired"];
  f.files({ mcpServers: { enabled: f.local("enabled", { enabled: false }), repaired: { enabled: 7 } } });
  setList(f.agentDir, Object.fromEntries(names.map(name => [name, ["*"]])));
  const main = await mainSession(t, f, "flag");
  await main.enable();
  assert.deepEqual(await main.guide(), []);
  f.files({ mcpServers: Object.fromEntries(names.map(name => [name, f.local(name)])) });
  const before = effectsSince(f);
  for (const name of names) await assertRefused(main, name);
  before([]);
  await main.runtime.session.reload();
  assert.deepEqual(await main.guide(), names);
  for (const name of names) {
    const effects = effectsSince(f);
    f.call(`mcp__${name}__probe`);
    assert.match(await main.dispatch([name]), /STATUS: OK/);
    effects([name]);
  }
  assert.deepEqual(f.calls(), ["probe", "probe", "probe"]);
});

test("real main MCP refreshes on resume but preserves permission on reset", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  f.files({ mcpServers: { local: f.local("local"), added: f.local("added") } });
  writeFileSync(join(f.agentDir, "slate.json"), JSON.stringify({ workerMcp: { local: ["*"] }, workflow: { inSessionHandoff: true } }));
  writeFileSync(join(f.agentDir, "settings.json"), '{"compaction":{"enabled":false,"keepRecentTokens":8}}');
  const main = await mainSession(t, f, "flag");
  await main.enable();
  assert.deepEqual(await main.guide(), ["local"]);
  const session = main.runtime.session;
  for (let i = 0; i < 4; i++) await session.prompt("Keep the current permission. ".repeat(10));
  const path = session.sessionFile!;
  const id = session.sessionId;
  setList(f.agentDir, { added: ["*"] });
  await session.prompt("/slate handoff --hard");
  await waitForMcp(() => main.warnings.some(row => row.includes("handoff reset complete")), JSON.stringify(main.warnings));
  await session.waitForIdle();
  assert.equal(session.sessionId, id);
  assert.deepEqual(main.starts, ["startup"]);
  assert.deepEqual(await main.guide(), ["local"]);
  const effects = effectsSince(f);
  await assertRefused(main, "added");
  f.call(probe);
  assert.match(await main.dispatch(["local"]), /STATUS: OK/);
  effects(["local"]);
  await main.runtime.switchSession(path);
  assert.equal(main.starts.at(-1), "resume");
  assert.deepEqual(await main.guide(), ["added"]);
  const resumed = effectsSince(f);
  await assertRefused(main);
  f.call("mcp__added__probe");
  assert.match(await main.dispatch(["added"]), /STATUS: OK/);
  resumed(["added"]);
  assert.deepEqual(f.calls(), ["probe", "probe"]);
});

async function independent(t: TestContext, main: Awaited<ReturnType<typeof mainSession>>) {
  const dispatch = ThreadManager.prototype.dispatch;
  let manager: ThreadManager | undefined;
  t.mock.method(ThreadManager.prototype, "dispatch", function (this: ThreadManager, ...params: Parameters<typeof dispatch>) {
    manager = this;
    return dispatch.apply(this, params);
  }, { times: 1 });
  await assertRefused(main, "capture");
  const owner = manager;
  assert.ok(owner);
  const ctx = main.runtime.session.extensionRunner.createToolContext("independent", undefined);
  return (mcpServers: string[] = ["local"]) =>
    owner.dispatchIndependent({ ...args, type: "general", model: stock.model, mcpServers }, ctx);
}

for (const revoke of ["empty home list", "disabled built-in"] as const) {
  test(`real main MCP reload cancels active background work: ${revoke}`, { timeout: sessionTimeout }, async t => {
    const f = await harness(t);
    f.files({ mcpServers: { local: f.local("local", { exposure: "direct" }) } });
    if (revoke === "empty home list") {
      writeFileSync(join(f.agentDir, "slate.json"), JSON.stringify({
        workerMcp: { local: ["*"] }, workflow: { asyncThreadScheduling: true },
      }));
    } else {
      setList(f.agentDir);
      writeFileSync(join(f.cwd, ".pi", "slate.json"), JSON.stringify({ workflow: { asyncThreadScheduling: true } }));
    }
    const main = await mainSession(t, f, revoke === "empty home list" ? "flag" : "builtin");
    await main.enable();
    assert.deepEqual(await main.guide(), ["local"]);
    const dispatch = await independent(t, main);
    const effects = effectsSince(f);
    const entered = deferred();
    let stopped = false;
    const release = deferred();
    f.finish(async () => {
      const signal = f.callSignal();
      assert.ok(signal);
      stopped = signal.aborted;
      signal.addEventListener("abort", () => { stopped = true; }, { once: true });
      entered.resolve();
      await release.promise;
    });
    const action = await dispatch();
    try {
      await entered.promise;
      effects(["local"]);
      if (revoke === "empty home list") setList(f.agentDir, {});
      else writeFileSync(join(f.agentDir, "settings.json"), '{"extensions":["-builtin:mcp"]}');
      const reload = main.runtime.session.reload();
      void reload.catch(() => {});
      await waitForMcp(() => stopped, "Reload did not stop the background action");
      release.resolve();
      await reload;
      const result = await action.terminal;
      assert.notEqual(result.episode.status, "ok");
      assertStopped(f);
      assert.deepEqual(await main.guide(), []);
      const afterReload = effectsSince(f);
      await assertRefused(main);
      afterReload([]);
    } finally {
      release.resolve();
    }
  });
}

test("real main MCP queued background work keeps its admitting permission", { timeout: sessionTimeout }, async t => {
  const f = await harness(t);
  f.files({ mcpServers: { local: f.local("local") } });
  writeFileSync(join(f.agentDir, "slate.json"), JSON.stringify({
    workerMcp: { local: ["*"] }, maxConcurrent: 1, workflow: { asyncThreadScheduling: true },
  }));
  const main = await mainSession(t, f, "flag");
  const dispatch = await independent(t, main);
  const entered = deferred();
  const release = deferred();
  f.finish(async () => { entered.resolve(); await release.promise; });
  const running = await dispatch([]);
  try {
    await entered.promise;
    const effects = effectsSince(f);
    const queued = await dispatch();
    effects([]);
    setList(f.agentDir, {});
    const declaration = f.declared.length;
    release.resolve();
    assert.equal((await running.terminal).episode.status, "ok");
    assert.equal(await queued.start, queued.id);
    assert.equal((await queued.terminal).episode.status, "ok");
    assert.ok(f.declared.slice(declaration).some(names => names.includes(probe)));
    effects(["local"]);
  } finally {
    release.resolve();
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
