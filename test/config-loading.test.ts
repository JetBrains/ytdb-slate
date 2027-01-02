import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { loadConfig, mergeConfig, permitsSlateConfig } from "../extension/config.ts";
import slateExtension from "../extension/index.ts";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { loadPromptDocs } from "../extension/prompt-docs.ts";
import { TRACK_WORKFLOW_DOC } from "../extension/paths.ts";
import { sanitizeCacheKeyEnabled, sanitizeWorkflowConfig, warnRemovedCacheKeyShards, type SlateSnapshot } from "../extension/state.ts";
import { ThreadManager } from "../extension/threads.ts";

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "slate-config-"));
  const agent = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agent);
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const home = join(agent, "slate.json");
  const project = join(cwd, ".pi", "slate.json");
  const warnings: string[] = [];
  return { root, agent, cwd, home, project, warnings,
    load: (trusted = true) => loadConfig(cwd, trusted, (message) => warnings.push(message)),
    put: (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value)),
  };
}

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

test("missing sources preserve defaults and do not authorize standalone untrusted config", (t) => {
  const f = fixture(t);
  const config = f.load(false);
  assert.deepEqual(plain(config), {});
  assert.equal(permitsSlateConfig(config, false), false);
  assert.equal(permitsSlateConfig(undefined, false), false);
  assert.equal(permitsSlateConfig({}, true), true);
  f.put(f.project, { workerTools: ["read"] });
  assert.deepEqual(plain(f.load()), { workerTools: ["read"] });
  assert.deepEqual(f.warnings, []);
});

test("recursive source merge replaces arrays, scalars and explicit null without mutating inputs", (t) => {
  const f = fixture(t);
  const home = { writing: { remindTurns: 7, findings: false }, workflow: { draftPRs: true }, contextBudget: { tokens: 12345 }, workerTools: ["read", "bash"], custom: { nested: { x: 1 }, array: [{ x: 1 }] } };
  const project = { writing: { remindTurns: 2 }, workflow: null, contextBudget: 9000, workerTools: [], custom: { nested: { y: 2 } } };
  const before = JSON.stringify([home, project]);
  const merged = mergeConfig(home, project) as any;
  assert.deepEqual(plain(merged), { writing: { remindTurns: 2, findings: false }, workflow: null, contextBudget: 9000, workerTools: [], custom: { nested: { x: 1, y: 2 }, array: [{ x: 1 }] } });
  merged.custom.nested.x = 9;
  merged.custom.array[0].x = 8;
  assert.equal(JSON.stringify([home, project]), before);
  f.put(f.home, home);
  f.put(f.project, project);
  assert.deepEqual(plain(f.load()), plain(mergeConfig(home, project)));
  assert.equal(readFileSync(f.home, "utf8"), JSON.stringify(home));
});

test("prototype keys stay inert and cannot forge home-only permission", (t) => {
  const f = fixture(t);
  const hostile = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"homeOnly":true,"trusted":true}');
  const merged = mergeConfig({}, hostile) as object;
  assert.equal(Object.getPrototypeOf(merged), Object.prototype);
  assert.deepEqual(merged, hostile);
  assert.equal(Object.hasOwn(merged, "__proto__"), true);
  const inherited = Object.create({ writing: { findings: false }, inherited: true });
  inherited.writing = { remindTurns: 2 };
  assert.deepEqual(mergeConfig(inherited, { writing: { check: true } }), { writing: { remindTurns: 2, check: true } });
  assert.deepEqual(mergeConfig({}, JSON.parse('{"__proto__":{"nested":1},"toString":{"own":true}}')),
    JSON.parse('{"__proto__":{"nested":1},"toString":{"own":true}}'));
  assert.equal(({} as any).polluted, undefined);
  assert.equal(permitsSlateConfig(merged, false), false);
  f.put(f.project, hostile);
  const trustedView = f.load();
  assert.equal(permitsSlateConfig(trustedView, false), false);
  f.put(f.home, { workerTools: ["read"] });
  const homeView = f.load(false);
  assert.equal(permitsSlateConfig(homeView, false), true);
  assert.equal(permitsSlateConfig({ ...homeView }, false), false);
  assert.equal(permitsSlateConfig(Object.create(homeView), false), false);
});

test("home paths keep agent ownership while project paths keep cwd ownership", (t) => {
  const f = fixture(t);
  for (const [directory, content] of [[f.agent, "HOME DOC"], [f.cwd, "PROJECT DOC"]]) writeFileSync(join(directory!, "role.md"), content!);
  f.put(f.home, { orchestratorPromptDocs: ["role.md", 9], workerPromptDocs: ["role.md"], doctrineExtraPath: "role.md", reviewPerspectivesPath: "role.md" });
  let config = f.load(false);
  assert.match(loadPromptDocs(f.cwd, config.workerPromptDocs!).join(""), /HOME DOC/);
  assert.equal(config.doctrineExtraPath, join(f.agent, "role.md"));
  assert.equal(config.reviewPerspectivesPath, join(f.agent, "role.md"));
  assert.equal(config.orchestratorPromptDocs?.[1], 9);
  f.put(f.project, { orchestratorPromptDocs: ["role.md"], doctrineExtraPath: "role.md", reviewPerspectivesPath: "" });
  config = f.load();
  assert.match(loadPromptDocs(f.cwd, config.orchestratorPromptDocs!).join(""), /PROJECT DOC/);
  assert.match(loadPromptDocs(f.cwd, config.workerPromptDocs!).join(""), /HOME DOC/);
  assert.equal(config.doctrineExtraPath, join(f.cwd, "role.md"));
  assert.equal(config.reviewPerspectivesPath, "");
  f.put(f.project, { workerPromptDocs: null, doctrineExtraPath: null });
  assert.equal(f.load().workerPromptDocs, null);
  assert.equal(f.load().doctrineExtraPath, null);
});

test("every invalid permitted source warns by path and blocks routing after merge", (t) => {
  const f = fixture(t);
  for (const file of [f.home, f.project]) {
    const other = file === f.home ? f.project : f.home;
    for (const kind of ["json", "null", "array", "scalar", "directory", "dangling", "loop"]) {
      rmSync(file, { recursive: true, force: true });
      f.put(other, { router: { models: { include: ["sol-6.1"] } } });
      if (kind === "directory") mkdirSync(file);
      else if (kind === "dangling") symlinkSync(join(f.root, "missing"), file);
      else if (kind === "loop") symlinkSync(file, file);
      else writeFileSync(file, kind === "json" ? "{ broken" : kind === "null" ? "null" : kind === "array" ? "[]" : "3");
      f.warnings.length = 0;
      const config = f.load();
      assert.equal(config.router, null, `${file}: ${kind}`);
      assert.equal(f.warnings.length, 1);
      assert.ok(f.warnings[0]!.includes(file));
      assert.match(f.warnings[0]!, /policy is blocked/);
      assert.ok(createLogicalRuntime({ trusted: true, projectConfig: config }).criticalErrors.length > 0);
    }
    rmSync(file, { recursive: true, force: true });
  }
});

test("an inaccessible source path warns and blocks even in an untrusted session", (t) => {
  const f = fixture(t);
  const notDirectory = join(f.root, "not-directory");
  writeFileSync(notDirectory, "file");
  process.env.PI_CODING_AGENT_DIR = notDirectory;
  const config = f.load(false);
  assert.equal(permitsSlateConfig(config, false), true);
  assert.equal(config.router, null);
  assert.ok(f.warnings[0]!.includes(join(notDirectory, "slate.json")));
  assert.match(f.warnings[0]!, /could not be read/);
});

test("untrusted project bytes are ignored even when unreadable or malformed", (t) => {
  const f = fixture(t);
  f.put(f.home, { router: { models: { include: ["sol-6.1"] } }, writing: { remindTurns: 2 } });
  for (const kind of ["valid", "broken", "loop"]) {
    rmSync(f.project, { force: true });
    if (kind === "loop") symlinkSync(f.project, f.project);
    else writeFileSync(f.project, kind === "valid" ? '{"router":null,"writing":{"remindTurns":19}}' : "{");
    const config = f.load(false);
    assert.equal(config.writing?.remindTurns, 2);
    const runtime = createLogicalRuntime({ trusted: permitsSlateConfig(config, false), projectConfig: config });
    assert.deepEqual(runtime.criticalErrors, []);
    assert.deepEqual(runtime.policy?.ordinary.map((model) => model.model), ["sol-6.1"]);
    assert.deepEqual(f.warnings, []);
  }
});

test("async scheduling uses home and trusted project workflow settings", (t) => {
  const f = fixture(t);
  const put = (path: string, value: boolean) => f.put(path, { workflow: { asyncThreadScheduling: value } });
  const check = (trusted: boolean, expected: boolean, label: string) => {
    const workflow = sanitizeWorkflowConfig(f.load(trusted).workflow, (warning) => f.warnings.push(warning));
    assert.equal(workflow.asyncThreadScheduling, expected, label);
    assert.deepEqual(f.warnings, []);
  };
  put(f.project, true);
  check(false, false, "untrusted project cannot supply the key");
  put(f.home, true);
  rmSync(f.project);
  check(true, true, "home alone in a trusted project");
  check(false, true, "home alone in an untrusted project");
  put(f.project, false);
  check(false, true, "untrusted project cannot override home");
  check(true, false, "trusted project false overrides home true");
  put(f.home, false);
  put(f.project, true);
  check(true, true, "trusted project true overrides home false");
});

class Api {
  handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => any>>();
  commands = new Map<string, any>();
  messages: any[] = [];
  on(name: string, handler: any) { this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler]); }
  registerCommand(name: string, command: any) { this.commands.set(name, command); }
  registerTool(_tool: ToolDefinition) {}
  registerToolRenderer() {}
  getActiveTools(): string[] { return []; }
  setActiveTools(_names: string[]) {}
  getAllTools(): { name: string; parameters?: unknown }[] { return []; }
  getThinkingLevel() { return undefined; }
  appendEntry() {}
  sendMessage(message: any) { this.messages.push(message); }
  async emit(name: string, event: any, ctx: ExtensionContext) {
    const results = [];
    for (const handler of this.handlers.get(name) ?? []) results.push(await handler(event, ctx));
    return results;
  }
}

test("tool decisions read live workflow settings and preserve mode behavior", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  const reads: boolean[] = [];
  const observed = new WeakSet<object>();
  const getConfig = ThreadManager.prototype.getConfig;
  t.mock.method(ThreadManager.prototype, "getConfig", function (this: ThreadManager) {
    const config = getConfig.call(this);
    const workflow = config.workflow;
    if (workflow && !observed.has(workflow)) {
      observed.add(workflow);
      const value = workflow.asyncThreadScheduling!;
      Object.defineProperty(workflow, "asyncThreadScheduling", { get: () => { reads.push(value); return value; } });
    }
    return config;
  });
  const baseline = ["read", "bash", "thread", "threads", "episode"];
  const restricted = ["read", "grep", "find", "ls", "thread", "threads", "episode", "slate_change", "slate_log", "slate_status"];
  const registrations: ToolDefinition[] = [];
  let active = [...baseline];
  const api = new Api();
  const lookups = ["thread_status", "thread_result"];
  api.registerTool = (tool) => {
    registrations.push(tool);
    if (!lookups.includes(tool.name)) return;
    if (tool.exposure === "hidden") active = active.filter(name => name !== tool.name);
    else active.push(tool.name);
  };
  api.getActiveTools = () => active;
  api.setActiveTools = (names) => { active = [...names]; };
  api.getAllTools = () => registrations.map(({ name, parameters }) => ({ name, parameters }));
  const ctx = { cwd: f.cwd, hasUI: true, mode: "tui", isProjectTrusted: () => true,
    isIdle: () => true,
    sessionManager: { getBranch: () => [], getEntries: () => [] }, modelRegistry: { find: () => undefined }, getContextUsage: () => undefined,
    ui: { notify: (message: string) => f.warnings.push(message), setWidget() {}, setStatus() {} },
  } as unknown as ExtensionContext;
  slateExtension(api as unknown as ExtensionAPI);
  const thread = registrations.find((tool) => tool.name === "thread")!;
  const loadout = { declared: [], callable: [], registered: [], getExposure: () => "direct" as const,
    getNamespace: () => undefined, getPromptGuidelines: () => [] };
  assert.deepEqual(thread.prepareLoadout?.(loadout)?.descriptions, undefined);
  let baselineDoctrine: unknown;
  try {
    for (const value of [undefined, true, false]) {
      const workflow = { asyncThreadScheduling: value };
      const enabled = value ? lookups : [];
      const outside = [...baseline, ...enabled];
      const inside = [...restricted, ...enabled, "handoff"];
      f.put(f.project, { workflow });
      await api.emit("session_start", {}, ctx);
      assert.deepEqual(active, outside, "active tools on startup outside orchestrator mode");
      f.put(f.project, { workflow, orchestratorModeDefault: true });
      reads.length = 0;
      await api.emit("session_start", {}, ctx);
      assert.deepEqual(reads, [value ?? false], "active tools read the current value at startup");
      assert.deepEqual(active, inside, "orchestrator active tools");
      reads.length = 0;
      assert.deepEqual(thread.prepareLoadout?.(loadout)?.descriptions, undefined);
      assert.deepEqual(reads, [value ?? false], "description reads the current value at preparation");
      active = inside.filter((name) => name !== "grep");
      const doctrine = await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx);
      assert.deepEqual(active, inside, `active tools before a request at ${value}`);
      if (value === undefined) baselineDoctrine = doctrine;
      else assert.deepEqual(doctrine, baselineDoctrine);
      assert.ok((await api.emit("tool_call", { toolName: "bash" }, ctx)).some((result) => result?.block === true));
      assert.ok((await api.emit("tool_call", { toolName: "thread" }, ctx)).every((result) => !result?.block));
      await api.commands.get("slate").handler("off", ctx);
      assert.deepEqual(active, outside, "active tools outside orchestrator mode");
      assert.ok((await api.emit("tool_call", { toolName: "bash" }, ctx)).every((result) => !result?.block));
      const commandCtx = { ...ctx, hasUI: false };
      await api.commands.get("slate").handler("on", commandCtx);
      assert.deepEqual(active, inside, `active tools after /slate on at ${value}`);
      for (const name of lookups) {
        const replies = await api.emit("tool_call", { toolName: name }, ctx);
        assert.equal(replies.some(reply => reply?.block), !value);
      }
      await api.commands.get("slate").handler("off", commandCtx);
      if (value === false) {
        active.push(...lookups);
        await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx);
        assert.deepEqual(active, baseline, "saved tools cannot restore the lookup pair when off");
      }
      if (value === true) {
        const name = lookups[0]!;
        active = active.filter(tool => tool !== name);
        assert.ok((await api.emit("tool_call", { toolName: name }, ctx)).some(reply => reply?.block));
        const tool = registrations.find(tool => tool.name === name)!;
        await assert.rejects(async () => tool.execute("inactive", { id: "t1" }, undefined, undefined, ctx as ExtensionToolContext), /not active/);
      }
    }
    const otherRegistrations = registrations.filter(tool => tool.name !== "handoff");
    assert.deepEqual(otherRegistrations.slice(0, -lookups.length).map((tool) => tool.name), ["thread", "threads", "episode", "slate_change", "slate_log", "slate_status", ...lookups]);
    assert.deepEqual(otherRegistrations.slice(-lookups.length).map(tool => [tool.name, tool.exposure]),
      lookups.map(name => [name, "hidden"]), "off replaces both registered definitions with hidden definitions");
    assert.deepEqual(f.warnings, Array(3).fill("Slate orchestrator mode OFF — full toolset restored."));
  } finally { await api.emit("session_shutdown", {}, ctx); }
});

test("configuration documents the lookup removal modifier limit", () => {
  const markdown = readFileSync("docs/configuration.md", "utf8");
  assert.match(markdown, /Use the hard exclusion `--exclude-tools thread_status,thread_result`/);
  assert.match(markdown, /The removal modifier `--tools -thread_result` does not remove a lookup tool\./);
});

test("configuration states the temporary lookup answer format and name retention", () => {
  const markdown = readFileSync("docs/configuration.md", "utf8");
  assert.match(markdown, /Both tools depend on this temporary setting\.\nTheir answer format can change, including the text layout, fields in `details` and error messages\./);
  assert.match(markdown, /If the setting turns off in a running Pi session, Pi keeps both names registered until it reloads its extensions or restarts\.\nSlate offers neither tool and refuses calls while the setting is off\.\nA reload or restart with the setting off leaves both names free for other extensions\./);
});

test("worker selection rejects each lookup name with either setting value", { timeout: 3_000 }, async (t) => {
  const f = fixture(t);
  const api = new Api();
  const foreign = ["thread_status", "thread_result"].map(name => {
    const path = join(f.root, name + ".ts");
    writeFileSync(path, "");
    return { name, sourceInfo: { source: "local", path } };
  });
  api.getAllTools = () => foreign;
  const ctx = { cwd: f.cwd, mode: "print", isProjectTrusted: () => true, hasUI: true, modelRegistry: {},
    sessionManager: { getBranch: () => [], getEntries: () => [] },
    ui: { notify: (message: string) => f.warnings.push(message), setWidget() {}, setStatus() {} },
  } as unknown as ExtensionContext;
  slateExtension(api as unknown as ExtensionAPI);
  for (const value of [false, true]) {
    f.put(f.project, { workflow: { asyncThreadScheduling: value }, workerExtensions: [".*"] });
    f.warnings.length = 0;
    await api.emit("session_start", {}, ctx);
    await api.commands.get("slate").handler("on", ctx);
    const [{ systemPrompt }] = (await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx)).filter(Boolean);
    for (const { name } of foreign) {
      assert.ok(f.warnings.some(message => message.includes(`withheld from workers — it registers "${name}"`)));
      assert.doesNotMatch(systemPrompt, new RegExp(name));
    }
  }
});

test("restart and completed sessions load complete results without separate warnings", { timeout: 3_000 }, async (t) => {
  const f = fixture(t);
  const text = "Worker warning preserved in the episode.\n";
  const folder = join(f.cwd, ".pi", "slate", "episodes");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, "t1.e1.md"), failed = join(folder, "t4.e1.md");
  writeFileSync(path, text);
  writeFileSync(failed, "Failure report.\n");
  f.put(f.project, { workflow: { asyncThreadScheduling: true } });
  const snapshot: SlateSnapshot = {
    format: "single-action-v1", orchestratorMode: true, paused: false, workerCostUsd: 0, carriedCostUsd: 0,
    threads: [
      { id: "t1", name: "action", type: "general", status: "successful", episodeId: "t1.e1", createdAt: 1, updatedAt: 2 },
      { id: "t2", name: "unfinished", type: "general", status: "running", createdAt: 1, updatedAt: 2 },
      { id: "t3", name: "cancelled", type: "general", status: "cancelled", createdAt: 1, updatedAt: 2 },
      { id: "t4", name: "failed", type: "general", status: "failed", episodeId: "t4.e1", outcomeReason: "fixture failure", createdAt: 1, updatedAt: 2 },
    ],
    episodes: [
      { id: "t1.e1", threadId: "t1", task: "test", status: "ok", file: path, createdAt: 2,
        requestedModel: "fixture/requested", requestedEffort: "low", model: "fixture/accepted", effort: "high",
        input: 0, workerCostUsd: 0, compressorUsage: { output: 0 }, compactionCostUsd: 0 },
      { id: "t4.e1", threadId: "t4", task: "test", status: "failed", file: failed, createdAt: 2 },
    ],
  };
  for (const completed of [false, true]) {
    const api = new Api(), tools = new Map<string, ToolDefinition>();
    let active: string[] = [];
    api.registerTool = tool => { tools.set(tool.name, tool); active.push(tool.name); };
    api.getActiveTools = () => active;
    api.setActiveTools = names => { active = names; };
    api.getAllTools = () => [...tools.values()];
    const saved = { type: "custom", customType: "slate-state", data: snapshot };
    const entries = completed
      ? [{ type: "custom", customType: "slate-handoff", data: { sessionId: "successor",
          snapshot: { ...snapshot, threads: [], episodes: [] } } }, saved]
      : [saved];
    const ctx = { cwd: f.cwd, mode: "print", isProjectTrusted: () => true, hasUI: false, modelRegistry: {},
      sessionManager: { getBranch: () => entries, getEntries: () => entries, getSessionId: () => "successor" },
    } as unknown as ExtensionToolContext;
    slateExtension(api as unknown as ExtensionAPI);
    await api.emit("session_start", {}, ctx);
    const call = async (name: string, id: string) => {
      const { content } = await tools.get(name)!.execute("lookup", { id }, undefined, undefined, ctx);
      return content.map(block => { assert.equal(block.type, "text"); return block.text; });
    };
    assert.match((await call("thread_status", "t1"))[0]!, /Thread t1 \(action\).*Type: general.*State: successful.*Updated: 2.*Result complete: yes.*Episode ID: t1.e1/);
    const [facts, episode] = await call("thread_result", "t1");
    assert.equal(episode, text);
    assert.match(facts!, /Accepted model: fixture\/accepted. Effort \(thinking level\): high/);
    assert.doesNotMatch(facts!, /fixture\/requested/);
    assert.match(facts!, /Worker: input tokens 0, output tokens not available,.*cost in US dollars 0/);
    assert.match(facts!, /Episode compression: input tokens not available, output tokens 0/);
    assert.match(facts!, /Context compaction: .*cost in US dollars 0/);
    assert.match(facts!, /Separate worker warnings were not retained/);
    assert.match((await call("thread_status", "t2"))[0]!, /State: failed.*Result complete: yes.*the session ended before the action finished/);
    assert.match((await call("thread_result", "t2"))[0]!, /State: failed\.\nOutcome reason: the session ended before the action finished/);
    assert.match((await call("thread_status", "t3"))[0]!, /State: cancelled.*Result complete: yes/);
    assert.match((await call("thread_result", "t3"))[0]!, /State: cancelled\.\nOutcome reason: not available/);
    const [failedFacts, failedEpisode] = await call("thread_result", "t4");
    assert.equal(failedEpisode, "Failure report.\n");
    assert.match(failedFacts!, /State: failed\.\nOutcome reason: fixture failure\nAccepted model: not available\. Effort \(thinking level\): not available/);
    for (const name of ["thread_status", "thread_result"]) {
      for (const id of ["t99", "t1.e1", "action"]) await assert.rejects(call(name, id), /^Error: Unknown thread ID in this session\.$/);
    }
    rmSync(path);
    assert.match((await call("thread_result", "t1"))[0]!, /Episode t1\.e1: unavailable/);
    writeFileSync(path, text);
  }
});

test("invalid object settings warn and complete real entry startup through either permitted source", { timeout: 10000 }, async (t) => {
  const cases = [
    { cacheKeyEnabled: {} }, { cacheKeyShards: {} },
    { workflow: { asyncThreadScheduling: "true" } },
  ];
  for (const trusted of [true, false]) {
    for (const invalid of cases) {
      await t.test(`${trusted ? "project-only" : "home-only"} ${JSON.stringify(invalid)}`, async (t) => {
        const f = fixture(t);
        f.put(trusted ? f.project : f.home, invalid);
        const expectedWarnings: string[] = [];
        const warn = (message: string) => expectedWarnings.push(message);
        const parsed = JSON.parse(JSON.stringify(invalid));
        assert.equal(sanitizeCacheKeyEnabled(parsed.cacheKeyEnabled, warn), true);
        warnRemovedCacheKeyShards(parsed.cacheKeyShards, warn);
        sanitizeWorkflowConfig(parsed.workflow, warn);
        const api = new Api();
        const tools = new Map<string, ToolDefinition>();
        api.registerTool = (tool) => { tools.set(tool.name, tool); };
        const ctx = { cwd: f.cwd, hasUI: true, mode: "tui", isProjectTrusted: () => trusted,
          isIdle: () => true,
          sessionManager: { getBranch: () => [], getEntries: () => [] }, modelRegistry: {}, getContextUsage: () => undefined,
          ui: { notify: (message: string) => f.warnings.push(message), setWidget() {}, setStatus() {} },
        } as unknown as ExtensionContext;
        slateExtension(api as unknown as ExtensionAPI);
        try {
          await api.emit("session_start", {}, ctx);
          assert.equal(expectedWarnings.length, 1);
          assert.deepEqual(f.warnings, expectedWarnings);
          const loaded = f.load(trusted);
          assert.equal(sanitizeCacheKeyEnabled(loaded.cacheKeyEnabled, () => {}), true);
          const prepare = tools.get("thread")!.prepareArguments!;
          assert.throws(() => prepare({ timeLimitMinutes: 1, model: "sol-6.2", effort: null }), { message: "Supply a rated effort for sol-6.2: low, medium, high, xhigh, max." });
        } finally { await api.emit("session_shutdown", {}, ctx); }
      });
    }
  }
});

test("empty home enables the trusted default doctrine in an untrusted session", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  const render = async (trusted: boolean) => {
    const api = new Api();
    const ctx = { cwd: f.cwd, hasUI: true, mode: "tui", isProjectTrusted: () => trusted,
      isIdle: () => true,
      sessionManager: { getBranch: () => [], getEntries: () => [] }, modelRegistry: {}, getContextUsage: () => undefined,
      ui: { notify: (message: string) => f.warnings.push(message), setWidget() {}, setStatus() {}, theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text } },
    } as unknown as ExtensionContext;
    slateExtension(api as unknown as ExtensionAPI);
    try {
      await api.emit("session_start", {}, ctx);
      await api.commands.get("slate").handler("on", ctx);
      const results = await api.emit("before_agent_start", { systemPrompt: "" }, ctx);
      return results.find((result) => result?.systemPrompt !== undefined).systemPrompt as string;
    } finally { await api.emit("session_shutdown", {}, ctx); }
  };
  f.put(f.project, { router: { models: { replace: [{ model: "luna-6", cautions: ["PROJECT CAUTION"] }] } } });
  const withoutHome = await render(false);
  const projectCaution = await render(true);
  f.put(f.project, {});
  const trusted = await render(true);
  f.put(f.home, {});
  const homeEnabled = await render(false);
  assert.equal(homeEnabled, trusted);
  assert.match(homeEnabled, /Choose a category for each action/);
  assert.match(homeEnabled, /Check user-facing prose before delivery/);
  assert.match(homeEnabled, /Follow these interaction requirements:/);
  assert.match(withoutHome, /luna-6: May treat supplied repair context/);
  assert.doesNotMatch(withoutHome, /PROJECT CAUTION|Check user-facing prose before delivery|Follow these interaction requirements:/);
  const docsDirectory = TRACK_WORKFLOW_DOC.slice(0, -"track-workflow.md".length);
  const metrics = (text: string) => ({ portable: text.split(docsDirectory).join("").length,
    paths: text.split(docsDirectory).length - 1, lines: text.split("\n").length });
  assert.deepEqual(metrics(withoutHome), { portable: 10227, paths: 5, lines: 60 });
  assert.deepEqual(metrics(homeEnabled), { portable: 14582, paths: 6, lines: 103 });
  assert.match(projectCaution, /luna-6: PROJECT CAUTION/);
});

for (const [label, home, project, trusted, expected, warnings] of [
  ["default", undefined, undefined, true, 120, 0],
  ["minimum", 1, undefined, true, 1, 0],
  ["maximum", 1440, undefined, true, 1440, 0],
  ...[0, 1441, 1.5, "60", null, true, []].map(value =>
    [`invalid ${JSON.stringify(value)}`, value, undefined, true, 120, 1] as const),
  ["trusted project overrides invalid home", 0, 45, true, 45, 0],
  ["invalid trusted project overrides home", 45, 0, true, 120, 1],
  ["untrusted project cannot override home", 45, 90, false, 45, 0],
  ["file edits wait for session start", 45, undefined, true, 45, 0],
] as const) {
  test(`long work interval: ${label}`, { timeout: 10000 }, async t => {
    const f = fixture(t);
    f.put(f.home, { orchestratorModeDefault: true, workerAskIntervalMinutes: home });
    if (project !== undefined) f.put(f.project, { workerAskIntervalMinutes: project });
    const api = new Api();
    const ctx = { cwd: f.cwd, hasUI: true, mode: "tui", isProjectTrusted: () => trusted,
      isIdle: () => true,
      sessionManager: { getBranch: () => [], getEntries: () => [] }, modelRegistry: {}, getContextUsage: () => undefined,
      ui: { notify: (message: string) => f.warnings.push(message), setWidget() {}, setStatus() {},
        theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text } },
    } as unknown as ExtensionContext;
    slateExtension(api as unknown as ExtensionAPI);
    const render = async () => JSON.stringify(await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx));
    try {
      await api.emit("session_start", {}, ctx);
      assert.equal(f.warnings.filter(message => message.includes("workerAskIntervalMinutes")).length, warnings);
      assert.ok((await render()).includes(`the total exceeds ${expected} minutes`));
      if (label === "file edits wait for session start") {
        f.put(f.home, { orchestratorModeDefault: true, workerAskIntervalMinutes: 90 });
        assert.ok((await render()).includes("the total exceeds 45 minutes"));
        await api.emit("session_start", {}, ctx);
        assert.ok((await render()).includes("the total exceeds 90 minutes"));
      }
    } finally { await api.emit("session_shutdown", {}, ctx); }
  });
}

test("real entry shares home routing, doctrine, writing cadence and startup settings in untrusted sessions", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.agent, "role.md"), "HOME ROLE CONTENT");
  writeFileSync(join(f.agent, "extra.md"), "HOME EXTRA CONTENT");
  f.put(f.home, {
    orchestratorModeDefault: true, orchestratorPromptDocs: ["role.md"], doctrineExtraPath: "extra.md", reviewPerspectivesPath: "role.md",
    writing: { remindTurns: 1, showStatus: true }, workflow: { followUpIssues: true },
    router: { models: { include: ["sol-6.1"], replace: [{ model: "sol-6.1", cautions: ["HOME CAUTION"] }] } },
  });
  writeFileSync(f.project, "{ malformed untrusted project");
  const api = new Api();
  const workerTools = new Map<string, ToolDefinition>();
  api.registerTool = (tool) => { workerTools.set(tool.name, tool); };
  const statuses: string[] = [];
  const ctx = { cwd: f.cwd, hasUI: true, mode: "tui", isProjectTrusted: () => false,
    isIdle: () => true,
    sessionManager: { getBranch: () => [], getEntries: () => [] }, modelRegistry: { find: () => undefined }, getContextUsage: () => undefined,
    ui: { notify: (message: string) => f.warnings.push(message), setWidget() {}, setStatus: (_key: string, value: string) => statuses.push(value), theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text } },
  } as unknown as ExtensionContext;
  slateExtension(api as unknown as ExtensionAPI);
  await api.emit("session_start", {}, ctx);
  assert.deepEqual(f.warnings, []);
  const doctrine = JSON.stringify(await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx));
  assert.match(doctrine, /HOME ROLE CONTENT/);
  assert.match(doctrine, /HOME EXTRA CONTENT/);
  assert.match(doctrine, /sol-6\.1: HOME CAUTION/);
  assert.ok(doctrine.includes(join(f.agent, "role.md")));
  assert.match(doctrine, /which deferred items become tracked issues/);
  assert.match(doctrine, /Check user-facing prose before delivery/);
  assert.match(doctrine, /Choose a category for each action/);
  assert.throws(() => workerTools.get("thread")!.prepareArguments!({ timeLimitMinutes: 1, model: "luna-6", effort: null }), { message: "Choose a model in the active pool: sol-6.1." });
  const message = { role: "assistant", content: [{ type: "text", text: "Read the file." }], stopReason: "stop" };
  await api.emit("message_end", { message }, ctx);
  await api.emit("turn_end", { message, toolResults: [] }, ctx);
  assert.equal(api.messages.length, 1);
  assert.equal(api.messages[0].display, false);
  assert.ok(statuses.some((value) => value?.includes("writing")));
  // Settings edits wait for the next session, rather than leaking into consumers.
  f.put(f.home, { orchestratorModeDefault: true, router: null });
  assert.match(JSON.stringify(await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx)), /HOME ROLE CONTENT/);
  await api.emit("session_start", {}, ctx);
  assert.match(JSON.stringify(await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx)), /Logical model work is blocked.*router must be an object/);
  assert.doesNotMatch(JSON.stringify(await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx)), /HOME ROLE CONTENT/);
  // Trusted project values override the same home view before validation.
  writeFileSync(join(f.cwd, "role.md"), "PROJECT ROLE CONTENT");
  f.put(f.home, { orchestratorModeDefault: true, writing: { remindTurns: 1, findings: false }, router: { models: { include: ["sol-6.1"] } } });
  f.put(f.project, { orchestratorPromptDocs: ["role.md"], writing: { remindTurns: 2 }, router: { models: { include: ["luna-6"] } } });
  ctx.isProjectTrusted = () => true;
  await api.emit("session_start", {}, ctx);
  const prepare = workerTools.get("thread")!.prepareArguments!;
  assert.throws(() => prepare({ timeLimitMinutes: 1, model: "sol-6.1", effort: null }), { message: "Choose a model in the active pool: luna-6." });
  assert.throws(() => prepare({ timeLimitMinutes: 1, model: "luna-6", effort: null }), { message: "Supply a rated effort for luna-6: off, low, medium, high, xhigh, max." });
  const projectDoctrine = JSON.stringify(await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx));
  assert.match(projectDoctrine, /PROJECT ROLE CONTENT/);
  assert.match(projectDoctrine, /Choose a category for each action/);
  assert.doesNotMatch(projectDoctrine, /\| sol-6\.1 \|/);
  api.messages.length = 0;
  for (let turn = 1; turn <= 2; turn++) {
    await api.emit("message_end", { message }, ctx);
    await api.emit("turn_end", { message, toolResults: [] }, ctx);
    assert.equal(api.messages.length, turn === 2 ? 1 : 0);
  }
  await api.emit("session_shutdown", {}, ctx);
});
