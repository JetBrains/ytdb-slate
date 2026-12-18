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
import { sanitizeCacheKeyEnabled, sanitizeWorkflowConfig, warnRemovedCacheKeyShards } from "../extension/state.ts";
import { ThreadManager } from "../extension/threads.ts";
import { sanitizeRequestThrottle, REQUEST_THROTTLE_DEFAULTS } from "../extension/request-throttle.ts";
import {
  matchesWorkerMcpEntry,
  renderWorkerMcpGuidance,
  selectWorkerMcpServers,
  workerMcpPermissions,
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
    put: (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value)),
  };
}

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

test("worker MCP grants come from permitted files and validate after the merge", (t) => {
  const f = fixture(t);
  f.put(f.project, { workerMcp: { project: ["read"] } });
  assert.deepEqual(workerMcpPermissions(f.load(false)).serverNames, []);
  assert.deepEqual(workerMcpPermissions(f.load(true)).serverNames, ["project"]);
  f.put(f.home, { workerMcp: { home: ["list"], replaced: ["home-only"], cleared: ["list"] } });
  f.put(f.project, { workerMcp: { replaced: [null, ""], cleared: [], project: ["read", ""] } });
  const home = workerMcpPermissions(f.load(false));
  assert.deepEqual(home.serverNames, ["home", "replaced", "cleared"]);
  assert.deepEqual(home.entriesFor("replaced"), ["home-only"]);
  assert.deepEqual(f.warnings, []);
  const merged = workerMcpPermissions(f.load());
  assert.deepEqual(merged.serverNames, ["home", "project"]);
  assert.equal(merged.entriesFor("replaced"), undefined);
  assert.equal(merged.entriesFor("cleared"), undefined);
  assert.deepEqual(merged.entriesFor("project"), ["read"]);
  assert.equal(f.warnings.length, 3);
  f.put(f.project, { workerMcp: null });
  assert.deepEqual(workerMcpPermissions(f.load()).serverNames, []);
  assert.match(f.warnings.at(-1)!, /workerMcp must map server names/);
  f.put(f.home, { workerMcp: { replaced: [false] } });
  f.put(f.project, { workerMcp: { replaced: ["project-only"] } });
  f.warnings.length = 0;
  const override = workerMcpPermissions(f.load());
  assert.deepEqual(override.entriesFor("replaced"), ["project-only"]);
  assert.deepEqual(f.warnings, []);
});

test("worker MCP rejects non-object settings from a trusted project file", (t) => {
  const f = fixture(t);
  f.put(f.home, { workerMcp: { home: ["read"] } });
  for (const value of [[["read"]], "read", 1, true]) {
    f.warnings.length = 0;
    f.put(f.project, { workerMcp: value });
    const permissions = workerMcpPermissions(f.load());
    assert.deepEqual(permissions.serverNames, []);
    assert.equal(permissions.entriesFor("0"), undefined);
    assert.equal(permissions.entriesFor("home"), undefined);
    assert.deepEqual(f.warnings, ["slate: workerMcp must map server names to lists of tool entries."]);
  }
});

test("worker MCP server names use exact spelling and validate every character", (t) => {
  const f = fixture(t);
  const valid = ["a", "Z", "0", "alpha-beta", "alpha_beta", "A".repeat(64), "__proto__", "constructor"];
  const invalid = ["", "a".repeat(65), "space name", "prefix*", "name.with.dot", "end\n", "é"];
  f.put(f.home, { workerMcp: Object.fromEntries([
    ...[...valid, ...invalid].map((name) => [name, ["read"]]),
    ["not-a-list", "read"],
  ]) });
  const permissions = workerMcpPermissions(f.load());
  assert.deepEqual(permissions.serverNames, ["0", ...valid.filter((name) => name !== "0")]);
  assert.deepEqual(selectWorkerMcpServers(permissions, ["alpha_beta", "alpha-beta", "alpha_beta"]), ["alpha_beta", "alpha-beta"]);
  for (const name of ["alpha-Beta", "alpha--beta", "alpha*beta", "toString", "not-a-list", ...invalid]) {
    assert.throws(() => selectWorkerMcpServers(permissions, [name]), { message: `This action cannot request MCP server ${JSON.stringify(name)}. Set at least one valid tool entry for that server in workerMcp. No worker started.` });
  }
  assert.equal(f.warnings.filter((message) => message.includes("invalid server name")).length, invalid.length);
  assert.match(f.warnings.at(-1)!, /"not-a-list" must be a list/);
  assert.ok(Object.isFrozen(permissions.serverNames));
  assert.ok(Object.isFrozen(permissions.entriesFor("__proto__")));
});

test("worker MCP guidance lists all requestable servers and no tool entries", (t) => {
  const f = fixture(t);
  const config = f.load();
  assert.equal(renderWorkerMcpGuidance(workerMcpPermissions(config), true), undefined);
  const names = Array.from({ length: 200 }, (_, i) => `server_${i}-abc`);
  f.put(f.home, { workerMcp: {
    ...Object.fromEntries(names.map((name) => [name, ["PRIVATE_TOOL_PATTERN*"]])),
    no_tools: [],
  } });
  const permissions = workerMcpPermissions(f.load());
  assert.equal(renderWorkerMcpGuidance(permissions, false), undefined);
  assert.equal(renderWorkerMcpGuidance(permissions, true),
    `Model Context Protocol (MCP) servers provide external tools. Use mcpServers to request only the servers the action needs: ${names.join(", ")}.`);
});

test("worker MCP guidance size grows by each name and its separator", (t) => {
  const f = fixture(t);
  const short = "a";
  const long = Array.from({ length: 200 }, (_, i) => `server_${String(i).padStart(57, "0")}`);
  const cases = [
    { names: [short], size: 124 },
    { names: [long[0]!], size: 187 },
    { names: [long[0]!, short], size: 187 + 2 + 1 },
    { names: long, size: 187 + 199 * (2 + 64) },
  ];
  for (const { names, size } of cases) {
    f.put(f.home, { workerMcp: Object.fromEntries(names.map((name) => [name, ["read"]])) });
    const guidance = renderWorkerMcpGuidance(workerMcpPermissions(f.load()), true);
    assert.equal(guidance?.length, size, `${names.length} names, first name length ${names[0]!.length}`);
  }
  assert.deepEqual(f.warnings, []);
});

test("worker MCP compares whole original tool names with only star as a wildcard", (t) => {
  const f = fixture(t);
  f.put(f.home, { workerMcp: { tracker: ["get", "get*", "*[x](.)+?$^|{}\\*", "pre*mid**end", "a*a", "a*b*bc", "a*c*"], all: ["*"] } });
  const permissions = workerMcpPermissions(f.load());
  const entries = permissions.entriesFor("tracker")!;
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
  assert.equal(matchesWorkerMcpEntry(permissions.entriesFor("all")![0]!, "\n"), true);
  assert.equal(matchesWorkerMcpEntry(permissions.entriesFor("all")![0]!, ""), true);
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
  getActiveTools(): string[] { return []; }
  setActiveTools(_names: string[]) {}
  getAllTools(): { name: string }[] { return []; }
  getThinkingLevel() { return undefined; }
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

for (const { label, workerMcp, refusal } of [
  {
    label: "no setting",
    workerMcp: undefined,
    refusal: 'This action cannot request MCP server "tracker". Set at least one valid tool entry for that server in workerMcp. No worker started.',
  },
  {
    label: "different server",
    workerMcp: { other: ["read"] },
    refusal: 'This action cannot request MCP server "tracker". Set at least one valid tool entry for that server in workerMcp. No worker started.',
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
    await api.emit("session_start", {}, ctx);
    const thread = tools.find((tool) => tool.name === "thread")!;
    const args = { task: "read a document", type: "general", model: "fixture", reason: "test fixture", mcpServers: ["tracker"] };
    const execute = async () => thread.execute("call", thread.prepareArguments!(args), undefined, undefined, ctx);
    if (refusal) {
      await assert.rejects(execute, { message: refusal });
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
  const restricted = ["read", "grep", "find", "ls", "thread", "threads", "episode", "slate_change"];
  const registrations: ToolDefinition[] = [];
  let active = [...baseline];
  const api = new Api();
  api.registerTool = (tool) => { registrations.push(tool); };
  api.getActiveTools = () => active;
  api.setActiveTools = (names) => { active = [...names]; };
  api.getAllTools = () => restricted.map((name) => ({ name }));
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
      f.put(f.project, { workflow });
      await api.emit("session_start", {}, ctx);
      assert.deepEqual(active, baseline, "active tools on startup outside orchestrator mode");
      f.put(f.project, { workflow, orchestratorModeDefault: true });
      reads.length = 0;
      await api.emit("session_start", {}, ctx);
      assert.deepEqual(reads, [value ?? false], "active tools read the current value at startup");
      assert.deepEqual(active, restricted, "orchestrator active tools");
      reads.length = 0;
      assert.deepEqual(thread.prepareLoadout?.(loadout)?.descriptions, undefined);
      assert.deepEqual(reads, [value ?? false], "description reads the current value at preparation");
      active = restricted.filter((name) => name !== "grep");
      const doctrine = await api.emit("before_agent_start", { systemPrompt: "BASE" }, ctx);
      assert.deepEqual(active, restricted, `active tools before a request at ${value}`);
      if (value === undefined) baselineDoctrine = doctrine;
      else assert.deepEqual(doctrine, baselineDoctrine);
      assert.ok((await api.emit("tool_call", { toolName: "bash" }, ctx)).some((result) => result?.block === true));
      assert.ok((await api.emit("tool_call", { toolName: "thread" }, ctx)).every((result) => !result?.block));
      await api.commands.get("slate").handler("off", ctx);
      assert.deepEqual(active, baseline, "active tools outside orchestrator mode");
      assert.ok((await api.emit("tool_call", { toolName: "bash" }, ctx)).every((result) => !result?.block));
      const commandCtx = { ...ctx, hasUI: false };
      await api.commands.get("slate").handler("on", commandCtx);
      assert.deepEqual(active, restricted, `active tools after /slate on at ${value}`);
      await api.commands.get("slate").handler("off", commandCtx);
    }
    assert.deepEqual(registrations.map((tool) => tool.name), ["thread", "threads", "episode", "slate_change"]);
    assert.deepEqual(f.warnings, Array(3).fill("Slate orchestrator mode OFF — full toolset restored."));
  } finally { await api.emit("session_shutdown", {}, ctx); }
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
  assert.deepEqual(metrics(withoutHome), { portable: 2711, paths: 4, lines: 33 });
  assert.deepEqual(metrics(homeEnabled), { portable: 12691, paths: 5, lines: 77 });

  const published = readFileSync(new URL("../docs/context-budget.md", import.meta.url), "utf8");
  const long = "b".repeat(64);
  const cases = [
    { names: ["a"], portable: 12820 },
    { names: [long], portable: 12883 },
    { names: [long, "a", "z_2"], portable: 12891 },
  ];
  for (const { names, portable } of cases) {
    f.put(f.project, { workerMcp: Object.fromEntries(names.map((name) => [name, ["PRIVATE_TOOL_PATTERN*"]])) });
    const actual = await render(true);
    assert.equal(actual, trusted + "\n15. Model Context Protocol (MCP) servers provide external tools. Use mcpServers to request only the servers the action needs: " + names.join(", ") + ".");
    assert.deepEqual(metrics(actual), { portable, paths: 5, lines: 78 });
    assert.equal(await render(false), homeEnabled, "untrusted project takes no effect");
  }
  assert.ok(published.includes("With one requestable server, the trusted shipped-default doctrine uses 12,820\nportable characters for a one-character name and 12,883 for a 64-character name."));
  assert.ok(published.includes("Both cases use 78 lines and five paths. Each further name adds its length plus\ntwo separator characters."));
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
