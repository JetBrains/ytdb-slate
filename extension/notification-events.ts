import { AsyncLocalStorage } from "node:async_hooks";
import type { ContextEditEntry, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { notificationSettings, type NotificationSettings } from "./notification-config.ts";
import { NotificationDispatcher, type NotificationChannel, type NotificationDispatcherOptions } from "./notification-dispatcher.ts";

/** Read finalized branch text. Aborted responses and omitted attempts do not count as completed text. */
function latestCompletedMessage(ctx: ExtensionContext) {
	const edits = new Map<string, ContextEditEntry["replacement"]>();
	const visited = new Set<string>();
	let entry = ctx.sessionManager.getLeafEntry();
	while (entry && !visited.has(entry.id)) {
		visited.add(entry.id);
		if (entry.type === "context_edit" && !edits.has(entry.targetId)) edits.set(entry.targetId, entry.replacement);
		if (entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason !== "aborted") {
			const edit = edits.get(entry.id);
			if (edit !== null) return edit ? { ...entry.message, content: edit.content } : entry.message;
		}
		entry = entry.parentId ? ctx.sessionManager.getEntry(entry.parentId) : undefined;
	}
	return undefined;
}

interface RunEvidence {
	phase: "prepared" | "loop" | "turn" | "response" | "ended";
	hasText: boolean;
	onlyThreads: boolean;
}

function readTurn(content: unknown): { hasText: boolean; onlyThreads: boolean } | undefined {
	if (!Array.isArray(content)) return;
	let hasText = false, hasThread = false, hasOtherTool = false;
	for (const block of content) {
		switch (block?.type) {
			case "text":
				if (typeof block.text !== "string") return;
				hasText ||= block.text.trim().length > 0;
				break;
			case "toolCall":
				if (typeof block.name !== "string" || !block.name) return;
				if (block.name === "thread") hasThread = true;
				else hasOtherTool = true;
				break;
			case "thinking":
				break;
			default:
				return;
		}
	}
	return { hasText, onlyThreads: hasThread && !hasOtherTool };
}

/** Register activity before handoff and mode. Earlier extensions can hide input by handling it. */
export function registerNotificationEvents(pi: ExtensionAPI, options: {
	currentLifecycle: () => boolean;
	recovering: () => boolean;
	channels?: readonly NotificationChannel[] | ((ctx: ExtensionContext, settings: NotificationSettings, warn: (message: string) => void) => readonly NotificationChannel[]);
	now?: NotificationDispatcherOptions["now"];
	schedule?: NotificationDispatcherOptions["schedule"];
}) {
	let dispatcher: NotificationDispatcher | undefined;
	let unsubscribe: (() => void) | undefined;
	let liveConfig: object | undefined;
	let suspendedConfig: object | undefined;
	let observedRun = false;
	let owner: ExtensionContext["sessionManager"] | undefined;
	let pending = 0, unknownBoundary = false, promptBalance = 0;
	let resumePrompt = false;
	let run: RunEvidence | undefined;
	const seen = new WeakSet<object>();
	// A request can prepare before session startup installs notification policy.
	const startupPending = new WeakMap<ExtensionContext["sessionManager"], number>();

	// Use each event once. The keys do not keep events or messages alive.
	const belongs = (event: object, ctx: ExtensionContext, allowStartup = false) => {
		if ((owner ? ctx.sessionManager !== owner : !allowStartup) || seen.has(event)) return false;
		seen.add(event);
		return true;
	};
	const loseBoundary = () => {
		run = undefined;
		unknownBoundary = true;
		dispatcher?.discardRunProof();
	};
	// Pi reports no active run, no compaction and no live loop.
	const quiet = (ctx: ExtensionContext, signal = ctx.signal) => !signal && ctx.isIdle();
	const move = (phase: RunEvidence["phase"], ...from: RunEvidence["phase"][]) => {
		if (pending === 0) loseBoundary();
		if (run && !from.includes(run.phase)) run = undefined;
		if (run) run.phase = phase;
	};
	// Each Slate handoff claims one before-event. Inherited callbacks can start other requests.
	const ownRequest = new AsyncLocalStorage<{ claimed: boolean }>();
	let ownPending = 0, foreignPending = false, generation = 0;
	const restore = (ctx: ExtensionContext) => {
		if (suspendedConfig && ownPending === 0 && !foreignPending) start(suspendedConfig, ctx, observedRun);
	};
	const signals = new Set<AbortSignal>();
	const activity = () => { dispatcher?.activity(); };
	const observeSignal = (signal: AbortSignal | undefined) => {
		if (!observedRun || !signal) return;
		signals.add(signal);
		dispatcher?.observeSignal(signal);
	};
	const retireDispatcher = () => {
		dispatcher?.retire();
		dispatcher = undefined;
		try { unsubscribe?.(); } catch { /* The obsolete listener cannot affect its retired dispatcher. */ }
		unsubscribe = undefined;
	};
	const reset = (preserveRun = false) => {
		retireDispatcher();
		liveConfig = suspendedConfig = undefined;
		// Failover consumes this evidence even when notification policy is restored mid-run.
		if (!preserveRun) { observedRun = false; signals.clear(); }
	};
	const retire = () => {
		generation++;
		ownPending = 0;
		foreignPending = false;
		owner = undefined;
		pending = 0;
		promptBalance = 0;
		resumePrompt = false;
		run = undefined;
		reset();
	};
	const start = (config: object, ctx: ExtensionContext, preserveRun = false) => {
		reset(preserveRun);
		if (owner !== ctx.sessionManager) { promptBalance = 0; resumePrompt = false; }
		if (ctx.mode !== "tui" || !options.currentLifecycle()) return;
		const settings = notificationSettings(config);
		const warn = (message: string) => { if (ctx.hasUI) ctx.ui.notify(message, "warning"); else console.warn(message); };
		const channels = typeof options.channels === "function" ? options.channels(ctx, settings, warn) : options.channels ?? [];
		const owned: NotificationDispatcher = new NotificationDispatcher({
			mode: ctx.mode, cwd: ctx.cwd, settings, channels, warn,
			current: () => dispatcher === owned && options.currentLifecycle(),
			idle: () => ctx.isIdle(), queued: () => ctx.hasPendingMessages(), recovering: options.recovering,
			now: options.now, schedule: options.schedule,
			promptBalance,
		});
		if (!preserveRun && owner !== ctx.sessionManager) {
			owner = ctx.sessionManager;
			pending = startupPending.get(owner) ?? 0;
			startupPending.delete(owner);
			// Pi keeps a request across reload. This adapter cannot count a request that it did not see prepare.
			unknownBoundary = !quiet(ctx);
		}
		dispatcher = owned;
		if (resumePrompt) {
			try { owned.dialogMessage(latestCompletedMessage(ctx)); } catch { /* No saved message is needed for the wait. */ }
			owned.resumeDialog();
			resumePrompt = false;
		}
		liveConfig = config;
		// resetExtensionUI clears subscriptions. Every session_start installs a fresh listener.
		try { unsubscribe = ctx.ui.onTerminalInput(() => { try { owned.activity(); } catch { /* Input stays unchanged. */ } return undefined; }); }
		catch { /* No usable terminal listener in this context. */ }
	};
	const suspend = () => {
		const request = ownRequest.getStore();
		if (!request || request.claimed) {
			foreignPending = true;
			promptBalance = 0;
			resumePrompt = false;
		} else request.claimed = true;
		suspendedConfig = liveConfig ?? suspendedConfig;
		liveConfig = undefined;
		run = undefined;
		// A later handler can cancel replacement. Failover still needs the active run's signals.
		retireDispatcher();
	};
	const submission = (_event: unknown, ctx: ExtensionContext) => {
		// Pi gives no final result for replacements Slate did not start.
		// Such a request can still await a later handler when idle input clears its flag.
		if (suspendedConfig && ctx.isIdle()) { foreignPending = false; restore(ctx); }
		activity();
	};
	pi.on("input", (event, ctx) => { if (event.source === "interactive") submission(event, ctx); });
	pi.on("user_bash", activity);
	pi.on("session_before_switch", suspend);
	pi.on("session_before_fork", suspend);
	pi.on("session_before_tree", activity);
	pi.on("session_tree", activity);
	pi.on("model_select", activity);
	pi.on("thinking_level_select", activity);
	pi.on("session_info_changed", activity);
	pi.on("session_before_compact", (event, ctx) => {
		if (event.reason === "manual") activity();
		if (event.reason === "overflow") observeSignal(event.signal);
		observeSignal(ctx.signal);
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (!belongs(event, ctx, true)) return;
		if (!owner) {
			const session = ctx.sessionManager;
			startupPending.set(session, (startupPending.get(session) ?? 0) + 1);
			return;
		}
		dispatcher?.discardRunProof();
		// An overlap invalidates every request in the group until all have settled.
		run = pending === 0 && !unknownBoundary && dispatcher
			? { phase: "prepared", hasText: false, onlyThreads: false } : undefined;
		pending++;
	});
	pi.on("agent_start", (event, ctx) => {
		if (belongs(event, ctx)) {
			move("loop", "prepared", "ended");
			if (run) run.onlyThreads = false;
		}
		observedRun = true;
		signals.clear();
		dispatcher?.runStart(ctx.signal);
		observeSignal(ctx.signal);
	});
	const observeContext = (_event: unknown, ctx: ExtensionContext) => { observeSignal(ctx.signal); };
	pi.on("turn_start", (event, ctx) => {
		observeContext(event, ctx);
		if (belongs(event, ctx)) move("turn", "loop");
	});
	pi.on("message_start", observeContext);
	pi.on("agent_end", (event, ctx) => {
		observeContext(event, ctx);
		if (belongs(event, ctx)) move("ended", "loop");
	});
	pi.on("message_end", (event, ctx) => {
		observeContext(event, ctx);
		// Require exactly one assistant completion for each reported turn.
		// Pi may replace the object passed to this handler. Read content only at turn_end.
		if (event.message.role === "assistant" && belongs(event, ctx)) move("response", "turn");
	});
	pi.on("turn_end", (event, ctx) => {
		observeSignal(ctx.signal);
		// Pi has applied every message_end replacement to this finalized object.
		if (event.message.role === "assistant") dispatcher?.message(event.message);
		if (!belongs(event, ctx)) return;
		move("loop", "response");
		if (!run) return;
		try {
			const turn = event.message.role === "assistant" ? readTurn(event.message.content) : undefined;
			if (!turn) run = undefined;
			else {
				run.hasText ||= turn.hasText;
				run.onlyThreads = turn.onlyThreads;
			}
		} catch {
			// Unreadable content cannot prove that the run had no visible text.
			run = undefined;
		}
	});
	pi.on("ui_prompt_start", (_event, ctx) => {
		if (owner !== ctx.sessionManager || foreignPending) return;
		promptBalance++;
		if (!dispatcher) {
			if (promptBalance === 1) resumePrompt = true;
			return;
		}
		// Persistence follows all message_end replacements and precedes tool execution.
		// During message_end itself, only the previous persisted response is available.
		// The newest context edit wins, including content replacement and omission.
		try { dispatcher.dialogMessage(latestCompletedMessage(ctx)); }
		catch { dispatcher.dialogMessage(undefined); }
		dispatcher.dialog(true);
	});
	pi.on("ui_prompt_end", (_event, ctx) => {
		if (owner !== ctx.sessionManager || foreignPending) return;
		promptBalance--;
		if (promptBalance <= 0) resumePrompt = false;
		dispatcher?.dialog(false);
	});
	return {
		retire,
		cancelled: () => [...signals].some((signal) => signal.aborted),
		recoveryFinished: () => { dispatcher?.recoveryFinished(); },
		start,
		/** Own the entire handoff, including its idle wait. Retirement invalidates late results. */
		async ownReplacement<T>(ctx: ExtensionContext, request: () => Promise<T>): Promise<T> {
			const lifecycle = generation;
			ownPending++;
			try { return await ownRequest.run({ claimed: false }, request); }
			finally {
				if (lifecycle === generation) {
					ownPending--;
					try { restore(ctx); } catch { /* A stale context cannot start fresh policy. */ }
				}
			}
		},
		/** Register after failover so recovery ownership is visible before settlement arms a wait. */
		registerSettlement() {
			pi.on("agent_settled", (event, ctx) => {
				const signal = ctx.signal;
				observeSignal(signal);
				let onlyThreads = false;
				const accepted = belongs(event, ctx, true);
				if (accepted && !owner) {
					const session = ctx.sessionManager;
					const count = startupPending.get(session) ?? 0;
					startupPending.set(session, Math.max(0, count - 1));
				} else if (accepted) {
					// A settled request has one preparation. A loop end alone does not identify it.
					onlyThreads = pending === 1 && !signal && run?.phase === "ended" && run.onlyThreads && !run.hasText;
					if (pending === 0) loseBoundary();
					else pending--;
					run = undefined;
					// Uncertainty ends when no counted request remains and pi reports no activity.
					if (pending === 0 && quiet(ctx, signal)) unknownBoundary = false;
				}
				try { dispatcher?.settled(onlyThreads); }
				finally { observedRun = false; signals.clear(); }
			});
		},
	};
}
