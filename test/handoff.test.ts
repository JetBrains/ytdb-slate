import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { getAgentDir, SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { effectiveContextBudgetTokens, registerSlateHandoff } from "../extension/handoff.ts";
import { SlateStore } from "../extension/state.ts";

// TQ4: the budget fixture below reaches SettingsManager, which reads a settings
// file and takes a lock beside it. Without isolation that file is the
// developer's own ~/.pi/agent/settings.json, so the suite both reads global
// state and writes a lock directory into it. Every fixture therefore runs
// against a private agent directory, a private project directory and a private
// settings file created here.
const ISOLATED_RESERVE_TOKENS = 1234;
const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";
const scratch = mkdtempSync(join(tmpdir(), "slate-handoff-test-"));
const agentDir = join(scratch, "agent");
const projectDir = join(scratch, "project");
mkdirSync(agentDir, { recursive: true });
mkdirSync(join(projectDir, ".pi"), { recursive: true });
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { reserveTokens: ISOLATED_RESERVE_TOKENS } }));
writeFileSync(join(projectDir, ".pi", "settings.json"), "{}");

after(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * Run one fixture against the private agent directory. The variable is restored
 * in a finally block, so an assertion failure inside `run` cannot leak the
 * override into a later test.
 */
async function isolated<T>(run: () => Promise<T>): Promise<T> {
  const had = Object.prototype.hasOwnProperty.call(process.env, AGENT_DIR_ENV);
  const previous = process.env[AGENT_DIR_ENV];
  process.env[AGENT_DIR_ENV] = agentDir;
  try {
    return await run();
  } finally {
    if (had && previous !== undefined) process.env[AGENT_DIR_ENV] = previous;
    else delete process.env[AGENT_DIR_ENV];
  }
}

// Exact save contract, in order, shared by both delivery sites. The literal
// lives here and not in an import, so a production edit must be repeated here
// on purpose (TQ1/TQ5).
const SAVE_CONTRACT = [
  "Start no other user work. The owning orchestrator can use slate_log.",
  "Save and verify typed handoff entries in order: active subtree log if present, then root log. Name any required subtree entry in the root entry.",
  "Brief after verified saves. On failed or unverified save, give a failure brief and write no further handoff entry.",
  "Report failed or incomplete preparation. Say 'not written' only for proved no-write. If unknown, say the write could not be verified.",
  "Put the recovery stop and pending repair steps first in the brief. Keep the brief concise. Give the goal, thread states with episode ids, and next actions.",
];

function assertPauseContract(content: string, headline: string, intercept = false): void {
  const lines = content.split("\n");
  assert.equal(lines[0], headline, "the headline must open the pause message");
  assert.deepEqual(lines.slice(1, 1 + SAVE_CONTRACT.length), SAVE_CONTRACT, "the save contract must follow the headline in order");
  assert.deepEqual(lines.slice(1 + SAVE_CONTRACT.length), [
    ...(intercept ? ["(If slate has since been resumed or unpaused, disregard this message.)"] : []),
    "Call handoff promptly with the brief and purpose context-budget. Waiting for workers can add input beyond the budget.",
  ]);
}

function fixture(config: Record<string, unknown>, usage?: { percent: number; tokens: number | null; contextWindow: number }, model?: { provider: string; id: string }) {
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => unknown>();
  const sent: Array<{ message: any; options: any }> = [];
  const pi = {
    on(event: string, handler: (event: any, ctx: ExtensionContext) => unknown) { handlers.set(event, handler); },
    sendMessage(message: unknown, options: unknown) { sent.push({ message, options }); },
  } as unknown as ExtensionAPI;
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  store.orchestratorMode = true;
  const hooks = registerSlateHandoff(pi, store, () => config as any);
  const ctx = {
    cwd: projectDir,
    hasUI: false,
    isProjectTrusted: () => false,
    ...(model ? { model } : {}),
    getContextUsage: () => usage ?? { percent: 100, tokens: 10, contextWindow: 1000 },
  } as unknown as ExtensionContext;
  return { handlers, sent, store, ctx, hooks };
}

test("the pinned SDK resolves the agent directory at call time, so the fixture isolation holds", async () => {
  // slate calls getAgentDir() inside reserveTokens, and pinned pi 1.11.0
  // reads process.env[PI_CODING_AGENT_DIR] inside that function. The value is
  // therefore never captured at import time, and the override above cannot
  // depend on when this module was loaded.
  const before = getAgentDir();
  const inside = await isolated(async () => getAgentDir());
  assert.equal(inside, agentDir);
  assert.equal(getAgentDir(), before, "the override must not survive the fixture");
});

test("budget pause instructions require verified log entries before the brief", async () => {
  await isolated(async () => {
    const f = fixture({ pauseThresholdPercent: 1 });
    await f.handlers.get("turn_end")!({}, f.ctx);
    assert.equal(f.store.paused, true);
    assert.equal(f.sent.length, 1);
    assertPauseContract(
      f.sent[0]!.message.content as string,
      "[slate] Context is at 100% — over the 1% budget. Slate auto-paused: Slate refuses user prompts. Worker dispatch and the owner's slate_log remain available.",
    );
    assert.deepEqual(f.sent[0]!.options, { deliverAs: "steer", triggerTurn: true });
  });
});

test("the token-budget pause reports the same save contract in its headline", async () => {
  await isolated(async () => {
    const f = fixture(
      { contextBudget: { tokens: 100 } },
      { percent: 20, tokens: 200_000, contextWindow: 1_000_000 },
      { provider: "test-provider", id: "test-model" },
    );
    await f.handlers.get("turn_end")!({}, f.ctx);
    assert.equal(f.store.paused, true);
    assert.equal(f.sent.length, 1);
    assertPauseContract(
      f.sent[0]!.message.content as string,
      "[slate] Context is at 200,000 tokens — over the 100-token budget. Slate auto-paused: Slate refuses user prompts. Worker dispatch and the owner's slate_log remain available.",
    );
  });
});

test("budget paths use the reset notices and instructions", { timeout: 5000 }, async () => {
  await isolated(async () => {
    const availability = "Slate refuses user prompts. Worker dispatch and the owner's slate_log remain available.";
    const intercept = "Pi reached its auto-compaction threshold. Slate cancelled compaction and paused.";
    const warning = "The orchestrator should now hand off in this session. If it does not, run /slate handoff [focus]. If that does not help, run /slate handoff --hard [focus].";
    const disregard = "(If slate has since been resumed or unpaused, disregard this message.)";
    for (const [event, config, headline, notice] of [
      ["turn_end", { pauseThresholdPercent: 1 }, `Context is at 100% — over the 1% budget. Slate auto-paused: ${availability}`, "context at 100% (budget 1%) — paused."],
      ["agent_end", { contextBudget: { tokens: 100 } }, `Context is at 200,000 tokens — over the 100-token budget. Slate auto-paused: ${availability}`, "context at 200,000 tokens (budget 100) — paused."],
      ["session_before_compact", { contextBudget: { tokens: 100 } }, `${intercept} ${availability} (While paused, a repeat compaction passes through as the escape valve.)`, "auto-compaction intercepted — paused instead."],
    ] as const) {
      const compact = event === "session_before_compact";
      const f = fixture(config,
        { percent: 100, tokens: 200_000, contextWindow: 1_000_000 }, { provider: "test", id: "test" });
      const notices: string[][] = [];
      const ctx = { ...f.ctx, hasUI: true, ui: { notify: (...args: string[]) => notices.push(args) } } as unknown as ExtensionContext;
      assert.deepEqual(await f.handlers.get(event)!({ reason: "threshold" }, ctx), compact ? { cancel: true } : undefined);
      assert.deepEqual(notices, [[`slate: ${notice} ${warning}`, "warning"]], event);
      const instructions = [
        ...(compact ? [disregard] : []),
        "Call handoff promptly with the brief and purpose context-budget. Waiting for workers can add input beyond the budget.",
      ];
      assert.deepEqual(f.sent, [{
        message: { customType: "slate-pause", display: false, content: [`[slate] ${headline}`, ...SAVE_CONTRACT, ...instructions].join("\n") },
        options: compact ? { deliverAs: "steer" } : { deliverAs: "steer", triggerTurn: true },
      }], event);
      assert.equal(f.store.pauseReason, "context-budget");
    }
  });
});

test("the built-in budget pauses a large-window OpenAI session at 400,000 tokens", { timeout: 5_000 }, async () => {
  await isolated(async () => {
    const usage = { percent: 40, tokens: 399_999, contextWindow: 1_000_000 };
    const f = fixture({}, usage, { provider: "openai", id: "test-model" });
    const turnEnd = f.handlers.get("turn_end")!;
    await turnEnd({}, f.ctx);
    assert.equal(f.store.paused, false);
    assert.equal(f.sent.length, 0);
    usage.tokens++;
    await turnEnd({}, f.ctx);
    assert.equal(f.store.paused, true);
    assert.match(f.sent.at(-1)!.message.content, /the 400,000-token budget/);
  });
});

test("the clamped token budget reads the private settings file and names both numbers", async () => {
  await isolated(async () => {
    const contextWindow = 1_000_000;
    const configured = 999_000;
    const cap = effectiveContextBudgetTokens(configured, contextWindow, ISOLATED_RESERVE_TOKENS);
    assert.ok(cap < configured, "the fixture must engage the clamp");
    // The same call with pi's default reserve of 16,384 gives a different cap.
    // This assertion therefore fails if the isolation breaks and the real
    // settings file is read instead of the private one.
    assert.notEqual(cap, effectiveContextBudgetTokens(configured, contextWindow, 16_384));
    const f = fixture(
      { contextBudget: { tokens: configured } },
      { percent: 99, tokens: configured, contextWindow },
      { provider: "test-provider", id: "test-model" },
    );
    await f.handlers.get("turn_end")!({}, f.ctx);
    assert.equal(f.store.paused, true);
    assert.equal(f.sent.length, 1);
    assertPauseContract(
      f.sent[0]!.message.content as string,
      `[slate] Context is at 999,000 tokens — over the ${cap.toLocaleString("en-US")}-token budget (configured 999,000, clamped for this model's context window). Slate auto-paused: Slate refuses user prompts. Worker dispatch and the owner's slate_log remain available.`,
    );
  });
});

test("every budget path resolves live model reserves with Pi precedence and unchanged bounds", { timeout: 5_000 }, async () => {
  await isolated(async () => {
    const globalFile = join(agentDir, "settings.json");
    const projectFile = join(projectDir, ".pi", "settings.json");
    const before = [readFileSync(globalFile, "utf8"), readFileSync(projectFile, "utf8")];
    const globalJson = JSON.stringify({ compaction: { reserveTokens: 20_000, modelOverrides: {
      "p/a": { reserveTokens: 100_000 }, "p/b": { reserveTokens: 60_000 },
      "p/zero": { reserveTokens: 0 }, "p/floor": { reserveTokens: 200_000 },
      "p/bad": { reserveTokens: -1 },
    } } });
    const projectJson = JSON.stringify({ compaction: { reserveTokens: 30_000, modelOverrides: {
      "p/a": { reserveTokens: 110_000 }, "p/b": { keepRecentTokens: 123 },
    } } });
    try {
      writeFileSync(globalFile, globalJson);
      writeFileSync(projectFile, projectJson);
      for (const trusted of [false, true]) {
        const usage = { percent: 90, tokens: 0, contextWindow: 272_000 };
        const f = fixture({ contextBudget: 256_000 }, usage);
        f.ctx.isProjectTrusted = () => trusted;
        assert.equal(f.hooks.effectiveContextBudget(usage.contextWindow, f.ctx), undefined);
        const cases = [
          ["p", "a", trusted ? 129_232 : 139_232], ["p", "b", 179_232],
          ["p", "unmatched", trusted ? 209_232 : 219_232], ["other", "a", trusted ? 209_232 : 219_232],
          ["p", "zero", 239_232], ["p", "floor", 136_000],
          ["p", "bad", 222_848], ["p", "a", trusted ? 129_232 : 139_232],
        ] as const;
        for (const [provider, id, rawExpected] of cases) {
          // The 110k reserve engages the existing half-window floor, not a new policy.
          const expected = Math.max(rawExpected, 136_000);
          f.ctx.model = { provider, id } as NonNullable<ExtensionContext["model"]>;
          assert.equal(f.hooks.effectiveContextBudget(usage.contextWindow, f.ctx), expected, `${trusted}/${provider}/${id}`);
          for (const event of ["turn_end", "agent_end"]) {
            f.store.paused = false;
            usage.tokens = expected - 1;
            await f.handlers.get(event)!({}, f.ctx);
            assert.equal(f.store.paused, false, `${event} must not pause below the live threshold`);
            usage.tokens = expected;
            await f.handlers.get(event)!({}, f.ctx);
            assert.equal(f.store.paused, true, `${event} must pause at the live threshold`);
            assert.match(f.sent.at(-1)!.message.content, new RegExp(`${expected.toLocaleString("en-US")}-token budget`));
          }
        }
      }
      assert.equal(readFileSync(globalFile, "utf8"), globalJson);
      assert.equal(readFileSync(projectFile, "utf8"), projectJson);
      for (const settings of [{}, { compaction: { reserveTokens: -1 } }]) {
        writeFileSync(globalFile, JSON.stringify(settings));
        const f = fixture({}, undefined, { provider: "p", id: "a" });
        assert.equal(f.hooks.effectiveContextBudget(272_000, f.ctx), 222_848, "absent or unreadable reserve keeps 16,384 fallback");
      }
    } finally {
      writeFileSync(globalFile, before[0]!);
      writeFileSync(projectFile, before[1]!);
    }
  });
});

test("budget settings snapshot reads once and retains the fallback after creation failure", { timeout: 5_000 }, async (t) => {
  await isolated(async () => {
    const create = t.mock.method(SettingsManager, "create", () => { throw new Error("reader unavailable"); });
    const f = fixture({}, undefined, { provider: "p", id: "a" });
    assert.equal(f.hooks.effectiveContextBudget(272_000, f.ctx), 222_848);
    f.ctx.model = { provider: "p", id: "b" } as NonNullable<ExtensionContext["model"]>;
    assert.equal(f.hooks.effectiveContextBudget(272_000, f.ctx), 222_848);
    assert.equal(create.mock.callCount(), 1, "a per-turn fallback must not repeat disk reads");
  });
});

test("threshold compaction pause keeps the same save instructions", async () => {
  await isolated(async () => {
    const f = fixture({ contextBudget: { tokens: 100 } });
    const result = await f.handlers.get("session_before_compact")!({ reason: "threshold" }, f.ctx);
    assert.deepEqual(result, { cancel: true });
    assert.equal(f.store.paused, true);
    assert.equal(f.sent.length, 1);
    assertPauseContract(
      f.sent[0]!.message.content as string,
      "[slate] Pi reached its auto-compaction threshold. Slate cancelled compaction and paused. Slate refuses user prompts. Worker dispatch and the owner's slate_log remain available. (While paused, a repeat compaction passes through as the escape valve.)",
      true,
    );
    assert.deepEqual(f.sent[0]!.options, { deliverAs: "steer" });
  });
});
