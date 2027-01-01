import { MODEL_CATEGORIES, categoryForCapability, selectCategoryVariant, type ModelCategory, type ModelVariant } from "./logical-model-categories.ts";
import { sanitizeForNotify } from "./notify.ts";
import { getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	LOGICAL_MODEL_EFFORTS,
	type LogicalModelDefinition,
	type LogicalModelEffort,
	type RatedModel,
} from "./logical-model-definitions.ts";
import {
	resolveCategoryModelPolicy,
	resolveLogicalModelPolicy,
	type LogicalModelPolicy,
	type LogicalPolicyResolution,
} from "./logical-model-resolver.ts";
import {
	renderEffectiveLogicalModelPolicy,
	renderLogicalModelPrompt,
	type RememberedLogicalSelections,
} from "./logical-model-render.ts";
import {
	planCompressorRecovery,
	planOrdinaryRecovery,
	RecoveryOwnership,
	RecoveryPreferences,
	type PhysicalRoute,
	type RecoveryAdmission,
	type RecoveryCandidate,
	type RecoveryPreferenceSnapshot,
} from "./logical-model-recovery.ts";
import type { SwitchValidation } from "./logical-model-adapters.ts";

/** Inputs resolved once for one trusted parent-session lifetime. */
export interface CreateLogicalRuntimeInput {
	trusted: boolean;
	projectConfig?: unknown;
	documentationDirectory?: string;
	warn?: (message: string) => void;
	/** Lifecycle-level owner shared by replacement session runtimes. */
	ownership?: RecoveryOwnership;
}

export type LogicalReverseMapping =
	| { kind: "none" }
	| { kind: "one"; logicalModel: string; source: "exact-route" | "trusted-identity" }
	| { kind: "several"; logicalModels: readonly string[] };

export interface WorkerChoiceInput {
	category?: unknown;
	model?: unknown;
	effort?: unknown;
	provider?: unknown;
}

export type WorkerChoice = { category: ModelCategory } | { route: RecoveryCandidate; category?: ModelCategory };

export function checkWorkerChoice(input: WorkerChoiceInput): void {
	if ((input.category == null) === (input.model == null)) {
		throw new Error("Supply either category, or model with effort and an optional provider. Do not supply both forms.");
	}
	if (input.category != null) {
		if (!MODEL_CATEGORIES.some((category) => category === input.category)) {
			throw new Error(`Choose a category: ${MODEL_CATEGORIES.join(", ")}.`);
		}
		if (input.effort != null || input.provider != null) throw new Error("Remove effort and provider from the category call.");
	}
}

type WorkerRegistry = Pick<ExtensionContext, "modelRegistry">;

function usableWorkerModel(pool: ReadonlyMap<string, RatedModel>, ctx: WorkerRegistry, route: RecoveryCandidate): Model<any> | undefined {
	const definition = pool.get(route.logicalModel);
	if (!definition || !Object.hasOwn(definition.providers, route.provider) || definition.providers[route.provider] !== route.model ||
		!definition.ratings.some(({ effort }) => effort === route.effort)) return undefined;
	try {
		const model = ctx.modelRegistry.find(route.provider, route.model);
		if (model?.provider === route.provider && model.id === route.model && model.api !== "pi-virtual" &&
			getSupportedThinkingLevels(model).includes(route.effort) && ctx.modelRegistry.hasConfiguredAuth(model) === true) return model;
	} catch { /* Registry errors make the variant unusable. */ }
	return undefined;
}

function workerRoute(logicalModel: string, provider: string, model: string, effort: LogicalModelEffort): RecoveryCandidate {
	return { kind: "ordinary", logicalModel, provider, model, effort };
}

function routeForVariant(variant: ModelVariant): RecoveryCandidate {
	return workerRoute(variant.model, variant.provider, variant.modelId, variant.effort);
}

export function describeWorkerRoute(route: RecoveryCandidate): string {
	return sanitizeForNotify(`${route.logicalModel} | ${route.provider} | ${route.model} | ${route.effort}`, 400);
}

export interface LogicalRuntime {
	readonly resolution: Readonly<LogicalPolicyResolution>;
	readonly policy?: Readonly<LogicalModelPolicy>;
	readonly criticalErrors: readonly string[];
	readonly warnings: readonly string[];
	readonly ownership: RecoveryOwnership;
	validateWorkerArguments(input: WorkerChoiceInput): void;
	workerChoice(ctx: WorkerRegistry, input: WorkerChoiceInput): WorkerChoice;
	selectCategory(ctx: WorkerRegistry, category: ModelCategory, excluded?: ReadonlySet<string>): RecoveryCandidate | undefined;
	selectWorker(ctx: WorkerRegistry, choice: WorkerChoice): RecoveryCandidate;
	validateWorker(ctx: WorkerRegistry, route: RecoveryCandidate): Promise<SwitchValidation>;
	publishWorker(admission: RecoveryAdmission, category: ModelCategory, route: RecoveryCandidate): boolean;
	promptText(): string | undefined;
	effectiveText(remembered?: RememberedLogicalSelections): string;
	rememberedSelections(): Readonly<RememberedLogicalSelections>;
	definition(logicalName: string): Readonly<LogicalModelDefinition> | undefined;
	effortFor(logicalName: string): LogicalModelEffort | undefined;
	admit(): RecoveryAdmission | undefined;
	planOrdinary(logicalName: string, snapshot: RecoveryPreferenceSnapshot, activeRoute?: PhysicalRoute): readonly RecoveryCandidate[];
	planCompressor(snapshot: RecoveryPreferenceSnapshot): readonly RecoveryCandidate[];
	startRoute(logicalName: string, snapshot: RecoveryPreferenceSnapshot): RecoveryCandidate | undefined;
	reverseMap(route: PhysicalRoute, trustedLogicalIdentity?: string): LogicalReverseMapping;
	publishProvider(admission: RecoveryAdmission, logicalName: string, provider: string): boolean;
	publishCompressor(admission: RecoveryAdmission, index: number): boolean;
	resetPreferences(): void;
	validateRoute(ctx: Pick<ExtensionContext, "modelRegistry">, route: RecoveryCandidate): Promise<SwitchValidation>;
}

async function resolveRouteCredentials(ctx: WorkerRegistry, model: Model<any>): Promise<SwitchValidation> {
	try {
		if ((await ctx.modelRegistry.getApiKeyAndHeaders(model)).ok === true) return { ok: true };
	} catch { /* Report one credential failure for this variant. */ }
	return { ok: false, kind: "unavailable", reason: "Pi could not resolve credentials for the permitted physical route." };
}

function providerOrder(definition: Pick<LogicalModelDefinition, "providers" | "preferredProvider">, remembered: string | undefined): string[] {
	const order: string[] = [];
	const seen = new Set<string>();
	for (const provider of [remembered, definition.preferredProvider, ...Object.keys(definition.providers)]) {
		if (provider !== undefined && Object.hasOwn(definition.providers, provider) && !seen.has(provider)) {
			seen.add(provider);
			order.push(provider);
		}
	}
	return order;
}

function routeMatches(definition: Readonly<LogicalModelDefinition>, route: PhysicalRoute): boolean {
	return Object.hasOwn(definition.providers, route.provider) && definition.providers[route.provider] === route.model;
}

export function createLogicalRuntime(input: CreateLogicalRuntimeInput): Readonly<LogicalRuntime> {
	const resolution = resolveLogicalModelPolicy({ trusted: input.trusted, projectConfig: input.projectConfig });
	const categoryResolution = resolveCategoryModelPolicy({ trusted: input.trusted, projectConfig: input.projectConfig });
	const criticalErrors = Object.freeze([...new Set([...resolution.errors, ...categoryResolution.errors])]);
	const warnings = Object.freeze([...new Set([...resolution.warnings, ...categoryResolution.warnings])]);
	for (const warning of warnings) input.warn?.(warning);
	const policy = resolution.policy;
	const preferences = policy ? new RecoveryPreferences(policy) : undefined;
	const ownership = input.ownership ?? new RecoveryOwnership();
	const categoryPolicy = criticalErrors.length === 0 ? categoryResolution.policy : undefined;
	const pool = new Map(categoryPolicy?.ordinary.map((definition) => [definition.model, definition]));
	const selectCategory: LogicalRuntime["selectCategory"] = (ctx, category, excluded) => {
		if (!categoryPolicy) return undefined;
		const picked = selectCategoryVariant(categoryPolicy, category,
			(provider, model, effort, logicalModel) => !excluded?.has(provider) && !!usableWorkerModel(pool, ctx, workerRoute(logicalModel, provider, model, effort)),
			preferences?.rememberedVariant(category));
		return picked && routeForVariant(picked);
	};

	const resolveWorkerChoice = (input: WorkerChoiceInput) => {
		checkWorkerChoice(input);
		if (!categoryPolicy) throw new Error(criticalErrors.join(" ") || "The worker model policy is unavailable.");
		if (pool.size === 0) throw new Error("No models are enabled for worker actions. Check router.models.include and router.models.exclude in slate.json.");
		const category = MODEL_CATEGORIES.find((value) => value === input.category);
		if (category) return { kind: "category" as const, category };
		const definition = typeof input.model === "string" ? pool.get(input.model) : undefined;
		if (!definition) throw new Error(`Choose a model in the active pool: ${categoryPolicy.ordinary.map(({ model }) => model).join(", ") || "none"}.`);
		const rating = definition.ratings.find(({ effort }) => effort === input.effort);
		if (!rating) throw new Error(`Supply a rated effort for ${definition.model}: ${definition.ratings.map(({ effort }) => effort).join(", ")}.`);
		let providers = providerOrder(definition, undefined);
		if (input.provider != null) {
			if (typeof input.provider !== "string" || !Object.hasOwn(definition.providers, input.provider)) {
				throw new Error(`Choose a permitted provider for ${definition.model}: ${providers.join(", ")}.`);
			}
			providers = [input.provider];
		}
		return { kind: "concrete" as const, definition, providers, rating, category: categoryForCapability(categoryPolicy.minimumRatings, rating.capability) };
	};

	const runtime: LogicalRuntime = {
		resolution,
		...(policy ? { policy } : {}),
		criticalErrors,
		warnings,
		ownership,
		validateWorkerArguments: (input) => { resolveWorkerChoice(input); },
		workerChoice: (ctx, input) => {
			const resolved = resolveWorkerChoice(input);
			if (resolved.kind === "category") return { category: resolved.category };
			const { definition, providers, rating, category } = resolved;
			for (const provider of providers) {
				const route = workerRoute(definition.model, provider, definition.providers[provider]!, rating.effort);
				if (usableWorkerModel(pool, ctx, route)) return { route, category };
			}
			throw new Error(`No usable provider for ${definition.model} at effort ${rating.effort}. Check Pi's model registry, supported levels, and credentials for: ${providers.join(", ")}.`);
		},
		selectCategory,
		selectWorker: (ctx, choice) => {
			if ("route" in choice) {
				if (usableWorkerModel(pool, ctx, choice.route)) return choice.route;
				throw new Error(`The concrete variant is no longer usable: ${describeWorkerRoute(choice.route)}. Check Pi's model registry, supported levels, and credentials.`);
			}
			const route = selectCategory(ctx, choice.category);
			if (route) return route;
			const index = MODEL_CATEGORIES.indexOf(choice.category);
			const higher = MODEL_CATEGORIES.slice(index + 1).find((category) => selectCategory(ctx, category));
			const prefix = `No usable variant in category ${choice.category}.`;
			if (higher) throw new Error(`${prefix} You may use ${higher} without asking the user.`);
			const lower = MODEL_CATEGORIES.slice(0, index).filter((category) => selectCategory(ctx, category));
			if (lower.length) throw new Error(`${prefix} Usable lower categories: ${lower.join(", ")}. Ask the user once per session before using a lower category.`);
			throw new Error(`${prefix} No category is usable. Check Pi's model registry, supported levels, and provider credentials.`);
		},
		validateWorker: async (ctx, route) => {
			const model = usableWorkerModel(pool, ctx, route);
			if (!model) return { ok: false, kind: "unavailable", reason: "The variant is no longer usable in Pi." };
			return resolveRouteCredentials(ctx, model);
		},
		publishWorker: (admission, category, route) => {
			const definition = pool.get(route.logicalModel);
			const rating = definition?.ratings.find(({ effort }) => effort === route.effort);
			if (!categoryPolicy || !definition || !rating || !Object.hasOwn(definition.providers, route.provider) ||
				definition.providers[route.provider] !== route.model || categoryForCapability(categoryPolicy.minimumRatings, rating.capability) !== category) return false;
			return preferences?.publishVariant(admission, category, { model: route.logicalModel, provider: route.provider, modelId: route.model, ...rating }) ?? false;
		},
		promptText: () => policy ? renderLogicalModelPrompt(policy, input.documentationDirectory).text : undefined,
		effectiveText: (remembered = {}) => renderEffectiveLogicalModelPolicy(resolution, remembered),
		rememberedSelections: () => {
			const remembered = preferences?.remembered();
			const compressorModel = remembered?.compressorIndex === undefined ? undefined : policy?.compressor[remembered.compressorIndex]?.model;
			return Object.freeze({
				...(remembered === undefined ? {} : { providers: remembered.providers }),
				...(compressorModel === undefined ? {} : { compressorModel }),
			});
		},
		definition: (logicalName) => policy?.definitions[logicalName],
		effortFor: (logicalName) => policy?.definitions[logicalName]?.effort,
		admit: () => criticalErrors.length === 0 ? preferences?.admit() : undefined,
		planOrdinary: (logicalName, snapshot, activeRoute) => policy
			? planOrdinaryRecovery(policy, logicalName, snapshot, activeRoute)
			: Object.freeze([]),
		planCompressor: (snapshot) => policy ? planCompressorRecovery(policy, snapshot) : Object.freeze([]),
		startRoute: (logicalName, snapshot) => {
			const definition = policy?.ordinary.find((item) => item.model === logicalName);
			if (!definition) return undefined;
			const provider = providerOrder(definition, snapshot.providers[logicalName])[0];
			if (provider === undefined) return undefined;
			return Object.freeze({
				kind: "ordinary",
				logicalModel: logicalName,
				effort: definition.effort,
				provider,
				model: definition.providers[provider]!,
			});
		},
		reverseMap: (route, trustedLogicalIdentity) => {
			if (!policy) return { kind: "none" };
			const matches = policy.ordinary.filter((definition) => routeMatches(definition, route)).map((definition) => definition.model);
			if (matches.length === 0) return { kind: "none" };
			if (matches.length === 1) return { kind: "one", logicalModel: matches[0]!, source: "exact-route" };
			if (trustedLogicalIdentity !== undefined && matches.includes(trustedLogicalIdentity)) {
				return { kind: "one", logicalModel: trustedLogicalIdentity, source: "trusted-identity" };
			}
			return { kind: "several", logicalModels: Object.freeze(matches) };
		},
		publishProvider: (admission, logicalName, provider) => preferences?.publishProvider(admission, logicalName, provider) ?? false,
		publishCompressor: (admission, index) => preferences?.publishCompressor(admission, index) ?? false,
		resetPreferences: () => preferences?.reset(),
		validateRoute: async (ctx, route) => {
			const definition = policy?.definitions[route.logicalModel];
			if (!definition || definition.providers[route.provider] !== route.model) {
				return { ok: false, kind: "unavailable", reason: "The physical route is not permitted by the active logical model definition." };
			}
			let model: Model<any> | undefined;
			try {
				model = ctx.modelRegistry.find(route.provider, route.model);
			} catch {
				model = undefined;
			}
			if (!model) return { ok: false, kind: "unavailable", reason: "The permitted physical route is absent from Pi's model registry." };
			const credentials = await resolveRouteCredentials(ctx, model);
			if (!credentials.ok) return credentials;
			let supported: readonly string[];
			try {
				supported = getSupportedThinkingLevels(model);
			} catch {
				return { ok: false, kind: "unsupported", reason: "Pi could not determine the route's supported effort levels." };
			}
			if (!supported.includes(route.effort)) {
				return { ok: false, kind: "unsupported", reason: `Pi does not support effort ${route.effort} on the permitted physical route.` };
			}
			return { ok: true };
		},
	};
	return Object.freeze(runtime);
}

/** A worker session's immutable state immediately after it opens. */
declare const SESSION_BASELINE_BRAND: unique symbol;
export interface SessionBaseline {
	readonly [SESSION_BASELINE_BRAND]: true;
	readonly model?: string;
	readonly effort?: LogicalModelEffort;
}
export const NO_SESSION_BASELINE = {} as SessionBaseline;

function effort(value: unknown): LogicalModelEffort | undefined {
	return typeof value === "string" && (LOGICAL_MODEL_EFFORTS as readonly string[]).includes(value)
		? value as LogicalModelEffort
		: undefined;
}
function modelSpec(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

export function captureSessionBaseline(session: { model?: { provider?: unknown; id?: unknown }; thinkingLevel?: unknown }): SessionBaseline {
	const provider = session.model?.provider;
	const id = session.model?.id;
	const model = typeof provider === "string" && typeof id === "string" ? modelSpec(`${provider}/${id}`) : undefined;
	const selectedEffort = effort(session.thinkingLevel);
	return {
		...(model === undefined ? {} : { model }),
		...(selectedEffort === undefined ? {} : { effort: selectedEffort }),
	} as SessionBaseline;
}

export type ModelSwitchDecision =
	| { kind: "switch"; spec: string; source: "plan" | "revert" }
	| { kind: "keep"; reason: "no-baseline" | "failover-held" | "already-current" };
export function decideModelSwitch(input: { planned?: string; current?: string; baseline?: SessionBaseline; failoverHeld?: boolean }): ModelSwitchDecision {
	const planned = modelSpec(input.planned);
	const baseline = modelSpec(input.baseline?.model);
	const current = modelSpec(input.current);
	if (planned !== undefined) return planned === current ? { kind: "keep", reason: "already-current" } : { kind: "switch", spec: planned, source: "plan" };
	if (baseline === undefined) return { kind: "keep", reason: "no-baseline" };
	if (input.failoverHeld === true) return { kind: "keep", reason: "failover-held" };
	return baseline === current ? { kind: "keep", reason: "already-current" } : { kind: "switch", spec: baseline, source: "revert" };
}

export type EffortSwitchDecision =
	| { kind: "switch"; level: LogicalModelEffort; source: "plan" | "revert" }
	| { kind: "keep"; reason: "no-baseline" | "already-current" };
export function decideEffortSwitch(input: { planned?: LogicalModelEffort; current?: LogicalModelEffort; baseline?: SessionBaseline }): EffortSwitchDecision {
	const planned = effort(input.planned);
	const baseline = effort(input.baseline?.effort);
	const current = effort(input.current);
	const target = planned ?? baseline;
	if (target === undefined) return { kind: "keep", reason: "no-baseline" };
	if (target === current) return { kind: "keep", reason: "already-current" };
	return { kind: "switch", level: target, source: planned === undefined ? "revert" : "plan" };
}

declare const OPEN_MODEL_BRAND: unique symbol;
export type OpenModel = string & { readonly [OPEN_MODEL_BRAND]: true };
export interface SessionOpenDecision { readonly model?: OpenModel; readonly unplanned?: string }
export function planSessionOpen(route: PhysicalRoute | undefined): SessionOpenDecision {
	if (route === undefined) return {};
	const spec = modelSpec(`${route.provider}/${route.model}`);
	return spec === undefined ? { unplanned: "No physical route was resolved for the worker session." } : { model: spec as OpenModel };
}
