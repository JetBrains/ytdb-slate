import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTask } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { SlateStore, type ThreadRecord } from "../extension/state.ts";
import { ThreadManager } from "../extension/threads.ts";
import type { WorkerRequestContract } from "../extension/worker.ts";
import { bindFakeWorkerRequest } from "./worker-request-contract-fixture.ts";

async function within<T>(promise: Promise<T>, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(message)), 500);
	});
	try { return await Promise.race([promise, deadline]); }
	finally { clearTimeout(timer); }
}

const opts = { timeLimitMinutes: 30, type: "general" as const, model: "luna-6", effort: "max", reason: "Check slot state", task: "Check state", description: "Check the worker" };

function launch(t: TestContext, maxConcurrent = 1, recover = false, clock?: ConstructorParameters<typeof ThreadManager>[7]) {
	const cwd = mkdtempSync(join(tmpdir(), "slate-panel-state."));
	const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
	const model = (provider: string, id: string) => ({ provider, id, reasoning: true, thinkingLevelMap: { max: "max" } });
	const runtime = createLogicalRuntime({
		trusted: true,
		projectConfig: { router: { models: { replace: [{
			model: "luna-6", preferredProvider: "test", providers: { test: "worker", ...(recover ? { backup: "worker-2" } : {}) },
		}] } } },
	});
	const ctx = {
		cwd, sessionManager: { getSessionId: () => "thread-panel" },
		modelRegistry: {
			find: (provider: string, id: string) => (provider === "test" && id === "worker" || recover && provider === "backup" && id === "worker-2") ? model(provider, id) : undefined,
			hasConfiguredAuth: () => true,
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-only" }),
		},
	} as unknown as ExtensionContext;
	const manager = new ThreadManager(store, {
		maxConcurrent, workflow: { asyncThreadScheduling: true, followUpIssues: false, routingRecommendations: false },
	}, undefined, runtime, { enabled: true, maxRetries: 0, baseDelayMs: 0 }, {}, undefined, clock);
	const internals = manager as unknown as {
		live: Map<string, unknown>;
		openWorkerFor(args: { thread: ThreadRecord; requestContract: WorkerRequestContract }): Promise<unknown>;
		semaphore: { release(): void; waiters: unknown[] };
	};
	const opened: string[] = [];
	const gates = new Map<string, () => void>();
	const end = (id: string) => {
		const release = gates.get(id);
		assert.ok(release, `worker ${id} reached its prompt`);
		gates.delete(id);
		release();
	};
	internals.openWorkerFor = async ({ thread, requestContract }) => {
		const listeners = new Set<(event: unknown) => void>();
		const messages: unknown[] = [];
		const session = {
			messages, model: model("test", "worker"), thinkingLevel: "max", sessionFile: undefined,
			getContextUsage: () => undefined,
			async setModel(next: ReturnType<typeof model>) { session.model = next; },
			setThinkingLevel(level: string) { session.thinkingLevel = level; },
			subscribe(fn: (event: unknown) => void) { listeners.add(fn); return () => listeners.delete(fn); },
			dispose() {},
			async abort() { gates.get(thread.id)?.(); },
			async prompt() {
				await new Promise<void>(resolve => gates.set(thread.id, resolve));
				gates.delete(thread.id);
				const failure = recover && session.model.provider === "test";
				if (failure) {
					for (const event of [
						{ type: "agent_end", willRetry: true },
						{ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 0, errorMessage: "temporary timeout" },
						{ type: "agent_end", willRetry: false },
						{ type: "auto_retry_end", success: false, attempt: 1 },
					]) for (const fn of listeners) fn(event);
				}
				const message = { role: "assistant", stopReason: failure ? "error" : "stop",
					errorMessage: failure ? "temporary timeout" : undefined, content: failure ? [] : [{ type: "text", text: "done" }] };
				messages.push(message);
				for (const fn of listeners) fn({ type: "message_end", message });
			},
		};
		bindFakeWorkerRequest(session, requestContract);
		internals.live.set(thread.id, session);
		opened.push(thread.id);
		return { session, baseline: {} };
	};
	t.after(async () => {
		for (const release of gates.values()) release();
		try { await within(manager.disposeAll(), "manager cleanup did not settle"); }
		finally { rmSync(cwd, { recursive: true, force: true }); }
	});
	return { manager, internals, store, ctx, opened, end, holding: (id: string) => gates.has(id),
		start: (signal?: AbortSignal, description = opts.description) => manager.dispatchWithStart({ ...opts, description,
			...(recover ? { model: undefined, effort: undefined, category: "auxiliary" } : {}) }, ctx, signal),
		independent: () => manager.dispatchIndependent(opts, ctx) };
}
test("occupancy uses the generated thread name when there is no description", { timeout: 3000 }, async (t) => {
	const f = launch(t);
	const work = f.start(undefined, "");
	const id = await work.start;
	const record = f.store.threads.get(id!);
	assert.ok(record?.name);
	assert.equal(f.manager.occupancy().running[0]?.label, record.name);
	f.end(id!);
	await work.terminal;
});

test("occupancy follows the action clock through the warning and spare time", { timeout: 3000 }, async t => {
	let now = 0;
	let deadline: { at: number; run: () => void } | undefined;
	const f = launch(t, 1, false, {
		now: () => now,
		schedule(run, ms) {
			const next = { at: now + ms, run };
			deadline = next;
			return () => { if (deadline === next) deadline = undefined; };
		},
	});
	const at = (ms: number) => {
		now = ms;
		if (deadline && deadline.at <= ms) deadline.run();
		return f.manager.occupancy().running[0]?.timeColor;
	};
	const work = f.start();
	assert.equal(await work.start, "t1");
	assert.equal(at(0), undefined);
	assert.equal(at(30 * 48_000 - 1), undefined);
	assert.equal(at(30 * 48_000), "warning");
	assert.equal(at(30 * 60_000), "error");
	assert.equal(at(30 * 60_000 + 299_999), "error");
	f.end("t1");
	await work.terminal;
	assert.deepEqual(f.manager.occupancy(), { running: [], waiting: 0 });
});

const ids = (manager: ThreadManager) => manager.occupancy().running.map(t => t.id);

test("blocking and independent stopped waiters do not count or open", { timeout: 3000 }, async (t) => {
	const f = launch(t);
	const first = f.start();
	assert.equal(await first.start, "t1");
	const entry = f.manager.occupancy().running[0]!;
	assert.equal(entry.label, "Check the worker");
	assert.equal(entry.finalTimeMs, undefined);
	assert.ok(entry.started <= performance.now());
	assert.equal(f.manager.occupancy().waiting, 0);

	const stop = new AbortController();
	const blocking = f.start(stop.signal);
	await nextTask();
	assert.equal(f.manager.occupancy().waiting, 1);
	const independent = await f.independent();
	assert.equal(f.manager.occupancy().waiting, 2);
	f.manager.stopIndependent(independent.id);
	assert.equal(f.manager.occupancy().waiting, 1);
	await assert.rejects(independent.terminal, /cancelled/u);
	stop.abort();
	assert.equal(f.internals.semaphore.waiters.length, 1);
	assert.equal(f.manager.occupancy().waiting, 0);
	assert.deepEqual(ids(f.manager), ["t1"]);
	const next = f.start();
	await nextTask();
	assert.equal(f.manager.occupancy().waiting, 1);
	f.end("t1");
	assert.equal(await next.start, "t4");
	assert.equal(f.manager.occupancy().waiting, 0);
	assert.deepEqual(ids(f.manager), ["t4"]);
	assert.ok(f.manager.occupancy().running[0]!.started >= entry.started);
	await first.terminal;
	await assert.rejects(blocking.terminal, /cancelled before/u);
	assert.deepEqual(f.opened, ["t1", "t4"]);
	f.end("t4");
	await next.terminal;
	assert.deepEqual(f.manager.occupancy(), { running: [], waiting: 0 });
});

test("stop between slot transfer and the stop check never opens the admitted worker", { timeout: 3000 }, async (t) => {
	const f = launch(t);
	const first = f.start();
	await first.start;
	const stop = new AbortController();
	const second = f.start(stop.signal);
	await nextTask();
	assert.equal(f.manager.occupancy().waiting, 1);
	const release = f.internals.semaphore.release.bind(f.internals.semaphore);
	t.mock.method(f.internals.semaphore, "release", () => {
		release();
		stop.abort();
	});
	f.end("t1");
	await first.terminal;
	await assert.rejects(second.terminal, /cancelled before/u);
	assert.deepEqual(f.opened, ["t1"]);
	assert.deepEqual(f.manager.occupancy(), { running: [], waiting: 0 });
});

test("failed saves do not retain slots and refusal never takes one", { timeout: 3000 }, async (t) => {
	const f = launch(t);
	const a = f.manager.dispatch({ ...opts, task: "" }, f.ctx, undefined);
	await assert.rejects(a, /non-empty/u);
	assert.deepEqual(f.manager.occupancy(), { running: [], waiting: 0 });
	const save = f.store.save.bind(f.store);
	t.mock.method(f.store, "save", () => {
		if (f.store.threads.get("t1")?.status === "running") {
			assert.deepEqual(ids(f.manager), ["t1"]);
			throw new Error("running save fixture");
		}
		if (f.store.threads.get("t2")?.status === "successful") {
			assert.deepEqual(ids(f.manager), ["t2"]);
			throw new Error("terminal save fixture");
		}
		save();
	});
	await assert.rejects(f.start().terminal, /running save fixture/u);
	assert.deepEqual(f.manager.occupancy(), { running: [], waiting: 0 });
	const last = f.start();
	assert.equal(await within(last.start, "the next worker did not receive the slot"), "t2");
	f.end("t2");
	await assert.rejects(last.terminal, /terminal save fixture/u);
	assert.deepEqual(f.manager.occupancy(), { running: [], waiting: 0 });
});

test("worker recovery keeps the selected model and slot start", { timeout: 3000 }, async (t) => {
	const f = launch(t, 1, true);
	const work = f.start();
	assert.equal(await work.start, "t1");
	const original = f.manager.occupancy().running[0]!;
	f.end("t1");
	while (!f.holding("t1")) {
		if (await Promise.race([nextTask(false), work.terminal.then(() => true)])) assert.fail("No backup prompt");
	}
	assert.equal(f.manager.liveFailoverModel("t1"), "backup/worker-2");
	assert.deepEqual(f.manager.occupancy().running, [original]);
	f.end("t1");
	assert.equal((await work.terminal).episode.model, "backup/worker-2");
	assert.deepEqual(ids(f.manager), []);
});

test("snapshot contains more than eight slots in acceptance order and retires immediately", { timeout: 4000 }, async (t) => {
	const f = launch(t, 12);
	const actions = Array.from({ length: 12 }, () => f.start());
	const accepted = await Promise.all(actions.map(a => a.start));
	assert.deepEqual(accepted, Array.from({ length: 12 }, (_, i) => `t${i + 1}`));
	assert.deepEqual(ids(f.manager), accepted);
	const old = f.manager.occupancy();
	f.end("t3");
	await actions[2]!.terminal;
	assert.deepEqual(ids(f.manager), accepted.filter(id => id !== "t3"));
	assert.deepEqual(old.running.map(t => t.id), accepted);
	const teardown = f.manager.disposeAll();
	assert.deepEqual(f.manager.occupancy(), { running: [], waiting: 0 });
	await teardown;
	await Promise.allSettled(actions.map(a => a.terminal));
	assert.deepEqual(f.manager.occupancy(), { running: [], waiting: 0 });
});
