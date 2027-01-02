import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	captureSessionBaseline,
	createLogicalRuntime,
	decideEffortSwitch,
	decideModelSwitch,
	planSessionOpen,
} from "../extension/logical-model-runtime.ts";
import { CATEGORY_CHOICES_TYPE, registerCategoryChoices } from "../extension/category-choices.ts";
import { sanitizeEpisodeRecord, sanitizeThreadRecord } from "../extension/state.ts";
import { executeWithRecoveryOwnership } from "../extension/logical-model-adapters.ts";
import { RecoveryOwnership, RecoveryPreferences } from "../extension/logical-model-recovery.ts";

function policyWithSharedRoute() {
	return {
		router: {
			models: {
				add: [{
					model: "shared-alias", capabilityRating: 84, effort: "max", costRating: 11,
					preferredProvider: "openai", providers: { openai: "gpt-6-luna" },
					guidelines: [], cautions: [],
				}],
			},
		},
	};
}

function route(logicalModel = "luna-6", effort = "max" as const) {
	return { kind: "ordinary" as const, logicalModel, effort, provider: "openai", model: "gpt-6-luna" };
}

function fakeModel(overrides: Partial<Model<any>> = {}): Model<any> {
	return {
		id: "gpt-6-luna", name: "Luna", provider: "openai", api: "openai-responses",
		baseUrl: "https://invalid.example", reasoning: true,
		input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000, maxTokens: 100, thinkingLevelMap: { max: "max" }, ...overrides,
	} as Model<any>;
}

function registry(model: Model<any> | undefined, auth: "ok" | "missing" | "throw" = "ok") {
	return {
		find: () => model,
		getApiKeyAndHeaders: async () => {
			if (auth === "throw") throw new Error("auth failed");
			return auth === "ok" ? { ok: true, apiKey: "test-only" } : { ok: false, error: "missing" };
		},
	} as unknown as Pick<ExtensionContext, "modelRegistry">["modelRegistry"];
}

test("runtime freezes one policy and reports legacy warnings once", () => {
 const warnings: string[] = [];
 const runtime = createLogicalRuntime({ trusted: true, projectConfig: { modelFailover: {}, router: {} }, warn: (message) => warnings.push(message) });
 assert.ok(Object.isFrozen(runtime));
 assert.ok(Object.isFrozen(runtime.policy));
 assert.deepEqual(runtime.criticalErrors, []);
 assert.equal(runtime.policy?.ordinary.length, 7);
 assert.equal(warnings.length, 1);
 assert.match(warnings[0]!, /Legacy key modelFailover is ignored/);
});

test("untrusted configuration cannot alter policy or inject warnings", () => {
 const runtime = createLogicalRuntime({ trusted: false, projectConfig: { router: { models: { include: [] } }, episodeModel: "bad" } });
 assert.deepEqual(runtime.criticalErrors, []);
 assert.equal(runtime.policy?.ordinary.length, 7);
 assert.deepEqual(runtime.warnings, []);
});

test("compressor routes use remembered, preferred, then declared providers", () => {
 const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: {
  models: { include: [], replace: [{ model: "gemini-4-neon", preferredProvider: "google", providers: { google: "gemini-4-neon", second: "neon-2", third: "neon-3" } }] },
  compressor: { models: [{ model: "gemini-4-neon", effort: "low" }] },
 } } });
 const first = runtime.admit()!;
 assert.deepEqual(runtime.planCompressor(first.snapshot).map(row => [row.logicalModel, row.provider, row.effort]), [
  ["gemini-4-neon", "google", "low"], ["gemini-4-neon", "second", "low"], ["gemini-4-neon", "third", "low"],
 ]);
 assert.equal(runtime.publishCompressorProvider(first, "gemini-4-neon", "second"), true);
 const next = runtime.admit()!;
 assert.deepEqual(runtime.planCompressor(next.snapshot).map(row => row.provider), ["second", "google", "third"]);
 assert.equal(runtime.publishCompressorProvider(next, "gemini-4-neon", "invented"), false);
});

test("startup adopts only a unique exact physical route", () => {
 const ordinary = createLogicalRuntime({ trusted: true });
 assert.equal(ordinary.startupLogicalIdentity({ provider: "absent", model: "none" }), undefined);
 assert.equal(ordinary.startupLogicalIdentity({ provider: "anthropic", model: "claude-opus-5-6" }), "opus-5-6");
 assert.equal(ordinary.startupLogicalIdentity({ provider: "openai", model: "gpt-6.2-sol" }), "sol-6.2");
 const shared = createLogicalRuntime({ trusted: true, projectConfig: policyWithSharedRoute() });
 assert.equal(shared.startupLogicalIdentity({ provider: "openai", model: "gpt-6-luna" }), undefined);
});

test("older physical routes have no default dispatch or reverse mapping", () => {
  const defaults = createLogicalRuntime({ trusted: true });
  for (const [name, provider, model] of [
    ["sol-6.1", "openai", "gpt-6.1-sol"],
    ["gpt-6-astra", "openai", "gpt-6-astra"],
    ["claude-opus-5.5", "anthropic", "claude-opus-5-5"],
    ["claude-sonnet-5.5", "anthropic", "claude-sonnet-5-5"],
    ["fable-5-2", "anthropic", "claude-fable-5-2"],
    ["gemini-3.8-flash", "google-vertex", "gemini-3.8-flash"],
  ]) {
    assert.equal(defaults.policy?.ordinary.find((entry) => entry.model === name), undefined);
    assert.equal(defaults.startupLogicalIdentity({ provider: provider!, model: model! }), undefined);
    const included = createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { include: [name] } } } });
    assert.equal(included.policy?.ordinary[0]?.providers[provider!], model);
    assert.equal(included.startupLogicalIdentity({ provider: provider!, model: model! }), name);
  }
});

test("route validation uses exact policy permission, Pi registry, credentials, and effort support", async () => {
	const runtime = createLogicalRuntime({ trusted: true });
	const throwingRegistry = registry(undefined);
	throwingRegistry.find = () => { throw new Error("registry unavailable"); };
	assert.deepEqual(await runtime.validateCompressor({ modelRegistry: throwingRegistry }, route()), {
		ok: false, kind: "unavailable", reason: "The permitted physical route is absent from Pi's model registry.",
	});
	assert.deepEqual(await runtime.validateCompressor({ modelRegistry: registry(undefined) }, route()), {
		ok: false, kind: "unavailable", reason: "The permitted physical route is absent from Pi's model registry.",
	});
	const missing = await runtime.validateCompressor({ modelRegistry: registry(fakeModel(), "missing") }, route());
	assert.equal(missing.ok ? undefined : missing.kind, "unavailable");
	const thrown = await runtime.validateCompressor({ modelRegistry: registry(fakeModel(), "throw") }, route());
	assert.equal(thrown.ok ? undefined : thrown.kind, "unavailable");
	const unsupported = await runtime.validateCompressor({ modelRegistry: registry(fakeModel({ thinkingLevelMap: { max: null } })) }, route());
	assert.equal(unsupported.ok ? undefined : unsupported.kind, "unsupported");
	assert.deepEqual(await runtime.validateCompressor({ modelRegistry: registry(fakeModel()) }, route()), { ok: true });
	const forbidden = await runtime.validateCompressor({ modelRegistry: registry(fakeModel()) }, { ...route(), provider: "other" });
	assert.equal(forbidden.ok ? undefined : forbidden.kind, "unavailable");
});

test("variant validation rejects an exact registered route outside the definition", async () => {
	const runtime = createLogicalRuntime({ trusted: true });
	const ctxFor = (provider: string, id: string) => ({ modelRegistry: Object.assign(registry(fakeModel({ provider, id })), { hasConfiguredAuth: () => true }) });
	assert.deepEqual(await runtime.validateVariant(ctxFor("openai", "gpt-6-luna"), route()), { ok: true });
	for (const [provider, model] of [["other", "gpt-6-luna"], ["openai", "other-id"]] as const) {
		assert.deepEqual(await runtime.validateVariant(ctxFor(provider, model), { ...route(), provider, model }), {
			ok: false, kind: "unavailable", reason: "The variant is no longer usable in Pi.",
		});
	}
});

test("category publication refuses a mismatched category without writing", (t) => {
	const publish = t.mock.method(RecoveryPreferences.prototype, "publishVariant");
	const runtime = createLogicalRuntime({ trusted: true });
	const admission = runtime.admit()!;
	assert.equal(runtime.publishCategory(admission, "critical", route()), false);
	assert.equal(publish.mock.callCount(), 0);
	assert.equal(runtime.publishCategory(admission, "auxiliary", route()), true);
	assert.equal(publish.mock.callCount(), 1);
});

test("replacement runtimes share active saved-default ownership but reset preferences independently", { timeout: 2_000 }, async () => {
	const scope = `runtime-test-settings:${Date.now()}:${Math.random()}`;
	const first = createLogicalRuntime({ trusted: true, ownership: new RecoveryOwnership(scope) });
	const admission = first.admit();
	assert.ok(admission);
	assert.equal(first.publishCompressorProvider(admission, "luna-6", "openai"), true);
	const held = first.ownership.acquire("old-session", "saved-default");
	assert.equal(held.kind, "acquired");
	first.resetPreferences();
	first.ownership.retireLifecycle();
	const replacement = createLogicalRuntime({ trusted: true, ownership: new RecoveryOwnership(scope) });
	assert.notEqual(replacement.ownership, first.ownership);
	assert.equal(first.ownership.isCurrentLifecycle(), false);
	assert.equal(replacement.ownership.isCurrentLifecycle(), true);
	assert.deepEqual(replacement.ownership.acquire("new-session", "saved-default"), { kind: "busy", resource: "saved-default", key: "saved-default" });
	if (held.kind === "acquired") held.lease.release();
	assert.equal(replacement.ownership.acquire("new-session", "saved-default").kind, "acquired");
});

test("preference resets invalidate snapshots but never force-release an active ownership lease", async () => {
	const runtime = createLogicalRuntime({ trusted: true });
	const before = runtime.admit();
	assert.ok(before);
	assert.equal(runtime.publishCompressorProvider(before, "luna-6", "openai"), true);
	const acquired = runtime.ownership.acquire("session", "defaults");
	assert.equal(acquired.kind, "acquired");
	runtime.resetPreferences();
	assert.equal(runtime.publishCompressorProvider(before, "luna-6", "openai"), false);
	assert.deepEqual(runtime.ownership.acquire("session", "defaults"), { kind: "busy", resource: "execution-session", key: "session" });
	if (acquired.kind === "acquired") acquired.lease.release();
	assert.equal(runtime.ownership.acquire("session", "defaults").kind, "acquired");

	let releaseInner: (() => void) | undefined;
	const entered = new Promise<void>((resolve) => { releaseInner = resolve; });
	const operation = executeWithRecoveryOwnership(runtime.ownership, "held", "shared", async () => entered);
	await Promise.resolve();
	runtime.resetPreferences();
	assert.equal(runtime.ownership.acquire("held", "shared").kind, "busy");
	releaseInner?.();
	assert.equal((await operation).kind, "completed");
	assert.equal(runtime.ownership.acquire("held", "shared").kind, "acquired");
});


test("main recovery matches only rated active routes and uses routine as its minimum", () => {
	const runtime = createLogicalRuntime({ trusted: true, projectConfig: policyWithSharedRoute() });
	const physical = { provider: "openai", model: "gpt-6-luna" };
	assert.deepEqual(runtime.recoveryCategory(physical, "minimal"), { kind: "unmatched", reason: "has no rating at this thinking level" });
	assert.deepEqual(runtime.recoveryCategory(physical, undefined), { kind: "unmatched", reason: "has no rating at this thinking level" });
	assert.deepEqual(runtime.recoveryCategory(physical, "max", "another"), { kind: "unmatched", reason: "matches several definitions without a trusted identity" });
	assert.deepEqual(runtime.recoveryCategory(physical, "max", "luna-6"), { kind: "matched", category: "routine" });
	assert.deepEqual(runtime.recoveryCategory(physical, "max", "shared-alias"), { kind: "matched", category: "critical" });
	assert.deepEqual(runtime.recoveryCategory(physical, "high", "shared-alias"), { kind: "matched", category: "routine" });
	assert.deepEqual(runtime.recoveryCategory({ provider: "elsewhere", model: physical.model }, "max"), { kind: "unmatched", reason: "is not in the active pool" });
	const restricted = createLogicalRuntime({ trusted: true, projectConfig: { router: { minimumRatings: { auxiliary: 33 } } } });
	assert.deepEqual(restricted.recoveryCategory(physical, "max"), { kind: "matched", category: "routine" });
	assert.deepEqual(restricted.recoveryCategory({ provider: "google", model: "gemini-4-neon" }, "high"), { kind: "matched", category: "critical" });
});

test("history adopts only known categories and leaves older records absent", () => {
	const fixtures = [
		{ sanitize: sanitizeThreadRecord, record: { id: "t1", name: "test", type: "general", status: "failed", createdAt: 1, updatedAt: 2 }, note: "thread t1: ignoring category (string)" },
		{ sanitize: sanitizeEpisodeRecord, record: { id: "t1.e1", threadId: "t1", task: "test", status: "ok", file: "/tmp/episode.md", createdAt: 1 }, note: "episode t1.e1: ignoring category (string)" },
	];
	for (const { sanitize, record, note } of fixtures) {
		const repairs: string[] = [];
		const old = sanitize(record, repairs);
		assert.ok(old);
		assert.equal(Object.hasOwn(old, "category"), false);
		assert.deepEqual(repairs, []);
		assert.equal(sanitize({ ...record, category: "demanding" }, repairs)?.category, "demanding");
		assert.deepEqual(repairs, []);
		assert.deepEqual(sanitize({ ...record, category: "invented" }, repairs), old);
		assert.deepEqual(repairs, [note]);
	}
});

test("category choices contain rendering errors and warn once per session", (t) => {
	const runtime = createLogicalRuntime({ trusted: true });
	const notices: string[] = [];
	const logs = t.mock.method(console, "warn", () => {});
	const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
	const ctx = {
		hasUI: true, ui: { notify: (message: string) => notices.push(message) },
		modelRegistry: { find: () => undefined },
	} as unknown as ExtensionContext;
	let active = true;
	let fail = false;
	const pi = { on: (name: string, fn: (event: any, ctx: ExtensionContext) => any) => handlers.set(name, fn) } as unknown as ExtensionAPI;
	const getRuntime = () => fail ? { ...runtime, selectCategory() { throw new Error("fixture render failure"); } } : runtime;
	registerCategoryChoices(pi, getRuntime, () => active);
	const context = handlers.get("context")!;
	const turnEnd = handlers.get("turn_end")!;
	const reset = () => handlers.get("session_start")!({}, ctx);
	const event = { messages: [] };
	const message = context(event, ctx)?.messages[0];
	assert.equal(message?.customType, CATEGORY_CHOICES_TYPE);
	assert.deepEqual(notices, []);
	assert.equal(context({ messages: [message] }, ctx), undefined);
	const toolTurn = { outcome: "completed", toolResults: [{}], entries: [], context: { contextMessages: [] } };
	assert.deepEqual(turnEnd(toolTurn, ctx), { entries: [{ type: "custom_message", customType: CATEGORY_CHOICES_TYPE, content: message.content, display: false }] });
	assert.equal(turnEnd({ ...toolTurn, context: { contextMessages: [message] } }, ctx), undefined);
	for (const outcome of ["error", "aborted"]) assert.equal(turnEnd({ ...toolTurn, outcome }, ctx), undefined);
	assert.equal(turnEnd({ ...toolTurn, toolResults: [] }, ctx), undefined);
	active = false;
	assert.equal(context(event, ctx), undefined);
	assert.equal(turnEnd(toolTurn, ctx), undefined);
	assert.deepEqual(context({ messages: [{ role: "user", content: "Keep this" }, message] }, ctx)?.messages, [{ role: "user", content: "Keep this" }]);
	active = true;
	fail = true;
	assert.equal(context(event, ctx), undefined);
	assert.equal(turnEnd(toolTurn, ctx), undefined);
	const notice = "slate: could not show the current model choices to the orchestrator. Work can continue.";
	assert.deepEqual(notices, [notice]);
	reset();
	assert.equal(turnEnd(toolTurn, ctx), undefined);
	assert.deepEqual(notices, [notice, notice]);
	reset();
	const brokenUi = { ...ctx, ui: { notify() { throw new Error("fixture notice failure"); } } } as unknown as ExtensionContext;
	assert.equal(context(event, brokenUi), undefined);
	assert.equal(logs.mock.calls[0]?.arguments[0], notice);
	reset();
	logs.mock.mockImplementation(() => { throw new Error("fixture console failure"); });
	assert.equal(turnEnd(toolTurn, { ...ctx, hasUI: false } as ExtensionContext), undefined);
});

test("session mechanics preserve opening baseline on both axes", () => {
	const baseline = captureSessionBaseline({ model: { provider: "p", id: "opened" }, thinkingLevel: "medium" });
	assert.deepEqual(decideModelSwitch({ planned: "p/action", current: "p/opened", baseline }), { kind: "switch", spec: "p/action", source: "plan" });
	assert.deepEqual(decideModelSwitch({ current: "p/action", baseline }), { kind: "switch", spec: "p/opened", source: "revert" });
	assert.deepEqual(decideModelSwitch({ current: "p/action", baseline, failoverHeld: true }), { kind: "keep", reason: "failover-held" });
	assert.deepEqual(decideEffortSwitch({ current: "high", baseline }), { kind: "switch", level: "medium", source: "revert" });
	assert.equal(planSessionOpen({ provider: "p", model: "opened" }).model, "p/opened");
});

test("session normalization fails closed and covers every keep and switch decision", () => {
	assert.deepEqual(captureSessionBaseline({}), {});
	assert.deepEqual(captureSessionBaseline({ model: { provider: 7, id: "model" }, thinkingLevel: "invented" }), {});
	assert.deepEqual(captureSessionBaseline({ model: { provider: "p", id: 7 }, thinkingLevel: "high" }), { effort: "high" });
	const baseline = captureSessionBaseline({ model: { provider: "p", id: "base" }, thinkingLevel: "medium" });
	assert.deepEqual(decideModelSwitch({ planned: "p/live", current: "p/live", baseline }), { kind: "keep", reason: "already-current" });
	assert.deepEqual(decideModelSwitch({ current: "p/base", baseline }), { kind: "keep", reason: "already-current" });
	assert.deepEqual(decideModelSwitch({ current: "p/live" }), { kind: "keep", reason: "no-baseline" });
	assert.deepEqual(decideModelSwitch({ planned: "", current: "p/live", baseline }), { kind: "switch", spec: "p/base", source: "revert" });
	assert.deepEqual(decideEffortSwitch({ current: "medium", baseline }), { kind: "keep", reason: "already-current" });
	assert.deepEqual(decideEffortSwitch({ planned: "high", current: "low", baseline }), { kind: "switch", level: "high", source: "plan" });
	assert.deepEqual(decideEffortSwitch({ current: "low" }), { kind: "keep", reason: "no-baseline" });
	assert.deepEqual(planSessionOpen(undefined), {});
});

test("blocked runtime surfaces remain inert and remember no compressor", () => {
	const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: { compressor: { models: [] } } } });
	assert.deepEqual(runtime.planCompressor({ providers: {}, compressorIndex: 0, resetEpoch: 0 }), []);
	assert.equal(runtime.publishCompressorProvider({ sequence: 1, resetEpoch: 0, snapshot: { providers: {}, compressorIndex: 0, resetEpoch: 0 } } as never, "luna-6", "openai"), false);
	assert.equal(runtime.publishCompressor({} as never, 0), false);
	runtime.resetPreferences();
});

test("logical action history preserves every resolver-accepted name and rejects malformed values", () => {
	const longName = `m${"x".repeat(200)}`;
	const longRuntime = createLogicalRuntime({
		trusted: true,
		projectConfig: { router: { models: { add: [{ model: longName, capabilityRating: 50, effort: "high", costRating: 50, preferredProvider: "p", providers: { p: "exact/id" }, guidelines: [], cautions: [] }] } } },
	});
	assert.equal(longRuntime.policy?.definitions[longName]?.model, longName, "the resolver accepts the 201-character name");
	const physical = {
		id: "t1.e1", threadId: "t1", task: "work", status: "ok", file: "/tmp/e.md",
		logicalModel: longName, requestedModel: "openai/gpt-6.1-sol", requestedEffort: "high",
		model: "openai/gpt-6.1-sol", effort: "high", createdAt: 1,
	};
	const repairs: string[] = [];
	assert.deepEqual(sanitizeEpisodeRecord(physical, repairs), physical);
	assert.deepEqual(repairs, []);
	const legacy = sanitizeEpisodeRecord({ id: "t2.e1", threadId: "t2", task: "old", status: "ok", file: "/tmp/old.md", createdAt: 2 }, []);
	assert.ok(legacy);
	assert.equal("logicalModel" in legacy, false);
	for (const value of ["", "bad/name", "UPPER", 7]) {
		const rejectedRepairs: string[] = [];
		const rejected = sanitizeEpisodeRecord({ ...physical, logicalModel: value }, rejectedRepairs);
		assert.equal(rejected?.logicalModel, undefined);
		assert.match(rejectedRepairs.join("\n"), /ignoring logicalModel/);
		assert.equal(rejected?.model, physical.model);
	}
});
