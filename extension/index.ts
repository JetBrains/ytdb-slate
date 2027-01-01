/**
 * Slate — thread-weaving agent architecture for pi.
 *
 * Implements the Slate architecture. Design rationale and principles are in
 * ../docs/design-principles.md. Extension comments cite the original
 * implementation plan, called ExecPlan (D3–D9, M2–M3), and review findings
 * (AD, AF, BG, CN, CQ, FX, PF, RG, RI, SC, SE, WB, WS).
 * The record-code key at the end of that document explains these codes.
 * An orchestrator (the main pi
 * session) dispatches each bounded action to a new worker thread via the
 * `thread` tool. Each completed action returns an episode — a compressed,
 * structured record that the orchestrator composes into further dispatches.
 *
 * Modules:
 *   state.ts    — thread/episode records, session-scoped persistence
 *   worker.ts   — in-process worker AgentSessions (recursion-guarded)
 *   episodes.ts — episode compression (Sol 6.2 default, D5)
 *   threads.ts  — ThreadManager: queueing, dispatch lifecycle
 *   tools.ts    — thread / threads / episode tools
 *   handoff.ts  — absolute-token context-budget auto-pause (with threshold-
 *                 compaction intercept) + same-session handoff reset and adoption of saved successor sessions
 *   base-model.ts — the orchestrator's base model/effort, excluding slate's own
 *                 failover fallbacks (what a new worker thread defaults to)
 *   logical-model-runtime.ts — frozen parent-session policy and recovery state
 *
 * Optional home configuration lives at `<agent dir>/slate.json`. Trusted project
 * configuration at `<config dir>/slate.json` overrides it recursively.
 * `router.models` uses include, add, replace, and exclude lists of provider-free
 * logical names. `router.compressor.models` is an
 * independent ordered list. Legacy physical router, episodeModel, and
 * modelFailover keys are reported and ignored without migration. Context-budget,
 * worker-extension, workflow, prompt, cache, and writing
 * settings remain independent.
 */

import { join } from "node:path";
import { createChangeFolder } from "./artifact-names.ts";
import { createChangeDirectory } from "./slate-files.ts";
import { getAgentDir, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig, sanitizeWorkerAskInterval, permitsSlateConfig } from "./config.ts";
import { commitCodemodeLimit, sanitizeMaxConcurrent, WORKER_SCRIPT_SLOTS } from "./concurrency.ts";
import { createNativeNotificationChannel, stopNativeNotificationHelpers } from "./notification-native.ts";
import type { CompressorRetryPolicy } from "./logical-model-adapters.ts";
import { RecoveryOwnership } from "./logical-model-recovery.ts";
import { createBaseModelTracker, readLiveEffort, type BaseModelTracker } from "./base-model.ts";
import { registerOrchestratorFailover } from "./failover.ts";
import { registerSlateHandoff, sanitizeContextBudget } from "./handoff.ts";
import { createLogicalRuntime, type LogicalRuntime } from "./logical-model-runtime.ts";
import { registerSlateMode } from "./mode.ts";
import { createThreadPanelSession } from "./thread-panel.ts";
import { registerThreadTranscript } from "./thread-transcript.ts";
import { applyPrivateProjectModel, reportPrivateProjectModel } from "./project-model-startup.ts";
import { registerNotificationEvents } from "./notification-events.ts";
import { createTerminalNotificationChannels } from "./notification-terminal.ts";
import { createPushNotificationChannel } from "./notification-push.ts";
import {
	sanitizeCacheKeyEnabled,
	sanitizeContextWindowCheck,
	sanitizeThreadDevMode,
	sanitizeWorkflowConfig,
	SlateStore,
	warnRemovedCacheKeyShards,
	warnRemovedRequestThrottle,
	warnRemovedInSessionHandoff,
} from "./state.ts";
import { createSessionPromptCacheKey, ThreadManager, type ThreadSessionScope } from "./threads.ts";
import { createHandoffTool, createThreadLookupTools, registerSlateTools } from "./tools.ts";
import { defaultRow } from "./render.ts";
import {
	createWorkerExtensionResolver,
	EMPTY_WORKER_EXTENSION_SET,
	sanitizeWorkerExtensions,
	type WorkerExtensionSet,
} from "./worker-extensions.ts";
import { sanitizeWritingConfig } from "./writing.ts";

export default function (pi: ExtensionAPI) {
	const store = new SlateStore(pi);
	// One worker-extension resolver per session (AD41), reassigned every
	// session_start below. The DOCTRINE consumer (registerSlateMode) reads it
	// through the live `() => resolveWorkerExtensionSet()` indirection because it
	// always belongs to the CURRENT session. ThreadManager instead binds the
	// resolver instance BY VALUE at construction (CN20): a manager orphaned by a
	// session swap must keep resolving against ITS OWN session's frozen set, not a
	// later session's — the live indirection would leak the newer set into the
	// stale manager. Starts as the empty set (feature off) until session_start.
	let resolveWorkerExtensionSet: () => WorkerExtensionSet = () => EMPTY_WORKER_EXTENSION_SET;

	// Each session gets a new base-model tracker with its own seed and warnings.
	// Failover and handoff read the current tracker when they switch models.
	// The initial tracker receives selections before session_start.
	// It reports through the console because no extension context exists yet.
	let baseModel: BaseModelTracker = createBaseModelTracker({ warn: (msg) => console.warn(msg) });
	let applyingPrivateProjectModel = false;
	let logicalRuntime: Readonly<LogicalRuntime> | undefined;
	let logicalSessionEpoch = 0;
	let compressorRetryPolicy: CompressorRetryPolicy | undefined;
	// Factory-local execution state uses one owner. Active saved-default leases
	// share the exact global settings resource across replacement factories.
	const lifecycleRecoveryOwnership = new RecoveryOwnership(join(getAgentDir(), "settings.json"));
	let recovering = () => false;
	// Activity must precede handoff and mode input handlers, including paused-input refusal.
	const notifications = registerNotificationEvents(pi, {
		currentLifecycle: () => lifecycleRecoveryOwnership.isCurrentLifecycle(),
		recovering: () => recovering(),
		channels: (ctx, settings, warn) => [
			...createTerminalNotificationChannels({ mode: ctx.mode, settings, warn, projectDirectory: ctx.cwd }),
			createNativeNotificationChannel({ mode: ctx.mode, projectDirectory: ctx.cwd }),
			createPushNotificationChannel({ mode: ctx.mode, settings }),
		],
	});

	// One prompt-cache key belongs to this main session.
	let sessionScope: ThreadSessionScope = {
		promptCacheKey: createSessionPromptCacheKey(),
	};

	let panel: ReturnType<typeof createThreadPanelSession> | undefined;
	let manager = new ThreadManager(store, {}, resolveWorkerExtensionSet, logicalRuntime, compressorRetryPolicy, sessionScope);

	pi.registerToolRenderer((name, next) => {
		const definition = next();
		if (definition !== undefined) return definition;
		if (name === "thread_status" || name === "thread_result" || name === "handoff") return defaultRow(name);
		return undefined;
	});
	const transcript = registerThreadTranscript(pi, store, () => manager);
	registerSlateTools(pi, store, () => manager, transcript);
	const lookupTools = createThreadLookupTools(pi, store, () => manager);

	// The base-model tracker's only event ingest. Registered once, reads the LIVE
	// tracker, and pairs each event with the thinking level pi has already clamped
	// by emission time (setModel emits AFTER its thinking cascade).
	pi.on("model_select", async (event) => {
		if (!applyingPrivateProjectModel) baseModel.observe(event, readLiveEffort(pi));
	});

	pi.on("session_start", async (event, ctx) => {
		resetContextWindowCheck();
		transcript.shutdown();
		panel?.shutdown();
		panel = undefined;
		handoff.endReset();
		notifications.retire();
		// Invalidate asynchronous recovery before replacing session-owned state.
		const epoch = ++logicalSessionEpoch;
		await manager.disposeAll();
		if (epoch !== logicalSessionEpoch || !lifecycleRecoveryOwnership.isCurrentLifecycle()) return;
		store.startRuntime();
		logicalRuntime?.resetPreferences();
		// Select permitted Slate sources without changing pi project trust.
		const trusted = ctx.isProjectTrusted();
		const warn = (msg: string) => (ctx.hasUI ? ctx.ui.notify(msg, "warning") : console.warn(msg));
		const config = loadConfig(ctx.cwd, trusted, warn);
		try {
			compressorRetryPolicy = Object.freeze(SettingsManager.create(ctx.cwd, getAgentDir(), {
				projectTrusted: trusted,
			}).getRetrySettings());
		} catch {
			compressorRetryPolicy = undefined;
			warn("slate: Pi retry settings could not be read. Episode compression will retain completed output instead of advancing between models.");
		}
		// Context budget and worker extensions are validated eagerly.
		config.maxConcurrent = sanitizeMaxConcurrent(config.maxConcurrent, warn);
		config.workerAskIntervalMinutes = sanitizeWorkerAskInterval(config.workerAskIntervalMinutes, warn);
		config.contextBudget = sanitizeContextBudget(config.contextBudget, warn);
		config.workerExtensions = sanitizeWorkerExtensions(config.workerExtensions, warn);
		config.cacheKeyEnabled = sanitizeCacheKeyEnabled(config.cacheKeyEnabled, warn);
		config.contextWindowCheck = sanitizeContextWindowCheck(config.contextWindowCheck, warn);
		config.threadDevMode = sanitizeThreadDevMode(config.threadDevMode, warn);
		warnRemovedCacheKeyShards(config.cacheKeyShards, warn);
		warnRemovedRequestThrottle(config.requestThrottle, warn);
		config.writing = sanitizeWritingConfig(config.writing, warn);
		warnRemovedInSessionHandoff(config.workflow, warn);
		config.workflow = sanitizeWorkflowConfig(config.workflow, warn);
		if (config.contextBudget !== undefined && config.pauseThresholdPercent !== undefined) {
			warn("slate: contextBudget is set — the deprecated pauseThresholdPercent is ignored");
		}
		// Fresh resolver AFTER sanitization (reads the cleaned patterns) and per
		// session_start (a restart re-resolves). Same warn as the sanitizers so a
		// withheld colliding unit surfaces the same way. First use is later, in a
		// worker open or a doctrine build — after session_start finishes, so tools
		// registered during session_start are captured (AD41).
		resolveWorkerExtensionSet = createWorkerExtensionResolver(pi, () => config.workerExtensions ?? [], warn);
		// The seed reads the final model and thinking level. Do not treat the
		// private project model switch as a user selection during the switch.
		applyingPrivateProjectModel = true;
		try {
			await applyPrivateProjectModel(pi, event, ctx);
		} catch {
			const warning = "slate: Slate could not complete private project model application. The session keeps its live model and thinking level.";
			reportPrivateProjectModel(ctx, warning, "warning");
		} finally {
			applyingPrivateProjectModel = false;
		}
		if (epoch !== logicalSessionEpoch || !lifecycleRecoveryOwnership.isCurrentLifecycle()) return;
		// Fresh tracker per session, seeded from the session's OWN resolved model —
		// undefined is legitimate (no model, or no auth for one) and stays silent.
		// Same warn channel as the sanitizers above. A handoff adoption re-seeds it
		// later, from registerSlateHandoff's session_start handler (registered below,
		// so it runs after this one). Created BEFORE the ThreadManager below on
		// purpose: a consumer that binds it BY VALUE at construction (the CN20 rule the
		// worker-extension resolver follows) must capture THIS session's tracker, not
		// the previous session's.
		// pi's OWN model value is handed over raw, never pre-canonicalised (BG13):
		// canonicalising here would collapse "this session has no model" (legitimate and
		// silent) and "this session's model is not a usable provider/id" (a reportable
		// surprise) into the same absent value, leaving the tracker's diagnostic
		// unreachable. An effort level is meaningless without a model, so it is read only
		// when there is one.
		baseModel = createBaseModelTracker({ warn });
		baseModel.seed(ctx.model, ctx.model ? readLiveEffort(pi) : undefined);
		// Resolve both policies once. Consumers share the parent session's preference owner.
		const warnPolicy = (message: string) => {
			try { warn(message); }
			catch {
				if (ctx.hasUI) { try { console.warn(message); } catch { /* Keep session startup running. */ } }
			}
		};
		logicalRuntime = createLogicalRuntime({ trusted: permitsSlateConfig(config, trusted), projectConfig: config, warn: warnPolicy, ownership: lifecycleRecoveryOwnership });
		for (const error of logicalRuntime.criticalErrors) warnPolicy(`slate: logical model policy blocked — ${error}`);
		const selected = ctx.model
			? logicalRuntime.reverseMap({ provider: ctx.model.provider, model: ctx.model.id })
			: { kind: "none" as const };
		baseModel.adoptLogicalIdentity(selected.kind === "one" ? selected.logicalModel : undefined);
		// Bound BY VALUE (CN20): this manager keeps THIS session's resolvers and
		// tracker even if a later session_start replaces the module variables above — a
		// manager orphaned by a session swap must not start answering with a newer
		// session's frozen candidate list or a newer base model.
		// Fresh cache key for this parent session.
		sessionScope = {
			promptCacheKey: createSessionPromptCacheKey(),
		};
		const nextManager = new ThreadManager(store, config, resolveWorkerExtensionSet, logicalRuntime, compressorRetryPolicy, sessionScope);
		commitCodemodeLimit(BigInt(config.maxConcurrent) * BigInt(WORKER_SCRIPT_SLOTS));
		manager = nextManager;
		panel = createThreadPanelSession(() => nextManager.occupancy(), transcript.click);
		store.restore(ctx);
		transcript.start(ctx);
		lookupTools.setEnabled(manager.getConfig().workflow?.asyncThreadScheduling === true);
		notifications.start(config, ctx);
	});

	pi.on("agent_start", (_event, ctx) => manager.observeMainExecution(ctx.signal));
	pi.on("agent_settled", (event) => manager.settleMainRun(event.aborted));

	pi.on("session_shutdown", async (event, ctx) => {
		transcript.shutdown();
		panel?.shutdown();
		panel = undefined;
		handoff.endReset(event.reason === "reload" ? ctx : undefined);
		if (event.reason === "quit") stopNativeNotificationHelpers();
		notifications.retire();
		// Pi creates a new extension factory for replacement sessions. Mark every
		// callback from this factory obsolete, but keep each active lease until the
		// operation that acquired it reaches its own completion path.
		lifecycleRecoveryOwnership.retireLifecycle();
		lookupTools.setEnabled(false);
		handoffTool.setEnabled(false);
		await manager.disposeAll(event.reason);
	});

	// session_start ordering: restore → adopt successor → reconcile change owner
	// → re-apply mode tools. Handoff must adopt before ownership is checked.
	// getConfig reads the CURRENT `manager` (reassigned on session_start).
	const handoff = registerSlateHandoff(pi, store, () => manager.getConfig(), () => baseModel, () => logicalRuntime, notifications.ownReplacement, () => manager.occupancy());
	const handoffTool = createHandoffTool(pi, handoff.acceptNormalHandoff);

	// Ownership is tied to Pi's session identifier, not the startup reason.
	// /tree can select a copied parent entry after a successful fork. On reload
	// that entry still belongs to the parent and must never become writable here.
	pi.on("session_start", (_event, ctx) => {
		if (!store.currentChange || store.changeOwnerSessionId === ctx.sessionManager.getSessionId()) return;
		store.recordAdmission.invalidate();
		const source = store.currentChange; // validated during restore or handoff adoption
		try {
			const next = createChangeFolder();
			createChangeDirectory(ctx.cwd, next, source);
			store.currentChange = next;
			store.sourceChange = source;
			store.changeOwnerSessionId = ctx.sessionManager.getSessionId();
			store.save();
		} catch (error) {
			store.currentChange = undefined;
			store.sourceChange = undefined;
			store.changeOwnerSessionId = undefined;
			const message = `slate: could not create an owned change folder — ${error instanceof Error ? error.message : String(error)}. No change is open.`;
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
			else console.warn(message);
			try { store.save(); } catch (saveError) {
				const warning = `slate: could not persist the closed change after allocation failed — ${saveError instanceof Error ? saveError.message : String(saveError)}. Reload may retry allocation.`;
				if (ctx.hasUI) ctx.ui.notify(warning, "warning");
				else console.warn(warning);
			}
		}
	});

	// Failover owns recovery before the notification settlement observer runs.
	const failover = registerOrchestratorFailover(
		pi,
		() => manager.getConfig(),
		() => baseModel,
		() => logicalRuntime,
		() => compressorRetryPolicy,
		() => logicalSessionEpoch,
		{ cancelled: notifications.cancelled, finished: notifications.recoveryFinished },
		() => store.paused,
		handoff.ownsNormalReset,
	);
	recovering = failover.recovering;
	notifications.registerSettlement();

	const resetContextWindowCheck = registerSlateMode(
		pi,
		store,
		handoff,
		() => manager.getConfig(),
		() => resolveWorkerExtensionSet(),
		() => logicalRuntime,
		undefined,
		undefined,
		undefined,
		lookupTools,
		handoffTool,
		(on, ctx) => panel?.setMode(on, ctx),
	);
}
