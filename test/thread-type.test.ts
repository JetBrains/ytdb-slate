const TEST_ROUTE = { timeLimitMinutes: 30, model: "fixture", effort: "off", reason: "test fixture" } as const;

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { SlateStore, THREAD_TYPES, type ThreadRecord } from "../extension/state.ts";
import { ThreadManager, type DispatchOptions } from "../extension/threads.ts";
import { registerSlateTools } from "../extension/tools.ts";

interface ManagerInternals {
  createThread(opts: DispatchOptions, plan: unknown): ThreadRecord;
  runDispatch: (...args: unknown[]) => Promise<unknown>;
}

function fixtureRuntime() {
  const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { include: [], add: [{ model: "fixture", capabilityRating: 50, effort: "off", costRating: 50, preferredProvider: "test", providers: { test: "worker" }, guidelines: [], cautions: [] }] } } } });
  return Object.freeze({ ...runtime, validateVariant: async () => ({ ok: true } as const) });
}

function internals(manager: ThreadManager): ManagerInternals {
  return manager as unknown as ManagerInternals;
}

function record(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: "t1",
    name: "legacy",
    type: "general",
    status: "cancelled",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function storeHarness(): { store: SlateStore; snapshots: Record<string, unknown>[] } {
  const snapshots: Record<string, unknown>[] = [];
  const pi = {
    appendEntry(_customType: string, data: Record<string, unknown>) {
      snapshots.push(data);
    },
  } as unknown as ExtensionAPI;
  return { store: new SlateStore(pi), snapshots };
}

interface RegisteredThreadTool {
  description: string;
  parameters: {
    properties: {
      type: { description: string };
      description: { description: string };
      longDescription: { description: string };
      reviewPerspectives: { description: string; items: { type: string; description: string } };
    };
  };
  prepareArguments(args: Record<string, unknown>): unknown;
  execute(
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: ExtensionContext,
  ): Promise<{ isError?: boolean; content: { text: string }[] }>;
}

function registeredThreadTool(status: "ok" | "failed" = "ok"): { tool: RegisteredThreadTool; calls: DispatchOptions[] } {
  let registered: unknown;
  const pi = {
    registerTool(tool: unknown) {
      const candidate = tool as { name?: string };
      if (candidate.name === "thread") registered = tool;
    },
  } as unknown as ExtensionAPI;
  const calls: DispatchOptions[] = [];
  const manager = {
    async dispatch(opts: DispatchOptions) {
      calls.push(opts);
      const thread = record({ type: opts.type });
      return {
        thread,
        episode: { id: "t1.e1", threadId: "t1", task: opts.task, status, file: "/tmp/e", createdAt: 1 },
        episodeText: "episode",
        warnings: [],
        usage: { turns: 0, input: 0, output: 0, cost: 0, contextTokens: 0 },
      };
    },
  } as unknown as ThreadManager;
  registerSlateTools(pi, storeHarness().store, () => manager);
  assert.ok(registered);
  return { tool: registered as RegisteredThreadTool, calls };
}

const ctx = { sessionManager: { getSessionId: () => "thread-type" }, modelRegistry: { find: (provider: string, id: string) => provider === "test" && id === "worker" ? { provider, id } : undefined, hasConfiguredAuth: () => true, getAvailable: async () => [] } } as unknown as ExtensionContext;

test("thread parameters give exact description guidance", () => {
  const properties = registeredThreadTool().tool.parameters.properties;
  const guidance = "Use plain text for the user, not Markdown. Follow the writing guidance for workflow details. Name the work and its purpose in plain words. Put what matters to the user before any identifier. Name an identifier or workflow term only if the user needs it, and explain it first. Do not describe work through internal record names, file locations or hashes. In the long description, explain what the work will do and why it matters. Do not just repeat the short description. Do not report results of the work, ask for decisions or add diagrams.";
  assert.equal(properties.description.description, `Short thread description. ${guidance}`);
  assert.equal(properties.longDescription.description, `Long thread description. ${guidance}`);
});

test("thread tool enforces the creation type and publishes the closed vocabulary", { timeout: 3_000 }, async () => {
  const { tool, calls } = registeredThreadTool();
  const allowed = "researcher, reviewer, adversarial, implementer, general";
  assert.match(tool.description, /See the `type` parameter for the thread-type choices and their meanings\./);
  assert.doesNotMatch(tool.description, /researcher, reviewer, adversarial, implementer/);
  assert.equal(
    tool.parameters.properties.type.description,
    "Required. Pick by main job: researcher investigates, reviewer judges work, adversarial seeks counterexamples, implementer makes the change, general is anything else. Slate adds its reviewer evidence charter to reviewer and adversarial threads.",
  );
  const descriptionBytes = Buffer.byteLength(tool.description, "utf8");
  const parameterSchemaBytes = Buffer.byteLength(JSON.stringify(tool.parameters), "utf8");
  assert.deepEqual((tool.parameters as unknown as { required: string[] }).required, ["type", "task", "timeLimitMinutes", "description", "longDescription", "reason"]);
  const routeProperties = tool.parameters.properties as unknown as Record<string, { type?: string; maxLength?: number; description?: string }>;
  assert.equal(routeProperties.model?.type, "string");
  for (const field of ["category", "effort", "provider"]) assert.equal(routeProperties[field]?.type, "string");
  assert.equal(routeProperties.timeLimitMinutes?.description,
    "Action time limit in whole minutes. Choose a limit that fits the work.");
  assert.equal(routeProperties.reason?.type, "string");
  assert.equal(routeProperties.reason?.maxLength, 200);
  assert.match(tool.parameters.properties.reviewPerspectives.description, /implementation review only/);
  assert.equal(tool.parameters.properties.reviewPerspectives.items.type, "string");
  assert.equal(tool.parameters.properties.reviewPerspectives.items.description, `Names: ${[
    "Reviewer I", "Concurrency reviewer", "Data loss and recovery reviewer", "Security reviewer",
    "Performance reviewer", "Test-quality and structure reviewer", "Prose reviewer", "Licensing reviewer",
    "Non-local logic defect reviewer", "Consumer contract break reviewer", "Governing-rule defect reviewer", "Unreported failure reviewer",
  ].join(", ")}`);
  assert.equal(descriptionBytes, 1_449, "thread description byte budget changed; update docs/context-budget.md in the same commit");
  assert.equal(parameterSchemaBytes, 4_012, "thread parameter schema byte budget changed. Update docs/context-budget.md in the same commit");
  assert.equal(
    descriptionBytes + parameterSchemaBytes,
    5_461,
    "thread combined byte budget changed. Update docs/context-budget.md in the same commit",
  );

  const published = readFileSync(new URL("../docs/context-budget.md", import.meta.url), "utf8");
  assert.ok(published.includes(`The registered \`thread\` tool description is ${descriptionBytes.toLocaleString("en-US")} UTF-8 bytes.`));
  assert.ok(published.includes(`parameter schema is ${parameterSchemaBytes.toLocaleString("en-US")} bytes from \`JSON.stringify(parameters)\`.`));
  assert.ok(published.includes(`The two values total ${(descriptionBytes + parameterSchemaBytes).toLocaleString("en-US")} bytes before provider`));

  for (const [type, prefix] of [[undefined, "type is required"], ["observer", "Invalid thread type"]]) {
    const result = await tool.execute("bad", { ...TEST_ROUTE, task: "x", description: "Run work.", longDescription: "Check the worker action.", type }, undefined, undefined, ctx) as {
      isError: boolean; content: Array<{ text: string }>;
    };
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, new RegExp(`${prefix}.*Allowed values: ${allowed}`, "i"));
  }

  for (const type of THREAD_TYPES) {
    assert.notEqual((await tool.execute(type, { ...TEST_ROUTE, task: `create ${type}`, description: "Run work.", longDescription: "Check the worker action.", type }, undefined, undefined, ctx)).isError, true);
  }
  assert.deepEqual(calls.map((call) => call.type), [...THREAD_TYPES]);
  assert.notEqual((await tool.execute("selected", { ...TEST_ROUTE, task: "review", description: "Review work.", longDescription: "Check the result for defects.", type: "reviewer", reviewPerspectives: ["Security reviewer"] }, undefined, undefined, ctx)).isError, true);
  assert.deepEqual(calls.at(-1)?.reviewPerspectives, ["Security reviewer"]);
});

test("thread refuses raw time limits before coercion and dispatch", { timeout: 3_000 }, async () => {
  const { tool, calls } = registeredThreadTool();
  const args = { ...TEST_ROUTE, task: "x", type: "general", description: "Run work.", longDescription: "Check the worker action." };
  for (const limit of [undefined, "30", null, 0, 1.5, 1441, Number.NaN, Infinity]) {
    const input = { ...args, timeLimitMinutes: limit };
    assert.throws(() => tool.prepareArguments(input), /timeLimitMinutes must/);
    const result = await tool.execute("invalid", input, undefined, undefined, ctx);
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /timeLimitMinutes must/);
  }
  assert.equal(calls.length, 0);
  for (const limit of [1, 1440]) {
    const input = { ...args, timeLimitMinutes: limit };
    assert.deepEqual(tool.prepareArguments(input), input);
    assert.notEqual((await tool.execute("valid", input, undefined, undefined, ctx)).isError, true);
  }
  assert.deepEqual(calls.map(call => call.timeLimitMinutes), [1, 1440]);
});

test("thread descriptions require visible text and accept at most 200 characters", { timeout: 3_000 }, async () => {
  const { tool, calls } = registeredThreadTool();
  const base = { ...TEST_ROUTE, task: "x", type: "general", longDescription: "Check the task." };
  for (const description of [undefined, "", " \u200b\u3164\u200d\x1b\t", "x".repeat(201)]) {
    const result = await tool.execute("bad", { ...base, description }, undefined, undefined, ctx);
    assert.partialDeepStrictEqual(result, { isError: true, content: [{ type: "text", text: "description must be visible text of at most 200 characters. Time limit: 30 minutes. The action clock did not start." }] });
  }
  assert.equal(calls.length, 0);
  assert.notEqual((await tool.execute("limit", { ...base, description: "🍎".repeat(200) }, undefined, undefined, ctx)).isError, true);
  assert.equal(calls[0]?.description, "🍎".repeat(200));
  assert.equal(calls[0]?.task, "x");
  const validLong = await tool.execute("long-limit", { ...base, description: "Read the file.",
    longDescription: "🍎".repeat(1000) }, undefined, undefined, ctx);
  assert.notEqual(validLong.isError, true);
  assert.equal(calls.length, 2);
  assert.equal(Object.hasOwn(calls[1]!, "longDescription"), false);
});

test("thread rejects a blank Braille description but accepts dotted Braille", { timeout: 3_000 }, async () => {
  const { tool, calls } = registeredThreadTool();
  const args = { ...TEST_ROUTE, task: "read", type: "general", longDescription: "Check the file." };
  assert.equal((await tool.execute("blank", { ...args, description: " \u2800\u2800 " }, undefined, undefined, ctx)).isError, true);
  assert.equal(calls.length, 0);
  assert.notEqual((await tool.execute("dot", { ...args, description: "\u2800⠁\u2800⠃" }, undefined, undefined, ctx)).isError, true);
  assert.equal(calls[0]?.description, "⠁ ⠃");
});

test("thread tool returns a failed episode with failed status", { timeout: 3_000 }, async () => {
  const { tool } = registeredThreadTool("failed");
  const result = await tool.execute("failed", { ...TEST_ROUTE, task: "x", description: "Run work.", longDescription: "Check the worker action.", type: "general" }, undefined, undefined, ctx) as {
    content: Array<{ text: string }>;
    details: { status: string; episodeId: string };
  };
  assert.match(result.content[0]?.text ?? "", /STATUS: FAILED/);
  assert.match(result.content[0]?.text ?? "", /episode/);
  assert.equal(result.details.status, "failed");
  assert.equal(result.details.episodeId, "t1.e1");
});

test("new records persist every valid type", () => {
  const { store } = storeHarness();
  const manager = new ThreadManager(store, {});
  const view = internals(manager);

  for (const type of THREAD_TYPES) {
    const created = view.createThread({ task: "x", type, timeLimitMinutes: 30 }, {});
    assert.equal(created.type, type);
    assert.equal(store.threads.get(created.id)?.type, type);
  }
});


test("public dispatch creates and persists every thread type", async () => {
  const { store } = storeHarness();
  const manager = new ThreadManager(store, {}, undefined, fixtureRuntime());
  const view = internals(manager);
  view.runDispatch = async (thread: unknown) => thread;

  for (const type of THREAD_TYPES) {
    const result = await manager.dispatch(
      { ...TEST_ROUTE, name: `fresh-${type}`, task: "x", type },
      { sessionManager: { getSessionId: () => "thread-type" }, modelRegistry: { find: (provider: string, id: string) => provider === "test" && id === "worker" ? { provider, id } : undefined, hasConfiguredAuth: () => true, getAvailable: async () => [] } } as unknown as ExtensionContext,
      undefined,
    ) as unknown as ThreadRecord;
    assert.equal(result.name, `fresh-${type}`);
    assert.equal(result.type, type);
    assert.strictEqual(store.threads.get(result.id), result);
  }
});
