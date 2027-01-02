import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerSlateHandoff } from "../extension/handoff.ts";
import { registerSlateMode } from "../extension/mode.ts";
import { SlateStore, type SlateSnapshot } from "../extension/state.ts";

function fixture(t: TestContext, occupancy?: () => { running: unknown[]; waiting: number }) {
	const cwd = mkdtempSync(join(tmpdir(), "slate-hard-reset-"));
	const agent = join(cwd, "agent");
	mkdirSync(agent);
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	t.after(() => {
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = old;
		rmSync(cwd, { recursive: true, force: true });
	});
	t.mock.method(console, "warn", () => {});
	type Row = { type: string; id?: string; [key: string]: unknown };
	const entries: Row[] = [];
	const notices: string[] = [];
	const operations: string[] = [];
	const handlers = new Map<string, Array<(event: any, ctx: ExtensionCommandContext) => any>>();
	let command!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	let compaction: Parameters<ExtensionCommandContext["compact"]>[0];
	let idle = () => Promise.resolve();
	let broke: string[] = [];
	let sessionId = "main";
	let activeBranch = () => entries;
	let isIdle = true;
	const deferredMarkers: string[] = [];
	const messages: { content: string; customType: string; display: boolean; triggerTurn?: boolean }[] = [];
	const pi = {
		on(name: string, hook: (...args: any[]) => any) {
			const list = handlers.get(name) ?? [];
			list.push(hook);
			handlers.set(name, list);
		},
		registerTool() {},
		registerCommand(_name: string, options: { handler: typeof command }) { command = options.handler; },
		getAllTools: () => [{ name: "handoff", sourceInfo: { path: "fixture" } }],
		getCommands: () => [{ name: "slate", source: "extension", sourceInfo: { path: "fixture" } }],
		getActiveTools: () => [],
		setActiveTools() {},
		appendEntry(customType: string, data: unknown) {
			operations.push(customType);
			if (broke.includes(customType)) throw new Error("write denied");
			entries.push({ type: "custom", customType, data });
		},
		sendUserMessage(text: string, options?: { expandPromptTemplates?: boolean }) {
			assert.equal(options?.expandPromptTemplates, undefined);
			assert.match(text, /^slate-normal-handoff:call-[0-9]+:(waiting|continuing):$/);
			if (broke.includes("defer")) throw new Error("defer denied");
			deferredMarkers.push(text);
		},
		sendMessage(message: { content: string; customType: string; display: boolean }, options: { triggerTurn?: boolean }) {
			if (message.customType === "slate-handoff-request") assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
			operations.push("send:" + message.customType);
			messages.push({ ...message, triggerTurn: options?.triggerTurn });
			if (message.customType === "slate-hard-handoff") {
				assert.equal(store.paused, false);
				assert.equal(options.triggerTurn, true);
			}
			if (broke.includes("send")) throw new Error("send denied");
			if (message.customType === "slate-normal-handoff") countRun();
		},
	} as unknown as ExtensionAPI;
	const store = new SlateStore(pi);
	store.orchestratorMode = true;
	store.paused = true;
	store.pauseReason = "context-budget";
	const config: { workflow?: { asyncThreadScheduling?: boolean } } = {};
	let readConfig = () => config;
	const handoff = registerSlateHandoff(pi, store, () => readConfig(), occupancy);
	registerSlateMode(pi, store, handoff, () => readConfig(), assert.fail);
	const ctx = {
		cwd, hasUI: true,
		isProjectTrusted: () => true,
		isIdle: () => isIdle,
		getContextUsage: () => { if (broke.includes("budget read")) throw new Error("unexpected budget check"); },
		sessionManager: { getEntries: () => {
			if (broke.includes("getEntries")) throw new Error("entry count denied");
			return entries;
		}, getBranch: () => activeBranch(), getSessionId: () => {
			if (broke.includes("session id")) throw new Error("stale context");
			return sessionId;
		}, getSessionFile: () => undefined },
		ui: { notify: (message: string) => notices.push(message), setStatus() {} },
		newSession: async () => { operations.push("replace"); assert.fail("a reset must stay in the same session"); },
		waitForIdle: () => { operations.push("wait"); return idle(); },
		compact: (options: typeof compaction) => {
			operations.push("compact");
			if (broke.includes("compact")) throw new Error("compact denied");
			compaction = options;
		},
	} as unknown as ExtensionCommandContext;
	async function event(name: string, data: unknown = {}) {
		let result;
		for (const hook of handlers.get(name) ?? []) {
			result = await hook(data, ctx);
			if (name === "input" && result?.action === "handled") break;
		}
		return result;
	}
	const compact = (reason: string, customInstructions?: string) => event("session_before_compact", { reason, customInstructions, preparation: { tokensBefore: 70 } });
	async function start(args = "handoff --hard") {
		const pending = command(args, ctx);
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.ok(compaction);
		return { options: compaction, done: () => pending };
	}
	async function finish(result: Awaited<ReturnType<typeof compact>>, kept = "fresh", summary = result.compaction.summary, id = "fresh") {
		entries.push({ type: "compaction", summary, firstKeptEntryId: kept, id, tokensBefore: 70 });
		await event("session_compact", { reason: "manual", compactionEntry: { id: "old" } });
		compaction!.onComplete!({ summary, firstKeptEntryId: kept, tokensBefore: 70 });
	}
	const accept = (brief: string, purpose?: Parameters<typeof handoff.acceptNormalHandoff>[3], callId = "fixture-call") => {
		entries.push({ type: "message", id: `call-${entries.length}`, message: { role: "assistant", content: [{ type: "toolCall", id: "fixture-call", name: "handoff" }] } });
		handoff.acceptNormalHandoff(ctx, callId, brief, purpose);
	};
	const countRun = () => {
		handlers.get("before_agent_start")![0]!({}, ctx);
		handlers.get("agent_start")![0]!({}, ctx);
	};
	return {
		store, ctx, entries, notices, operations, event, compact, start, finish, accept, messages,
		deferredMarkers,
		marker: (text = deferredMarkers.shift()) => {
			return text && event("input", { text, source: "extension" });
		},
		ownsNormalReset: handoff.ownsNormalReset, countRun,
		busy: () => { isIdle = false; },
		config: (fn: typeof readConfig) => { readConfig = fn; },
		pending: () => compaction,
		endReset: handoff.endReset,
		command: (args: string) => command(args, ctx),
		broken: (...names: string[]) => { broke = names; },
		wait: (fn: typeof idle) => { idle = fn; },
		session: (id: string) => { sessionId = id; },
		branch: (fn: typeof activeBranch) => { activeBranch = fn; },
		purpose(purpose: string, consumed = false, id = "main") {
			entries.push({ type: "custom", customType: "slate-handoff-purpose", data: { sessionId: id, purpose, consumed } });
		},
	};
}

const resetLookup = "Call `threads({parentSession: true})` to list the newest earlier threads. To list threads further back, call `threads` with `before` set to the oldest thread identifier shown. To read a report, pass its episode identifier from the list to `episode`.";
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

for (const kind of ["normal", "hard"] as const) {
	for (const [setting, count] of [[true, 0], [true, 2], [false, 0], [undefined, 0], [true, -1], [true, -2]] as const) {
		test(`${kind} reset uses the stored thread count: ${setting}/${count}`, { timeout: 2000 }, async t => {
			let reads = 0;
			let waiting = 3;
			const f = fixture(t, count === -2 ? undefined : () => {
				reads++;
				if (count < 0) throw new Error("fixture counts unavailable");
				return { running: count === 2 ? [{}] : [], waiting };
			});
			t.after(() => f.endReset());
			f.config(() => ({ workflow: { asyncThreadScheduling: setting } }));
			let done: Promise<unknown>;
			if (kind === "normal") {
				f.accept("fixture brief");
				await f.event("agent_settled");
				done = Promise.resolve(f.marker());
				await tick();
			} else {
				const reset = await f.start();
				done = reset.done();
			}
			assert.equal(reads, 0);
			waiting = count === 2 ? 1 : 0;
			const options = f.pending()!;
			const result = await f.compact("manual", options.customInstructions);
			assert.equal(reads, setting === true && count !== -2 ? 1 : 0);
			if (count < 0) {
				assert.deepEqual(result, { cancel: true });
				options.onError!(new Error("Compaction cancelled"));
				await done;
				assert.match(f.notices.join("\n") + JSON.stringify(f.messages), /could not prepare.*(fixture counts unavailable|could not read live thread counts)/);
				assert.equal(f.store.paused, true);
				return;
			}
			const prefix = kind === "normal" ? "A normal handoff reset the conversation in this same session." :
				"A hard handoff reset the conversation in this session. This is an abnormal situation.";
			const rest = kind === "normal" ? "Handoff purpose: context-budget.\n\n" + resetLookup + "\n\nHandoff brief:\nfixture brief" :
				"Handoff purpose: user-request.\n\nCheck your Slate records before continuing. The records may be incomplete.\n\n" + resetLookup + "\n\nNo brief exists.";
			const summary = prefix + (setting === true ? `\n\nThreads still in progress: ${count}.` : "") + "\n\n" + rest;
			assert.equal(result.compaction.summary, summary);
			assert.equal(f.store.claimNextThreadId(), "t1");
			await f.finish(result);
			await done;
			assert.equal(f.entries.find(row => row.type === "compaction")?.summary, summary);
			assert.deepEqual((f.entries.find(row => row.customType === "slate-state")?.data as SlateSnapshot).resetBoundaries, [["main", 1]]);
			if (kind === "normal") {
				await tick();
				await f.marker();
				await tick();
			}
			assert.ok(f.messages.some(item => item.customType === `slate-${kind}-handoff` && item.triggerTurn === true));
			assert.equal(f.store.paused, false);
		});
	}
	for (const when of ["before verification", "after verification"] as const) {
		test(`${kind} reset rejects a changed thread count ${when}`, { timeout: 2000 }, async t => {
			const f = fixture(t, () => ({ running: [{}], waiting: 0 }));
			t.after(() => f.endReset());
			f.config(() => ({ workflow: { asyncThreadScheduling: true } }));
			let done: Promise<unknown>;
			if (kind === "normal") {
				f.accept("fixture brief");
				await f.event("agent_settled");
				done = Promise.resolve(f.marker());
				await tick();
			} else {
				const reset = await f.start();
				done = reset.done();
			}
			const options = f.pending()!;
			const result = await f.compact("manual", options.customInstructions);
			const summary: string = result.compaction.summary;
			assert.match(summary, /Threads still in progress: 1\./);
			const changed = summary.replace("Threads still in progress: 1.", "Threads still in progress: 2.");
			const stored = { type: "compaction", id: "fresh", firstKeptEntryId: "fresh", tokensBefore: 70,
				summary: when === "before verification" ? changed : summary };
			f.entries.push(stored);
			await f.event("session_compact", { reason: "manual", compactionEntry: stored });
			assert.equal(f.store.paused, when === "before verification", "pause after first verification");
			stored.summary = changed;
			options.onComplete!({ summary, firstKeptEntryId: stored.id, tokensBefore: 70 });
			await done;
			if (kind === "normal") {
				await tick();
				await f.marker();
				await tick();
			}
			assert.equal(f.messages.some(item => item.triggerTurn === true), false, "no continuation requested");
			assert.match(f.notices.join("\n"), when === "after verification"
				? /reset is no longer in effect on the current branch\. Slate did not request a run/
				: kind === "normal" ? /could not verify the stored compaction/ : /stored a replacement compaction/);
		});
	}
}

for (const scenario of ["success", "abort", "user", "branch", "busy", "ran first", "preparation", "unverified", "replaced", "newer", "already ran", "ran before verification", "save failures", "send failure", "defer failure", "shutdown", "replacement", "pi refuses"] as const) {
	test(`normal handoff owner: ${scenario}`, { timeout: 2000 }, async t => {
		const f = fixture(t);
		if (scenario === "success") f.store.paused = false;
		f.accept("first brief", "track-boundary");
		f.accept("  \nsecond brief  ");
		assert.equal(f.ownsNormalReset(), true);
		assert.equal(f.pending(), undefined);
		const purpose = scenario === "success" ? "user-request" : "context-budget";
		f.broken("budget read");
		await f.event("agent_end");
		f.broken();
		assert.deepEqual(await f.compact("threshold"), { cancel: true });
		for (const command of ["handoff", "handoff --hard", "resume", "off"]) await f.command(command);
		assert.ok(f.notices.slice(-4).every(message => /normal handoff reset is in progress/.test(message)));
		if (scenario === "user") await f.event("message_start", { message: { role: "user" } });
		for (const customType of ["slate-kickoff", "slate-kickoff-claimed"]) {
			await f.event("message_start", { message: { role: "custom", customType, display: false } });
		}
		if (scenario === "defer failure") f.broken("defer");
		await f.event("agent_settled", { aborted: scenario === "abort" });
		if (scenario === "abort" || scenario === "user") {
			assert.equal(f.ownsNormalReset(), true);
			assert.deepEqual(f.deferredMarkers, []);
		}
		if (scenario === "branch") f.branch(() => []);
		if (scenario === "busy") f.busy();
		if (scenario === "ran first") f.countRun();
		if (scenario === "shutdown") f.endReset();
		const started = f.marker();
		await tick();
		if (scenario === "busy") {
			assert.equal(f.pending(), undefined);
			assert.equal(f.ownsNormalReset(), true);
			f.endReset();
			return;
		}
		if (["abort", "user", "branch", "ran first", "shutdown", "defer failure"].includes(scenario)) {
			await started;
			assert.equal(f.pending(), undefined);
			assert.equal(f.ownsNormalReset(), false);
			if (scenario !== "shutdown") {
				assert.equal(f.messages[0]?.customType, "slate-handoff-failure");
				assert.equal(f.messages[0]?.triggerTurn, false);
				assert.equal(f.messages[0]?.display, false);
				await f.command("resume");
				assert.match(f.notices.at(-1)!, /pause cleared/);
			}
			return;
		}
		const options = f.pending();
		assert.ok(options?.customInstructions);
		assert.throws(() => f.accept("a third brief"), /normal handoff reset is in progress/);
		if (scenario === "pi refuses") options.onError!(new Error("No model selected"));
		else if (scenario === "preparation") {
			f.broken("getEntries");
			assert.deepEqual(await f.compact("manual", options.customInstructions), { cancel: true });
			options.onError!(new Error("Compaction cancelled"));
		} else {
			const result = await f.compact("manual", options.customInstructions);
			assert.equal(result.compaction.summary, `A normal handoff reset the conversation in this same session.\n\nHandoff purpose: ${purpose}.\n\n${resetLookup}\n\nHandoff brief:\n  \nsecond brief  `);
			if (scenario === "save failures") f.broken("slate-state", "slate-handoff-purpose");
			if (scenario === "unverified") options.onComplete!(result.compaction);
			else if (scenario === "replacement") {
				f.endReset();
				f.session("new-session");
				f.accept("new owner");
				await f.finish(result);
				await tick();
				assert.equal(f.ownsNormalReset(), true);
				assert.equal(f.store.paused, true);
				assert.deepEqual(f.messages, []);
				return;
			} else if (scenario === "ran before verification") {
				f.entries.push({ type: "compaction", id: "fresh", firstKeptEntryId: "fresh", summary: result.compaction.summary });
				f.countRun();
				await f.event("session_compact", { reason: "manual" });
				options.onComplete!(result.compaction);
			} else await f.finish(result, scenario === "replaced" ? "old" : "fresh");
		}
		await started;
		if (scenario === "already ran") f.countRun();
		if (scenario === "newer") f.entries.push({ type: "compaction", id: "newer" });
		if (scenario === "send failure") f.broken("send");
		await tick();
		await f.marker();
		await tick();
		assert.equal(f.ownsNormalReset(), false);
		const expectedFailures = scenario === "save failures" ? 2 : scenario === "success" || scenario === "already ran" || scenario === "ran before verification" ? 0 : 1;
		assert.deepEqual(f.messages.filter(message => message.customType === "slate-handoff-failure").map(message => message.triggerTurn), Array(expectedFailures).fill(false));
		assert.equal(f.messages.filter(message => message.customType === "slate-normal-handoff").length, scenario === "success" || scenario === "send failure" ? 1 : 0);
	});
}

for (const scenario of ["automatic", "paused", "other error", "early run", "waiting prompt", "branch move", "send failure", "queue failure", "reload", "idle limit"] as const) {
	test(`normal handoff short history: ${scenario}`, { timeout: 2000 }, async t => {
		const f = fixture(t);
		t.after(() => f.endReset());
		f.store.paused = scenario === "paused";
		let idleTick: (() => void) | undefined;
		if (scenario === "idle limit") {
			const interval = globalThis.setInterval;
			t.mock.method(globalThis, "setInterval", (callback: () => void, delay?: number) => {
				assert.equal(delay, 1000);
				idleTick = callback;
				return interval(() => {}, 60_000);
			});
		}
		f.accept("short history brief");
		await f.event("agent_settled");
		const started = f.marker();
		await tick();
		if (scenario === "early run") f.countRun();
		f.pending()!.onError!(new Error(scenario === "other error" ? "Nothing to compact (different reason)" : "Nothing to compact (session too small)"));
		await started;
		const refusal = "slate: Pi refused the handoff reset because the history is short. The conversation stays unchanged. The orchestrator should tell the user and continue with the next step without another handoff.";
		const notice = scenario === "paused" ? /Nothing to compact.*Run \/slate handoff .* or \/slate resume/
			: scenario === "other error" ? /Nothing to compact \(different reason\)/ : refusal;
		if (typeof notice === "string") assert.equal(f.notices[0], notice);
		else assert.match(f.notices[0]!, notice);
		assert.deepEqual(f.messages, [{ customType: "slate-handoff-failure", content: f.notices[0], display: false, triggerTurn: false }]);
		assert.equal(f.store.paused, scenario === "paused");
		assert.equal(f.operations.filter(op => op === "slate-handoff-purpose").length, 1);
		if (scenario === "waiting prompt") f.countRun();
		if (scenario === "branch move") f.branch(() => []);
		if (scenario === "send failure") f.broken("send");
		if (scenario === "queue failure") f.broken("defer");
		if (scenario === "reload") f.endReset(f.ctx);
		await tick();
		if (scenario === "idle limit") {
			for (let second = 0; second < 30; second++) idleTick!();
		}
		await f.marker();
		await tick();
		const failure = {
			"branch move": "the accepting handoff call is not on the current branch. Slate did not request a run.",
			"send failure": "Slate could not request the next run: Error: send denied",
			"queue failure": "Slate could not queue the next run: Error: defer denied",
			reload: "the session reload stopped the request for the next run.",
			"idle limit": "Slate could not start the next run.",
		};
		if (scenario in failure) {
			assert.equal(f.notices.length, scenario === "send failure" ? 3 : 2);
			assert.equal(f.notices[1], `slate: Pi refused the reset, and ${failure[scenario as keyof typeof failure]}`);
		} else assert.equal(f.notices.length, 1);
		const next = f.messages.filter(message => message.customType === "slate-normal-handoff");
		assert.equal(next.length, scenario === "automatic" || scenario === "send failure" ? 1 : 0);
		if (scenario === "automatic") assert.deepEqual(next[0], { customType: "slate-normal-handoff", display: false, triggerTurn: true,
			content: "Pi refused the handoff reset because the history is short. The conversation stays unchanged. Tell the user and continue with the next step without another handoff." });
		assert.equal(f.ownsNormalReset(), false);
		if (scenario === "automatic" || scenario === "waiting prompt") f.accept("new brief");
	});
}

for (const scenario of ["unreadable context", "different session"] as const) {
	test(`normal handoff retires quietly after settlement: ${scenario}`, { timeout: 2000 }, async t => {
		const f = fixture(t);
		f.accept("brief");
		await f.event("agent_settled", { aborted: true });
		if (scenario === "unreadable context") f.broken("session id");
		else f.session("replacement");
		await tick();
		assert.equal(f.ownsNormalReset(), false);
		assert.deepEqual(f.messages, []);
		assert.deepEqual(f.notices, []);
	});
}

test("normal handoff ignores a marker from an earlier owner or phase", { timeout: 2000 }, async t => {
	const f = fixture(t);
	t.after(() => f.endReset());
	f.accept("earlier brief");
	await f.event("agent_settled");
	const earlier = f.deferredMarkers.shift()!;
	f.endReset();
	f.accept("current brief");
	await f.event("agent_settled");
	const stale = f.marker(earlier);
	await tick();
	assert.equal(f.pending(), undefined, "an earlier owner cannot start compaction");
	assert.deepEqual(await stale, { action: "handled" });

	const waiting = f.deferredMarkers[0]!;
	const started = f.marker();
	await tick();
	const result = await f.compact("manual", f.pending()!.customInstructions);
	await f.finish(result);
	await started;
	assert.deepEqual(await f.marker(waiting), { action: "handled" });
	await tick();
	assert.equal(f.messages.length, 0);
	await f.marker();
	await tick();
	assert.deepEqual(f.messages.map(message => message.customType), ["slate-normal-handoff"]);
});

for (const scenario of ["stopped", "unreadable", "no edit", "other target", "replacement", "overflow", "later reply", "missing call", "early edit"] as const) {
	test(`normal handoff retry evidence: ${scenario}`, { timeout: 2000 }, async t => {
		const f = fixture(t);
		f.accept("brief");
		const call = f.entries[0]!;
		f.entries.push({ type: "message", id: "attempt", message: {
			role: "assistant", stopReason: "error",
			errorMessage: scenario === "overflow" ? "503 service unavailable: context_length_exceeded" : "503 service unavailable",
		} });
		if (scenario !== "early edit") await f.event("agent_end");
		if (scenario !== "no edit") f.entries.push({
			type: "context_edit", id: "omit", timestamp: new Date(0).toISOString(), targetId: scenario === "other target" ? call.id : "attempt",
			replacement: scenario === "replacement" ? { role: "assistant", content: [] } : null,
		});
		if (scenario === "early edit") await f.event("agent_end");
		if (scenario === "later reply") {
			f.entries.push({ type: "message", id: "reply", message: { role: "assistant", stopReason: "stop" } });
		}
		if (scenario === "missing call") f.branch(() => f.entries.slice(1));
		if (scenario === "unreadable") f.branch(() => { throw new Error("branch read denied"); });
		await f.event("agent_before_settle");
		await f.event("agent_settled", { aborted: false });
		assert.equal(f.ownsNormalReset(), true);
		if (scenario === "unreadable") f.branch(() => f.entries);
		if (scenario === "unreadable" || scenario === "stopped") assert.deepEqual(f.deferredMarkers, []);
		const started = f.marker();
		await tick();
		const reason = scenario === "stopped" ? /the accepting run stopped/
			: scenario === "unreadable" ? /could not read the session branch/
			: scenario === "missing call" ? /not on the current branch/ : undefined;
		if (reason) {
			assert.equal(f.pending(), undefined);
			assert.equal(f.ownsNormalReset(), false);
			assert.match(f.notices.join("\n"), reason);
			assert.equal(f.messages.length, 1);
			assert.equal(f.messages[0]?.customType, "slate-handoff-failure");
			assert.equal(f.messages[0]?.triggerTurn, false);
			assert.equal(f.messages[0]?.display, false);
			assert.match(f.messages[0]!.content, reason);
			assert.equal(f.store.paused, true);
			assert.deepEqual(f.entries.filter(entry => entry.customType === "slate-handoff-purpose").map(entry => entry.data),
				[{ sessionId: "main", purpose: "context-budget" }]);
		} else {
			const options = f.pending();
			assert.ok(options?.customInstructions);
			const result = await f.compact("manual", options.customInstructions);
			await f.finish(result);
			await started;
			await tick();
			await f.marker();
			await tick();
			assert.equal(f.ownsNormalReset(), false);
			assert.deepEqual(f.messages.map(message => message.customType), ["slate-normal-handoff"]);
		}
	});
}

for (const scenario of ["hard pending", "no call", "write denied", "blank", "oversize"] as const) {
	test(`normal handoff refuses ${scenario}`, { timeout: 2000 }, async t => {
		const f = fixture(t);
		let allow!: () => void;
		let pending: Promise<void> | undefined;
		if (scenario === "hard pending") {
			const wait = new Promise<void>(resolve => { allow = resolve; });
			f.wait(() => wait);
			pending = f.command("handoff --hard");
		}
		if (scenario === "write denied") f.broken("slate-handoff-purpose");
		try {
			const expected = { "hard pending": /hard handoff reset/, "no call": /could not find/, "write denied": /could not save/, blank: /nonblank/, oversize: /6001 Unicode code points/ };
			const brief = scenario === "blank" ? " \n " : scenario === "oversize" ? "🪵".repeat(6001) : "brief";
			assert.throws(() => f.accept(brief, "post-check", scenario === "no call" ? "not-stored" : undefined), expected[scenario]);
			assert.equal(f.ownsNormalReset(), false);
		} finally {
			if (pending) {
				f.endReset();
				allow();
				await pending;
			}
		}
	});
}

test("handoff refuses outside orchestrator mode without side effects", { timeout: 2000 }, async t => {
	const f = fixture(t);
	f.store.orchestratorMode = false;
	for (const command of ["handoff", "handoff --hard"]) await f.command(command);
	assert.deepEqual(f.notices, Array(2).fill("slate: orchestrator mode is not active — nothing to hand off."));
	assert.deepEqual(f.operations, []);
});

for (const form of ["handoff", "handoff --hard"] as const) {
	for (const hasUI of [true, false]) {
		test(`${form} rejects leading options ${hasUI ? "with" : "without"} a user interface`, { timeout: 2000 }, async t => {
			const f = fixture(t);
			Object.defineProperty(f.ctx, "hasUI", { value: hasUI });
			const reports: string[] = [];
			t.mock.method(console, "warn", (text: string) => reports.push(text));
			const expected = "Usage: /slate handoff [focus] or /slate handoff --hard [focus].";
			for (const mode of [false, true]) {
				f.store.orchestratorMode = mode;
				const options = ["--track-boundary", "--post-check", "--context-budget", "--user-request", "--Hard", ...(form.endsWith("--hard") ? ["--hard"] : [])];
				const inputs = [...options.map(option => `${option} Inspect records`), "--track-boundary", "--help Inspect records"];
				for (const input of inputs) {
					await f.command(`${form} ${input}`);
					assert.deepEqual(f.notices.splice(0), hasUI ? [expected] : [], input);
					assert.deepEqual(reports.splice(0), hasUI ? [] : [expected], input);
					assert.deepEqual([f.operations, f.messages, f.entries], [[], [], []], input);
					assert.equal(f.pending(), undefined, input);
				}
			}
		});
	}
}

test("a saved pause without a recognized reason permits a handoff request", { timeout: 2000 }, async t => {
	const f = fixture(t);
	const data = { ...f.store.snapshot(), pauseReason: "adoption" };
	f.entries.push({ type: "custom", customType: "slate-state", data });
	f.store.restore(f.ctx);
	assert.equal(f.store.paused, true);
	assert.equal(f.store.pauseReason, undefined);
	await f.command("handoff");
	assert.equal(f.messages.at(-1)?.customType, "slate-handoff-request");
	assert.equal(f.messages.at(-1)?.triggerTurn, true);
});

test("the handoff tool defaults to the budget purpose without a user request", { timeout: 2000 }, t => {
	const f = fixture(t);
	f.accept("brief");
	assert.deepEqual(f.entries.at(-1)?.data, { sessionId: "main", purpose: "context-budget" });
	assert.ok(!f.operations.includes("replace"));
	f.endReset();
});

test("a request reports once without a terminal and keeps a later option-like focus word", { timeout: 2000 }, async t => {
	const f = fixture(t);
	const reports: string[] = [];
	t.mock.method(console, "log", (text: string) => reports.push(text));
	Object.defineProperty(f.ctx, "hasUI", { value: false });
	await f.command("handoff Inspect --post-check");
	assert.deepEqual(f.notices, []);
	assert.deepEqual(reports, ["slate: Slate asked the orchestrator to hand off in this session."]);
	assert.deepEqual(f.operations, ["send:slate-handoff-request"]);
	assert.match(f.messages[0]!.content, /Handoff focus: Inspect --post-check/);
});

test("a request is refused during either reset", { timeout: 2000 }, async t => {
	const f = fixture(t);
	f.accept("brief");
	await f.command("handoff");
	assert.match(f.notices.at(-1)!, /normal handoff reset is in progress/);
	f.endReset();
	const hard = await f.start();
	await f.command("handoff");
	assert.match(f.notices.at(-1)!, /hard handoff reset is in progress/);
	f.endReset();
	await hard.done();
});

async function prepareRequestedReset(f: ReturnType<typeof fixture>, brief: string, purpose?: "post-check") {
	f.accept(brief, purpose);
	await f.event("agent_settled");
	const done = f.marker();
	await tick();
	const options = f.pending()!;
	const result = await f.compact("manual", options.customInstructions);
	return { result, done, options };
}

for (const scenario of ["latest", "clear focus", "bare clears focus", "send failure", "failed repeat", "notice failure", "mode off", "session mismatch", "aborted retry", "failed retry", "normal consumes", "hard consumes"] as const) {
	test(`handoff request focus: ${scenario}`, { timeout: 2000 }, async t => {
		const f = fixture(t);
		t.after(() => f.endReset());
		if (scenario === "send failure") f.broken("send");
		if (scenario === "notice failure") t.mock.method(f.ctx.ui, "notify", () => { throw new Error("notice denied"); });
		await f.command("handoff First focus");
		if (scenario === "latest") await f.command("handoff Latest focus");
		if (scenario === "clear focus") await f.command("handoff   ");
		if (scenario === "bare clears focus") await f.command("handoff");
		if (scenario === "failed repeat") {
			f.broken("send");
			await f.command("handoff Rejected focus");
		}
		if (scenario === "send failure" || scenario === "failed repeat") {
			assert.match(f.notices.at(-1)!, /could not send the handoff request:.*send denied/);
			assert.equal(f.entries.length, 0);
			f.broken();
		}
		if (scenario === "mode off") {
			await f.command("off");
			await f.command("on");
			f.store.paused = true;
			f.store.pauseReason = "context-budget";
		}
		if (scenario === "session mismatch") f.session("other");
		if (scenario === "aborted retry") {
			f.accept("cancelled brief");
			await f.event("agent_settled", { aborted: true });
			await tick();
			assert.match(f.notices.at(-1)!, /accepting run stopped/);
		}
		if (scenario === "failed retry" || scenario === "normal consumes") {
			const first = await prepareRequestedReset(f, "first brief");
			assert.match(first.result.compaction.summary, /Handoff focus: First focus/);
			if (scenario === "failed retry") {
				first.options.onError!(new Error("compaction denied"));
				assert.equal(f.store.paused, true);
			} else {
				await f.finish(first.result);
			}
			await first.done;
			if (scenario === "normal consumes") f.countRun();
		}
		if (scenario === "hard consumes") {
			const hard = await f.start();
			const result = await f.compact("manual", hard.options.customInstructions);
			assert.doesNotMatch(result.compaction.summary, /First focus/);
			await f.finish(result);
			await hard.done();
		}
		const explicit = scenario === "latest" ? "post-check" : undefined;
		const brief = " " + "🪵".repeat(5998) + "\n";
		const { result, done } = await prepareRequestedReset(f, brief, explicit);
		const purpose = explicit ?? (["send failure", "mode off", "session mismatch"].includes(scenario) ? "context-budget" : "user-request");
		const focus = scenario === "latest" ? "Latest focus" :
			["failed repeat", "notice failure", "aborted retry", "failed retry"].includes(scenario) ? "First focus" : undefined;
		assert.equal(result.compaction.summary, `A normal handoff reset the conversation in this same session.\n\nHandoff purpose: ${purpose}.${focus ? `\n\nHandoff focus: ${focus}` : ""}\n\n${resetLookup}\n\nHandoff brief:\n${brief}`);
		f.endReset();
		await done;
	});
}

for (const kind of ["normal", "hard"] as const) {
	test(`a verified ${kind} reset consumes a bare request before a later budget pause`, { timeout: 2000 }, async t => {
		const f = fixture(t);
		t.after(() => f.endReset());
		await f.command("handoff");
		if (kind === "normal") {
			const first = await prepareRequestedReset(f, "first brief");
			await f.finish(first.result);
			await first.done;
			f.countRun();
		} else {
			const hard = await f.start();
			await f.finish(await f.compact("manual", hard.options.customInstructions));
			await hard.done();
		}
		assert.equal(f.store.paused, false);
		f.store.paused = true;
		f.store.pauseReason = "context-budget";
		const { result, done } = await prepareRequestedReset(f, "budget brief");
		assert.equal(result.compaction.summary, "A normal handoff reset the conversation in this same session.\n\nHandoff purpose: context-budget.\n\n" + resetLookup + "\n\nHandoff brief:\nbudget brief");
		f.endReset();
		await done;
	});
}

for (const source of ["command", "budget"]) {
	for (const outcome of ["cancelled", "failed"]) {
		test(`hard handoff reuses purpose after ${outcome} normal reset from ${source}`, { timeout: 2000 }, async t => {
			const f = fixture(t);
			t.after(() => f.endReset());
			if (source === "command") {
				f.purpose("context-budget");
				await f.command("handoff Requested focus");
			}
			if (outcome === "cancelled") {
				f.accept("normal brief");
				await f.event("agent_settled", { aborted: true });
				await tick();
			} else {
				const { options, done } = await prepareRequestedReset(f, "normal brief");
				options.onError!(new Error("compaction denied"));
				await done;
			}
			const purpose = source === "budget" ? "context-budget" : "user-request";
			assert.deepEqual(f.entries.findLast(entry => entry.customType === "slate-handoff-purpose")?.data, { sessionId: "main", purpose });
			const hard = await f.start();
			const { compaction } = await f.compact("manual", hard.options.customInstructions);
			assert.match(compaction.summary, new RegExp(`Handoff purpose: ${purpose}\\.`));
			assert.doesNotMatch(compaction.summary, /Requested focus/);
			f.endReset();
			await hard.done();
		});
	}
}

test("hard handoff chooses only its own manual compaction and keeps threshold rules", { timeout: 2000 }, async t => {
	const f = fixture(t);
	assert.equal(await f.compact("manual"), undefined);
	assert.equal(await f.compact("overflow"), undefined);
	f.store.paused = false;
	assert.deepEqual(await f.compact("threshold"), { cancel: true });
	const { options, done } = await f.start();
	assert.deepEqual(await f.compact("manual", "other operation"), { cancel: true });
	assert.deepEqual(await f.compact("overflow"), { cancel: true });
	f.session("other");
	assert.equal(await f.compact("manual", options.customInstructions), undefined);
	f.session("main");
	assert.deepEqual(await f.compact("threshold"), { cancel: true });
	assert.match(f.notices.at(-1)!, /hard handoff reset is in progress/);
	f.store.paused = false;
	assert.deepEqual(await f.compact("threshold"), { cancel: true });
	assert.match(f.notices.at(-1)!, /hard handoff reset is in progress/);
	assert.equal(f.store.paused, false);
	const result = await f.compact("manual", options.customInstructions);
	assert.equal(result.compaction.firstKeptEntryId, null);
	assert.deepEqual(await f.compact("manual", options.customInstructions), { cancel: true });
	await f.finish(result);
	await done();
	assert.equal(await f.compact("manual", options.customInstructions), undefined);
	assert.equal(f.store.paused, false);
});

for (const reason of ["manual", "overflow", "threshold"]) {
	for (const fault of ["session identifier", "mode", "configuration", "console warning", "notice"]) {
		test(`hard handoff cancels ${reason} despite a ${fault} fault`, { timeout: 2000 }, async t => {
			const f = fixture(t);
			f.store.paused = false;
			const { done } = await f.start();
			const fail = () => { throw new Error(`${fault} read failed`); };
			try {
				switch (fault) {
					case "session identifier": t.mock.method(f.ctx.sessionManager, "getSessionId", fail, { times: 1 }); break;
					case "mode": {
						let first = true;
						Object.defineProperty(f.store, "orchestratorMode", { get: () => {
							if (first) { first = false; fail(); }
							return true;
						} });
						break;
					}
					case "configuration": {
						let first = true;
						f.config(() => {
							if (first) { first = false; fail(); }
							return {};
						});
						break;
					}
					case "console warning": t.mock.method(console, "warn", fail, { times: 1 }); break;
					case "notice": t.mock.method(f.ctx.ui, "notify", fail, { times: 1 }); break;
				}
				assert.deepEqual(await f.compact(reason), { cancel: true });
				assert.equal(f.store.paused, false);
				assert.deepEqual(f.operations, ["wait", "compact"]);
				if (fault === "session identifier") assert.match(f.notices.join("\n"), /could not prepare the hard handoff.*session identifier read failed/);
				if (fault === "console warning") assert.match(f.notices.join("\n"), /reset is in progress/);
			} finally { f.endReset(); await done(); }
		});
	}
}

test("threshold compaction outside reset keeps the pause and failure behavior", { timeout: 2000 }, async t => {
	const f = fixture(t);
	f.store.paused = false;
	assert.deepEqual(await f.compact("threshold"), { cancel: true });
	assert.equal(f.store.paused, true);
	assert.equal(f.store.pauseReason, "context-budget");
	assert.deepEqual(f.operations, ["slate-state", "send:slate-pause"]);
	assert.deepEqual(f.notices, ["slate: auto-compaction intercepted — paused instead. The orchestrator should now hand off in this session. If it does not, run /slate handoff [focus]. If that does not help, run /slate handoff --hard [focus]."]);
	assert.equal(await f.compact("threshold"), undefined, "a paused session allows compaction");
	f.store.paused = false;
	f.broken("slate-state");
	await assert.rejects(f.compact("threshold"), /write denied/);
	assert.equal(f.store.paused, true);
	assert.deepEqual(f.operations, ["slate-state", "send:slate-pause", "slate-state"]);
	assert.equal(f.notices.length, 1);
});

for (const change of ["throws", "new compaction", "changed summary", "kept message"] as const) {
	test(`hard handoff does not request a run when the final branch check finds: ${change}`, { timeout: 2000 }, async t => {
		const f = fixture(t);
		const { options, done } = await f.start();
		const result = await f.compact("manual", options.customInstructions);
		await f.finish(result);
		const verified = f.entries[0]!;
		f.branch(() => {
			switch (change) {
				case "throws": throw new Error("branch unavailable");
				case "new compaction": return [verified, { ...verified, id: "different", firstKeptEntryId: "different" }];
				case "changed summary": return [{ ...verified, summary: "Other summary" }];
				case "kept message": return [{ ...verified, firstKeptEntryId: "earlier" }];
			}
		});
		await done();
		assert.match(f.notices.join("\n"), /the reset is no longer in effect on the current branch\. Slate did not request a run\./);
		assert.ok(!f.operations.includes("send:slate-hard-handoff"));
		assert.equal(f.store.paused, false);
		assert.ok(f.operations.includes("slate-handoff-purpose"));
	});
}

for (const scenario of ["verified", "both saves fail", "send fails", "kept", "other text", "moved", "no entry", "cancel", "pi refusal", "compaction error", "sync error", "idle error", "shutdown idle", "shutdown compact"] as const) {
	test(`hard handoff releases ownership: ${scenario}`, { timeout: 2000 }, async t => {
		const f = fixture(t);
		const verify = scenario === "verified" || scenario === "both saves fail" || scenario === "send fails";
		if (scenario === "sync error") f.broken("compact");
		if (scenario === "idle error") f.wait(() => Promise.reject(new Error("idle denied")));
		if (scenario === "shutdown idle") f.wait(() => new Promise(() => {}));
		const warn = scenario === "both saves fail" ? t.mock.method(console, "warn", () => {}) : undefined;
		if (warn) f.broken("slate-state", "slate-handoff-purpose");
		if (scenario === "send fails") f.broken("send");
		f.purpose("track-boundary");
		const run = f.command("handoff --hard Inspect records");
		if (scenario !== "sync error" && scenario !== "idle error") {
			for (const c of ["handoff --hard", "handoff", "resume", "off", ""]) await f.command(c);
			assert.equal(f.notices.filter(note => note.includes("in progress")).length, 5);
		}
		assert.ok(!f.operations.includes("replace"));
		assert.equal(f.store.orchestratorMode, true);
		assert.equal(f.store.paused, true);
		if (scenario.startsWith("shutdown")) {
			assert.deepEqual(await f.compact("manual", "ordinary"), { cancel: true });
			f.endReset();
		} else if (scenario !== "sync error" && scenario !== "idle error") {
			// Capture the options from the first command without starting a second reset.
			const result = await f.compact("manual", undefined);
			assert.deepEqual(result, { cancel: true });
			const options = f.pending()!;
			const own = scenario === "pi refusal" ? undefined : await f.compact("manual", options.customInstructions);
			if (own) assert.match(own.compaction.summary, /abnormal situation[\s\S]*track-boundary[\s\S]*Inspect records[\s\S]*No brief exists/);
			if (scenario === "pi refusal") options.onError!(new Error("Nothing to compact"));
			else if (scenario === "compaction error") options.onError!(new Error("compaction write denied"));
			else if (scenario === "cancel") options.onError!(new Error("Compaction cancelled"));
			else if (scenario === "no entry") options.onComplete!(own.compaction);
			else if (warn) {
				f.entries.push({ type: "compaction", id: "fresh", firstKeptEntryId: "fresh", summary: own.compaction.summary, tokensBefore: 70 });
				await f.event("session_compact", { reason: "manual", compactionEntry: { id: "old" } });
				assert.match(warn.mock.calls.map(call => call.arguments[0]).join("\n"), /could not save its state.*write denied/, "Expected the console warning before the callback");
				options.onComplete!({ ...own.compaction, firstKeptEntryId: "fresh" });
			} else {
				if (scenario === "moved") f.branch(() => []);
				await f.finish(own, scenario === "kept" ? "old" : "fresh", scenario === "other text" ? "Other" : undefined);
			}
		}
		await run;
		assert.equal(await f.compact("manual", "ordinary"), undefined);
		assert.equal(await f.compact("overflow"), undefined);
		if (scenario === "shutdown compact") {
			f.pending()?.onError?.(new Error("late cancellation"));
			assert.ok(!f.notices.some(note => note.includes("late cancellation")));
		}
		assert.equal(f.store.paused, !verify);
		assert.equal(f.operations.includes("send:slate-hard-handoff"), verify);
		assert.equal(f.notices.some(text => text.includes("reset complete")), verify);
		if (verify) assert.deepEqual(f.operations.slice(-3), ["slate-state", "slate-handoff-purpose", "send:slate-hard-handoff"]);
		else assert.ok(!f.operations.includes("slate-state"));
		const expected: Partial<Record<typeof scenario, RegExp>> = {
			"both saves fail": /could not save its state.*write denied[\s\S]*could not mark the purpose.*write denied/,
			"send fails": /could not request the next run.*send denied/,
			kept: /replacement compaction/, "other text": /replacement compaction/, moved: /replacement compaction/,
			"no entry": /could not verify/, cancel: /Compaction cancelled/, "pi refusal": /Nothing to compact/,
			"compaction error": /compaction write denied/, "sync error": /compact denied/, "idle error": /idle denied/,
		};
		if (expected[scenario]) assert.match(f.notices.join("\n"), expected[scenario]!);
		f.broken();
		if (scenario === "both saves fail") {
			assert.ok(!f.entries.some(row => row.customType === "slate-state"));
			assert.deepEqual(f.store.snapshot().resetBoundaries, [["main", 0]]);
			f.store.save();
			assert.deepEqual((f.entries.at(-1)?.data as SlateSnapshot).resetBoundaries, [["main", 0]]);
		}
		await f.command("resume");
		assert.equal(f.store.paused, false);
		await f.command("off");
		assert.equal(f.store.orchestratorMode, false);
	});
}

test("a second reset starts after the first reset retires and keeps the brief in order", { timeout: 2000 }, async t => {
  const f = fixture(t);
  const stop = "Pause affected work. Inspect after stop confirmation. Log the result first.";
  const brief = stop + "\n" + "Thread details. ".repeat(450) + "END OF BRIEF";
  f.entries.push({ type: "message", id: "brief", message: { role: "assistant", content: [{ type: "text", text: brief }] } });
  for (let i = 0; i < 2; i++) {
    const reset = await f.start();
    const result = await f.compact("manual", reset.options.customInstructions);
    const summary: string = result.compaction.summary;
    assert.ok(summary.includes("Handoff brief:\n" + stop), "the recovery stop must be first in the brief");
    assert.match(summary, /\[\.\.\. brief truncated\]/);
    assert.doesNotMatch(summary, /END OF BRIEF/);
    await f.finish(result, `fresh-${i}`, summary, `fresh-${i}`);
    await reset.done();
    assert.equal(f.operations.filter(op => op === "send:slate-hard-handoff").length, i + 1);
  }
});

test("hard handoff reports a status failure separately from the saved state", { timeout: 2000 }, async t => {
	const f = fixture(t);
	f.store.onDidChange = () => { throw new Error("status denied"); };
	const run = await f.start();
	const own = await f.compact("manual", run.options.customInstructions);
	await f.finish(own);
	await run.done();
	assert.ok(f.entries.some(entry => entry.customType === "slate-state"));
	assert.match(f.notices.join("\n"), /could not refresh.*status denied/);
	assert.doesNotMatch(f.notices.join("\n"), /could not save its state/);
	assert.ok(f.operations.includes("send:slate-hard-handoff"));
});


test("hard handoff checks the new compaction when Pi reports an older entry", { timeout: 2000 }, async t => {
	const f = fixture(t);
	const older = { type: "compaction", summary: "", firstKeptEntryId: "earlier", id: "old" };
	f.entries.push(older);
	const reset = await f.start();
	const own = await f.compact("manual", reset.options.customInstructions);
	older.summary = own.compaction.summary;
	await f.event("session_compact", { reason: "manual", compactionEntry: older });
	assert.equal(f.store.paused, true);
	assert.deepEqual(f.notices, []);
	await f.finish(own);
	await reset.done();
	assert.equal(f.store.paused, false);
	assert.ok(f.operations.includes("send:slate-hard-handoff"));
	assert.doesNotMatch(f.notices.join("\n"), /replacement/);
});

for (const scenario of ["matching", "replacement", "repeated storage notice"] as const) {
	test(`hard handoff checks stored content before the callback: ${scenario}`, { timeout: 2000 }, async t => {
		const f = fixture(t);
		const reset = await f.start();
		const own = await f.compact("manual", reset.options.customInstructions);
		const summary = scenario === "replacement" ? "Replacement" : own.compaction.summary;
		f.entries.push({ type: "compaction", id: "fresh", summary, firstKeptEntryId: "fresh", tokensBefore: 70 });
		await f.event("session_compact", { reason: "manual" });
		if (scenario === "repeated storage notice") await f.event("session_compact", { reason: "manual" });
		const valid = scenario !== "replacement";
		assert.equal(f.store.paused, !valid);
		assert.deepEqual(f.notices, []);
		assert.equal(f.operations.filter(operation => operation === "slate-state").length, valid ? 1 : 0);
		assert.deepEqual(f.store.snapshot().resetBoundaries, valid ? [["main", 0]] : undefined);
		assert.ok(!f.operations.includes("send:slate-hard-handoff"));
		reset.options.onComplete!({ ...own.compaction, summary });
		await reset.done();
		assert.equal(f.notices.length, 1);
		assert.match(f.notices[0]!, valid ? /reset complete/ : /replacement compaction/);
		assert.equal(f.store.paused, !valid);
		assert.equal(f.operations.includes("send:slate-hard-handoff"), valid);
	});
}

async function prepareNoticeReset(f: ReturnType<typeof fixture>, kind: "hard" | "normal") {
	let done: Promise<unknown>;
	if (kind === "normal") {
		f.accept("fixture brief");
		await f.event("agent_settled");
		done = Promise.resolve(f.marker());
		await tick();
	} else done = (await f.start()).done();
	const options = f.pending()!;
	const result = await f.compact("manual", options.customInstructions);
	return { done, options, compaction: result.compaction };
}

for (const scenario of ["overlap", "replacement", "hidden send failure", "warning delivery failure"] as const) {
	test(`normal reset reports ${scenario} before showing its warning`, { timeout: 2000 }, async t => {
		const f = fixture(t);
		t.after(() => f.endReset());
		const warn = t.mock.method(console, "warn", () => {});
		const { done, options, compaction } = await prepareNoticeReset(f, "normal");
		if (scenario === "hidden send failure") f.broken("send");
		if (scenario === "replacement") f.store.paused = true;
		else f.countRun();
		f.entries.push({ type: "compaction", id: "fresh", firstKeptEntryId: "fresh",
			summary: scenario === "replacement" ? "Another summary" : compaction.summary });
		await f.event("session_compact", { reason: "manual" });
		const report = scenario === "replacement" ? /could not verify the stored compaction/ : /a run started before Pi stored the reset/;
		assert.match(warn.mock.calls[0]!.arguments[0], report);
		assert.equal(f.messages.length, 1);
		assert.match(f.messages[0]!.content, report);
		assert.equal(f.messages[0]!.customType, "slate-handoff-failure");
		assert.equal(f.messages[0]!.triggerTurn, false);
		assert.equal(f.messages[0]!.display, false);
		assert.equal(f.notices.length, 0);
		if (scenario === "hidden send failure") assert.match(warn.mock.calls[1]!.arguments[0], /could not send the hidden handoff report/);
		const notify = scenario === "warning delivery failure" ? t.mock.method(f.ctx.ui, "notify", () => { throw new Error("chat refused"); }) : undefined;
		if (scenario === "replacement") options.onError!(new Error("Compaction fault"));
		else options.onComplete!(compaction);
		await done;
		await tick();
		assert.equal(f.notices.filter(message => report.test(message)).length, notify ? 0 : 1);
		if (scenario === "replacement") {
			assert.equal(f.store.paused, true);
			assert.match(f.notices.find(message => report.test(message))!, /Run \/slate handoff .* or \/slate resume/);
		}
		if (notify) {
			assert.equal(notify.mock.callCount(), 2);
			assert.equal(f.messages.length, 1);
			assert.equal(warn.mock.callCount(), 2);
		}
		if (scenario === "hidden send failure") assert.equal(f.notices.filter(message => message.includes("could not send the hidden handoff report")).length, 1);
	});
}

for (const kind of ["normal", "hard"] as const) {
	for (const outcome of ["next owner", "reload", "replacement", "invalid context", "throwing chat", "headless"] as const) {
		if (kind === "hard" && (outcome === "next owner" || outcome === "replacement" || outcome === "invalid context")) continue;
		test(`${kind} reset completion delivery: ${outcome}`, { timeout: 2000 }, async t => {
			const f = fixture(t);
			t.after(() => f.endReset());
			const warn = t.mock.method(console, "warn", () => {});
			const log = t.mock.method(console, "log", () => {});
			const { done, options, compaction } = await prepareNoticeReset(f, kind);
			if (outcome === "headless") Object.defineProperty(f.ctx, "hasUI", { value: false });
			f.entries.push({ type: "compaction", id: "fresh", firstKeptEntryId: "fresh", summary: compaction.summary });
			if (outcome === "throwing chat") t.mock.method(f.ctx.ui, "notify", () => { throw new Error("chat refused"); });
			await f.event("session_compact", { reason: "manual" });
			const complete = new RegExp(`${kind} handoff reset complete`);
			assert.equal(f.store.paused, false);
			assert.deepEqual(f.notices, []);
			assert.equal(log.mock.callCount(), outcome === "headless" ? 1 : 0);
			if (outcome === "headless") assert.match(log.mock.calls[0]!.arguments[0], complete);
			if (outcome === "next owner") {
				f.countRun();
				assert.equal(f.ownsNormalReset(), false);
				f.accept("next brief");
			}
			if (outcome === "reload") {
				if (kind === "normal") f.countRun();
				f.endReset(f.ctx);
			}
			if (outcome === "replacement" || outcome === "invalid context") {
				f.countRun();
				assert.equal(f.ownsNormalReset(), false);
				if (outcome === "replacement") f.session("next");
				else f.broken("session id");
			}
			options.onComplete!(compaction);
			await done;
			await tick();
			if (outcome === "throwing chat" || outcome === "headless") {
				if (kind === "normal") await f.marker();
				await tick();
				assert.deepEqual(f.messages.map(message => message.customType), [`slate-${kind}-handoff`]);
			} else assert.deepEqual(f.messages, []);
			assert.equal(f.notices.filter(message => complete.test(message)).length, outcome === "next owner" ? 1 : 0);
			assert.equal(f.ownsNormalReset(), outcome === "next owner");
			assert.equal(warn.mock.callCount(), outcome === "throwing chat" ? 1 : 0);
			if (outcome === "throwing chat") assert.match(warn.mock.calls[0]!.arguments[0], /could not show the notice/);
			assert.equal(log.mock.callCount(), outcome === "headless" ? 1 : 0);
		});
	}

	for (const paused of [false, true]) {
		test(`${kind} reset callback error choices with pause ${paused}`, { timeout: 2000 }, async t => {
			const f = fixture(t);
			f.store.paused = paused;
			const { done, options } = await prepareNoticeReset(f, kind);
			options.onError!(new Error("Compaction failed"));
			await done;
			assert.equal(f.store.paused, paused);
			assert.equal(f.notices.length, 1);
			const original = `slate: ${kind === "normal" ? "Pi" : "pi"} reported a ${kind} handoff compaction error: Error: Compaction failed`;
			const choices = ". Run /slate handoff to try again or /slate resume to continue without a handoff.";
			assert.equal(f.notices[0], original + (paused ? choices : ""));
			if (kind === "normal") assert.equal(f.messages[0]?.content, f.notices[0]);
		});
	}
}

test("hard handoff reads the newest saved purpose and the latest nonempty brief", { timeout: 2000 }, async t => {
	const f = fixture(t);
	f.purpose("context-budget");
	f.purpose("post-check", false, "another");
	const stop = "Pause affected work. The write could not be verified. Inspect after stop confirmation. Log the result first.\n";
	const brief = stop.padEnd(6000, "z");
	for (const text of ["older", brief + "END OF BRIEF", " "]) {
		f.entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });
	}
	const first = await f.start("handoff --hard Inspect --post-check");
	const result = await f.compact("manual", first.options.customInstructions);
	assert.match(result.compaction.summary, /Handoff purpose: context-budget/);
	assert.match(result.compaction.summary, /Focus: Inspect --post-check/);
	assert.ok(!f.operations.includes("replace"));
	assert.ok(result.compaction.summary.endsWith(brief + "\n[... brief truncated]"));
	assert.ok(!result.compaction.summary.includes("END OF BRIEF"));
	await f.finish(result);
	await first.done();
	const second = await f.start();
	const next = await f.compact("manual", second.options.customInstructions);
	assert.match(next.compaction.summary, /Handoff purpose: user-request/);
	second.options.onError!(new Error("end test"));
	await second.done();
});
