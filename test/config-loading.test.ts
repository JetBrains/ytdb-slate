import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DefaultResourceLoader, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { prepareWorkerMcpPermissions } from "../extension/worker-mcp-definitions.ts";
import { loadConfig, loadSessionConfig, mergeConfig, permitsSlateConfig } from "../extension/config.ts";
import slateExtension from "../extension/index.ts";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { loadPromptDocs } from "../extension/prompt-docs.ts";
import { TRACK_WORKFLOW_DOC } from "../extension/paths.ts";
import { sanitizeCacheKeyEnabled, sanitizeWorkflowConfig, warnRemovedCacheKeyShards, type SlateSnapshot } from "../extension/state.ts";
import { ThreadManager } from "../extension/threads.ts";
import { sanitizeRequestThrottle, REQUEST_THROTTLE_DEFAULTS } from "../extension/request-throttle.ts";
import {
  matchesWorkerMcpEntry,
  renderWorkerMcpGuidance,
  selectWorkerMcpServers,
  createWorkerMcpPermissions,
  readWorkerMcpList,
} from "../extension/worker-mcp.ts";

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
    loadSession: (trusted = true) => loadSessionConfig(cwd, trusted, message => warnings.push(message)),
    put: (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value)),
  };
}

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

test("worker MCP validates home and trusted project lists independently", t => {
  const f = fixture(t);
  f.put(f.project, { workerMcp: { tracker: ["project-only"], ignored: "not a list" } });
  assert.equal(f.loadSession(false).projectMcp, undefined);
  assert.equal(f.loadSession(false).homeMcp, undefined);
  assert.equal(f.warnings.length, 0);
  f.put(f.home, { workerMcp: { tracker: [false, "home-only"] } });
  const { homeMcp, projectMcp } = f.loadSession();
  assert.deepEqual(homeMcp?.get("tracker"), ["home-only"]);
  assert.deepEqual(projectMcp?.get("tracker"), ["project-only"]);
  assert.deepEqual(projectMcp?.get("ignored"), []);
  assert.match(f.warnings[0]!, /ignored tool entry/);
  assert.match(f.warnings[1]!, /must be a list/);
  for (const [file, key] of [[f.home, "homeMcp"], [f.project, "projectMcp"]] as const) {
    for (const workerMcp of [null, 1, false, "", []]) {
      f.put(file === f.home ? f.project : f.home, { workerMcp: { tracker: ["*"] } });
      f.put(file, { workerMcp });
      const start = f.warnings.length;
      assert.equal(f.loadSession()[key], null);
      const warnings = f.warnings.slice(start);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /workerMcp must map server names/);
    }
    f.put(file, { workerMcp: {} });
    assert.equal(f.loadSession()[key]?.size, 0);
  }
});

test("worker MCP server names use exact spelling and validate every character", () => {
  const invalid = ["", "bad*", "bad name", "a".repeat(65), "bad\n", "bad.", "é"];
  const names = ["0", "alpha_beta", "alpha-beta", "__proto__", "a", "Z", "constructor", "a".repeat(64)];
  const warnings: string[] = [];
  const list = readWorkerMcpList(Object.fromEntries([...names, ...invalid].map(name => [name, ["*"]])),
    warning => warnings.push(warning));
  assert.deepEqual([...(list?.keys() ?? [])], names);
  const permission = createWorkerMcpPermissions(new Map(names.map(name => [name, {
    definition: "", allowsTool: () => true,
  }])));
  assert.deepEqual(selectWorkerMcpServers(permission, ["alpha_beta", "alpha-beta", "alpha_beta"]), ["alpha_beta", "alpha-beta"]);
  for (const name of ["alpha-Beta", "alpha--beta", "alpha*beta", "toString", ...invalid]) {
    assert.throws(() => selectWorkerMcpServers(permission, [name]), /not available at session start.*No worker started/);
  }
  assert.equal(warnings.filter(warning => warning.includes("invalid server name")).length, invalid.length);
  assert.ok(Object.isFrozen(permission.serverNames));
  assert.ok(Object.isFrozen(permission.grantFor("__proto__")));
});

test("worker MCP guidance lists all requestable names and grows by each name and separator", () => {
  const long = Array.from({ length: 200 }, (_, i) => `server_${String(i).padStart(57, "0")}`);
  for (const [names, size] of [[[], undefined], [["a"], 124], [[long[0]!], 187],
    [[long[0]!, "a"], 190], [long, 187 + 199 * 66]] as const) {
    const permission = createWorkerMcpPermissions(new Map(names.map(name => [name, {
      definition: "PRIVATE_TOOL_PATTERN*", allowsTool: () => true,
    }])));
    const guidance = renderWorkerMcpGuidance(permission);
    assert.equal(guidance?.length, size);
    if (names.length) assert.equal(guidance,
      `Model Context Protocol (MCP) servers provide external tools. Use mcpServers to request only the servers the action needs: ${names.join(", ")}.`);
  }
});

test("worker MCP compares whole original tool names with only star as a wildcard", (t) => {
  const f = fixture(t);
  f.put(f.home, { workerMcp: { tracker: ["get", "get*", "*[x](.)+?$^|{}\\*", "pre*mid**end", "a*a", "a*b*bc", "a*c*"], all: ["*"] } });
  const list = f.loadSession().homeMcp!;
  const entries = list.get("tracker")!;
  const hits = (tool: string) => entries.filter((entry) => matchesWorkerMcpEntry(entry, tool));
  assert.deepEqual(hits("get"), ["get", "get*"]);
  assert.deepEqual(hits("get\ninfo"), ["get*"]);
  assert.deepEqual(hits("Get"), []);
  assert.deepEqual(hits("forget"), []);
  assert.deepEqual(hits("pre\nmidend"), ["pre*mid**end"]);
  for (const name of ["Premidend", "preMidend", "xpremidend", "premidendx", "premidend\n"]) {
    assert.equal(matchesWorkerMcpEntry("pre*mid**end", name), false, JSON.stringify(name));
  }
  assert.equal(matchesWorkerMcpEntry("pre*end", "preEND"), false);
  assert.equal(matchesWorkerMcpEntry("pre*end", "preend\n"), false);
  assert.deepEqual(hits("preEnd"), []);
  assert.deepEqual(hits("premidending"), []);
  assert.deepEqual(hits("a"), []);
  assert.deepEqual(hits("abc"), ["a*c*"]);
  assert.deepEqual(hits("abbbc"), ["a*b*bc", "a*c*"]);
  assert.deepEqual(hits("aaa"), ["a*a"]);
  assert.deepEqual(hits("a\n[x](.)+?$^|{}\\z"), ["*[x](.)+?$^|{}\\*"]);
  assert.deepEqual(hits("a\nx.+z"), []);
  assert.equal(matchesWorkerMcpEntry("exact", "exact\n"), false);
  assert.equal(matchesWorkerMcpEntry(list.get("all")![0]!, "\n"), true);
  assert.equal(matchesWorkerMcpEntry(list.get("all")![0]!, ""), true);
});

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

test("every invalid permitted source warns by path and blocks routing after merge", async (t) => {
  const f = fixture(t);
  f.put(join(f.agent, "mcp.json"), { mcpServers: { local: { command: "unused" } } });
  for (const file of [f.home, f.project]) {
    const other = file === f.home ? f.project : f.home;
    for (const kind of ["json", "empty", "null", "array", "scalar", "directory", "dangling", "loop"]) {
      rmSync(file, { recursive: true, force: true });
      f.put(other, { workerMcp: { local: ["*"] }, router: { models: { include: ["sol-6.1"] } } });
      if (kind === "directory") mkdirSync(file);
      else if (kind === "dangling") symlinkSync(join(f.root, "missing"), file);
      else if (kind === "loop") symlinkSync(file, file);
      else writeFileSync(file, kind === "json" ? "{ broken" : kind === "empty" ? "" : kind === "null" ? "null" : kind === "array" ? "[]" : "3");
      f.warnings.length = 0;
      const { config, homeMcp, projectMcp } = f.loadSession();
      const permission = await prepareWorkerMcpPermissions({ cwd: f.cwd, isProjectTrusted: () => true },
        true, homeMcp, projectMcp, assert.fail);
      assert.deepEqual(permission.serverNames, [], `${file}: ${kind}`);
      assert.equal(file === f.home ? homeMcp : projectMcp, null);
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
  getActiveTools(): string[] { return []; }
  setActiveTools(_names: string[]) {}
  getAllTools(): { name: string; parameters?: unknown }[] { return []; }
  getThinkingLevel() { return undefined; }
  getCommands() { return [{ name: "mcp:1", sourceInfo: { path: "builtin:mcp" } }]; }
  appendEntry() {}
  sendMessage(message: any) { this.messages.push(message); }
  async emit(name: string, event: any, ctx: ExtensionContext) {
    const results = [];
    for (const handler of this.handlers.get(name) ?? []) results.push(await handler(event, ctx));
    return results;
  }
}

test("main startup warns about invalid worker MCP settings and lists only requestable servers", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  const api = new Api();
  const notifications: unknown[][] = [];
  const ctx = {
    cwd: f.cwd, hasUI: true, mode: "tui", isProjectTrusted: () => true, isIdle: () => true,
    sessionManager: { getBranch: () => [], getEntries: () => [] }, modelRegistry: {},
    ui: { notify: (...args: unknown[]) => notifications.push(args), setWidget() {}, setStatus() {} },
  } as unknown as ExtensionContext;
  slateExtension(api as unknown as ExtensionAPI);
  t.after(async () => { await api.emit("session_shutdown", {}, ctx); }, { timeout: 3000 });
  f.put(f.project, { orchestratorModeDefault: true });
  await api.emit("session_start", {}, ctx);
  const baseline = await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx);
  assert.ok(baseline.some((result) => typeof result?.systemPrompt === "string"));
  f.put(join(f.agent, "mcp.json"), { mcpServers: { tracker: { command: "unused" } } });
  f.put(f.project, {
    orchestratorModeDefault: true,
    workerMcp: { tracker: ["read", 5], "bad*": ["read"] },
  });
  await api.emit("session_start", {}, ctx);
  assert.ok(notifications.some(([message, level]) => /invalid server name/.test(String(message)) && level === "warning"));
  assert.ok(notifications.some(([message, level]) => /ignored tool entry 2 for "tracker"/.test(String(message)) && level === "warning"));
  const guidance = "\n15. Model Context Protocol (MCP) servers provide external tools. Use mcpServers to request only the servers the action needs: tracker.";
  assert.deepEqual(await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx),
    baseline.map((result) => result?.systemPrompt === undefined ? result : { ...result, systemPrompt: result.systemPrompt + guidance }));
  f.put(f.project, { orchestratorModeDefault: true, workerMcp: { tracker: [null, ""], empty: [] } });
  await api.emit("session_start", {}, ctx);
  assert.deepEqual(await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx), baseline);
});

test("superseded worker MCP preparation cannot warn or replace the newer permission", { timeout: 10000 }, async t => {
  for (const supersede of ["session_start", "session_shutdown"] as const) {
    await t.test(supersede, { timeout: 5000 }, async t => {
      const f = fixture(t);
      const api = new Api();
      const ctx = {
        cwd: f.cwd, hasUI: true, mode: "tui", isProjectTrusted: () => true, isIdle: () => true,
        sessionManager: { getBranch: () => [], getEntries: () => [] }, modelRegistry: {},
        ui: { notify: (message: string) => f.warnings.push(message), setWidget() {}, setStatus() {} },
      } as unknown as ExtensionContext;
      f.put(f.project, { orchestratorModeDefault: true });
      slateExtension(api as unknown as ExtensionAPI);
      t.after(() => api.emit("session_shutdown", { reason: "reload" }, ctx), { timeout: 3000 });
      const reload = DefaultResourceLoader.prototype.reload;
      const signal = () => {
        let resolve!: () => void;
        const promise = new Promise<void>(done => { resolve = done; });
        return { promise, resolve };
      };
      const entered = signal();
      const release = signal();
      let enteredFlag = false;
      t.mock.method(DefaultResourceLoader.prototype, "reload", async function (this: DefaultResourceLoader, ...args: Parameters<typeof reload>) {
        if (Reflect.get(this, "systemPromptSource") === "" && !enteredFlag) {
          enteredFlag = true;
          entered.resolve();
          await release.promise;
          throw Error("fabricated obsolete loader fault");
        }
        return reload.apply(this, args);
      });
      const startup = api.handlers.get("session_start")![0]!;
      const stale = startup({}, ctx);
      try {
        await entered.promise;
        f.put(join(f.agent, "mcp.json"), { mcpServers: { newer: { command: "unused" } } });
        await api.emit(supersede, { reason: "reload" }, ctx);
      } finally {
        release.resolve();
        await stale;
      }
      assert.deepEqual(f.warnings, []);
      if (supersede === "session_start") {
        const results = await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx);
        assert.match(JSON.stringify(results), /servers the action needs: newer\./);
      }
    });
  }
});

for (const { label, workerMcp, refusal } of [
  {
    label: "no definition",
    workerMcp: undefined,
    refusal: true,
  },
  {
    label: "different server",
    workerMcp: { other: ["read"] },
    refusal: true,
  },
  {
    label: "permitted server",
    workerMcp: { tracker: ["read"] },
    refusal: undefined,
  },
]) {
  test(`main startup installs the worker MCP dispatch permissions: ${label}`, { timeout: 3000 }, async (t) => {
    const f = fixture(t);
    f.put(f.project, {
      workerMcp,
      router: { models: { include: [], add: [{
        model: "fixture", capabilityRating: 50, effort: "off", costRating: 50,
        preferredProvider: "test", providers: { test: "worker" }, guidelines: [], cautions: [],
      }] } },
    });
    const api = new Api();
    const tools: ToolDefinition[] = [];
    api.registerTool = (tool) => { tools.push(tool); };
    const ctx = {
      cwd: f.cwd, hasUI: true, mode: "tui", isProjectTrusted: () => true, isIdle: () => true,
      sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "mcp-dispatch" },
      modelRegistry: {
        find: () => ({ provider: "test", id: "worker", reasoning: false, contextWindow: 10000 }),
        getApiKeyAndHeaders: async () => ({ ok: true }),
      },
      ui: { notify() {}, setWidget() {}, setStatus() {} },
    } as unknown as ExtensionToolContext;
    const open = t.mock.method(ThreadManager.prototype as unknown as { openWorkerFor(): never },
      "openWorkerFor", () => assert.fail("opened a worker"));
    slateExtension(api as unknown as ExtensionAPI);
    t.after(async () => { await api.emit("session_shutdown", {}, ctx); }, { timeout: 3000 });
    if (workerMcp) f.put(join(f.agent, "mcp.json"), { mcpServers: { tracker: { command: "unused" } } });
    await api.emit("session_start", {}, ctx);
    const thread = tools.find((tool) => tool.name === "thread")!;
    const args = { task: "read a document", type: "general", model: "fixture", reason: "test fixture", mcpServers: ["tracker"] };
    const execute = async () => thread.execute("call", thread.prepareArguments!(args), undefined, undefined, ctx);
    if (refusal) {
      await assert.rejects(execute, /cannot request MCP server "tracker".*not available at session start.*Check the MCP status in pi.*Reload/);
    } else {
      const accepted = new Error("Reached dispatch with a validated request");
      const run = t.mock.method(ThreadManager.prototype as unknown as {
        runDispatch(thread: unknown, options: { mcpServers: readonly string[] }): never;
      }, "runDispatch", (_thread: unknown, options: { mcpServers: readonly string[] }) => {
        assert.deepEqual(options.mcpServers, ["tracker"]);
        throw accepted;
      });
      await assert.rejects(execute, { message: accepted.message });
      assert.equal(run.mock.callCount(), 1);
    }
    assert.equal(open.mock.callCount(), 0);
  });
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
    sessionManager: { getBranch: () => [], getEntries: () => [] }, modelRegistry: {}, getContextUsage: () => undefined,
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
      const inside = [...restricted, ...enabled];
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
    assert.deepEqual(registrations.slice(0, -lookups.length).map((tool) => tool.name), ["thread", "threads", "episode", "slate_change", "slate_log", "slate_status", ...lookups]);
    assert.deepEqual(registrations.slice(-lookups.length).map(tool => [tool.name, tool.exposure]),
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

test("restart and handoff load complete results without separate warnings", { timeout: 3_000 }, async (t) => {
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
  for (const transition of ["restart", "handoff"]) {
    const api = new Api(), tools = new Map<string, ToolDefinition>();
    let active: string[] = [];
    api.registerTool = tool => { tools.set(tool.name, tool); active.push(tool.name); };
    api.getActiveTools = () => active;
    api.setActiveTools = names => { active = names; };
    api.getAllTools = () => [...tools.values()];
    const entries = transition === "handoff"
      ? [{ type: "custom", customType: "slate-handoff", data: { sessionId: "successor", snapshot } }]
      : [{ type: "custom", customType: "slate-state", data: snapshot }];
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
    { requestThrottle: { enabled: {} } }, { requestThrottle: { maxRequestsPerMinute: {} } },
    { requestThrottle: { baseWaitMs: {} } }, { requestThrottle: { jitterMs: {} } },
    { requestThrottle: [{}] }, { workflow: { asyncThreadScheduling: "true" } },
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
        assert.deepEqual(sanitizeRequestThrottle(parsed.requestThrottle, warn), REQUEST_THROTTLE_DEFAULTS);
        sanitizeWorkflowConfig(parsed.workflow, warn);
        const api = new Api();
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
          assert.deepEqual(sanitizeRequestThrottle(loaded.requestThrottle, () => {}), REQUEST_THROTTLE_DEFAULTS);
          await api.commands.get("slate").handler("effective", ctx);
          assert.match(f.warnings.at(-1)!, /sol-6\.2/);
          assert.doesNotMatch(f.warnings.at(-1)!, /Status: blocked|No parent-session runtime/);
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
  const withoutHome = await render(false);
  const trusted = await render(true);
  f.put(f.home, {});
  const homeEnabled = await render(false);
  assert.equal(homeEnabled, trusted);
  assert.match(homeEnabled, /Every `thread` call must name logical/);
  assert.match(homeEnabled, /Check user-facing prose before delivery/);
  assert.match(homeEnabled, /Follow these interaction requirements:/);
  assert.doesNotMatch(withoutHome, /Every `thread` call must name logical|Check user-facing prose before delivery|Follow these interaction requirements:/);
  const docsDirectory = TRACK_WORKFLOW_DOC.slice(0, -"track-workflow.md".length);
  const metrics = (text: string) => ({ portable: text.split(docsDirectory).join("").length,
    paths: text.split(docsDirectory).length - 1, lines: text.split("\n").length });
  assert.deepEqual(metrics(withoutHome), { portable: 2707, paths: 4, lines: 33 });
  assert.deepEqual(metrics(homeEnabled), { portable: 13473, paths: 5, lines: 79 });

  const published = readFileSync(new URL("../docs/context-budget.md", import.meta.url), "utf8");
  const long = "b".repeat(64);
  const cases = [
    { names: ["a"], portable: 13602 },
    { names: [long], portable: 13665 },
    { names: [long, "a", "z_2"], portable: 13673 },
  ];
  for (const { names, portable } of cases) {
    f.put(join(f.agent, "mcp.json"), { mcpServers: Object.fromEntries(names.map(name => [name, { command: "unused" }])) });
    const actual = await render(true);
    assert.equal(actual, trusted + "\n15. Model Context Protocol (MCP) servers provide external tools. Use mcpServers to request only the servers the action needs: " + names.join(", ") + ".");
    assert.deepEqual(metrics(actual), { portable, paths: 5, lines: 80 });
    f.put(join(f.cwd, ".pi", "mcp.json"), { mcpServers: { project_only: { command: "unused" } } });
    assert.equal(await render(false), actual, "untrusted project does not change default access to user servers");
    rmSync(join(f.cwd, ".pi", "mcp.json"));
  }
  rmSync(f.home);
  f.put(f.project, { workerMcp: {} });
  const withoutHomeWithServers = await render(false);
  assert.match(withoutHomeWithServers, /servers the action needs: b{64}, a, z_2\./);
  assert.doesNotMatch(withoutHomeWithServers, /Every `thread` call must name logical/);
  assert.ok(published.includes("With one requestable server, the trusted shipped-default doctrine uses 13,602\nportable characters for a one-character name and 13,665 for a 64-character name."));
  assert.ok(published.includes("Both cases use 80 lines and five paths. Each further name adds its length plus\ntwo separator characters."));
});

test("real entry shares home routing, doctrine, writing cadence and startup settings in untrusted sessions", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.agent, "role.md"), "HOME ROLE CONTENT");
  writeFileSync(join(f.agent, "extra.md"), "HOME EXTRA CONTENT");
  f.put(f.home, {
    orchestratorModeDefault: true, orchestratorPromptDocs: ["role.md"], doctrineExtraPath: "extra.md", reviewPerspectivesPath: "role.md",
    writing: { remindTurns: 1, showStatus: true }, workflow: { followUpIssues: true },
    router: { models: { include: ["sol-6.1"] } },
  });
  writeFileSync(f.project, "{ malformed untrusted project");
  const api = new Api();
  const statuses: string[] = [];
  const ctx = { cwd: f.cwd, hasUI: true, mode: "tui", isProjectTrusted: () => false,
    isIdle: () => true,
    sessionManager: { getBranch: () => [], getEntries: () => [] }, modelRegistry: {}, getContextUsage: () => undefined,
    ui: { notify: (message: string) => f.warnings.push(message), setWidget() {}, setStatus: (_key: string, value: string) => statuses.push(value), theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text } },
  } as unknown as ExtensionContext;
  slateExtension(api as unknown as ExtensionAPI);
  await api.emit("session_start", {}, ctx);
  assert.deepEqual(f.warnings, []);
  const doctrine = JSON.stringify(await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx));
  assert.match(doctrine, /HOME ROLE CONTENT/);
  assert.match(doctrine, /HOME EXTRA CONTENT/);
  assert.ok(doctrine.includes(join(f.agent, "role.md")));
  assert.match(doctrine, /which deferred items become tracked issues/);
  assert.match(doctrine, /Check user-facing prose before delivery/);
  await api.commands.get("slate").handler("effective", ctx);
  assert.match(f.warnings.at(-1)!, /sol-6\.1/);
  assert.doesNotMatch(f.warnings.at(-1)!, /Status: blocked/);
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
  await api.commands.get("slate").handler("effective", ctx);
  assert.match(f.warnings.at(-1)!, /Status: blocked/);
  assert.doesNotMatch(JSON.stringify(await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx)), /HOME ROLE CONTENT/);
  // Trusted project values override the same home view before validation.
  writeFileSync(join(f.cwd, "role.md"), "PROJECT ROLE CONTENT");
  f.put(f.home, { orchestratorModeDefault: true, writing: { remindTurns: 1, findings: false }, router: { models: { include: ["sol-6.1"] } } });
  f.put(f.project, { orchestratorPromptDocs: ["role.md"], writing: { remindTurns: 2 }, router: { models: { include: ["luna-6"] } } });
  ctx.isProjectTrusted = () => true;
  await api.emit("session_start", {}, ctx);
  const projectDoctrine = JSON.stringify(await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx));
  assert.match(projectDoctrine, /PROJECT ROLE CONTENT/);
  assert.match(projectDoctrine, /\| luna-6 \|/);
  assert.doesNotMatch(projectDoctrine, /\| sol-6\.1 \|/);
  api.messages.length = 0;
  for (let turn = 1; turn <= 2; turn++) {
    await api.emit("message_end", { message }, ctx);
    await api.emit("turn_end", { message, toolResults: [] }, ctx);
    assert.equal(api.messages.length, turn === 2 ? 1 : 0);
  }
  await api.emit("session_shutdown", {}, ctx);
});
