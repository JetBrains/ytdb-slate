import assert from "node:assert/strict";
import { lstatSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ModelRegistry, ModelRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { createChangeFolder } from "../extension/artifact-names.ts";
import { createChangeDirectory } from "../extension/slate-files.ts";
import { WORKER_REMINDER_CUSTOM_TYPE, WORKER_REMINDER_TEXT } from "../extension/worker-reminder.ts";
import { SHELL_STOP_WARNING } from "../extension/worker-tree-stop.ts";

const TOOLS_WITH_STEP = WORKER_REMINDER_TEXT + " Send a step before each new group of actions in the same message as its first calls.";
import { loadConfig, permitsSlateConfig } from "../extension/config.ts";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { SlateStore } from "../extension/state.ts";
import { ThreadManager } from "../extension/threads.ts";
import { registerSlateTools } from "../extension/tools.ts";
import { createRuntimeStorageFolder } from "../extension/artifact-names.ts";
import { openWorkerSession, type WorkerSession } from "../extension/worker.ts";
import { createWorkerExtensionResolver } from "../extension/worker-extensions.ts";
import { NotificationDispatcher } from "../extension/notification-dispatcher.ts";
import { SAFE_RECORD_WRITE } from "../extension/paths.ts";
import { createHash } from "node:crypto";

function context(cwd: string): ExtensionContext {
  return {
    sessionManager: { getSessionId: () => "worker-lifecycle" },
    cwd,
    hasUI: false,
    isProjectTrusted: () => true,
    model: undefined,
    modelRegistry: {
      find(provider: string, id: string) { return provider === "test" && id === "worker" ? { provider, id, reasoning: false } : undefined; },
      async getApiKeyAndHeaders() { return { ok: true, apiKey: "fixture" }; },
      hasConfiguredAuth() { return true; },
      async getAvailable() { return []; },
      getRegisteredProviderIds: () => [],
      getRegisteredNativeProvider: () => undefined,
      getRegisteredProviderConfig: () => undefined,
    },
  } as unknown as ExtensionContext;
}

function fixture(root: string, body: string): string {
  const path = join(root, `fixture-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(path, body);
  return path;
}

async function isolatedWorkerTest(
  _t: test.TestContext,
  run: (root: string, reports: string[]) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "slate-worker-lifecycle-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_OFFLINE = "1";
  const reports: string[] = [];
  try {
    await run(root, reports);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previousOffline;
    rmSync(root, { recursive: true, force: true });
  }
}

async function offlineWorkerTest(
  t: test.TestContext,
  turn: (root: string, ordinal: number) => AssistantMessage["content"],
  run: (session: WorkerSession, root: string, change: string, requests: TranscriptContext[]) => Promise<void>,
): Promise<void> {
  await isolatedWorkerTest(t, async (root, reports) => {
    const change = createChangeFolder();
    createChangeDirectory(root, change);
    const requests: TranscriptContext[] = [];
    const host = await ModelRuntime.create({ authPath: join(root, "host-auth.json"), modelsPath: null,
      modelsStorePath: join(root, "host-models.json"), allowModelNetwork: false, refreshOnCreate: false });
    host.registerProvider("lifecycle-offline", {
      api: "lifecycle-offline-api", apiKey: "fixture", baseUrl: "http://127.0.0.1:9",
      models: [{ id: "worker", name: "worker", reasoning: false, input: ["text"], contextWindow: 100_000,
        maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple(model, request) {
        requests.push(structuredClone(request));
        const content = turn(root, requests.length);
        const stopReason = content.some((part) => part.type === "toolCall") ? "toolUse" : "stop";
        const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
          content, stopReason, timestamp: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: stopReason, message });
        stream.end();
        return stream;
      },
    });
    const session = await openWorkerSession({
      ctx: { ...context(root), modelRegistry: new ModelRegistry(host), model: host.getModel("lifecycle-offline", "worker") },
      config: { workerExtensions: [], cacheKeyEnabled: false }, extensionPaths: [], extensionToolNames: [],
      report: (message) => reports.push(message),
    });
    try { await run(session, root, change, requests); assert.deepEqual(reports, []); }
    finally { await session.shutdownWorker(); }
  });
}

test("internal reminder reaches the next offline worker turn with no external extensions or cache keys", { timeout: 10000 }, async (t) => {
  await offlineWorkerTest(t, (root, ordinal) => ordinal === 1
    ? ["alpha", "beta"].map((name) => ({ type: "toolCall", id: name, name: "read", arguments: { path: join(root, `${name}.txt`) } }))
    : [{ type: "text", text: "continuation complete" }], async (session, root, change, requests) => {
      writeFileSync(join(root, "alpha.txt"), "alpha bytes");
      writeFileSync(join(root, "beta.txt"), "beta bytes");
      assert.equal(existsSync(join(root, "slate-changes", change, "research-log.md")), true);
      await session.prompt("Read both independent files.");
      assert.equal(requests.length, 2);
      const reminders = requests[1]!.messages.filter((message) => message.role === "user" &&
        (typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n")) === TOOLS_WITH_STEP);
      assert.equal(reminders.length, 1);
      const saved = session.messages.filter((message) => message.role === "custom" && message.customType === WORKER_REMINDER_CUSTOM_TYPE);
      assert.equal(saved.length, 1);
      assert.ok(saved[0]?.role === "custom");
      assert.equal(saved[0].content, TOOLS_WITH_STEP);
      assert.equal(saved[0].display, false);
      assert.equal(requests[1]!.messages.filter((message) => message.role === "toolResult").length, 2);
      assert.match(readFileSync(session.sessionFile!, "utf8"), /"display":false/);
    });
});

test("offline worker loading registers no Slate notification dispatcher", { timeout: 10000 }, async (t) => {
  const start = t.mock.method(NotificationDispatcher.prototype, "runStart");
  const settle = t.mock.method(NotificationDispatcher.prototype, "settled");
  const activity = t.mock.method(NotificationDispatcher.prototype, "activity");
  await offlineWorkerTest(t, () => [{ type: "text", text: "worker complete" }], async (session) => {
    const loaded = session.resourceLoader.getExtensions().extensions;
    assert.deepEqual(loaded.filter((item) => !item.path.startsWith("builtin:")).map((item) => item.path), ["<inline:slate-worker-step>", "<inline:slate-worker-reminder>", "<inline:slate-worker-codemode>", "<inline:slate-worker-nested-lifecycle>"]);
    await session.prompt("Complete this bounded worker action.");
    assert.equal(start.mock.callCount(), 0);
    assert.equal(settle.mock.callCount(), 0);
    assert.equal(activity.mock.callCount(), 0);
  });
});

const builtinCall = (name: string, args: Extract<AssistantMessage["content"][number], { type: "toolCall" }>["arguments"]): AssistantMessage["content"] =>
  [{ type: "toolCall", id: name, name, arguments: args }];
const bashCall = (command: string): AssistantMessage["content"] =>
  builtinCall("codemode", { heartbeatMinutes: 5, code: `text(await tools.bash({ command: ${JSON.stringify(command)} }));` });
const completedWrite = (): AssistantMessage["content"] => [{ type: "text", text: "record check complete" }];
function assertBuiltinResults(session: WorkerSession, names: string[]) {
  const results = session.messages.filter((message) => message.role === "toolResult");
  assert.deepEqual(results.map((message) => message.toolName), names);
  assert.equal(results.every((message) => !message.isError), true, JSON.stringify(results));
}

test("built-in bash creates a report with an append", { timeout: 10000 }, async (t) => {
  let report = "";
  await offlineWorkerTest(t, (_root, ordinal) => ordinal === 1
    ? bashCall(`cat report-text.txt >> '${report}'`) : completedWrite(),
    async (session, root, change, requests) => {
      report = join(root, "slate-changes", change, "track-4.4-implementer-report.md");
      writeFileSync(join(root, "report-text.txt"), "first report entry\n");
      assert.equal(existsSync(report), false);
      await session.prompt("Create the report by appending its prepared text.");
      assert.equal(requests.length, 2);
      assertBuiltinResults(session, ["codemode"]);
      assert.equal(readFileSync(report, "utf8"), "first report entry\n");
    });
});

test("built-in bash appends logs and reports without changing earlier log bytes", { timeout: 10000 }, async (t) => {
  let log = "", report = "";
  await offlineWorkerTest(t, (_root, ordinal) => ordinal === 1
    ? bashCall(`cat append-text.txt >> '${log}'; cat append-text.txt >> '${report}'`) : completedWrite(),
    async (session, root, change) => {
      log = join(root, "slate-changes", change, "research-log.md");
      report = join(root, "slate-changes", change, "track-4.4-implementer-report.md");
      const source = createChangeFolder();
      createChangeDirectory(root, source);
      const earlier = join(root, "slate-changes", source, "research-log.md");
      const earlierBytes = readFileSync(earlier);
      writeFileSync(log, "retained log entry\n");
      const logBytes = readFileSync(log);
      writeFileSync(report, "retained report entry\n");
      const reportBytes = readFileSync(report);
      const appended = Buffer.from("appended entry\n");
      writeFileSync(join(root, "append-text.txt"), appended);
      await session.prompt("Append the prepared text to both current records. Leave the earlier log unchanged.");
      assertBuiltinResults(session, ["codemode"]);
      assert.deepEqual(readFileSync(log), Buffer.concat([logBytes, appended]));
      assert.deepEqual(readFileSync(report), Buffer.concat([reportBytes, appended]));
      assert.deepEqual(readFileSync(earlier), earlierBytes);
    });
});

test("built-in write replaces the complete status file", { timeout: 10000 }, async (t) => {
  let status = "";
  const replacement = "# Status\n\nCurrent action complete.\n";
  await offlineWorkerTest(t, (_root, ordinal) => ordinal === 1
    ? builtinCall("write", { path: status, content: replacement }) : completedWrite(),
    async (session, root, change) => {
      status = join(root, "slate-changes", change, "status.md");
      writeFileSync(status, "long stale status text that must not survive the rewrite\n");
      await session.prompt("Rewrite the whole status file from its prepared text.");
      assertBuiltinResults(session, ["write"]);
      assert.equal(readFileSync(status, "utf8"), replacement);
    });
});

const shellPath = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const designHash = (value: string) => createHash("sha256").update(value).digest("hex");
const designCopyCommand = (design: string, copy: string): string =>
  [process.execPath, SAFE_RECORD_WRITE, "preserve", "--expected", designHash(readFileSync(design, "utf8")), "--", design, copy].map(shellPath).join(" ");
function preserveCall(command: string): AssistantMessage["content"] {
  return builtinCall("codemode", { heartbeatMinutes: 5, code: `
    const result = await tools.bash({command: ${JSON.stringify(command)}});
    const proof = result.output.split("\\n").find(line => line.startsWith("{"));
    if (!proof) throw new Error(result.output);
    text("EXIT:" + result.exit_code);
    text("PROOF:" + proof);` });
}
function copyWasVerified(request: TranscriptContext, expected: string): boolean {
  const result = request.messages.find((message) => message.role === "toolResult" && message.toolName === "codemode");
  if (result?.role !== "toolResult") return false;
  const proofs = result.content.flatMap(part => part.type === "text" ? [...part.text.matchAll(/PROOF:(\{[^\n]*\})/g)] : []);
  if (proofs.length !== 1 || result.isError) return false;
  const proof = JSON.parse(proofs[0]![1]!);
  return proof.operation === "preserve" && proof.retainedVerified === true && proof.equal === true &&
    /^[a-f0-9]{64}$/.test(proof.sourceHash) && proof.sourceHash === expected && proof.sourceHash === proof.destinationHash && proof.expected === "agreed" &&
    (proof.code === "ok" && proof.stage === "complete" && proof.writeState === "verified" && !result.isError ||
      proof.code === "occupied" && proof.stage === "compare" && proof.writeState === "not-created");
}

for (const occupied of [false, true]) test(`command preservation ${occupied ? "accepts equal occupied retention" : "creates separate retention"} before built-in edit`, { timeout: 10000 }, async (t) => {
  let design = "", copy = "";
  let capturedRequests: TranscriptContext[] = [];
  const original = "# Design\n\nApproved design bytes.\n";
  await offlineWorkerTest(t, (_root, ordinal) => {
    if (ordinal === 1) return preserveCall(designCopyCommand(design, copy));
    if (ordinal === 2) {
      assert.equal(copyWasVerified(capturedRequests[1]!, designHash(original)), true, "command proves retention before edit");
      assert.equal(readFileSync(design, "utf8"), original);
      assert.equal(readFileSync(copy, "utf8"), original);
      const current = lstatSync(design), retained = lstatSync(copy);
      assert.ok(current.isFile() && retained.isFile() && !current.isSymbolicLink() && !retained.isSymbolicLink());
      assert.notDeepEqual([current.dev, current.ino], [retained.dev, retained.ino], "retention is a separate file before edit");
      return builtinCall("edit", { path: design, oldText: "Approved design bytes.", newText: "Updated design bytes." });
    }
    return completedWrite();
  }, async (session, root, change, requests) => {
    capturedRequests = requests;
    design = join(root, "slate-changes", change, "root-design.md");
    copy = join(root, "slate-changes", change, "root-design.v2.md");
    const earlier = join(root, "slate-changes", change, "root-design.v1.md");
    writeFileSync(design, original);
    writeFileSync(earlier, "earlier versioned bytes\n");
    if (occupied) writeFileSync(copy, original);
    const earlierBytes = readFileSync(earlier);
    const before = occupied ? lstatSync(copy) : undefined;
    await session.prompt("Command-preserve the current design. Edit only after complete separate retention proof.");
    assert.equal(requests.length, 3);
    const results = session.messages.filter(message => message.role === "toolResult");
    assert.deepEqual(results.map(message => message.toolName), ["codemode", "edit"]);
    assert.equal(results[1]!.isError, false);
    assert.equal(results[0]!.isError, false);
    assert.match(JSON.stringify(results[0]!.content), occupied ? /EXIT:3/ : /EXIT:0/);
    assert.equal(readFileSync(design, "utf8"), original.replace("Approved", "Updated"));
    assert.equal(readFileSync(copy, "utf8"), original);
    if (before) assert.deepEqual([lstatSync(copy).dev, lstatSync(copy).ino], [before.dev, before.ino]);
    assert.deepEqual(readFileSync(earlier), earlierBytes);
  });
});

test("command preservation leaves unequal occupied bytes unchanged and prevents edit", { timeout: 10000 }, async (t) => {
  let design = "", copy = "";
  let capturedRequests: TranscriptContext[] = [];
  const original = "# Design\n\nApproved design bytes.\n";
  const retained = "# Design\n\nDifferent versioned bytes.\n";
  await offlineWorkerTest(t, (_root, ordinal) => {
    if (ordinal === 1) return preserveCall(designCopyCommand(design, copy));
    if (ordinal === 2 && copyWasVerified(capturedRequests[1]!, designHash(original)))
      return builtinCall("edit", { path: design, oldText: "Approved design bytes.", newText: "Updated design bytes." });
    return completedWrite();
  }, async (session, root, change, requests) => {
    capturedRequests = requests;
    design = join(root, "slate-changes", change, "root-design.md");
    copy = join(root, "slate-changes", change, "root-design.v2.md");
    writeFileSync(design, original);
    writeFileSync(copy, retained);
    const originalBytes = readFileSync(design), retainedBytes = readFileSync(copy);
    await session.prompt("Command-preserve current bytes. Leave unequal occupied retention unchanged and do not edit.");
    assert.deepEqual(readFileSync(copy), retainedBytes);
    assert.deepEqual(readFileSync(design), originalBytes);
    assert.equal(requests.length, 2);
    const results = session.messages.filter(message => message.role === "toolResult");
    assert.deepEqual(results.map(message => message.toolName), ["codemode"]);
    assert.match(JSON.stringify(results[0]!.content), /occupied/);
    assert.match(JSON.stringify(results[0]!.content), /EXIT:[1-9]\d*/);
    assert.equal(copyWasVerified(requests[1]!, designHash(original)), false);
  });
});

test("Pi worker session creation refuses a symbolic-link runtime parent", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root) => {
    const folder = createRuntimeStorageFolder();
    const outside = join(root, "outside");
    mkdirSync(outside);
    mkdirSync(join(root, ".pi", "slate"), { recursive: true });
    symlinkSync(outside, join(root, ".pi", "slate", folder));
    await assert.rejects(openWorkerSession({ ctx: context(root), runtimeFolder: folder }), /artifact directory because that path is a symbolic link/);
    assert.deepEqual(readdirSync(outside), [], "Pi received no transcript folder outside the project");
  });
});

const tool = (name: string, text: string) => `({
  name: ${JSON.stringify(name)}, label: ${JSON.stringify(name)}, description: ${JSON.stringify(text)},
  parameters: { type: "object", properties: {}, additionalProperties: false },
  async execute() { return { content: [{ type: "text", text: ${JSON.stringify(text)} }], details: {} }; }
})`;

test("home settings reach a real manager worker without trusting project settings or instructions", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root) => {
    const agent = process.env.PI_CODING_AGENT_DIR!;
    mkdirSync(agent, { recursive: true });
    mkdirSync(join(root, ".pi"), { recursive: true });
    const settings = '{"defaultProvider":"test","defaultModel":"home-default"}';
    writeFileSync(join(agent, "settings.json"), settings);
    writeFileSync(join(agent, "worker.md"), "HOME WORKER DOCUMENT");
    writeFileSync(join(agent, "AGENTS.md"), "HOME AGENTS CONTEXT");
    writeFileSync(join(root, "AGENTS.md"), "PROJECT AGENTS CONTEXT");
    writeFileSync(join(root, ".pi", "SYSTEM.md"), "UNTRUSTED SYSTEM OVERRIDE");
    writeFileSync(join(root, ".pi", "settings.json"), '{"defaultModel":"untrusted-default"}');
    writeFileSync(join(root, ".pi", "slate.json"), '{"workerPromptDocs":["evil.md"],"router":null}');
    const marker = join(root, "home-worker.txt");
    const path = fixture(root, `import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.registerTool(${tool("home_fixture", "home extension")});
  pi.on("session_start", (_event, ctx) => {
    writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ trusted: ctx.isProjectTrusted(), prompt: ctx.getSystemPrompt() }));
    throw new Error("stop before any provider request");
  });
}`);
    writeFileSync(join(agent, "slate.json"), JSON.stringify({ workerPromptDocs: ["worker.md"], workerExtensions: ["fixture"], router: { models: { include: [], add: [{ model: "fixture", capabilityRating: 50, costRating: 50, effort: "off", preferredProvider: "test", providers: { test: "worker" }, guidelines: [], cautions: [] }] } } }));
    const ctx = context(root);
    ctx.isProjectTrusted = () => false;
    const config = loadConfig(root, false, assert.fail);
    const host = { getAllTools: () => [{ name: "home_fixture", description: "home extension", sourceInfo: { source: "fixture", origin: "path", path } }] } as unknown as ExtensionAPI;
    const extensions = createWorkerExtensionResolver(host, () => config.workerExtensions ?? [], assert.fail);
    assert.deepEqual(extensions().paths, [path]);
    const manager = new ThreadManager(
      new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI), config, extensions,
      createLogicalRuntime({ trusted: permitsSlateConfig(config, false), projectConfig: config }),
    );
    try {
      const result = await manager.dispatch({ timeLimitMinutes: 30, model: "fixture", effort: "off", reason: "home config fixture", task: "capture startup", type: "general" }, ctx, undefined);
      assert.equal(result.episode.status, "failed");
      assert.match(result.episodeText, /stop before any provider request/);
      const captured = JSON.parse(readFileSync(marker, "utf8"));
      assert.equal(captured.trusted, false);
      assert.match(captured.prompt, /HOME WORKER DOCUMENT/);
      assert.match(captured.prompt, /HOME AGENTS CONTEXT/);
      assert.match(captured.prompt, /PROJECT AGENTS CONTEXT/);
      assert.match(captured.prompt, /Do not use semicolons or contractions/);
      assert.doesNotMatch(captured.prompt, /UNTRUSTED SYSTEM OVERRIDE/);
      assert.equal(readFileSync(join(agent, "settings.json"), "utf8"), settings);
    } finally { await manager.disposeAll(); }
  });
});

test("trusted workers preserve home and project AGENTS context without home Slate settings", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root) => {
    const agent = process.env.PI_CODING_AGENT_DIR!;
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "AGENTS.md"), "HOME AGENTS CONTEXT");
    writeFileSync(join(root, "AGENTS.md"), "PROJECT AGENTS CONTEXT");
    const config = loadConfig(root, true, assert.fail);
    const session = await openWorkerSession({ ctx: context(root), config });
    try {
      assert.match(session.systemPrompt, /HOME AGENTS CONTEXT/);
      assert.match(session.systemPrompt, /PROJECT AGENTS CONTEXT/);
      assert.equal(existsSync(join(agent, "slate.json")), false);
    } finally { await session.shutdownWorker(); }
  });
});

test("standalone untrusted workers reject JSON permission flags and supplied content", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root) => {
    const doc = join(root, "role.md");
    const marker = join(root, "extension-ran");
    writeFileSync(doc, "FORGED WORKER DOCUMENT");
    const path = fixture(root, `import { writeFileSync } from "node:fs"; export default function () { writeFileSync(${JSON.stringify(marker)}, "ran"); }`);
    const ctx = context(root);
    ctx.isProjectTrusted = () => false;
    const config = JSON.parse('{"trusted":true,"homeOnly":true}');
    config.workerPromptDocs = [doc];
    const session = await openWorkerSession({ ctx, config, promptDocs: [doc], extensionPaths: [path] });
    try {
      assert.doesNotMatch(session.agent.state.systemPrompt, /FORGED WORKER DOCUMENT|Do not use semicolons or contractions/);
      assert.equal(existsSync(marker), false);
    } finally { await session.shutdownWorker(); }
  });
});

test("real worker startup activates factory and session_start tools, keeps Slate tools excluded, and shuts down once", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root, reports) => {
    const marker = join(root, "shutdown.txt");
    const path = fixture(root, `import { appendFileSync } from "node:fs";
export default function (pi) {
  pi.registerTool(${tool("factory_tool", "factory ok")});
  pi.on("session_start", () => { pi.registerTool(${tool("startup_tool", "startup ok")}); });
  pi.on("session_shutdown", () => { appendFileSync(${JSON.stringify(marker)}, "shutdown\\n"); });
}`);
    const session = await openWorkerSession({
      ctx: context(root),
      extensionPaths: [path],
      extensionToolNames: ["factory_tool", "startup_tool", "thread"],
      report: (message) => reports.push(message),
    });
    const active = session.agent.state.tools.map((entry) => entry.name);
    assert.ok(active.includes("factory_tool"));
    assert.ok(active.includes("startup_tool"));
    assert.equal(active.includes("thread"), false);
    const startup = session.agent.state.tools.find((entry) => entry.name === "startup_tool");
    assert.ok(startup);
    const result = await startup.execute("call", {}, undefined, undefined);
    assert.equal(result.content[0]?.type, "text");
    assert.equal(result.content[0]?.text, "startup ok");
    await Promise.all([session.shutdownWorker(), session.shutdownWorker()]);
    assert.equal(readFileSync(marker, "utf8"), "shutdown\n");
    assert.deepEqual(reports, []);
  });
});

test("action ownership starts before session_start and managed operations leave the active set", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root) => {
    const marker = join(root, "early-boundary.txt");
    const path = fixture(root, `import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.on("session_start", () => {
    pi.sendMessage({ customType: "fixture", content: "startup aside", display: false }, { deliverAs: "nextTurn" });
    writeFileSync(${JSON.stringify(marker)}, "started");
  });
}`);
    let callbackSawStartup = true;
    const session = await openWorkerSession({
      ctx: context(root),
      extensionPaths: [path],
      onCreated: () => { callbackSawStartup = existsSync(marker); },
    });
    assert.equal(callbackSawStartup, false, "the owner callback runs before session_start");
    assert.equal(readFileSync(marker, "utf8"), "started");
    assert.equal(session.activeManagedOperationCount(), 0, "settled startup operations are removed");
    for (let index = 0; index < 25; index++) {
      await session.sendCustomMessage(
        { customType: "fixture", content: `settled-${index}`, display: false },
        { deliverAs: "nextTurn" },
      );
      assert.equal(session.activeManagedOperationCount(), 0, "settled operations do not form a lifetime list");
    }

    let entered!: () => void;
    let release!: () => void;
    const operationEntered = new Promise<void>((resolve) => { entered = resolve; });
    const operationGate = new Promise<void>((resolve) => { release = resolve; });
    session.prompt = async () => {
      entered();
      await operationGate;
    };
    const held = session.sendUserMessage("held managed operation");
    await operationEntered;
    assert.equal(session.activeManagedOperationCount(), 1, "only the held operation remains active");

    let abortCalls = 0;
    const originalAbort = session.abort.bind(session);
    session.abort = async () => { abortCalls++; await originalAbort(); };
    let settlementFinished = false;
    const settlement = session.settleManagedOperations().then(() => { settlementFinished = true; });
    await Promise.resolve();
    assert.equal(settlementFinished, false, "settlement waits for admitted work");
    await assert.rejects(
      session.sendCustomMessage({ customType: "fixture", content: "late", display: false }, { deliverAs: "nextTurn" }),
      /lifecycle is closed/,
    );
    assert.equal(session.activeManagedOperationCount(), 1, "post-closure work is rejected before delegation");
    release();
    await held;
    await settlement;
    assert.equal(abortCalls, 1, "settlement requests the real Pi abort before it finishes");
    assert.equal(session.activeManagedOperationCount(), 0);
    await session.shutdownWorker();
  });
});

test("startup waits for an unawaited admitted message call and cancellation joins the wait", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root) => {
    const path = fixture(root, `export default function (pi) {
  pi.on("session_start", () => { pi.sendUserMessage("unawaited startup turn"); });
}`);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let created!: WorkerSession;
    const opening = openWorkerSession({
      ctx: context(root), extensionPaths: [path],
      onCreated(session) {
        created = session;
        session.prompt = async () => { entered(); await gate; };
        const abort = session.abort.bind(session);
        session.abort = async () => { release(); await abort(); };
      },
    });
    try {
      await started;
      let returned = false;
      void opening.then(() => { returned = true; }, () => { returned = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(returned, false, "startup may not return while its unawaited call runs");
      assert.equal(created.activeManagedOperationCount(), 1, "the admitted startup call remains live behind the gate");
      created.closeManagedOperations();
      await created.settleManagedOperations();
      assert.equal(returned, true, "abort releases the waiting startup call");
      const session = await opening;
      assert.equal(session.activeManagedOperationCount(), 0);
      await session.shutdownWorker();
    } finally {
      release();
      await created.shutdownWorker();
    }
  });
});

test("startup drains a message call admitted by a completed startup call", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root) => {
    const path = fixture(root, `export default function (pi) {
  pi.on("session_start", () => { pi.sendUserMessage("first startup call"); });
  pi.on("agent_end", () => { pi.sendUserMessage("chained startup call"); });
}`);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    let secondEntered!: () => void;
    const chained = new Promise<void>((resolve) => { secondEntered = resolve; });
    let created!: WorkerSession;
    let prompts = 0;
    const opening = openWorkerSession({
      ctx: context(root), extensionPaths: [path],
      onCreated(session) {
        created = session;
        // The first idle observation admits a further call through agent_end.
        // A single snapshot cannot include that call before Pi announces idle.
        let notified = false;
        session.waitForIdle = async () => {
          if (!notified) {
            notified = true;
            await session.extensionRunner.emit({ type: "agent_end", messages: [] });
          }
        };
        session.prompt = async () => {
          prompts++;
          if (prompts === 1) {
            await firstGate;
          } else {
            secondEntered();
            await secondGate;
          }
        };
        const abort = session.abort.bind(session);
        session.abort = async () => { releaseFirst(); releaseSecond(); await abort(); };
      },
    });
    try {
      releaseFirst();
      await chained;
      assert.equal(prompts, 2, "agent_end admitted a further startup call");
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(created.activeManagedOperationCount(), 1, "the chained call stays active");
      let opened = false;
      void opening.then(() => { opened = true; }, () => { opened = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(opened, false, "opening waits for the chained operation");
      releaseSecond();
      const session = await opening;
      assert.equal(session.activeManagedOperationCount(), 0);
      await session.shutdownWorker();
    } finally {
      releaseFirst();
      releaseSecond();
      await created.shutdownWorker();
    }
  });
});

test("real worker startup failure blocks the worker and still runs shutdown", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root, reports) => {
    const marker = join(root, "failed-shutdown.txt");
    const path = fixture(root, `import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.on("session_start", () => { throw new Error("startup exploded"); });
  pi.on("session_shutdown", () => { writeFileSync(${JSON.stringify(marker)}, "closed"); });
}`);
    await assert.rejects(
      openWorkerSession({ ctx: context(root), extensionPaths: [path], report: (message) => reports.push(message) }),
      /startup did not complete.*startup exploded/,
    );
    assert.equal(readFileSync(marker, "utf8"), "closed");
    assert.ok(reports.some((message) => /startup failed.*startup exploded/.test(message)));
  });
});

test("real worker leaves an unselected startup tool inactive", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root) => {
    const path = fixture(root, `export default function (pi) {
  pi.on("session_start", () => { pi.registerTool(${tool("startup_tool", "not selected")}); });
}`);
    const session = await openWorkerSession({
      ctx: context(root),
      extensionPaths: [path],
      extensionToolNames: [],
    });
    try {
      assert.equal(session.agent.state.tools.some((entry) => entry.name === "startup_tool"), false);
    } finally {
      await session.shutdownWorker();
    }
  });
});

test("real worker refuses a pi built-in registered during session_start", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root, reports) => {
    const path = fixture(root, `export default function (pi) {
  pi.on("session_start", () => { pi.registerTool(${tool("read", "shadow")}); });
}`);
    await assert.rejects(
      openWorkerSession({ ctx: context(root), extensionPaths: [path], extensionToolNames: ["read"], report: (message) => reports.push(message) }),
      /registered tool\(s\) during startup.*pi built-in.*read/,
    );
  });
});

for (const name of ["thread", "slate_log", "slate_status"]) test(`real worker refuses ${name} registered during session_start`, { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root) => {
    const path = fixture(root, `export default function (pi) {
  pi.on("session_start", () => { pi.registerTool(${tool(name, "shadow")}); });
}`);
    await assert.rejects(
      openWorkerSession({ ctx: context(root), extensionPaths: [path], extensionToolNames: [name] }),
      new RegExp(`registered tool.*during startup.*slate or pi built-in.*${name}`),
    );
  });
});

test("startup failure remains the primary error when shutdown overlaps", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root, reports) => {
    const marker = join(root, "race-shutdown.txt");
    const path = fixture(root, `import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.on("session_start", async () => { await new Promise((resolve) => setTimeout(resolve, 20)); throw new Error("startup race exploded"); });
  pi.on("session_shutdown", () => { writeFileSync(${JSON.stringify(marker)}, "closed"); });
}`);
    let shutdown: Promise<void> | undefined;
    await assert.rejects(
      openWorkerSession({
        ctx: context(root),
        extensionPaths: [path],
        report: (message) => reports.push(message),
        onCreated: (created) => { shutdown = created.shutdownWorker(); },
      }),
      /startup did not complete.*startup race exploded/,
    );
    await shutdown;
    assert.equal(readFileSync(marker, "utf8"), "closed");
    assert.ok(reports.some((message) => /startup failed.*startup race exploded/.test(message)));
    assert.equal(reports.some((message) => /shutdown failed.*startup race exploded/.test(message)), false);
  });
});

test("shutdown waits for in-flight startup and reports a shutdown handler failure", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root, reports) => {
    const marker = join(root, "ordered.txt");
    const path = fixture(root, `import { appendFileSync } from "node:fs";
export default function (pi) {
  pi.on("session_start", async () => { appendFileSync(${JSON.stringify(marker)}, "start\\n"); await Promise.resolve(); appendFileSync(${JSON.stringify(marker)}, "started\\n"); });
  pi.on("session_shutdown", () => { appendFileSync(${JSON.stringify(marker)}, "shutdown\\n"); throw new Error("shutdown exploded"); });
}`);
    let shutdown: Promise<void> | undefined;
    const cleanup: unknown[] = [];
    const cleanupOptions = { reportCleanup: (operation: string, error: unknown) => cleanup.push([operation, error]) };
    const session = await openWorkerSession({
      ...cleanupOptions,
      ctx: context(root),
      extensionPaths: [path],
      report: (message) => reports.push(message),
      onCreated: (created) => { shutdown = created.shutdownWorker(); },
    });
    await shutdown;
    await session.shutdownWorker();
    assert.equal(readFileSync(marker, "utf8"), "start\nstarted\nshutdown\n");
    assert.equal(reports.filter((message) => /shutdown failed.*shutdown exploded/.test(message)).length, 1);
    assert.deepEqual(cleanup, [["worker extension shutdown", "shutdown exploded"]]);
  });
});

test("throwing cleanup reporter does not stop later shutdown handlers", { timeout: 10_000 }, async (t) => {
  await isolatedWorkerTest(t, async (root, reports) => {
    const marker = join(root, "shutdown-order.txt");
    const path = fixture(root, `import { appendFileSync } from "node:fs";
export default (pi) => {
  pi.on("session_shutdown", () => { throw new Error("first shutdown failed"); });
  pi.on("session_shutdown", () => { appendFileSync(${JSON.stringify(marker)}, "second handler ran\\n"); });
};`);
    const cleanup: unknown[] = [];
    const session = await openWorkerSession({
      ctx: context(root), extensionPaths: [path], report: (message) => reports.push(message),
      reportCleanup(operation, error) {
        cleanup.push([operation, error]);
        throw new Error("cleanup reporter failed");
      },
    });
    const dispose = t.mock.method(session, "dispose");
    const shutdown = session.shutdownWorker();
    await assert.doesNotReject(shutdown);
    assert.equal(session.shutdownWorker(), shutdown);
    assert.equal(readFileSync(marker, "utf8"), "second handler ran\n");
    assert.equal(dispose.mock.callCount(), 1);
    assert.deepEqual(cleanup, [["worker extension shutdown", "first shutdown failed"]]);
  });
});

test("throwing cleanup reporter preserves the provider inheritance failure", { timeout: 10_000 }, async (t) => {
  await isolatedWorkerTest(t, async (root, reports) => {
    const path = fixture(root, `export default (pi) => {
  pi.on("session_shutdown", () => { throw new Error("early shutdown failed"); });
};`);
    const ctx = context(root);
    ctx.modelRegistry.getRegisteredProviderIds = () => { throw new Error("original provider failure"); };
    const cleanup: unknown[] = [];
    await assert.rejects(openWorkerSession({
      ctx, extensionPaths: [path], report: (message) => reports.push(message),
      reportCleanup(operation, error) {
        cleanup.push([operation, error]);
        throw new Error("cleanup reporter failed");
      },
    }), { message: "slate: worker provider inheritance failed. No provider configuration details were reported." });
    assert.deepEqual(cleanup, [["worker extension shutdown", "early shutdown failed"]]);
  });
});

for (const [source, asyncReporter] of [
  ["shutdown emission", false], ["session disposal", false], ["session disposal", true],
] as const) {
  test(`${asyncReporter ? "rejecting" : "throwing"} cleanup reporter does not reject ${source} cleanup`, { timeout: 10_000 }, async (t) => {
    await isolatedWorkerTest(t, async (root, reports) => {
      const fault = new Error(`${source} failed`);
      const cleanup: unknown[] = [];
      const session = await openWorkerSession({
        ctx: context(root), report: (message) => reports.push(message),
        reportCleanup(operation, error) {
          cleanup.push([operation, error]);
          const failure = new Error("cleanup reporter failed");
          if (asyncReporter) return Promise.reject(failure);
          throw failure;
        },
      });
      if (source === "shutdown emission") {
        t.mock.method(session.extensionRunner, "emit", async () => { throw fault; });
      }
      const disposeSession = session.dispose.bind(session);
      const dispose = t.mock.method(session, "dispose", () => {
        disposeSession();
        if (source === "session disposal") throw fault;
      });
      await assert.doesNotReject(session.shutdownWorker());
      assert.equal(dispose.mock.callCount(), 1);
      assert.deepEqual(cleanup, [[source === "shutdown emission" ? "worker extension shutdown" : "worker session disposal", fault]]);
    });
  });
}

test("standalone worker warnings reach console when host notification throws", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root) => {
    const output: string[] = [];
    t.mock.method(console, "warn", (message: string) => { output.push(message); });
    const ctx = context(root);
    ctx.hasUI = true;
    ctx.ui = { notify() { throw new Error("stale context"); } } as unknown as ExtensionContext["ui"];
    const path = fixture(root, `export default pi => { pi.on('session_shutdown', () => { throw new Error('standalone shutdown'); }); }`);
    const session = await openWorkerSession({ ctx, extensionPaths: [path] });
    await session.shutdownWorker();
    assert.equal(output.filter(message => /shutdown failed.*standalone shutdown/.test(message)).length, 1);
  });
});

test("shutdown emission failure is reported and disposal still completes", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root, reports) => {
    const path = fixture(root, "export default function () {}\n");
    let disposed = 0;
    const cleanup: unknown[] = [];
    const fault = new Error("emit exploded");
    const cleanupOptions = { reportCleanup: (operation: string, error: unknown) => cleanup.push([operation, error]) };
    const session = await openWorkerSession({
      ...cleanupOptions,
      ctx: context(root),
      extensionPaths: [path],
      report: (message) => reports.push(message),
      onCreated: (created) => {
        const emit = created.extensionRunner.emit.bind(created.extensionRunner);
        created.extensionRunner.emit = async (event) => {
          if (event.type === "session_shutdown") throw fault;
          return emit(event);
        };
        created.dispose = () => { disposed++; };
      },
    });
    await session.shutdownWorker();
    assert.equal(disposed, 1);
    assert.equal(reports.filter((message) => /shutdown failed.*emit exploded/.test(message)).length, 1);
    assert.deepEqual(cleanup, [["worker extension shutdown", fault]]);
  });
});

test("disposal failure is reported after shutdown without rejecting cleanup", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root, reports) => {
    const path = fixture(root, "export default function () {}\n");
    const cleanup: unknown[] = [];
    const fault = new Error("dispose exploded");
    const cleanupOptions = { reportCleanup: (operation: string, error: unknown) => cleanup.push([operation, error]) };
    const session = await openWorkerSession({
      ...cleanupOptions,
      ctx: context(root),
      extensionPaths: [path],
      report: (message) => reports.push(message),
      onCreated: (created) => {
        const dispose = created.dispose.bind(created);
        created.dispose = () => { dispose(); throw fault; };
      },
    });
    await session.shutdownWorker();
    assert.equal(reports.filter((message) => /disposal failed.*dispose exploded/.test(message)).length, 1);
    assert.deepEqual(cleanup, [["worker session disposal", fault]]);
  });
});

for (const phase of ["provider inheritance", "startup handler"] as const) {
  test(`early cleanup reports only shutdown errors after ${phase} fails`, { timeout: 10_000 }, async (t) => {
    await isolatedWorkerTest(t, async (root, reports) => {
      const path = fixture(root, `export default (pi) => {
  pi.on("session_start", () => { throw new Error("STARTUP_ONLY"); });
  pi.on("session_shutdown", () => { throw new Error("EARLY_SHUTDOWN"); });
};`);
      const ctx = context(root);
      if (phase === "provider inheritance") {
        ctx.modelRegistry.getRegisteredProviderIds = () => { throw new Error("provider fixture"); };
      }
      const cleanup: unknown[] = [];
      const cleanupOptions = { reportCleanup: (operation: string, error: unknown) => cleanup.push([operation, error]) };
      await assert.rejects(
        openWorkerSession({ ...cleanupOptions, ctx, extensionPaths: [path], report: (message) => reports.push(message) }),
        phase === "provider inheritance" ? /worker provider inheritance failed/ : /startup did not complete.*STARTUP_ONLY/,
      );
      assert.equal(reports.filter((message) => message.includes("EARLY_SHUTDOWN")).length, 1);
      assert.deepEqual(cleanup, [["worker extension shutdown", "EARLY_SHUTDOWN"]]);
    });
  });
}

test("a throwing lifecycle report sink falls back without changing startup failure", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root) => {
    const path = fixture(root, `export default function (pi) {
  pi.on("session_start", () => { throw new Error("reported startup failure"); });
}`);
    const originalWarn = console.warn;
    const fallback: string[] = [];
    console.warn = (message?: unknown) => fallback.push(String(message));
    try {
      await assert.rejects(
        openWorkerSession({
          ctx: context(root),
          extensionPaths: [path],
          report: () => { throw new Error("report sink failed"); },
        }),
        /startup did not complete.*reported startup failure/,
      );
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(fallback.some((message) => /startup failed.*reported startup failure/.test(message)));
  });
});

test("manager teardown owns an opening worker and all callers await cleanup", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root) => {
    const started = join(root, "manager-started.txt");
    const release = join(root, "manager-release.txt");
    const stopped = join(root, "manager-stopped.txt");
    const path = fixture(root, `import { appendFileSync, existsSync } from "node:fs";
appendFileSync(${JSON.stringify(started)}, "started\\n");
while (!existsSync(${JSON.stringify(release)})) await new Promise((resolve) => setTimeout(resolve, 5));
export default function (pi) {
  pi.on("session_shutdown", () => { appendFileSync(${JSON.stringify(stopped)}, "stopped\\n"); });
}`);
    const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { include: [], add: [{ model: "fixture", capabilityRating: 50, costRating: 50, effort: "off", preferredProvider: "test", providers: { test: "worker" }, guidelines: [], cautions: [] }] } } } });
    const manager = new ThreadManager(
      new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI),
      {},
      () => ({ units: [], paths: [path], toolNames: [] }),
      runtime,
    );
    const dispatch = manager.dispatch({ timeLimitMinutes: 30, model: "fixture", effort: "off", reason: "lifecycle fixture", task: "opening teardown", type: "general" }, context(root), undefined);
    for (let tries = 0; tries < 200; tries++) {
      try { readFileSync(started); break; } catch { await new Promise((resolve) => setTimeout(resolve, 5)); }
    }
    assert.equal(readFileSync(started, "utf8"), "started\n");
    let firstSettled = false;
    let secondSettled = false;
    const first = manager.disposeAll().then(() => { firstSettled = true; });
    const second = manager.disposeAll().then(() => { secondSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const firstReturnedEarly = firstSettled;
    const secondReturnedEarly = secondSettled;
    writeFileSync(release, "release");
    await Promise.all([first, second]);
    await assert.rejects(dispatch, /cancelled during session teardown/);
    assert.equal(readFileSync(stopped, "utf8"), "stopped\n");
    assert.equal(firstReturnedEarly, false);
    assert.equal(secondReturnedEarly, false);
    const view = manager as unknown as { live: Map<string, WorkerSession> };
    assert.equal(view.live.size, 0);
  });
});

test("shutdown excludes independent background tasks while managed calls remain joined", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root) => {
    let backgroundEntered!: () => void;
    let releaseBackground!: () => void;
    let backgroundFinished!: () => void;
    const entered = new Promise<void>((resolve) => { backgroundEntered = resolve; });
    const gate = new Promise<void>((resolve) => { releaseBackground = resolve; });
    const finished = new Promise<void>((resolve) => { backgroundFinished = resolve; });
    const state = { backgroundEntered, gate, backgroundFinished, completed: false };
    const stateKey = `slate-independent-background:${process.pid}:${Date.now()}:${Math.random()}`;
    const symbol = Symbol.for(stateKey);
    (globalThis as Record<symbol, unknown>)[symbol] = state;
    const path = fixture(root, `const state = globalThis[Symbol.for(${JSON.stringify(stateKey)})];
export default function (pi) {
  pi.on("session_start", () => {
    void (async () => {
      state.backgroundEntered();
      await state.gate;
      state.completed = true;
      state.backgroundFinished();
    })();
  });
}`);
    const session = await openWorkerSession({
      ctx: context(root),
      extensionPaths: [path],
    });
    try {
      await entered;
      await session.shutdownWorker();
      assert.equal(state.completed, false, "independent background work does not delay shutdown");
      releaseBackground();
      await finished;
      assert.equal(state.completed, true);
    } finally {
      releaseBackground();
      await session.shutdownWorker();
      delete (globalThis as Record<symbol, unknown>)[symbol];
    }
  });
});

test("caller cancellation before worker creation closes the onCreated race and cleans the opening", { timeout: 10000 }, async (t) => {
  await isolatedWorkerTest(t, async (root, reports) => {
    let loadEntered!: () => void;
    let releaseLoad!: () => void;
    const entered = new Promise<void>((resolve) => { loadEntered = resolve; });
    const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
    const state = { loadEntered, loadGate, startupAttempts: 0, shutdowns: 0 };
    const stateKey = `slate-caller-opening:${process.pid}:${Date.now()}:${Math.random()}`;
    const symbol = Symbol.for(stateKey);
    (globalThis as Record<symbol, unknown>)[symbol] = state;
    const path = fixture(root, `const state = globalThis[Symbol.for(${JSON.stringify(stateKey)})];
state.loadEntered();
await state.loadGate;
export default function (pi) {
  pi.on("session_start", () => {
    state.startupAttempts += 1;
    pi.sendUserMessage("post-cancellation startup work must not reach Pi");
  });
  pi.on("session_shutdown", () => { state.shutdowns += 1; });
}`);
    const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { include: [], add: [{ model: "fixture", capabilityRating: 50, costRating: 50, effort: "off", preferredProvider: "test", providers: { test: "worker" }, guidelines: [], cautions: [] }] } } } });
    const snapshots: unknown[] = [];
    const store = new SlateStore({
      appendEntry(_customType: string, data: unknown) { snapshots.push(structuredClone(data)); },
    } as unknown as ExtensionAPI);
    const manager = new ThreadManager(
      store,
      {},
      () => ({ units: [], paths: [path], toolNames: [] }),
      runtime,
    );
    const controller = new AbortController();
    const ctx = context(root);
    const warningProbe = manager as unknown as { openWorkerFor(opts: { report(message: string): void }): Promise<unknown> };
    const open = warningProbe.openWorkerFor.bind(manager);
    warningProbe.openWorkerFor = opts => {
      opts.report(SHELL_STOP_WARNING);
      return open(opts);
    };
    const dispatch = manager.dispatch(
      { timeLimitMinutes: 30, model: "fixture", effort: "off", reason: "caller opening cancellation", task: "opening caller cancellation", type: "general" },
      ctx,
      controller.signal,
    );
    const outcome = dispatch.then(
      () => undefined,
      (error: unknown) => error,
    );
    let bodyError: unknown;
    let cleanupFinished = false;
    const cleanupProbe = "intentional assertion failure after cancellation assertions";
    try {
      await entered;
      const view = manager as unknown as {
        requestContracts: Map<string, { invalidationSignal: AbortSignal; latestAccepted(): unknown }>;
        openingWorkers: Set<Promise<void>>;
        live: Map<string, WorkerSession>;
      };
      const contract = [...view.requestContracts.values()][0];
      assert.ok(contract, "the opening request owner is visible before worker creation");
      controller.abort();
      assert.equal(contract.invalidationSignal.aborted, true, "caller cancellation invalidates the opening owner synchronously");
      assert.equal(contract.latestAccepted(), undefined, "the pre-creation cancellation accepts no request");
      releaseLoad();
      const error = await outcome;
      assert.ok(error instanceof Error);
      assert.match(error.message, /cancelled by the caller/);
      assert.equal(error.message.split(SHELL_STOP_WARNING).length - 1, 1, 'a cancellation without an episode keeps one stop warning');
      assert.equal(state.startupAttempts, 1, "session_start reaches the closed managed-operation boundary");
      assert.equal(state.shutdowns, 1, "failed opening cleanup emits one shutdown");
      assert.equal(reports.some((message) => /route contract violation/i.test(message)), false);
      assert.equal(view.requestContracts.size, 0);
      assert.equal(view.openingWorkers.size, 0);
      assert.equal(view.live.size, 0);
      assert.equal(store.threads.size, 0);
      assert.equal(store.episodes.size, 0);

      const episodeId = "t1.e1";
      const episodeDir = join(root, ".pi", "slate", store.runtimeFolder, "episodes");
      const episodeFiles = existsSync(episodeDir)
        ? readdirSync(episodeDir).filter((name) => name.endsWith(".md"))
        : [];
      assert.deepEqual(episodeFiles, [], "pre-creation cancellation writes no episode file");
      assert.equal(existsSync(join(episodeDir, `${episodeId}.md`)), false);

      const durableSnapshot = snapshots.at(-1);
      assert.ok(durableSnapshot, "the thread-removal snapshot is saved before restoration");
      const restored = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
      restored.adoptSnapshot(durableSnapshot as Parameters<SlateStore["adoptSnapshot"]>[0], ctx);
      assert.equal(restored.threads.has("t1"), false, "restored state has no cancelled thread");
      assert.equal(restored.episodes.has(episodeId), false, "restored state has no cancelled episode");

      let episodeTool: { execute(...args: unknown[]): Promise<unknown> } | undefined;
      registerSlateTools(
        { registerTool(candidate: { name: string }) { if (candidate.name === "episode") episodeTool = candidate as unknown as typeof episodeTool; } } as unknown as ExtensionAPI,
        restored,
        () => new ThreadManager(restored, {}, undefined, runtime),
      );
      assert.ok(episodeTool, "the production episode tool is registered");
      await assert.rejects(
        episodeTool.execute("call", { id: episodeId }, undefined, undefined, ctx),
        /Unknown episode/,
      );

      const later = new ThreadManager(restored, {}, undefined, runtime);
      const before = restored.threads.size;
      await assert.rejects(
        later.dispatch(
          { timeLimitMinutes: 30, model: "fixture", effort: "off", reason: "inverse durable context", task: "later worker context", type: "general", contextEpisodeIds: [episodeId] },
          ctx,
          undefined,
        ),
        /Unknown context episode/,
      );
      assert.equal(restored.threads.size, before, "rejected cancelled context allocates no later thread");
      const laterPrompt = (later as unknown as {
        buildPrompt(opts: { task: string; timeLimitMinutes: number; contextEpisodeIds: string[] }, cwd: string): string;
      }).buildPrompt({ timeLimitMinutes: 30, task: "later ordinary action", contextEpisodeIds: [] }, root);
      assert.equal(laterPrompt, "Time limit: 30 minutes. At the limit, this action fails and Slate cancels running scripts. You have up to five more minutes to check the work and report.\n\nlater ordinary action");
      assert.doesNotMatch(laterPrompt, /opening caller cancellation|post-cancellation startup work/);

      assert.fail(cleanupProbe);
    } catch (error) {
      bodyError = error;
    } finally {
      releaseLoad();
      await manager.disposeAll();
      cleanupFinished = true;
      delete (globalThis as Record<symbol, unknown>)[symbol];
    }
    if (!(bodyError instanceof assert.AssertionError) || bodyError.message !== cleanupProbe) throw bodyError;
    assert.equal(cleanupFinished, true, "disposeAll completes after an assertion failure");
    assert.equal(existsSync(root), true, "disposeAll completes before the outer fixture removes the project");
  });
});

test("real Pi keeps independent startup failures and suppresses only their exact aggregate replay", { timeout: 30000 }, async (t) => {
  for (const scenario of ["loader-collision", "collision", "loader", "handlers", "loader-handlers", "repeated-handlers"] as const) {
    await t.test(scenario, { timeout: 10000 }, async (t) => {
      await isolatedWorkerTest(t, async (root) => {
        const controller = new AbortController();
        const state = { cancel: () => controller.abort(), handlers: 0, shutdowns: 0 };
        const symbol = Symbol.for(`slate-startup-reports:${root}`);
        (globalThis as Record<symbol, unknown>)[symbol] = state;
        const stateSource = `const state = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(symbol))})];`;
        const paths: string[] = [];
        if (scenario.includes("loader")) {
          paths.push(fixture(root, `${stateSource}
export default function () { state.cancel(); throw new Error("LOADER_CANARY"); }`));
        }
        if (scenario.includes("collision")) {
          paths.push(fixture(root, `${stateSource}
export default function (pi) { state.cancel(); pi.registerTool(${tool("read", "collision")}); }`));
        }
        if (scenario.includes("handlers")) {
          paths.push(fixture(root, `${stateSource}
export default function (pi) {
  pi.on("session_start", () => { state.cancel(); state.handlers++; throw new Error("HANDLER_CANARY"); });
  pi.on("session_start", () => { state.handlers++; throw new Error(${JSON.stringify(scenario === "repeated-handlers" ? "HANDLER_CANARY" : "SECOND_CANARY")}); });
  pi.on("session_shutdown", () => { state.shutdowns++; });
}`));
        }
        const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { include: [], add: [{ model: "fixture", capabilityRating: 50, costRating: 50, effort: "off", preferredProvider: "test", providers: { test: "worker" }, guidelines: [], cautions: [] }] } } } });
        const snapshots: unknown[] = [];
        const store = new SlateStore({
          appendEntry(_customType: string, data: unknown) { snapshots.push(structuredClone(data)); },
        } as unknown as ExtensionAPI);
        const manager = new ThreadManager(store, {}, () => ({ units: [], paths, toolNames: [] }), runtime);
        try {
          await assert.rejects(
            manager.dispatch({ timeLimitMinutes: 30, model: "fixture", effort: "off", reason: "independent startup reports", task: "must not prompt", type: "general" }, context(root), controller.signal),
            (error: Error) => {
              assert.match(error.message, /cancelled by the caller/);
              assert.equal(error.message.match(/LOADER_CANARY/g)?.length ?? 0, scenario.includes("loader") ? 1 : 0);
              assert.equal(error.message.match(/overwrite a slate or pi built-in tool/g)?.length ?? 0, scenario.includes("collision") ? 1 : 0);
              assert.equal(error.message.match(/HANDLER_CANARY/g)?.length ?? 0, scenario === "repeated-handlers" ? 2 : scenario.includes("handlers") ? 1 : 0);
              assert.equal(error.message.match(/SECOND_CANARY/g)?.length ?? 0, scenario.includes("handlers") && scenario !== "repeated-handlers" ? 1 : 0);
              assert.doesNotMatch(error.message, /startup did not complete/, "the aggregate must not replay handler failures");
              return true;
            },
          );
          assert.equal(state.handlers, scenario.includes("handlers") ? 2 : 0);
          assert.equal(state.shutdowns, scenario.includes("handlers") ? 1 : 0);
          assert.equal(store.episodes.size, 0);
          const episodeDir = join(root, ".pi", "slate", store.runtimeFolder, "episodes");
          assert.deepEqual(existsSync(episodeDir) ? readdirSync(episodeDir) : [], []);
          const restored = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
          assert.ok(snapshots.at(-1));
          restored.adoptSnapshot(snapshots.at(-1) as Parameters<SlateStore["adoptSnapshot"]>[0], context(root));
          assert.equal(restored.episodes.size, 0);
          assert.equal(restored.threads.get("t1")?.episodeId, undefined);
        } finally {
          await manager.disposeAll();
          delete (globalThis as Record<symbol, unknown>)[symbol];
        }
      });
    });
  }
});

test("manager host cleanup and terminal cleanup share one shutdown operation", { timeout: 1000 }, async () => {
  const manager = new ThreadManager(new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI), {});
  let shutdownCalls = 0;
  let disposeCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let shared: Promise<void> | undefined;
  const session = {
    shutdownWorker() {
      if (shared) return shared;
      shutdownCalls++;
      shared = gate.then(() => { disposeCalls++; });
      return shared;
    },
    dispose() { disposeCalls++; },
  } as unknown as WorkerSession;
  const view = manager as unknown as {
    live: Map<string, WorkerSession>;
    closeWorker(threadId: string, session: WorkerSession): Promise<void>;
  };
  view.live.set("t1", session);
  const host = manager.disposeAll();
  const terminal = view.closeWorker("t1", session);
  assert.equal(view.live.size, 0);
  assert.equal(shutdownCalls, 1);
  release();
  await Promise.all([host, terminal]);
  assert.equal(shutdownCalls, 1);
  assert.equal(disposeCalls, 1);
});
