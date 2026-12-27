import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MainRetryEvidence } from "../extension/logical-model-adapters.ts";
import extension from "../extension/index.ts";
import { registerNotificationEvents } from "../extension/notification-events.ts";
import { NotificationDispatcher } from "../extension/notification-dispatcher.ts";
import { bindNotificationSettings } from "../extension/notification-config.ts";
import { ThreadManager } from "../extension/threads.ts";
import { registerOrchestratorFailover } from "../extension/failover.ts";
import { createBaseModelTracker } from "../extension/base-model.ts";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";

const spawnRealChild = childProcess.spawn;
type Handler = (event: any, ctx: ExtensionContext) => unknown;
function host(t: TestContext, mode = "tui", state = { orchestratorMode: false, paused: false }) {
	const cwd = mkdtempSync(join(tmpdir(), "slate-notification-events-"));
	const environment = { TMUX: process.env.TMUX, STY: process.env.STY, ZELLIJ: process.env.ZELLIJ };
	delete process.env.TMUX; delete process.env.STY; delete process.env.ZELLIJ;
	t.after(() => {
		for (const [name, value] of Object.entries(environment)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		rmSync(cwd, { recursive: true, force: true });
	});
	const events = new Map<string, Handler[]>(), keys = new Set<(...args: any[]) => unknown>();
	const notices: string[] = [], entries: unknown[] = [], commands = new Map<string, any>();
	let active = ["read"], signal: AbortSignal | undefined;
	const pi = {
		on(name: string, handler: Handler) { events.set(name, [...events.get(name) ?? [], handler]); },
		registerTool() {}, registerToolRenderer() {}, registerCommand(name: string, command: any) { commands.set(name, command); },
		getActiveTools: () => active, setActiveTools: (tools: string[]) => { active = tools; },
		getAllTools: () => ["read"].map((name) => ({ name })), getThinkingLevel: () => "max",
		appendEntry: (...args: unknown[]) => entries.push(args), sendMessage: (...args: unknown[]) => entries.push(args),
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd, mode, hasUI: mode !== "print", get signal() { return signal; }, isIdle: () => true, hasPendingMessages: () => false,
		isProjectTrusted: () => true, model: undefined, modelRegistry: {}, getContextUsage: () => undefined,
		sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined, getEntries: () => [],
			getBranch: () => [{ type: "custom", customType: "slate-state", data: { format: "single-action-v1", threads: [], episodes: [], workerCostUsd: 0, carriedCostUsd: 0, ...state } }] },
		ui: { notify: (text: string) => notices.push(text), setWidget() {}, setStatus() {},
			onTerminalInput(handler: (...args: any[]) => unknown) { keys.add(handler); return () => { keys.delete(handler); }; } },
	} as unknown as ExtensionContext;
	const emit = async (name: string, event: any = {}) => {
		for (const handler of events.get(name) ?? []) {
			const result = await handler(event, ctx);
			if (name === "input" && (result as any)?.action === "handled") return result;
			if (name === "user_bash" && result !== undefined) return result;
		}
		return undefined;
	};
	return { pi, ctx, emit, events, keys, entries, notices, commands, setSignal: (value: AbortSignal | undefined) => { signal = value; } };
}
function spy(t: TestContext, name: "activity" | "retire" | "runStart" | "message" | "settled") {
	return t.mock.method(NotificationDispatcher.prototype, name);
}

test("real factory routes automatic tmux selection in background without writing notification bytes to runner output", { timeout: 5000 }, async (t) => {
	const f = host(t), environment = { PATH: process.env.PATH, TMUX_PANE: process.env.TMUX_PANE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
	const isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	const fixture = mkdtempSync(join(tmpdir(), "slate-tmux-factory-helper-")), bytes: Buffer[] = [];
	t.after(() => rmSync(fixture, { recursive: true, force: true }));
	writeFileSync(join(fixture, "tmux"), "fixture"); chmodSync(join(fixture, "tmux"), 0o755);
	writeFileSync(join(f.ctx.cwd, "tmux"), "project fixture"); chmodSync(join(f.ctx.cwd, "tmux"), 0o755);
	process.env.TMUX = "/tmp/fixture,42,1"; process.env.TMUX_PANE = "%42"; process.env.PATH = [f.ctx.cwd, fixture].join(delimiter);
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
	const originalWrite = process.stdout.write;
	t.mock.method(process.stdout, "write", ((...args: unknown[]) => {
		const buffer = args[0];
		if (Buffer.isBuffer(buffer) && (buffer[0] === 7 || buffer[0] === 27)) {
			bytes.push(Buffer.from(buffer)); (args[1] as () => void)(); return true;
		}
		return Reflect.apply(originalWrite, process.stdout, args);
	}) as typeof process.stdout.write);
	const execute = t.mock.method(childProcess, "execFile", ((...args: unknown[]) => {
		const callback = args[3] as (error: null, stdout: Buffer, stderr: Buffer) => void;
		queueMicrotask(() => callback(null, Buffer.from("1\t0000010\n2\t0001000\n"), Buffer.alloc(0)));
		return Object.assign(new EventEmitter(), { unref() {}, stdin: { destroy() {} }, stdout: { unref() {} }, stderr: { unref() {} }, kill() {} });
	}) as unknown as typeof childProcess.execFile);
	mkdirSync(join(f.ctx.cwd, ".pi"));
	writeFileSync(join(f.ctx.cwd, ".pi", "slate.json"), JSON.stringify({ notifications: { minimumDelayMs: 0, native: false } }));
	try {
		process.env.PI_CODING_AGENT_DIR = join(fixture, "agent");
		mkdirSync(process.env.PI_CODING_AGENT_DIR);
		extension(f.pi); await f.emit("session_start"); await f.emit("ui_prompt_start");
		assert.equal(execute.mock.callCount(), 0); assert.equal(bytes.length, 0, "event handling starts neither query nor write");
		for (let i = 0; i < 100 && bytes.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 5));
		assert.equal(execute.mock.callCount(), 1);
		assert.equal(execute.mock.calls[0]!.arguments[0], join(fixture, "tmux"), "ctx.cwd excludes the competing project helper");
		assert.deepEqual(bytes.map((buffer) => buffer.toString()), ["\x1bPtmux;\x1b\x1b]777;notify;Input needed;\x07\x1b\\", "\x07"]);
		await f.emit("session_shutdown");
	} finally {
		await f.emit("session_shutdown");
		if (isTTY) Object.defineProperty(process.stdout, "isTTY", isTTY); else Reflect.deleteProperty(process.stdout, "isTTY");
		for (const [name, value] of Object.entries(environment)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
	}
});

test("real factory registers native by default with general text and respects project disable", { timeout: 5000 }, async (t) => {
	if (process.platform !== "linux" && process.platform !== "darwin") { t.skip("Requires the Linux or macOS native helper"); return; }
	const f = host(t), helper = mkdtempSync(join(tmpdir(), "slate-native-factory-"));
	const environment = Object.fromEntries(["PATH", "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "PI_CODING_AGENT_DIR"].map((key) => [key, process.env[key]]));
	t.after(() => { for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(helper, { recursive: true, force: true }); });
	writeFileSync(join(helper, "notify-send"), "fixture"); chmodSync(join(helper, "notify-send"), 0o755);
	process.env.PATH = helper; process.env.DISPLAY = ":1"; process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/fake";
	process.env.PI_CODING_AGENT_DIR = join(helper, "agent"); mkdirSync(process.env.PI_CODING_AGENT_DIR);
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "slate.json"), JSON.stringify({ notifications: { detail: "message", minimumDelayMs: 0, terminal: false, bell: false } }));
	const spawn = t.mock.method(childProcess, "spawn", ((..._args: unknown[]) => {
		const child = Object.assign(new EventEmitter(), { unref() {}, kill() { return true; } });
		queueMicrotask(() => { child.emit("spawn"); child.emit("exit", 0); }); return child;
	}) as unknown as typeof childProcess.spawn);
	extension(f.pi); await f.emit("session_start"); await f.emit("agent_start");
	await f.emit("turn_end", { message: { role: "assistant", stopReason: "stop", content: "agent <&> $(code)" }, toolResults: [] }); await f.emit("agent_settled");
	assert.equal(spawn.mock.callCount(), 0, "event handling never spawns a helper");
	for (let i = 0; i < 100 && spawn.mock.callCount() === 0; i++) await new Promise((done) => setTimeout(done, 5));
	assert.equal(spawn.mock.callCount(), 1);
	const call = spawn.mock.calls[0]!.arguments as unknown as [string, string[], childProcess.SpawnOptions];
	const project = f.ctx.cwd.split("/").at(-1);
	if (process.platform === "darwin") {
		assert.equal(call[0], "/usr/bin/osascript");
		assert.deepEqual(call[1], ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", "--", "Input needed", `${project}: …agent <&> $(code)`]);
	} else {
		assert.equal(call[0], join(helper, "notify-send"));
		assert.deepEqual(call[1], ["--app-name=Slate", "--", "Input needed", `${project}: …agent &lt;&amp;&gt; $(code)`]);
	}
	await f.emit("session_shutdown");
	const disabled = host(t); mkdirSync(join(disabled.ctx.cwd, ".pi"));
	writeFileSync(join(disabled.ctx.cwd, ".pi", "slate.json"), JSON.stringify({ notifications: { native: false } }));
	extension(disabled.pi); await disabled.emit("session_start"); await disabled.emit("ui_prompt_start"); await new Promise((done) => setTimeout(done, 30));
	assert.equal(spawn.mock.callCount(), 1); await disabled.emit("session_shutdown");
});

test("real factory stops accepted helpers at quit but not replacement or reload", { timeout: 10000 }, async (t) => {
	if (process.platform !== "linux" && process.platform !== "darwin") { t.skip("Requires the Linux or macOS native helper"); return; }
	const f = host(t), helper = mkdtempSync(join(tmpdir(), "slate-native-shutdown-"));
	const environment = Object.fromEntries(["PATH", "DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "PI_CODING_AGENT_DIR"].map((key) => [key, process.env[key]]));
	const children: childProcess.ChildProcess[] = [];
	t.after(async () => {
		for (const child of children) if (child.exitCode === null && child.signalCode === null) {
			const exit = new Promise<void>((done) => child.once("exit", () => done())); child.kill("SIGKILL"); await exit;
		}
		for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
		rmSync(helper, { recursive: true, force: true });
	});
	const keepAlive = setInterval(() => {}, 10_000);
	t.after(() => clearInterval(keepAlive));
	writeFileSync(join(helper, "notify-send"), "fixture"); chmodSync(join(helper, "notify-send"), 0o755);
	process.env.PATH = helper; process.env.DISPLAY = ":1"; process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/fake";
	process.env.PI_CODING_AGENT_DIR = join(helper, "agent"); mkdirSync(process.env.PI_CODING_AGENT_DIR);
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "slate.json"), JSON.stringify({ notifications: { minimumDelayMs: 0, terminal: false, bell: false } }));
	t.mock.method(childProcess, "spawn", (() => {
		const child = spawnRealChild(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
		children.push(child); return child;
	}) as typeof childProcess.spawn);
	let release!: () => void, block = false;
	t.mock.method(ThreadManager.prototype, "disposeAll", async () => { if (block) await new Promise<void>((done) => { release = done; }); });
	for (const reason of ["new", "resume", "fork", "reload"] as const) {
		extension(f.pi); await f.emit("session_start"); await f.emit("ui_prompt_start");
		const count = children.length;
		for (let i = 0; i < 100 && children.length === count; i++) await new Promise((done) => setTimeout(done, 5));
		assert.equal(children.length, count + 1);
		const child = children.at(-1)!;
		if (child.pid === undefined) await new Promise<void>((done) => child.once("spawn", () => done()));
		const kill = t.mock.method(child, "kill");
		await f.emit("session_before_switch"); await f.emit("session_shutdown", { reason });
		assert.equal(kill.mock.callCount(), 0, `${reason} preserves accepted delivery`); process.kill(child.pid!, 0);
		const exit = new Promise<void>((done) => child.once("exit", () => done()));
		block = true; const shutdown = f.emit("session_shutdown", { reason: "quit" });
		assert.equal(kill.mock.callCount(), 1, "quit stops the retired helper before awaited teardown");
		assert.deepEqual(kill.mock.calls[0]!.arguments, ["SIGKILL"]);
		await exit; assert.equal(child.signalCode, "SIGKILL"); release(); await shutdown; block = false;
		f.events.clear();
	}
});

test("real factory observes input before paused refusal and bash before later handlers", { timeout: 5000 }, async (t) => {
	const f = host(t, "tui", { orchestratorMode: true, paused: true });
	const activity = spy(t, "activity"); extension(f.pi); await f.emit("session_start");
	const before = activity.mock.callCount();
	await f.emit("input", { source: "interactive", text: "private prompt" });
	assert.equal(activity.mock.callCount(), before + 1);
	assert.match(f.notices.at(-1)!, /input rejected/);
	f.pi.on("user_bash", () => { assert.equal(activity.mock.callCount(), before + 2); return { result: {} } as any; });
	await f.emit("user_bash", { command: "private shell command", excludeFromContext: true });
	await f.emit("session_shutdown");
});

test("real factory observes mode on and off and forwards only assistant evidence", { timeout: 5000 }, async (t) => {
	for (const on of [false, true]) {
		const f = host(t, "tui", { orchestratorMode: on, paused: false });
		const start = spy(t, "runStart"), message = spy(t, "message"), settled = spy(t, "settled");
		extension(f.pi); await f.emit("session_start");
		await f.emit("agent_start"); await f.emit("message_end", { message: { role: "custom", content: "secret" } });
		await f.emit("turn_end", { message: { role: "custom", content: "secret" }, toolResults: [] });
		await f.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [] } });
		await f.emit("turn_end", { message: { role: "assistant", stopReason: "stop" }, toolResults: [] });
		await f.emit("agent_settled");
		assert.equal(start.mock.callCount(), 1); assert.equal(message.mock.callCount(), 1); assert.equal(settled.mock.callCount(), 1);
		await f.emit("session_shutdown"); t.mock.restoreAll();
	}
});

test("real factory retires before teardown awaits and rebinds listeners on session start", { timeout: 5000 }, async (t) => {
	const retired = spy(t, "retire");
	let release!: () => void, block = false;
	t.mock.method(ThreadManager.prototype, "disposeAll", async () => {
		if (block) { assert.ok(retired.mock.callCount() > 0); await new Promise<void>((resolve) => { release = resolve; }); }
	});
	const f = host(t); extension(f.pi); await f.emit("session_start");
	const firstListener = [...f.keys][0]!; const activity = spy(t, "activity");
	block = true; const replacing = f.emit("session_start", { reason: "reload" });
	assert.equal(retired.mock.callCount(), 1); assert.equal(f.keys.size, 0);
	await f.emit("agent_settled"); release(); await replacing;
	assert.equal(f.keys.size, 1); assert.notEqual([...f.keys][0], firstListener);
	firstListener("late"); assert.equal(activity.mock.calls.at(-1)!.this, retired.mock.calls[0]!.this);
	retired.mock.resetCalls(); const shutdown = f.emit("session_shutdown", { reason: "new" });
	assert.equal(retired.mock.callCount(), 1); assert.equal(f.keys.size, 0);
	await f.emit("agent_settled"); release(); await shutdown;
	block = false;
	await f.emit("session_start"); assert.equal(f.keys.size, 0, "retired factory cannot regain ownership");
	const fresh = host(t); extension(fresh.pi); await fresh.emit("session_start", { reason: "resume" });
	assert.equal(fresh.keys.size, 1); await fresh.emit("session_shutdown");
});

test("real factory suppresses print and RPC notifications even with a UI", { timeout: 5000 }, async (t) => {
	const start = spy(t, "runStart"), settled = spy(t, "settled");
	for (const mode of ["rpc", "print"]) {
		const f = host(t, mode); extension(f.pi); await f.emit("session_start");
		await f.emit("agent_start"); await f.emit("agent_settled"); assert.equal(f.keys.size, 0);
		await f.emit("session_shutdown");
	}
	assert.equal(start.mock.callCount(), 0); assert.equal(settled.mock.callCount(), 0);
});

function policy(t: TestContext, config = {}) {
	const f = host(t); let time = 0, recovering = false, current = true;
	const timers = new Set<{ at: number; callback: () => void }>(), delivered: string[] = [];
	bindNotificationSettings(config, { minimumDelayMs: 30, detail: "message" }, undefined, () => {});
	const events = registerNotificationEvents(f.pi, { currentLifecycle: () => current, recovering: () => recovering,
		channels: [{ name: "native", prepare: async (text) => () => { delivered.push(`${text.title}:${text.body}`); } }],
		now: () => time, schedule: (delay, callback) => { const timer = { at: time + delay, callback }; timers.add(timer); return () => { timers.delete(timer); }; },
	});
	events.start(config, f.ctx); events.registerSettlement(); t.after(events.retire);
	const advance = async (amount: number) => {
		time += amount;
		for (const timer of [...timers]) if (timer.at <= time) { timers.delete(timer); timer.callback(); }
		for (let i = 0; i < 8; i++) await Promise.resolve();
	};
	return { ...f, handlers: f.events, events, config, delivered, timers, advance, setRecovering: (value: boolean) => { recovering = value; }, loseOwner: () => { current = false; } };
}

const threadCall = { type: "toolCall", name: "thread" };
const textBlock = { type: "text", text: "What should I do?" };

function evidenceTrace(t: TestContext, config?: object) {
	const f = policy(t, config);
	const prepare = () => f.emit("before_agent_start");
	const start = () => f.emit("agent_start");
	const end = () => f.emit("agent_end");
	const settle = (event = {}) => f.emit("agent_settled", event);
	const turn = async (content: unknown, stopReason = "toolUse") => {
		await f.emit("turn_start");
		const message = { role: "assistant", stopReason, content };
		await f.emit("message_end", { message });
		await f.emit("turn_end", { message });
	};
	const loop = async (...turns: unknown[]) => {
		await start();
		for (const content of turns) await turn(content);
		await end();
	};
	const run = async (...turns: unknown[]) => { await prepare(); await loop(...turns); await settle(); };
	return { ...f, prepare, start, end, settle, turn, loop, run };
}

test("only finalized assistant calls and visible text determine an isolated run wait", { timeout: 5000 }, async (t) => {
	for (const [label, turns, wait] of [
		["one call", [[threadCall]], 0],
		["several calls", [[threadCall, threadCall]], 0],
		["mixed batch", [[threadCall, { ...threadCall, name: "read" }]], 1],
		["near match", [[{ ...threadCall, name: "thread_extra" }]], 1],
		["upper case", [[{ ...threadCall, name: "THREAD" }]], 1],
		["empty tool name", [[{ ...threadCall, name: "" }], [threadCall]], 1],
		["no call", [[{ type: "thinking", thinking: "plan" }]], 1],
		["earlier call", [[threadCall], []], 1],
		["final text", [[textBlock, threadCall]], 1],
		["earlier text", [[textBlock], [threadCall]], 1],
		["white space", [[{ ...textBlock, text: " \n\t " }, threadCall]], 0],
		["thinking", [[{ type: "thinking", thinking: "plan" }, threadCall]], 0],
		["redacted thinking", [[{ type: "thinking", thinking: "[redacted]", redacted: true }, threadCall]], 0],
		["malformed content", [undefined, [threadCall]], 1],
		["malformed block", [[null], [threadCall]], 1],
		["bad text", [[{ type: "text" }], [threadCall]], 1],
		["bad tool name", [[{ type: "toolCall", name: 42 }], [threadCall]], 1],
		["throwing block", [[{ get type(): never { throw new Error("unreadable"); } }], [threadCall]], 1],
	] as const) {
		const f = evidenceTrace(t);
		for (const name of ["getEntries", "getBranch", "getLeafEntry", "getEntry"]) {
			Object.assign(f.ctx.sessionManager, { [name]: () => assert.fail("run evidence must not read history") });
		}
		await f.run(...turns);
		assert.equal(f.timers.size, wait, label);
		await f.advance(30); await f.advance(0);
		assert.equal(f.delivered.length, wait, label);
		f.events.retire();
	}
});

test("a turn report without assistant completion makes the run uncertain", { timeout: 5000 }, async (t) => {
	const f = evidenceTrace(t);
	await f.prepare(); await f.start(); await f.emit("turn_start");
	await f.emit("turn_end", { message: { role: "assistant", stopReason: "stop", content: [] } });
	await f.turn([threadCall]); await f.end(); await f.settle();
	assert.equal(f.timers.size, 1);
});

test("a non-assistant turn report makes the run uncertain", { timeout: 5000 }, async (t) => {
	const f = evidenceTrace(t);
	await f.prepare(); await f.start(); await f.emit("turn_start");
	await f.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [] } });
	await f.emit("turn_end", { message: { role: "custom", content: "not a response" } });
	await f.turn([threadCall]); await f.end(); await f.settle();
	assert.equal(f.timers.size, 1);
});

test("a run replaces the prior wait without inheriting its evidence or reading the scheduling flag", { timeout: 5000 }, async (t) => {
	for (const asyncThreadScheduling of [false, true]) {
		const f = evidenceTrace(t, { workflow: { asyncThreadScheduling } });
		await f.run([textBlock]); assert.equal(f.timers.size, 1, "first question");
		await f.run([threadCall]); assert.equal(f.timers.size, 0, "new run cancels the first wait and does not inherit text");
		await f.run([]); assert.equal(f.timers.size, 1, "third run does not inherit calls");
		f.events.retire();
	}
});

test("overlap accounting drains in either order without sharing proof during recovery", { timeout: 5000 }, async (t) => {
	for (const order of [["a", "b"], ["b", "a"]]) {
		const f = evidenceTrace(t), a = {}, b = {};
		const settlements = { a, b };
		await f.prepare(); await f.loop([threadCall]); f.setRecovering(true);
		await f.prepare();
		const [first, last] = order as ["a" | "b", "a" | "b"];
		await f.settle(settlements[first]); assert.equal(f.timers.size, 0, "recovery holds the wait");
		await f.settle(settlements[first]); // The same event is not a second request.
		await f.loop([threadCall]); await f.settle(settlements[last]);
		assert.equal(f.timers.size, 0, "the next settlement also waits for recovery");
		f.setRecovering(false); f.events.recoveryFinished();
		assert.equal(f.timers.size, 1, "release has no proof from either overlapping request");
		await f.run([threadCall]); assert.equal(f.timers.size, 0, "a fresh request can qualify");
		f.events.retire();
	}
});

test("replayed lifecycle events cannot alter complete evidence", { timeout: 5000 }, async (t) => {
	for (const duplicate of ["before_agent_start", "agent_start", "turn_start", "message_end", "turn_end", "agent_end"]) {
		const f = evidenceTrace(t);
		const message = { role: "assistant", content: [threadCall], stopReason: "toolUse" };
		for (const name of ["before_agent_start", "agent_start", "turn_start", "message_end", "turn_end", "agent_end"]) {
			const event = { message };
			await f.emit(name, event);
			if (name === duplicate) await f.emit(name, event);
		}
		await f.settle(); assert.equal(f.timers.size, 0, duplicate);
		f.events.retire();
	}
});

test("recovery release cannot decide before settlement or replace proof on replay", { timeout: 5000 }, async (t) => {
	const f = evidenceTrace(t), settled = {};
	f.setRecovering(true);
	await f.prepare(); await f.loop([threadCall]);
	f.setRecovering(false); f.events.recoveryFinished();
	assert.equal(f.timers.size, 0, "no decision before settlement");
	f.setRecovering(true); await f.settle(settled); await f.settle(settled);
	f.setRecovering(false); f.events.recoveryFinished();
	assert.equal(f.timers.size, 0, "replay cannot replace qualifying proof");
});

test("a later loop with no turn cannot reuse an earlier call batch", { timeout: 5000 }, async (t) => {
	const f = evidenceTrace(t);
	await f.prepare(); await f.loop([threadCall]); await f.loop(); await f.settle();
	assert.equal(f.timers.size, 1);
});

test("a lost boundary clears held proof and retirement resets uncertainty", { timeout: 5000 }, async (t) => {
	const f = evidenceTrace(t);
	f.setRecovering(true); await f.run([threadCall]);
	f.setSignal(new AbortController().signal); await f.settle(); f.setSignal(undefined);
	f.setRecovering(false); f.events.recoveryFinished();
	assert.equal(f.timers.size, 1, "an unmatched settlement clears held proof");
	f.events.retire(); f.events.start(f.config, f.ctx);
	await f.run([threadCall]); assert.equal(f.timers.size, 0, "retirement clears the lost boundary");
});

test("installation during pi activity keeps the wait until the uncounted request settles", { timeout: 5000 }, async (t) => {
	for (const activity of ["active run", "live loop"]) {
		const f = evidenceTrace(t); f.events.retire();
		if (activity === "live loop") f.setSignal(new AbortController().signal);
		else Object.assign(f.ctx, { isIdle: () => false });
		f.events.start(f.config, f.ctx);
		f.setSignal(undefined); Object.assign(f.ctx, { isIdle: () => true });
		await f.prepare(); // Request B waits before its first loop.
		await f.loop([threadCall]); await f.settle();
		assert.equal(f.timers.size, 1, `${activity}: an uncounted request cannot use the preparation of B`);
		await f.loop([threadCall]); await f.settle();
		assert.equal(f.timers.size, 1, `${activity}: B cannot prove its own boundary`);
		await f.run([threadCall]); assert.equal(f.timers.size, 0, `${activity}: a later isolated request qualifies`);
		f.events.retire();
	}
});

test("uncertainty ends only when a settlement leaves no counted request and pi reports no activity", { timeout: 5000 }, async (t) => {
	for (const activity of ["none", "active run", "live loop", "counted request"]) {
		const f = evidenceTrace(t), live = new AbortController().signal;
		await f.loop([threadCall]); // The adapter did not count the request that owns this loop.
		if (activity === "counted request") { await f.prepare(); await f.prepare(); await f.settle(); }
		if (activity === "active run") Object.assign(f.ctx, { isIdle: () => false });
		if (activity !== "none" && activity !== "active run") f.setSignal(live);
		await f.settle();
		f.setSignal(undefined); Object.assign(f.ctx, { isIdle: () => true });
		assert.equal(f.timers.size, 1, `${activity}: the uncounted request keeps the wait`);
		if (activity !== "none") {
			await f.run([threadCall]); assert.equal(f.timers.size, 1, `${activity}: the settlement did not end the uncertainty`);
		}
		await f.run([threadCall]); assert.equal(f.timers.size, 0, `${activity}: a later isolated request qualifies`);
		f.events.retire();
	}
});

test("preparation during suspension cannot qualify after restoration", { timeout: 5000 }, async (t) => {
	const f = evidenceTrace(t);
	await f.events.ownReplacement(f.ctx, async () => {
		await f.emit("session_before_switch"); await f.prepare();
	});
	await f.loop([threadCall]); await f.settle();
	assert.equal(f.timers.size, 1);
	await f.run([threadCall]); assert.equal(f.timers.size, 0);
});

test("settlement observes a cancellation signal first seen at that boundary", { timeout: 5000 }, async (t) => {
	const f = evidenceTrace(t);
	await f.prepare(); await f.loop([threadCall]);
	const controller = new AbortController(); controller.abort(); f.setSignal(controller.signal);
	await f.settle(); assert.equal(f.timers.size, 0);
});

test("competing preparation clears held proof and a recovery continuation uses only its own proof", { timeout: 5000 }, async (t) => {
	const f = evidenceTrace(t);
	f.setRecovering(true); await f.run([threadCall]);
	await f.prepare(); f.setRecovering(false); f.events.recoveryFinished();
	assert.equal(f.timers.size, 1, "a competing preparation invalidates proof before its loop starts");
	await f.loop([textBlock]); await f.settle();
	f.setRecovering(true); await f.run([textBlock]); assert.equal(f.timers.size, 0);
	await f.run([threadCall]); f.setRecovering(false); f.events.recoveryFinished();
	assert.equal(f.timers.size, 0, "the continuation qualifies without earlier text");
	f.setRecovering(true); await f.run([threadCall]); await f.run([]);
	f.setRecovering(false); f.events.recoveryFinished();
	assert.equal(f.timers.size, 1, "the continuation cannot borrow the earlier calls");
});

test("unmatched events and a live signal cannot prove settlement ownership", { timeout: 5000 }, async (t) => {
	for (const unexpected of ["agent_start", "live signal", "no loop end"]) {
		const f = evidenceTrace(t);
		if (unexpected === "agent_start") await f.emit(unexpected);
		await f.prepare();
		if (unexpected === "no loop end") { await f.start(); await f.turn([threadCall]); }
		else await f.loop([threadCall]);
		if (unexpected === "live signal") f.setSignal(new AbortController().signal);
		await f.settle();
		assert.equal(f.timers.size, 1, unexpected);
		f.events.retire();
	}
});

test("restoration preserves outstanding accounting without qualifying a partial run", { timeout: 5000 }, async (t) => {
	const f = evidenceTrace(t);
	await f.prepare(); await f.loop([threadCall]);
	await f.events.ownReplacement(f.ctx, () => f.emit("session_before_switch"));
	await f.loop([threadCall]); await f.settle();
	assert.equal(f.timers.size, 1, "restoration does not prove complete observation");
	await f.run([threadCall]); assert.equal(f.timers.size, 0, "a complete later run qualifies");
	await f.prepare(); // This request never reports settlement.
	await f.run([threadCall]); await f.run([threadCall]);
	assert.equal(f.timers.size, 1, "unmatched preparation leaves later runs uncertain");
	f.events.retire(); await f.settle(); f.events.recoveryFinished();
	assert.equal(f.timers.size, 0, "late settlement cannot revive retired policy");
	const oldContext = { ...f.ctx, sessionManager: f.ctx.sessionManager };
	Object.assign(f.ctx, { sessionManager: { ...oldContext.sessionManager } });
	f.events.start(f.config, f.ctx);
	for (const handler of f.handlers.get("before_agent_start") ?? []) await handler({}, oldContext);
	await f.run([threadCall]); assert.equal(f.timers.size, 0, "fresh policy ignores an old session preparation");
});

test("event adapter routes admission failures to visible content-free diagnostics", { timeout: 1000 }, async (t) => {
	for (const hasUI of [true, false]) {
		const f = policy(t), consoleWarnings: string[] = [];
		Object.assign(f.ctx, { hasUI });
		const warning = t.mock.method(console, "warn", (message: string) => { consoleWarnings.push(message); });
		try {
			await f.emit("agent_start");
			await f.emit("turn_end", { message: { role: "assistant", stopReason: "stop", get content(): never { throw new Error("PRIVATE text and push settings"); } } });
			await f.emit("agent_settled"); await f.advance(30); await f.advance(0);
			assert.deepEqual(f.delivered, []);
			assert.deepEqual(hasUI ? f.notices : consoleWarnings, ["slate: notification admission failed. No delivery was started."]);
			assert.deepEqual(hasUI ? consoleWarnings : f.notices, []);
		} finally { f.events.retire(); warning.mock.restore(); }
	}
});

test("registered terminal listener handles one large paste with one timestamp and no retained key data", { timeout: 5000 }, async (t) => {
	const originalActivity = NotificationDispatcher.prototype.activity;
	const f = policy(t), activity = spy(t, "activity");
	await f.emit("ui_prompt_start", { title: "private dialog" }); await f.advance(29);
	const listener = [...f.keys][0]!; const entries = structuredClone(f.entries);
	const paste = "private-key-data".repeat(1_000_000);
	assert.equal(listener(paste), undefined); assert.equal(activity.mock.callCount(), 1);
	assert.deepEqual(activity.mock.calls[0]!.arguments, []); assert.equal(f.timers.size, 1);
	await f.advance(1); await f.advance(28); assert.deepEqual(f.delivered, []);
	await f.advance(1); await f.advance(0); assert.match(f.delivered[0]!, /^Input needed:/);
	assert.deepEqual(f.entries, entries); assert.equal(f.delivered.join().includes("private"), false);
	activity.mock.mockImplementation(() => { throw new Error("private failure"); });
	assert.equal(listener(paste), undefined); assert.deepEqual(f.entries, entries);
	t.mock.restoreAll();
	assert.equal(NotificationDispatcher.prototype.activity, originalActivity);
});

test("registered activity events delay waits but provider requests and extension submissions do not", { timeout: 5000 }, async (t) => {
	for (const name of ["input", "user_bash", "model_select", "thinking_level_select", "session_info_changed", "session_before_tree", "session_tree", "session_before_compact"]) {
		const f = policy(t); await f.emit("ui_prompt_start"); await f.advance(29);
		await f.emit(name, { source: "interactive", reason: "manual" }); await f.advance(1); await f.advance(28);
		assert.deepEqual(f.delivered, [], name); await f.advance(1); await f.advance(0); assert.equal(f.delivered.length, 1, name);
		f.events.retire();
	}
	for (const [name, event] of [["input", { source: "extension" }], ["input", { source: "rpc" }], ["before_provider_request", {}], ["session_before_compact", { reason: "threshold" }]] as const) {
		const f = policy(t); await f.emit("ui_prompt_start"); await f.advance(29); await f.emit(name, event);
		await f.advance(1); await f.advance(0); assert.equal(f.delivered.length, 1, name); f.events.retire();
	}
});

test("replacement requests retire waits and only idle interactive input restores fresh policy", { timeout: 5000 }, async (t) => {
	for (const name of ["session_before_switch", "session_before_fork"]) {
		const f = policy(t); await f.emit("ui_prompt_start"); await f.advance(29);
		await f.emit(name); assert.equal(f.keys.size, 0); assert.equal(f.timers.size, 0);
		await f.emit("agent_settled"); await f.emit("ui_prompt_start"); await f.advance(100);
		assert.deepEqual(f.delivered, []);
		Object.assign(f.ctx, { isIdle: () => false });
		await f.emit("input", { source: "interactive" }); assert.equal(f.keys.size, 0, "abort wait cannot resume policy");
		Object.assign(f.ctx, { isIdle: () => true });
		await f.emit("input", { source: "extension" }); assert.equal(f.keys.size, 0);
		await f.emit("user_bash"); assert.equal(f.keys.size, 0, "shell input cannot restore policy");
		await f.emit("input", { source: "rpc" }); assert.equal(f.keys.size, 0);
		await f.emit("input", { source: "interactive" }); assert.equal(f.keys.size, 1);
		await f.advance(100); assert.deepEqual(f.delivered, [], "old dialogs do not return");
		await f.emit("ui_prompt_start"); await f.advance(30); await f.advance(0);
		assert.equal(f.delivered.length, 1); f.events.retire();
	}
});

test("confirmed cancellation restores only a suspended live session", { timeout: 5000 }, async (t) => {
	const f = policy(t);
	await f.events.ownReplacement(f.ctx, () => f.emit("session_before_switch"));
	assert.equal(f.keys.size, 1);
	await f.emit("ui_prompt_start"); await f.advance(30); await f.advance(0);
	assert.equal(f.delivered.length, 1, "confirmation needs no submission");
	await f.events.ownReplacement(f.ctx, async () => { await f.emit("session_before_fork"); f.events.retire(); });
	assert.equal(f.keys.size, 0); await f.emit("ui_prompt_start"); await f.advance(100);
	assert.equal(f.delivered.length, 1, "shutdown retirement cannot be reversed");
	f.events.start(f.config, f.ctx);
	await f.events.ownReplacement(f.ctx, async () => { await f.emit("session_before_switch"); f.loseOwner(); });
	assert.equal(f.keys.size, 0, "lifecycle retirement cannot be reversed");
	await f.emit("ui_prompt_start"); await f.advance(100); assert.equal(f.delivered.length, 1);
});

test("a question opened during a cancelled Slate handoff notifies on return", { timeout: 5000 }, async (t) => {
	const f = policy(t);
	await f.events.ownReplacement(f.ctx, async () => {
		await f.emit("session_before_switch");
		assert.equal(f.keys.size, 0);
		await f.emit("ui_prompt_start");
		await f.advance(30);
		assert.deepEqual(f.delivered, []);
	});
	await f.advance(30);
	await f.advance(0);
	assert.equal(f.delivered.length, 1);
	await f.emit("ui_prompt_end");
	await f.advance(30);
	assert.equal(f.delivered.length, 1);
});

for (const open of [0, 1, 2]) {
	test(`prompt balance survives replacement with ${open} open questions`, { timeout: 2000 }, async (t) => {
		const f = policy(t);
		for (let i = 0; i < open; i++) await f.emit("ui_prompt_start");
		await f.events.ownReplacement(f.ctx, () => f.emit("session_before_switch"));
		await f.advance(30);
		await f.advance(0);
		assert.deepEqual(f.delivered, [], "old waits stay retired");
		if (open === 0) await f.emit("ui_prompt_end");
		await f.emit("ui_prompt_start");
		for (let i = 0; i < open; i++) await f.emit("ui_prompt_end");
		await f.advance(30);
		await f.advance(0);
		assert.equal(f.delivered.length, open === 0 ? 0 : 1);
		if (open > 0) await f.emit("ui_prompt_end");
		await f.emit("ui_prompt_start");
		await f.advance(30);
		await f.advance(0);
		assert.equal(f.delivered.length, open === 0 ? 1 : 2);
	});
}

test("a reversed prompt pair cancels across dispatcher replacement", { timeout: 2000 }, async (t) => {
	const f = policy(t);
	await f.emit("ui_prompt_end");
	await f.events.ownReplacement(f.ctx, () => f.emit("session_before_switch"));
	await f.emit("ui_prompt_start");
	await f.advance(30);
	await f.advance(0);
	assert.deepEqual(f.delivered, []);
	await f.emit("ui_prompt_start");
	await f.advance(30);
	await f.advance(0);
	assert.equal(f.delivered.length, 1);
});

test("a prompt end from before a cancelled switch does not silence later overlapping waits", { timeout: 5000 }, async (t) => {
	const f = policy(t);
	await f.emit("ui_prompt_start");
	await f.events.ownReplacement(f.ctx, () => f.emit("session_before_switch"));
	await f.emit("ui_prompt_end");
	await f.emit("ui_prompt_start");
	assert.equal(f.timers.size, 1, "the first real question after replacement arms a wait");
	await f.emit("ui_prompt_start");
	await f.emit("ui_prompt_end");
	await f.advance(30);
	await f.advance(0);
	assert.equal(f.delivered.length, 1, "the other question still needs input");
	await f.emit("ui_prompt_end");
	assert.equal(f.timers.size, 0);
});

test("replacement restoration preserves existing and later cancellation evidence during an active run", { timeout: 5000 }, async (t) => {
	for (const later of [false, true]) {
		const f = policy(t), controller = new AbortController();
		f.setSignal(later ? undefined : controller.signal);
		await f.emit("agent_start");
		await f.events.ownReplacement(f.ctx, async () => {
			await f.emit("session_before_switch");
			if (!later) { controller.abort(); f.setSignal(undefined); }
		});
		assert.equal(f.keys.size, 1, "policy restores while the run remains active");
		if (later) {
			await f.emit("session_before_compact", { reason: "overflow", signal: controller.signal });
			controller.abort();
		}
		assert.equal(f.events.cancelled(), true, "restoration preserves both signals and the observed-run flag");
		await f.emit("agent_settled"); assert.equal(f.events.cancelled(), false);
		await f.advance(100); assert.deepEqual(f.delivered, []);
		f.events.retire();
	}
});

test("two owned requests restore only after both settle", { timeout: 5000 }, async (t) => {
	const f = policy(t);
	let firstRelease!: () => void, secondRelease!: () => void;
	const first = f.events.ownReplacement(f.ctx, async () => {
		await f.emit("session_before_switch");
		await new Promise<void>((resolve) => { firstRelease = resolve; });
	});
	const second = f.events.ownReplacement(f.ctx, async () => {
		await f.emit("session_before_fork");
		await new Promise<void>((resolve) => { secondRelease = resolve; });
	});
	try {
		for (let i = 0; i < 10 && !secondRelease; i++) await Promise.resolve();
		await f.emit("input", { source: "interactive" }); assert.equal(f.keys.size, 0);
		firstRelease(); await first; assert.equal(f.keys.size, 0);
		secondRelease(); await second; assert.equal(f.keys.size, 1);
		await f.emit("ui_prompt_start"); await f.advance(30); await f.advance(0);
		assert.equal(f.delivered.length, 1);
	} finally { firstRelease?.(); secondRelease?.(); await Promise.all([first, second]); }
});

test("retirement fences an owned result from a restarted adapter generation", { timeout: 5000 }, async (t) => {
	const f = policy(t); let release!: () => void;
	const pending = f.events.ownReplacement(f.ctx, async () => {
		await f.emit("session_before_switch");
		await new Promise<void>((resolve) => { release = resolve; });
	});
	try {
		for (let i = 0; i < 10 && !release; i++) await Promise.resolve();
		f.events.retire(); f.events.start(f.config, f.ctx);
		release(); await pending;
		await f.events.ownReplacement(f.ctx, () => f.emit("session_before_fork"));
		assert.equal(f.keys.size, 1, "late settle cannot decrement the new generation's counter");
		await f.emit("ui_prompt_start"); await f.advance(30); await f.advance(0);
		assert.equal(f.delivered.length, 1);
	} finally { release?.(); await pending; }
});

test("unobserved starts, run ends and teardown settlement cannot create live waits", { timeout: 5000 }, async (t) => {
	const f = policy(t); await f.emit("agent_settled"); await f.advance(100); assert.equal(f.timers.size, 0);
	await f.emit("agent_start"); await f.emit("agent_end"); assert.equal(f.timers.size, 0);
	f.events.retire(); await f.emit("agent_settled"); await f.emit("ui_prompt_start"); await f.advance(100);
	assert.deepEqual(f.delivered, []); assert.equal(f.timers.size, 0);
});

test("run and overflow cancellation survive signal loss at settlement", { timeout: 5000 }, async (t) => {
	for (const overflow of [false, true]) {
		const f = policy(t), abort = new AbortController();
		if (!overflow) f.setSignal(abort.signal);
		await f.emit("agent_start"); await f.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "provider" } });
		if (overflow) await f.emit("session_before_compact", { reason: "overflow", signal: abort.signal });
		abort.abort(); f.setSignal(undefined); assert.equal(f.events.cancelled(), true);
		await f.emit("agent_settled"); await f.advance(100); assert.deepEqual(f.delivered, []);
		assert.equal(f.events.cancelled(), false, "settlement releases wrapper cancellation evidence");
		f.events.retire(); assert.equal(f.events.cancelled(), false);
	}
});

test("real failover registers before notification settlement and shares cancellation and completion", { timeout: 5000 }, async (t) => {
	const f = host(t); let epoch = 0, completed = 0;
	const config = {}; bindNotificationSettings(config, { minimumDelayMs: 0 }, undefined, () => {});
	const delivered: string[] = [];
	let recovering = () => false;
	const events = registerNotificationEvents(f.pi, { currentLifecycle: () => true, recovering: () => recovering(),
		channels: [{ name: "native", prepare: async (text) => () => { delivered.push(text.title); } }],
	});
	const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { replace: [{ model: "luna-6", preferredProvider: "p1", providers: { p1: "m1", p2: "m2" } }] } } } });
	const base = createBaseModelTracker({ warn() {} });
	const primary = { provider: "p1", id: "m1", contextWindow: 10000, reasoning: true, thinkingLevelMap: { max: "max" } }, fallback = { ...primary, provider: "p2", id: "m2" };
	let model = primary, release!: () => void, validationBlocked = false, switches = 0, failSwitch = false;
	Object.defineProperty(f.ctx, "model", { get: () => model });
	Object.assign(f.ctx.modelRegistry, { find: () => fallback, async getApiKeyAndHeaders() {
		if (validationBlocked) await new Promise<void>((resolve) => { release = resolve; });
		return { ok: true, apiKey: "fake" };
	} });
	Object.assign(f.pi, { setModel: async () => { if (failSwitch) throw new Error("fixture switch failure"); switches++; model = { ...primary, ...fallback }; return true; }, setThinkingLevel() {} });
	base.seed(primary, "max"); base.adoptLogicalIdentity("luna-6");
	const failover = registerOrchestratorFailover(f.pi, () => ({ preserveGlobalModelDefault: false }), () => base, () => runtime,
		() => ({ enabled: true, maxRetries: 0, baseDelayMs: 0 }), () => epoch,
		{ cancelled: events.cancelled, finished: () => { assert.equal(failover.recovering(), false); completed++; events.recoveryFinished(); } });
	recovering = failover.recovering; events.registerSettlement(); events.start(config, f.ctx); t.after(events.retire);
	const error = { role: "assistant", stopReason: "error", errorMessage: "temporary timeout", content: [] };
	const turn = async (message: unknown) => { await f.emit("message_end", { message }); await f.emit("turn_end", { message }); };
	const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
	const waitForDelivery = async (count: number) => {
		for (let i = 0; i < 200 && delivered.length < count; i++) await new Promise((done) => setTimeout(done, 5));
		await pause();
	};
	const abort = new AbortController(); f.setSignal(abort.signal); await f.emit("agent_start"); await turn(error);
	abort.abort(); f.setSignal(undefined);
	await events.ownReplacement(f.ctx, () => f.emit("session_before_switch"));
	assert.equal(events.cancelled(), true, "restoring policy does not erase failover cancellation evidence");
	await f.emit("agent_settled"); await pause();
	assert.equal(switches, 0); assert.deepEqual(delivered, []);
	await f.emit("agent_start"); await turn(error); validationBlocked = true;
	const settling = f.emit("agent_settled"); for (let i = 0; i < 10 && !release; i++) await Promise.resolve();
	assert.equal(failover.recovering(), true); await f.emit("agent_settled"); await pause(); assert.deepEqual(delivered, []);
	release(); await settling; validationBlocked = false;
	assert.equal(switches, 1); assert.equal(failover.recovering(), true); await pause(); assert.deepEqual(delivered, []);
	await f.emit("agent_start"); await turn({ role: "assistant", stopReason: "stop", content: [] }); await f.emit("agent_settled"); await waitForDelivery(1);
	assert.equal(completed, 1); assert.deepEqual(delivered, ["Input needed"]);
	// An overlapping settled observer resumes only when failed recovery releases ownership.
	model = primary; await f.emit("agent_start"); await turn(error); validationBlocked = failSwitch = true; release = undefined as any;
	const failing = f.emit("agent_settled"); for (let i = 0; i < 10 && !release; i++) await Promise.resolve();
	await f.emit("agent_settled"); await pause(); assert.deepEqual(delivered, ["Input needed"]);
	release(); await failing; await waitForDelivery(2); assert.equal(completed, 2); assert.deepEqual(delivered, ["Input needed", "Error"]);
	failSwitch = false;
	// A stale transition cannot call the replacement session's completion callback.
	model = primary; await f.emit("agent_start"); await turn(error); validationBlocked = true; release = undefined as any;
	const stale = f.emit("agent_settled"); for (let i = 0; i < 10 && !release; i++) await Promise.resolve();
	epoch++; events.retire(); release(); await stale; assert.equal(completed, 2);
});

function factoryRecovery(t: TestContext) {
	const f = host(t), agent = join(f.ctx.cwd, "agent");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
	mkdirSync(agent); mkdirSync(join(f.ctx.cwd, ".pi"));
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 0, baseDelayMs: 0 } }));
	writeFileSync(join(f.ctx.cwd, ".pi", "slate.json"), JSON.stringify({ preserveGlobalModelDefault: false,
		notifications: { minimumDelayMs: 0 },
		router: { models: { replace: [{ model: "luna-6", preferredProvider: "p1", providers: { p1: "m1", p2: "m2" } }] } },
	}));
	const primary = { provider: "p1", id: "m1", contextWindow: 10000, reasoning: true, thinkingLevelMap: { max: "max" } };
	const fallback = { ...primary, provider: "p2", id: "m2" };
	let model = primary, switches = 0, submissions = 0, failSwitch = false;
	Object.defineProperty(f.ctx, "model", { get: () => model });
	Object.assign(f.ctx.modelRegistry, { find: () => fallback, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fake" }) });
	Object.assign(f.pi, { setModel: async () => {
		if (failSwitch) throw new Error("fixture switch failure");
		switches++; model = fallback; return true;
	}, setThinkingLevel() {}, sendMessage() { submissions++; } });
	extension(f.pi);
	t.after(() => f.emit("session_shutdown"));
	const turn = async (errorMessage = "temporary timeout") => {
		const message = { role: "assistant", stopReason: "error", errorMessage, content: [] };
		await f.emit("message_end", { message }); await f.emit("turn_end", { message, toolResults: [] });
	};
	return { ...f, turn, switches: () => switches, submissions: () => submissions, failSwitch: () => { failSwitch = true; } };
}

test("real factory connects terminal and bell channels to background writes on pi standard output", { timeout: 5000 }, async (t) => {
	const f = host(t), agent = join(f.ctx.cwd, "agent");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	const multiplexers = ["TMUX", "STY", "ZELLIJ"].map((key) => [key, process.env[key]] as const);
	for (const [key] of multiplexers) delete process.env[key];
	const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
		if (tty) Object.defineProperty(process.stdout, "isTTY", tty); else Reflect.deleteProperty(process.stdout, "isTTY");
		for (const [key, value] of multiplexers) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
	});
	mkdirSync(agent);
	writeFileSync(join(agent, "slate.json"), JSON.stringify({ notifications: { minimumDelayMs: 0, sequences: ["osc777"], native: false } }));
	const writes: Buffer[] = [], timers = new Set<() => void>();
	const originalWrite = process.stdout.write.bind(process.stdout);
	t.mock.method(process.stdout, "write", ((data: any, ...args: any[]) => {
		if (!Buffer.isBuffer(data) || (data[0] !== 0x1b && data[0] !== 0x07)) return originalWrite(data, ...args as [any]);
		writes.push(Buffer.from(data)); const callback = args.find((arg) => typeof arg === "function"); callback?.(); return true;
	}) as typeof process.stdout.write);
	t.mock.method(globalThis, "setTimeout", ((callback: () => void) => {
		timers.add(callback); return { unref() {}, [Symbol.toPrimitive]: () => 0 };
	}) as unknown as typeof setTimeout);
	extension(f.pi);
	try {
		await f.emit("session_start"); await f.emit("agent_start");
		await f.emit("turn_end", { message: { role: "assistant", stopReason: "stop", content: [] }, toolResults: [] });
		await f.emit("agent_settled"); assert.deepEqual(writes, [], "event handling never writes terminal notifications");
		for (const timer of [...timers]) { timers.delete(timer); timer(); }
		assert.deepEqual(writes, [], "admission schedules channel work");
		for (const timer of [...timers]) { timers.delete(timer); timer(); }
		for (let i = 0; i < 20; i++) await Promise.resolve();
		assert.deepEqual(writes.map(String), ["\x1b]777;notify;Input needed;\x07", "\x07"]);
	} finally { await f.emit("session_shutdown"); for (let i = 0; i < 20; i++) await Promise.resolve(); }
});

test("real factory shares cancellation with failover and clears it before an unstarted fault", { timeout: 5000 }, async (t) => {
	const f = factoryRecovery(t), evidence = t.mock.method(MainRetryEvidence.prototype, "settle");
	await f.emit("session_start");
	const controller = new AbortController(); f.setSignal(controller.signal);
	await f.emit("agent_start"); await f.turn(); controller.abort(); f.setSignal(undefined);
	await f.emit("agent_settled");
	assert.equal(f.switches(), 0); assert.equal(f.submissions(), 0);
	assert.equal(evidence.mock.calls[0]!.arguments[0].cancelled, true);
	assert.match(f.notices.at(-1)!, /run was cancelled/);
	await f.turn("invalid non-retryable request"); await f.emit("agent_settled");
	assert.equal(evidence.mock.calls[1]!.arguments[0].cancelled, false);
	assert.equal(f.switches(), 0); assert.equal(f.submissions(), 0);
	assert.doesNotMatch(f.notices.at(-1)!, /cancelled/);
});

test("real factory recovery completion arms the settled wait after ownership releases", { timeout: 5000 }, async (t) => {
	const f = factoryRecovery(t);
	let release!: () => void, entered!: () => void;
	const validation = new Promise<void>((resolve) => { entered = resolve; });
	const gate = new Promise<void>((resolve) => { release = resolve; });
	Object.assign(f.ctx.modelRegistry, { getApiKeyAndHeaders: async () => { entered(); await gate; return { ok: true, apiKey: "fake" }; } });
	const originalFinish = NotificationDispatcher.prototype.recoveryFinished, originalTimer = globalThis.setTimeout;
	let inFinish = false;
	const admissions: number[] = [];
	t.mock.method(NotificationDispatcher.prototype, "recoveryFinished", function (this: NotificationDispatcher) {
		inFinish = true; try { originalFinish.call(this); } finally { inFinish = false; }
	});
	t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof setTimeout>) => {
		if (inFinish) admissions.push(args[1]!);
		return originalTimer(...args);
	});
	await f.emit("session_start"); f.failSwitch(); await f.emit("agent_start"); await f.turn();
	const settling = f.emit("agent_settled");
	try {
		await validation;
		await f.emit("agent_settled"); assert.deepEqual(admissions, [], "recovery still owns settlement");
		release(); await settling;
		assert.deepEqual(admissions, [0], "the index observer releases the retained wait");
		assert.equal(f.submissions(), 0); assert.match(f.notices.at(-1)!, /fixture switch failure/);
	} finally { release(); await settling; }
});
