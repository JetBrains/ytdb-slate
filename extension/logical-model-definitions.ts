import { readFileSync } from "node:fs";

export const LOGICAL_MODEL_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type LogicalModelEffort = (typeof LOGICAL_MODEL_EFFORTS)[number];

interface ModelRoutes {
	model: string;
	preferredProvider: string;
	providers: Readonly<Record<string, string>>;
	cautions: readonly string[];
}

export interface LogicalCompressorEntry {
	model: string;
	effort: LogicalModelEffort;
}

const LOGICAL_MODEL_NAME = /^[a-z0-9][a-z0-9._-]*$/;

/** One provider-free logical model name accepted by policy and durable history. */
export function isLogicalModelName(value: unknown): value is string {
	return typeof value === "string" && LOGICAL_MODEL_NAME.test(value);
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const inner of Object.values(value)) deepFreeze(inner);
	}
	return value;
}

export function isProviderKey(value: unknown): value is string {
	return isLogicalModelName(value) && value !== "constructor" && value !== "prototype";
}

export function isPiModelId(value: unknown): value is string {
	return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value);
}

export function isModelRating(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;
}

// Default pool names for the router.models form.
export const DEFAULT_LOGICAL_MODEL_NAMES: readonly string[] = deepFreeze([
	"luna-6", "sol-6.2", "astra-6.3", "opus-5-6",
]);

export const SHIPPED_COMPRESSOR_MODELS: readonly LogicalCompressorEntry[] = deepFreeze([
	{ model: "sol-6.2", effort: "low" },
]);

export const NEW_MODEL_NAMES: readonly string[] = deepFreeze(["sonnet-5-6", "gemini-4-neon", "gemini-helium"]);

export interface VariantRating {
	readonly effort: LogicalModelEffort;
	readonly capability: number;
	readonly costCents: number;
}

export interface RatedModel extends Readonly<ModelRoutes> {
	readonly ratings: readonly VariantRating[];
}

// Default level for a replacement that supplies a rating but no level.
export const DEFAULT_REPLACEMENT_EFFORT: Readonly<Partial<Record<string, LogicalModelEffort>>> = deepFreeze(Object.assign(Object.create(null) as object, {
	"luna-6": "max",
	"claude-sonnet-5.5": "high",
	"sol-6.1": "high",
	"gemini-3.8-flash": "medium",
	"claude-opus-5.5": "high",
	"gpt-6-astra": "medium",
	"fable-5-2": "high",
	"sol-6.2": "high",
	"astra-6.2": "high",
	"astra-6.3": "high",
	"opus-5-6": "high",
} as const));

type Fields = Record<string, unknown>;
type FieldIssue = (field: string, message: string) => void;
const ENTRY_FIELDS = ["providers", "preferredProvider", "levels", "cautions", "enabled"] as const;
const LEVEL_FIELDS = ["capability", "cost"] as const;

function isRecord(value: unknown): value is Fields {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkFields(input: Fields, allowed: readonly string[], issue: FieldIssue): void {
	for (const key of Object.keys(input)) {
		if (!allowed.includes(key)) issue(`[${JSON.stringify(key)}]`, "is an unknown field.");
	}
}

function checkProviders(value: unknown, issue: FieldIssue): Record<string, string> | undefined {
	if (!isRecord(value)) {
		issue("providers", "must be an object with exact provider-to-model bindings.");
		return undefined;
	}
	const entries = Object.entries(value);
	if (entries.length === 0) {
		issue("providers", "must permit at least one exact provider route.");
		return undefined;
	}
	const providers = Object.create(null) as Record<string, string>;
	for (const [provider, id] of entries) {
		const field = `providers[${JSON.stringify(provider)}]`;
		if (!isProviderKey(provider)) issue(field, "must have an exact provider name as its key.");
		else if (!isPiModelId(id)) issue(field, "must be one exact Pi model identifier.");
		else providers[provider] = id;
	}
	return Object.keys(providers).length === entries.length ? providers : undefined;
}

function checkPreferredProvider(value: unknown, issue: FieldIssue): string | undefined {
	if (isProviderKey(value)) return value;
	issue("preferredProvider", "must be one exact provider name.");
	return undefined;
}

function costInCents(value: unknown): number | undefined {
	if (typeof value !== "number" || value < 0) return undefined;
	const cents = Math.round(value * 100);
	return Number.isSafeInteger(cents) && cents / 100 === value ? Math.max(0, cents) : undefined;
}

function checkLevel(value: unknown, effort: LogicalModelEffort, field: string, issue: FieldIssue): VariantRating | undefined {
	if (!isRecord(value)) {
		issue(field, "must be an object with capability and cost.");
		return undefined;
	}
	checkFields(value, LEVEL_FIELDS, (key, message) => issue(field + key, message));
	const { capability, cost } = value;
	const costCents = costInCents(cost);
	const validCapability = isModelRating(capability);
	if (!validCapability) issue(field + ".capability", "must be an integer from 1 through 100.");
	if (costCents === undefined) issue(field + ".cost", "must be a nonnegative amount in US dollars with at most two decimals that fits in safe integer cents.");
	if (validCapability && costCents !== undefined) return { effort, capability, costCents };
	return undefined;
}

function checkLevels(value: unknown, issue: FieldIssue): VariantRating[] | undefined {
	if (!isRecord(value) || Object.keys(value).length === 0) {
		issue("levels", "must be an object with at least one thinking level.");
		return undefined;
	}
	for (const key of Object.keys(value)) {
		if (!(LOGICAL_MODEL_EFFORTS as readonly string[]).includes(key)) {
			issue(`levels[${JSON.stringify(key)}]`, `must use a thinking level as its key: ${LOGICAL_MODEL_EFFORTS.join(", ")}.`);
		}
	}
	const ratings: VariantRating[] = [];
	for (const effort of LOGICAL_MODEL_EFFORTS) {
		if (!Object.hasOwn(value, effort)) continue;
		const rating = checkLevel(value[effort], effort, `levels.${effort}`, issue);
		if (rating) ratings.push(rating);
	}
	return ratings;
}

function checkCautions(value: unknown, issue: FieldIssue): string[] | undefined {
	if (!Array.isArray(value)) {
		issue("cautions", "must be an array of strings.");
		return undefined;
	}
	return value.filter((item: unknown, index): item is string => {
		if (typeof item === "string" && item.trim() !== "") return true;
		issue(`cautions[${index}]`, "must be a non-empty string.");
		return false;
	});
}

function checkEntry(input: Fields, model: string, issue: FieldIssue): { definition: RatedModel; enabled: boolean } | undefined {
	checkFields(input, ENTRY_FIELDS, issue);
	const providers = checkProviders(input.providers, issue);
	const preferredProvider = checkPreferredProvider(input.preferredProvider, issue);
	if (providers && preferredProvider && !Object.hasOwn(providers, preferredProvider)) {
		issue("preferredProvider", "must be present in providers.");
	}
	const ratings = checkLevels(input.levels, issue);
	const cautions = Object.hasOwn(input, "cautions") ? checkCautions(input.cautions, issue) : [];
	const enabled = Object.hasOwn(input, "enabled") ? input.enabled : true;
	if (typeof enabled !== "boolean") issue("enabled", "must be a boolean.");
	if (!providers || !preferredProvider || !ratings || !cautions || typeof enabled !== "boolean") return undefined;
	return { definition: { model, preferredProvider, providers, cautions, ratings }, enabled };
}

export type DefaultModelListResult = Readonly<{
	source: string;
	models: readonly RatedModel[];
	enabled: readonly string[];
} | { errors: readonly string[] }>;

function checkDefaultModelList(input: unknown, source: string): DefaultModelListResult {
	const errors: string[] = [];
	const issue: FieldIssue = (field, message) => errors.push(`${source}: ${field} ${message}`);
	if (!isRecord(input)) return deepFreeze({ errors: [`${source}: the default model list must be an object.`] });
	checkFields(input, ["models"], issue);
	if (!isRecord(input.models)) {
		issue("models", "must be an object keyed by logical model name.");
		return deepFreeze({ errors });
	}
	const models: RatedModel[] = [];
	const enabled: string[] = [];
	for (const [model, entry] of Object.entries(input.models)) {
		const field = `models[${JSON.stringify(model)}]`;
		if (!isLogicalModelName(model)) issue(field, "must have a provider-free logical model name as its key.");
		else if (!isRecord(entry)) issue(field, "must be an object with model fields.");
		else {
			const checked = checkEntry(entry, model, (key, message) => issue(`${field}${key.startsWith("[") ? "" : "."}${key}`, message));
			if (checked) {
				models.push(checked.definition);
				if (checked.enabled) enabled.push(model);
			}
		}
	}
	return deepFreeze(errors.length ? { errors } : { source, models, enabled });
}

export function loadDefaultModelList(source = new URL("./default-model-list.json", import.meta.url)): DefaultModelListResult {
	let failure = "could not read the default model list.";
	try {
		const text = readFileSync(source, "utf8");
		failure = "could not parse the default model list as JSON.";
		const input: unknown = JSON.parse(text, (_key, value: unknown) => isRecord(value) ? Object.setPrototypeOf(value, null) : value);
		failure = "could not check the default model list.";
		return checkDefaultModelList(input, source.href);
	} catch {
		return deepFreeze({ errors: [`${source.href}: ${failure}`] });
	}
}

// docs/model-routing.md lists the evidence sources and the licence notice.
export const DEFAULT_MODEL_LIST = loadDefaultModelList();
export const SHIPPED_RATED_MODELS: readonly RatedModel[] = "models" in DEFAULT_MODEL_LIST ? DEFAULT_MODEL_LIST.models : Object.freeze([]);
