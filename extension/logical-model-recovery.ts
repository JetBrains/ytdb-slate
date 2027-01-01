import type { RatedModel, LogicalModelEffort } from "./logical-model-definitions.ts";
import type { CategoryModelPolicy, ModelCategory, ModelVariant } from "./logical-model-categories.ts";

export interface PhysicalRoute {
	provider: string;
	model: string;
}

export interface RecoveryCandidate extends PhysicalRoute {
	logicalModel: string;
	effort: LogicalModelEffort;
	kind: "ordinary" | "compressor";
	compressorIndex?: number;
}

export interface RecoveryPreferenceSnapshot {
	providers: Readonly<Record<string, string>>;
	compressorIndex: number;
	resetEpoch: number;
}

export interface RecoveryAdmission {
	sequence: number;
	snapshot: RecoveryPreferenceSnapshot;
}

interface ProviderPreference {
	provider: string;
	sequence: number;
}

interface CompressorPreference {
	index: number;
	sequence: number;
}

function physicalKey(route: PhysicalRoute): string {
	return `${route.provider.length}:${route.provider}${route.model}`;
}

export function providerOrder(definition: Readonly<RatedModel>, remembered: string | undefined): string[] {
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

export function planCompressorRecovery(
	policy: Readonly<CategoryModelPolicy>,
	snapshot: RecoveryPreferenceSnapshot,
): readonly RecoveryCandidate[] {
	const candidates: RecoveryCandidate[] = [];
	for (let index = snapshot.compressorIndex; index < policy.compressor.length; index++) {
		const entry = policy.compressor[index]!;
		const definition = policy.definitions[entry.model];
		if (!definition) continue;
		for (const provider of providerOrder(definition, snapshot.providers[definition.model])) {
			candidates.push(Object.freeze({
				kind: "compressor",
				logicalModel: definition.model,
				effort: entry.effort,
				provider,
				model: definition.providers[provider]!,
				compressorIndex: index,
			}));
		}
	}
	return Object.freeze(candidates);
}

export class RecoveryOperation {
	readonly #visited = new Set<string>();

	enter(route: PhysicalRoute): boolean {
		const key = physicalKey(route);
		if (this.#visited.has(key)) return false;
		this.#visited.add(key);
		return true;
	}

	hasVisited(route: PhysicalRoute): boolean {
		return this.#visited.has(physicalKey(route));
	}

	get visitedCount(): number {
		return this.#visited.size;
	}
}

export class RecoveryPreferences {
	readonly #policy: Readonly<CategoryModelPolicy>;
	readonly #providers = new Map<string, ProviderPreference>();
	readonly #categories = new Map<ModelCategory, { variant: ModelVariant; sequence: number }>();
	#compressor: CompressorPreference | undefined;
	#nextSequence = 0;
	#resetEpoch = 0;

	constructor(policy: Readonly<CategoryModelPolicy>) {
		this.#policy = policy;
	}


	snapshot(): RecoveryPreferenceSnapshot {
		const providers = Object.create(null) as Record<string, string>;
		for (const [model, preference] of this.#providers) providers[model] = preference.provider;
		return Object.freeze({ providers: Object.freeze(providers), compressorIndex: this.#compressor?.index ?? 0, resetEpoch: this.#resetEpoch });
	}

	admit(): RecoveryAdmission {
		return Object.freeze({ sequence: ++this.#nextSequence, snapshot: this.snapshot() });
	}

	publishCompressorProvider(admission: RecoveryAdmission, logicalModel: string, provider: string): boolean {
		if (admission.snapshot.resetEpoch !== this.#resetEpoch) return false;
		const definition = this.#policy.definitions[logicalModel];
		if (!definition || !Object.hasOwn(definition.providers, provider)) return false;
		const current = this.#providers.get(logicalModel);
		if (current && current.sequence > admission.sequence) return false;
		this.#providers.set(logicalModel, { provider, sequence: admission.sequence });
		return true;
	}

	rememberedVariant(category: ModelCategory): ModelVariant | undefined {
		return this.#categories.get(category)?.variant;
	}

	publishVariant(admission: RecoveryAdmission, category: ModelCategory, variant: ModelVariant): boolean {
		if (admission.snapshot.resetEpoch !== this.#resetEpoch) return false;
		const current = this.#categories.get(category);
		if (current && current.sequence > admission.sequence) return false;
		this.#categories.set(category, { variant: Object.freeze({ ...variant }), sequence: admission.sequence });
		return true;
	}

	publishCompressor(admission: RecoveryAdmission, index: number): boolean {
		if (admission.snapshot.resetEpoch !== this.#resetEpoch || !Number.isInteger(index) || index < 0 || index >= this.#policy.compressor.length) return false;
		if (this.#compressor && index < this.#compressor.index) return false;
		if (this.#compressor && this.#compressor.sequence > admission.sequence) return false;
		this.#compressor = { index, sequence: admission.sequence };
		return true;
	}

	reset(): void {
		this.#resetEpoch++;
		this.#providers.clear();
		this.#categories.clear();
		this.#compressor = undefined;
	}
}

interface OwnershipToken {
	readonly identity: symbol;
	readonly sessionKey: string;
	readonly savedDefaultKey?: string;
}

// Only active saved-default leases live here. A scope is the physical settings
// resource that a host can write. Empty scope buckets are removed on release,
// so session replacement shares live exclusion without retaining old runtimes.
const sharedSavedDefaults = new Map<string, Map<string, OwnershipToken>>();

export interface RecoveryLease {
	release(): void;
}

export type RecoveryOwnershipResult =
	| { kind: "acquired"; lease: RecoveryLease }
	| { kind: "busy"; resource: "execution-session" | "saved-default"; key: string };

export class RecoveryOwnership {
	readonly #sessions = new Map<string, OwnershipToken>();
	readonly #defaults = new Map<string, OwnershipToken>();
	readonly #savedDefaultScope: string | undefined;
	#lifecycleCurrent = true;

	constructor(savedDefaultScope?: string) {
		this.#savedDefaultScope = savedDefaultScope;
	}

	isCurrentLifecycle(): boolean {
		return this.#lifecycleCurrent;
	}

	/** Mark callbacks from this extension factory obsolete without releasing leases. */
	retireLifecycle(): void {
		this.#lifecycleCurrent = false;
	}

	#defaultOwner(savedDefaultKey: string): OwnershipToken | undefined {
		if (this.#savedDefaultScope === undefined) return this.#defaults.get(savedDefaultKey);
		return sharedSavedDefaults.get(this.#savedDefaultScope)?.get(savedDefaultKey);
	}

	#setDefaultOwner(savedDefaultKey: string, token: OwnershipToken): void {
		if (this.#savedDefaultScope === undefined) {
			this.#defaults.set(savedDefaultKey, token);
			return;
		}
		const scoped = sharedSavedDefaults.get(this.#savedDefaultScope) ?? new Map<string, OwnershipToken>();
		scoped.set(savedDefaultKey, token);
		sharedSavedDefaults.set(this.#savedDefaultScope, scoped);
	}

	#deleteDefaultOwner(savedDefaultKey: string, token: OwnershipToken): void {
		if (this.#savedDefaultScope === undefined) {
			if (this.#defaults.get(savedDefaultKey) === token) this.#defaults.delete(savedDefaultKey);
			return;
		}
		const scoped = sharedSavedDefaults.get(this.#savedDefaultScope);
		if (scoped?.get(savedDefaultKey) !== token) return;
		scoped.delete(savedDefaultKey);
		if (scoped.size === 0) sharedSavedDefaults.delete(this.#savedDefaultScope);
	}

	acquire(sessionKey: string, savedDefaultKey?: string): RecoveryOwnershipResult {
		if (this.#sessions.has(sessionKey)) return { kind: "busy", resource: "execution-session", key: sessionKey };
		if (savedDefaultKey !== undefined && this.#defaultOwner(savedDefaultKey) !== undefined) return { kind: "busy", resource: "saved-default", key: savedDefaultKey };
		const token: OwnershipToken = Object.freeze({ identity: Symbol("recovery-owner"), sessionKey, ...(savedDefaultKey === undefined ? {} : { savedDefaultKey }) });
		this.#sessions.set(sessionKey, token);
		if (savedDefaultKey !== undefined) this.#setDefaultOwner(savedDefaultKey, token);
		let released = false;
		return {
			kind: "acquired",
			lease: Object.freeze({
				release: () => {
					if (released) return;
					released = true;
					if (this.#sessions.get(sessionKey) === token) this.#sessions.delete(sessionKey);
					if (savedDefaultKey !== undefined) this.#deleteDefaultOwner(savedDefaultKey, token);
				},
			}),
		};
	}

	replaceSession(sessionKey: string): void {
		this.#sessions.delete(sessionKey);
	}

	replaceLifecycle(): void {
		this.#sessions.clear();
	}
}
