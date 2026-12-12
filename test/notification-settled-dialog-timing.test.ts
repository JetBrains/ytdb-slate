import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
	ModelRuntime, SessionManager, SettingsManager, createAgentSessionFromServices, createAgentSessionRuntime,
	createAgentSessionServices, type CreateAgentSessionRuntimeFactory, type ExtensionFactory,
	type ExtensionUIContext, type TerminalInputHandler,
} from "@earendil-works/pi-coding-agent";
import { bindNotificationSettings } from "../extension/notification-config.ts";
import { registerNotificationEvents } from "../extension/notification-events.ts";

const minimumDelayMs = 30, deadlineMs = 3000;
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}
async function within<T>(promise: Promise<T>): Promise<T> {
	let timer!: NodeJS.Timeout;
	try {
		return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error("settled dialog test deadline")), deadlineMs);
		})]);
	} finally { clearTimeout(timer); }
}
const flush = () => within(new Promise<void>((resolve) => setImmediate(resolve)));

// Pi emits the policy events. The fixture supplies the provider, host hooks, clock and delivery.
async function live(t: TestContext, realTimers = false, fixture: {
	threadTurns?: number[];
	overlap?: boolean;
	omitFirstTurn?: boolean;
	hideFailureText?: boolean;
	failBeforeTurnReport?: boolean;
	startupRun?: "isolated" | "overlap" | "settled";
	reloadRun?: "isolated" | "overlap";
} = {}) {
	const root = mkdtempSync(join(tmpdir(), "slate-settled-dialog-")), agent = join(root, "agent");
	mkdirSync(agent);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	let time = 0, calls = 0, failNext = false, recordSettlementArm = false;
	let factories = 0;
	let held: ReturnType<typeof deferred<void>> | undefined, heldFailure: typeof held;
	let settling: { entered: ReturnType<typeof deferred<void>>; wait: ReturnType<typeof deferred<void>> } | undefined;
	const providerEntered = deferred<void>(), failureEntered = deferred<void>();
	const authEntered = deferred<void>(), authRelease = deferred<void>();
	const endEntered = deferred<void>(), endRelease = deferred<void>();
	const beforeLoopEntered = deferred<void>(), beforeLoopRelease = deferred<void>();
	let startupPrompt: Promise<void> | undefined;
	const startupSettled = deferred<void>();
	const trace: Array<{ event: string; at: number }> = [];
	const now = () => realTimers ? performance.now() : time;
	const deliveries: Array<{ title: string; body: string; at: number }> = [];
	const delivered = deferred<void>();
	const timers = new Set<{ at: number; callback: () => void }>();
	const inputs = new Set<TerminalInputHandler>();
	const dialogs = new Set<ReturnType<typeof deferred<boolean>>>();
	const errors: unknown[] = [];
	const modelRuntime = await within(ModelRuntime.create({ authPath: join(agent, "auth.json"), modelsPath: null,
		modelsStorePath: join(agent, "models.json"), allowModelNetwork: false, refreshOnCreate: false }));
	modelRuntime.registerProvider("settled-dialog-offline", {
		api: "settled-dialog-api", apiKey: "fixture", baseUrl: "http://127.0.0.1:9",
		models: [{ id: "main", name: "main", reasoning: false, input: ["text"], contextWindow: 100_000,
			maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		streamSimple(model) {
			calls++;
			const failure = failNext; failNext = false;
			const gate = failure ? heldFailure : held;
			const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
				content: [{ type: "text", text: "completed deterministic response" }],
				stopReason: failure ? "error" : "stop", ...(failure ? { errorMessage: "429 rate limit" } : {}), timestamp: 1,
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
			const stream = createAssistantMessageEventStream();
			void (async () => {
				if (gate) { (failure ? failureEntered : providerEntered).resolve(); await gate.promise; }
				if (failure) stream.push({ type: "error", reason: "error", error: message });
				else {
					if (fixture.threadTurns?.includes(calls)) {
						stream.push({ type: "start", partial: message });
						stream.push({ type: "text_start", contentIndex: 0, partial: message });
						stream.push({ type: "text_delta", contentIndex: 0, delta: "completed deterministic response", partial: message });
					}
					stream.push({ type: "done", reason: "stop", message });
				}
				stream.end();
			})();
			return stream;
		},
	});
	if (fixture.overlap || fixture.startupRun === "overlap" || fixture.reloadRun === "overlap") {
		modelRuntime.hasConfiguredAuth = () => false;
		modelRuntime.checkAuth = async () => {
			authEntered.resolve(); await authRelease.promise;
			return { type: "api_key" };
		};
	}
	const config = {};
	bindNotificationSettings(config, { minimumDelayMs, native: true, terminal: false, bell: false }, undefined, assert.fail);
	const extension: ExtensionFactory = (pi) => {
		const instance = ++factories;
		const record = (event: string) => () => { trace.push({ event, at: now() }); };
		const queueContinuation = async () => {
			pi.sendMessage({ customType: "queued-probe", content: "continue", display: false },
				{ triggerTurn: true, deliverAs: "followUp" });
			endEntered.resolve(); await endRelease.promise;
		};
		const events = registerNotificationEvents(pi, {
			currentLifecycle: () => true, recovering: () => false,
			channels: [{ name: "native", prepare: async (text) => () => {
				deliveries.push({ title: text.title, body: text.body, at: now() }); delivered.resolve();
			} }],
			now: () => {
				const at = now();
				if (recordSettlementArm) {
					trace.push({ event: "settled_timer_arm", at }); recordSettlementArm = false;
				}
				return at;
			},
			...(realTimers ? {} : { schedule: (delay: number, callback: () => void) => {
				const timer = { at: time + delay, callback }; timers.add(timer);
				return () => { timers.delete(timer); };
			} }),
		});
		if (fixture.startupRun) pi.on("session_start", async () => {
			const session = startupSession!;
			if (fixture.startupRun === "overlap") {
				startupPrompt = session.prompt("wait in startup preflight");
				await within(authEntered.promise);
			}
			pi.sendMessage({ customType: "startup-probe", content: "start A", display: false }, { triggerTurn: true });
			await within(endEntered.promise);
			if (fixture.startupRun === "settled") {
				endRelease.resolve(); await within(startupSettled.promise);
			}
		});
		pi.on("session_start", (_event, ctx) => {
			if (fixture.reloadRun) record(`session_start:${ctx.isIdle() ? "idle" : "active"}:${ctx.signal ? "loop" : "no-loop"}`)();
			events.retire(); events.start(config, ctx);
		});
		pi.on("session_shutdown", events.retire);
		// Pi keeps the session and its requests across a reload. Only the extension instance changes.
		if (fixture.reloadRun) pi.on("session_shutdown", async (event) => {
			if (event.reason !== "reload" || instance !== 1) return;
			if (fixture.reloadRun === "overlap") {
				startupPrompt = startupSession!.prompt("wait in reload preflight");
				await within(authEntered.promise);
			}
			pi.sendMessage({ customType: "reload-probe", content: "start A", display: false }, { triggerTurn: true });
			await within(endEntered.promise);
		});
		// The first dispatcher clock read during settlement supplies the timer arm time.
		pi.on("agent_settled", () => { recordSettlementArm = true; });
		events.registerSettlement();
		pi.on("before_agent_start", async (event) => {
			record(`prepare:${event.messageType}`)();
			if ((fixture.startupRun ?? fixture.reloadRun) === "overlap" && event.messageType === "user" && calls === 1) {
				beforeLoopEntered.resolve(); await within(beforeLoopRelease.promise);
			}
		});
		pi.on("agent_start", record("agent_start"));
		pi.on("turn_start", record("turn_start"));
		pi.on("turn_end", record("turn_end"));
		pi.on("message_update", record("message_update"));
		pi.on("message_end", (event) => {
			if (event.message.role !== "assistant") return;
			if (fixture.threadTurns?.includes(calls)) return { message: { ...event.message, content: [
				{ type: "toolCall" as const, name: "thread", id: `fixture-${calls}`, arguments: {} },
			] } };
			if (fixture.hideFailureText && event.message.stopReason === "error") return { message: { ...event.message, content: [] } };
			return undefined;
		});
		pi.on("agent_end", async () => {
			record("agent_end")();
			// The loop signal stays live while this handler waits.
			if ((fixture.overlap || fixture.startupRun || fixture.reloadRun === "isolated") && calls === 1) await queueContinuation();
		});
		pi.on("agent_before_settle", async () => {
			trace.push({ event: "agent_before_settle", at: now() });
			const gate = settling;
			if (gate) { gate.entered.resolve(); await gate.wait.promise; }
			// No loop signal is live while this handler waits.
			if (fixture.reloadRun === "overlap" && calls === 1) await queueContinuation();
		});
		pi.on("agent_settled", (_event, ctx) => {
			if (ctx.signal) record("settled_live_signal")();
			recordSettlementArm = false; trace.push({ event: "agent_settled", at: now() });
			if (fixture.startupRun || fixture.reloadRun) startupSettled.resolve();
		});
		pi.on("ui_prompt_start", record("ui_prompt_start"));
		pi.on("ui_prompt_end", record("ui_prompt_end"));
		pi.on("input", record("input"));
		pi.registerCommand("timing-dialog", { description: "Open the test confirmation dialog", handler: async (_args, ctx) => {
			await ctx.ui.confirm("Timing confirmation", "Keep this dialog open for the test");
		} });
	};
	let startupSession: Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"] | undefined;
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime,
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false },
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } }, { projectTrusted: true }),
			resourceLoaderOptions: { noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true,
				noThemes: true, extensionFactories: [extension] },
		});
		const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent,
			model: modelRuntime.getModel("settled-dialog-offline", "main"), thinkingLevel: "off", noTools: "all" });
		const previous = created.session.agent.finishTurn;
		if (fixture.threadTurns) created.session.agent.finishTurn = async (turn, signal) => {
			if (fixture.failBeforeTurnReport && calls === 1) {
				created.session.agent.followUp({ role: "user", content: "continue", timestamp: 1 });
				throw new Error("429 rate limit");
			}
			const result = await previous?.(turn, signal);
			return fixture.threadTurns?.includes(calls) ? { action: "end" } : result || undefined;
		};
		if (fixture.omitFirstTurn) {
			const session = created.session as unknown as { _findPersistedMessageEntryId(message: { role: string }): string | undefined };
			const find = session._findPersistedMessageEntryId.bind(session);
			let omitted = false;
			t.mock.method(session, "_findPersistedMessageEntryId", (message: { role: string }) => {
				if (!omitted && calls === 1 && message.role === "assistant") { omitted = true; return undefined; }
				return find(message);
			});
		}
		startupSession = created.session;
		await created.session.bindExtensions({ mode: "tui", uiContext: {
			notify: assert.fail, setWidget() {}, setStatus() {},
			onTerminalInput(handler: TerminalInputHandler) { inputs.add(handler); return () => { inputs.delete(handler); }; },
			confirm() {
				const gate = deferred<boolean>(); dialogs.add(gate);
				return gate.promise.finally(() => { dialogs.delete(gate); });
			},
		} as unknown as ExtensionUIContext });
		return { ...created, services, diagnostics: services.diagnostics };
	};
	const runtime = await within(createAgentSessionRuntime(createRuntime, { cwd: root, agentDir: agent, sessionManager: SessionManager.inMemory(root) }));
	const unsubscribeErrors = runtime.session.extensionRunner.onError((error) => { errors.push(error); });
	const unsubscribe = runtime.session.subscribe((event) => {
		if (event.type === "auto_retry_start") trace.push({ event: event.type, at: now() });
		if (fixture.failBeforeTurnReport && event.type === "message_end" && event.message.role === "assistant") {
			trace.push({ event: `finalized:${event.message.content.map((block) => block.type === "text" ? block.text : block.type).join("")}`, at: now() });
		}
	});
	t.after(async () => {
		held?.resolve(); heldFailure?.resolve(); settling?.wait.resolve();
		authRelease.resolve(); endRelease.resolve(); beforeLoopRelease.resolve();
		await within(startupPrompt ?? Promise.resolve());
		for (const gate of dialogs) gate.resolve(false);
		await within(runtime.dispose()); unsubscribe(); unsubscribeErrors();
	});
	t.after(() => {
		if (fixture.omitFirstTurn) {
			assert.equal(errors.length, 1);
			assert.match(JSON.stringify(errors[0]), /turn_end could not resolve the persisted assistant entry ID/);
		} else assert.deepEqual(errors, [], "the real extension handlers must succeed");
	});
	assert.equal(inputs.size, 1);
	const advance = async (amount: number) => {
		assert.equal(realTimers, false); time += amount;
		for (let round = 0; round < 20; round++) {
			const due = [...timers].filter((timer) => timer.at <= time);
			if (due.length === 0) { await flush(); return; }
			for (const timer of due) if (timers.delete(timer)) timer.callback();
			await flush();
		}
		assert.fail("the fake scheduler did not drain");
	};
	const run = async () => {
		const previous = trace.filter((item) => item.event === "agent_settled").length;
		await within(runtime.session.prompt("complete a main run")); await flush();
		assert.equal(trace.filter((item) => item.event === "agent_settled").length, previous + 1);
		assert.equal(runtime.session.isIdle, true);
	};
	const open = async () => {
		const previous = trace.filter((item) => item.event === "ui_prompt_start").length;
		const command = runtime.session.prompt("/timing-dialog"); await flush();
		assert.equal(dialogs.size, 1);
		assert.equal(trace.filter((item) => item.event === "ui_prompt_start").length, previous + 1);
		return { close: async () => {
			const ends = trace.filter((item) => item.event === "ui_prompt_end").length;
			for (const gate of dialogs) gate.resolve(false);
			await within(command); await flush();
			assert.equal(trace.filter((item) => item.event === "ui_prompt_end").length, ends + 1);
		} };
	};
	const key = (data: string) => {
		for (const listener of inputs) assert.equal(listener(data), undefined, "notification observation must not change input");
	};
	return { runtime, deliveries, delivered, trace, timers, dialogs, advance, run, open, key,
		get calls() { return calls; }, get time() { return now(); },
		authEntered, authRelease, endEntered, endRelease, beforeLoopEntered, beforeLoopRelease, startupSettled,
		get startupPrompt() { return startupPrompt; },
		reload: async () => {
			await within(runtime.session.reload());
			// Pi replaces the extension runner. The first listener stays on the outgoing runner.
			runtime.session.extensionRunner.onError((error) => { errors.push(error); });
		},
		holdSettlement: () => {
			settling = { entered: deferred<void>(), wait: deferred<void>() };
			return { entered: settling.entered.promise, release: () => settling?.wait.resolve() };
		},
		holdRetry: (holdFailure = false) => {
			failNext = true; held = deferred<void>(); if (holdFailure) heldFailure = deferred<void>();
			return { entered: providerEntered.promise, release: () => held?.resolve(),
				failureEntered: failureEntered.promise, releaseFailure: () => heldFailure?.resolve() };
		},
	};
}

test("real settlement restarts the full delay on input and delivers each later wait", { timeout: 10_000 }, async (t) => {
	const f = await live(t); await f.run();
	assert.equal(f.calls, 1); assert.equal(f.timers.size, 1);
	assert.equal(f.trace.filter((item) => item.event === "input").length, 1, "the session routes the submitted user prompt");
	await f.advance(minimumDelayMs - 1); assert.equal(f.deliveries.length, 0);
	f.key("x"); await f.advance(minimumDelayMs - 1);
	assert.equal(f.deliveries.length, 0, "a key restarts the full delay");
	await f.advance(1); assert.deepEqual(f.deliveries, [{ title: "Input needed", body: "", at: 59 }]);
	await f.advance(minimumDelayMs * 4); assert.equal(f.deliveries.length, 1, "one settlement sends only once");
	await f.run(); await f.advance(minimumDelayMs); assert.equal(f.deliveries.length, 2);
	const accepted = f.time;
	await f.run(); await f.advance(minimumDelayMs); assert.equal(f.deliveries.length, 3, "a repeat delivers after its own delay");
	assert.equal(f.timers.size, 0, "a completed wait leaves no timer");
	await f.run(); await f.advance(minimumDelayMs - 1); assert.equal(f.deliveries.length, 3);
	await f.advance(1); assert.equal(f.time, accepted + minimumDelayMs * 2); assert.equal(f.deliveries.length, 4);
});

test("a held real pre-settlement handler starts the full run delay only after settlement", { timeout: 10_000 }, async (t) => {
	const f = await live(t), settlement = f.holdSettlement();
	const running = f.runtime.session.prompt("hold the real settlement boundary");
	try {
		await within(settlement.entered); await flush();
		assert.deepEqual(f.trace.filter((item) => item.event === "agent_end"), [{ event: "agent_end", at: 0 }]);
		assert.deepEqual(f.trace.filter((item) => item.event === "agent_before_settle"), [{ event: "agent_before_settle", at: 0 }]);
		assert.equal(f.trace.filter((item) => item.event === "agent_settled").length, 0);
		assert.equal(f.runtime.session.isIdle, false);
		assert.equal(f.timers.size, 0, "agent_end must not arm the run wait");
		await f.advance(minimumDelayMs * 2); assert.deepEqual(f.deliveries, []);
		settlement.release(); await within(running); await flush();
		assert.deepEqual(f.trace.filter((item) => item.event === "agent_settled"), [{ event: "agent_settled", at: 60 }]);
		assert.equal(f.runtime.session.isIdle, true); assert.equal(f.timers.size, 1);
		await f.advance(minimumDelayMs - 1); assert.deepEqual(f.deliveries, []);
		await f.advance(1);
		assert.deepEqual(f.deliveries, [{ title: "Input needed", body: "", at: 90 }]);
		assert.equal(f.timers.size, 0);
	} finally { settlement.release(); await within(running); }
});

test("a second real settled wait delivers shortly after the first", { timeout: 10_000 }, async (t) => {
	const f = await live(t); await f.run(); await f.advance(minimumDelayMs);
	assert.deepEqual(f.deliveries, [{ title: "Input needed", body: "", at: 30 }]);
	await f.advance(1); await f.run();
	await f.advance(minimumDelayMs - 1); assert.equal(f.deliveries.length, 1);
	await f.advance(1);
	assert.deepEqual(f.deliveries, [
		{ title: "Input needed", body: "", at: 30 },
		{ title: "Input needed", body: "", at: 61 },
	]);
	assert.equal(f.timers.size, 0);
	await f.advance(minimumDelayMs * 4); assert.equal(f.deliveries.length, 2);
});

test("real open dialog permits run admission and each wait delivers", { timeout: 10_000 }, async (t) => {
	const f = await live(t); await f.run(); await f.advance(5);
	const dialog = await f.open();
	await f.advance(minimumDelayMs - 5);
	assert.equal(f.dialogs.size, 1); assert.equal(f.deliveries.length, 1, "the run admits while the dialog is open");
	assert.equal(f.deliveries[0]!.at, minimumDelayMs);
	await f.advance(5); assert.equal(f.deliveries.length, 2, "the dialog delivers after its own delay");
	assert.equal(f.timers.size, 0); await dialog.close();
	const next = await f.open(); await f.advance(minimumDelayMs); assert.equal(f.deliveries.length, 3);
	await next.close(); await f.run(); await f.advance(minimumDelayMs);
	assert.equal(f.deliveries.length, 4, "a run delivers shortly after the dialog");
	await f.advance(minimumDelayMs * 2); assert.equal(f.deliveries.length, 4, "completed waits do not repeat");
});

test("closing a real extension confirmation cancels its pending wait before the boundary", { timeout: 10_000 }, async (t) => {
	const f = await live(t), dialog = await f.open();
	assert.equal(f.calls, 0, "an extension command makes no model request");
	await f.advance(minimumDelayMs - 1); await dialog.close();
	assert.equal(f.timers.size, 0, "the close event cancels the pending timer");
	await f.advance(1); await f.advance(minimumDelayMs * 2); assert.deepEqual(f.deliveries, []);
	const next = await f.open(); await f.advance(minimumDelayMs); assert.equal(f.deliveries.length, 1);
	await next.close();
});

test("a real retry at a later clock time preserves the original open dialog deadline without input", { timeout: 10_000 }, async (t) => {
	const f = await live(t), dialog = await f.open(), retry = f.holdRetry(true);
	const running = f.runtime.session.prompt("retry after the fake clock advances");
	try {
		await within(retry.failureEntered); await flush();
		assert.equal(f.calls, 1);
		await f.advance(minimumDelayMs - 1); assert.equal(f.deliveries.length, 0);
		retry.releaseFailure(); await within(retry.entered); await flush();
		assert.equal(f.calls, 2);
		assert.deepEqual(f.trace.filter((item) => item.event === "agent_start").map((item) => item.at), [0, 29]);
		assert.deepEqual(f.trace.filter((item) => item.event === "auto_retry_start"), [{ event: "auto_retry_start", at: 29 }]);
		assert.equal(f.trace.filter((item) => item.event === "agent_settled").length, 0);
		assert.equal(f.runtime.session.isIdle, false); assert.equal(f.dialogs.size, 1);
		await f.advance(1);
		assert.deepEqual(f.deliveries, [{ title: "Input needed", body: "", at: 30 }]);
		assert.equal(f.runtime.session.isIdle, false); assert.equal(f.timers.size, 0);
		await f.advance(minimumDelayMs * 2); assert.equal(f.deliveries.length, 1);
		await dialog.close(); retry.release(); await within(running); await flush();
		assert.equal(f.trace.filter((item) => item.event === "agent_settled").length, 1);
	} finally { retry.releaseFailure(); retry.release(); await within(running); }
});

test("dialog input restarts the delay across a real retry and can notify while the agent is active", { timeout: 10_000 }, async (t) => {
	const f = await live(t), dialog = await f.open(), retry = f.holdRetry();
	const running = f.runtime.session.prompt("retry this deterministic failure");
	try {
		await within(retry.entered); await flush();
		assert.equal(f.calls, 2); assert.ok(f.trace.some((item) => item.event === "auto_retry_start"));
		assert.equal(f.trace.filter((item) => item.event === "agent_start").length, 2, "the retry starts a second agent run");
		assert.equal(f.trace.filter((item) => item.event === "agent_settled").length, 0);
		assert.equal(f.runtime.session.isIdle, false); assert.equal(f.timers.size, 1);
		await f.advance(minimumDelayMs - 1); f.key("\u001b[B");
		await f.advance(minimumDelayMs - 1); assert.equal(f.deliveries.length, 0);
		await f.advance(1); assert.equal(f.deliveries.length, 1);
		assert.equal(f.deliveries[0]!.title, "Input needed"); assert.equal(f.runtime.session.isIdle, false);
		await f.advance(minimumDelayMs * 4); assert.equal(f.deliveries.length, 1, "an open dialog sends only once");
		await dialog.close(); retry.release(); await within(running); await flush();
		assert.equal(f.trace.filter((item) => item.event === "agent_settled").length, 1);
		await f.advance(minimumDelayMs); assert.equal(f.deliveries.length, 2);
		assert.equal(f.deliveries[1]!.title, "Input needed", "successful retry replaces the intermediate error");
	} finally { retry.release(); await within(running); }
});

test("real finalized edit removes streamed text before a qualifying run settles", { timeout: 10_000 }, async (t) => {
	const f = await live(t, false, { threadTurns: [1] });
	await f.run();
	assert.deepEqual(f.trace.map((item) => item.event).filter((name) => name !== "input"), [
		"prepare:user", "agent_start", "turn_start", "message_update", "message_update",
		"turn_end", "agent_end", "agent_before_settle", "agent_settled",
	]);
	assert.equal(f.timers.size, 0, "the edit leaves only the thread call");
	await f.advance(minimumDelayMs); assert.deepEqual(f.deliveries, []);
	await f.run(); assert.equal(f.timers.size, 1, "the next response does not inherit the calls");
});

test("real qualifying settlement leaves an open dialog on its original deadline", { timeout: 10_000 }, async (t) => {
	const f = await live(t, false, { threadTurns: [1] }), settlement = f.holdSettlement();
	const running = f.runtime.session.prompt("hold qualifying settlement");
	try {
		await within(settlement.entered);
		assert.equal(f.timers.size, 0);
		const dialog = await f.open();
		await f.advance(5);
		settlement.release(); await within(running); await flush();
		assert.deepEqual([...f.timers].map(({ at }) => at), [minimumDelayMs], "only the original dialog wait remains");
		await f.advance(minimumDelayMs - 6); assert.deepEqual(f.deliveries, []);
		await f.advance(1);
		assert.deepEqual(f.deliveries, [{ title: "Input needed", body: "", at: minimumDelayMs }]);
		await dialog.close();
	} finally { settlement.release(); await within(running); }
});

test("real retry preserves the wait when a synthetic failure replaces a missing turn report", { timeout: 10_000 }, async (t) => {
	const f = await live(t, false, { threadTurns: [2], failBeforeTurnReport: true });
	await f.run();
	assert.deepEqual(f.trace.map(({ event }) => event).filter((name) => /^(finalized:|turn_end|agent_settled|auto_retry_start)/.test(name)), [
		"finalized:completed deterministic response", "finalized:", "turn_end", "auto_retry_start", "finalized:toolCall", "turn_end", "agent_settled",
	]);
	assert.equal(f.timers.size, 1, "the first finalized response has no matching turn report");
	await f.advance(minimumDelayMs);
	assert.deepEqual(f.deliveries, [{ title: "Input needed", body: "", at: minimumDelayMs }]);
});

test("real retry uses all loops and an omitted turn invalidates the whole run", { timeout: 10_000 }, async (t) => {
	for (const [hideFailureText, omitFirstTurn, wait] of [[false, false, 1], [true, false, 0], [true, true, 1]] as const) {
		const f = await live(t, false, { threadTurns: [2], hideFailureText, omitFirstTurn }), retry = f.holdRetry();
		const running = f.runtime.session.prompt("retry with a qualifying final turn");
		try { await within(retry.entered); } finally { retry.release(); await within(running); }
		const lifecycle = f.trace.map((item) => item.event).filter((name) => /^(prepare|agent_|turn_)/.test(name));
		assert.deepEqual(lifecycle, [
			"prepare:user", "agent_start", "turn_start", ...(omitFirstTurn ? [] : ["turn_end"]), "agent_end",
			"agent_start", "turn_start", "turn_end", "agent_end", "agent_before_settle", "agent_settled",
		]);
		assert.equal(f.timers.size, wait, JSON.stringify({ hideFailureText, omitFirstTurn }));
	}
});

test("a real rejected overlap does not split the run or change either ordinary wait", { timeout: 10_000 }, async (t) => {
	const f = await live(t, false, { overlap: true, threadTurns: [2, 3] });
	const b = assert.rejects(f.runtime.session.prompt("wait in preflight"), /Agent is already processing a prompt/);
	await within(f.authEntered.promise);
	const a = f.runtime.session.sendCustomMessage({ customType: "first-probe", content: "start A", display: false }, { triggerTurn: true });
	try {
		await within(f.endEntered.promise); f.authRelease.resolve(); await within(b);
		assert.equal(f.timers.size, 1, "the rejected request keeps the baseline wait");
		// The continuation of A replaces this wait. Deliver the wait first to read its kind.
		await f.advance(minimumDelayMs);
		assert.deepEqual(f.deliveries.map(({ title }) => title), ["Input needed"], "the rejected request keeps the baseline outcome");
	} finally { f.authRelease.resolve(); f.endRelease.resolve(); await within(a); }
	assert.deepEqual(f.trace.map((item) => item.event).filter((name) => name !== "input" && name !== "message_update"), [
		"prepare:custom", "agent_start", "turn_start", "turn_end", "agent_end",
		"prepare:user", "settled_timer_arm", "settled_live_signal", "agent_settled",
		"agent_start", "turn_start", "turn_end", "agent_end", "agent_before_settle", "settled_timer_arm", "agent_settled",
	]);
	assert.equal(f.timers.size, 1, "the true settlement keeps the baseline wait");
	await f.advance(minimumDelayMs);
	assert.deepEqual(f.deliveries.map(({ title }) => title), ["Input needed", "Input needed"], "overlap does not change the outcome");
	await f.run(); assert.equal(f.timers.size, 0, "an isolated request qualifies after both settlements");
});

test("real startup continuation cannot use the preparation of a held request", { timeout: 10_000 }, async (t) => {
	const f = await live(t, false, { startupRun: "overlap", threadTurns: [2, 3, 4] });
	f.authRelease.resolve(); await within(f.beforeLoopEntered.promise);
	f.endRelease.resolve(); await within(f.startupSettled.promise); await flush();
	assert.deepEqual(f.trace.filter(({ event }) => /^(prepare|agent_start|agent_settled)/.test(event)).map(({ event }) => event), [
		"prepare:custom", "agent_start", "prepare:user", "agent_start", "agent_settled",
	]);
	assert.equal(f.timers.size, 1, "A takes the ordinary path while B is still held");
	f.beforeLoopRelease.resolve(); await within(f.startupPrompt!);
	assert.equal(f.timers.size, 1, "B also takes the ordinary path");
	await f.run(); assert.equal(f.timers.size, 0, "the overlap drains after both settlements");
});

test("real startup continuation restores eligibility after its settlement", { timeout: 10_000 }, async (t) => {
	const f = await live(t, false, { startupRun: "isolated", threadTurns: [2, 3, 4] });
	f.endRelease.resolve(); await within(f.startupSettled.promise); await flush();
	assert.equal(f.calls, 2);
	assert.equal(f.timers.size, 1, "startup evidence cannot qualify from a partial run");
	await f.run(); assert.equal(f.timers.size, 0, "the first isolated request can qualify");
	await f.run(); assert.equal(f.timers.size, 0, "a second isolated request can qualify");
});

test("real startup settlement before installation leaves no outstanding request", { timeout: 10_000 }, async (t) => {
	const f = await live(t, false, { startupRun: "settled", threadTurns: [2, 3] });
	assert.equal(f.calls, 2);
	assert.equal(f.timers.size, 0, "startup had no policy to arm a wait");
	await f.run(); assert.equal(f.timers.size, 0, "a request settled before installation cannot block a later skip");
});

const requests = (f: { trace: Array<{ event: string }> }) => f.trace.map(({ event }) => event)
	.filter((name) => /^(session_start|prepare|agent_start|agent_settled)/.test(name));

test("real reload continuation cannot use the preparation of a held request", { timeout: 10_000 }, async (t) => {
	const f = await live(t, false, { reloadRun: "overlap", threadTurns: [2, 3, 4] });
	await f.reload();
	f.authRelease.resolve(); await within(f.beforeLoopEntered.promise);
	f.endRelease.resolve(); await within(f.startupSettled.promise); await flush();
	assert.deepEqual(requests(f), [
		"session_start:idle:no-loop", "prepare:custom", "agent_start",
		"session_start:active:no-loop", "prepare:user", "agent_start", "agent_settled",
	]);
	assert.equal(f.timers.size, 1, "A showed text before the incoming adapter observed it");
	f.beforeLoopRelease.resolve(); await within(f.startupPrompt!);
	assert.equal(f.timers.size, 1, "B also takes the ordinary path");
	await f.run(); assert.equal(f.timers.size, 0, "the overlap drains after both settlements");
});

test("real reload continuation restores eligibility after its settlement", { timeout: 10_000 }, async (t) => {
	const f = await live(t, false, { reloadRun: "isolated", threadTurns: [2, 3, 4] });
	await f.reload();
	f.endRelease.resolve(); await within(f.startupSettled.promise); await flush();
	assert.deepEqual(requests(f), [
		"session_start:idle:no-loop", "prepare:custom", "agent_start",
		"session_start:active:loop", "agent_start", "agent_settled",
	]);
	assert.equal(f.calls, 2);
	assert.equal(f.timers.size, 1, "the incoming adapter observed only a part of A");
	await f.run(); assert.equal(f.timers.size, 0, "the first isolated request can qualify");
	await f.run(); assert.equal(f.timers.size, 0, "a second isolated request can qualify");
});

test("real settled session reaches delivery through the production timers within a generous deadline", { timeout: 10_000 }, async (t) => {
	const f = await live(t, true); await f.run(); await within(f.delivered.promise);
	const settlement = f.trace.find((item) => item.event === "settled_timer_arm"); assert.ok(settlement);
	assert.equal(f.deliveries.length, 1); assert.equal(f.deliveries[0]!.title, "Input needed");
	assert.ok(f.deliveries[0]!.at - settlement.at >= minimumDelayMs - 1, "production timers respect the delay");
	assert.ok(f.deliveries[0]!.at - settlement.at < deadlineMs, "production delivery stays inside the generous deadline");
});
