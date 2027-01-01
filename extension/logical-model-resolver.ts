import {
	DEFAULT_LOGICAL_MODEL_NAMES,
	LOGICAL_MODEL_EFFORTS,
	NEW_RATED_MODELS,
	SHIPPED_COMPRESSOR_MODELS,
	SHIPPED_LOGICAL_MODELS,
	SHIPPED_VARIANT_RATINGS,
	isLogicalModelName,
	type LogicalCompressorEntry,
	type LogicalFieldSource,
	type LogicalModelDefinition,
	type LogicalModelEffort,
	type LogicalModelSource,
	type RatedModel,
} from "./logical-model-definitions.ts";
import { DEFAULT_MINIMUM_RATINGS, MODEL_CATEGORIES, type CategoryModelPolicy, type ModelCategory } from "./logical-model-categories.ts";

export interface LogicalModelPolicy {
	definitions: Readonly<Record<string, Readonly<LogicalModelDefinition>>>;
	ordinary: readonly Readonly<LogicalModelDefinition>[];
	compressor: readonly Readonly<LogicalCompressorEntry>[];
}
export interface LogicalPolicyResolution {
	policy?: Readonly<LogicalModelPolicy>;
	errors: readonly string[];
	warnings: readonly string[];
}
export interface ResolveLogicalPolicyInput {
	// Permission to consume this Slate view, not pi's project-trust decision.
	trusted: boolean;
	// Historical name. Production passes the permitted home/project merge.
	projectConfig?: unknown;
}

type UnknownRecord = Record<string, unknown>;
const PROVIDER_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const EXACT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/;
const LEGACY_ROUTER_KEYS = ["allowUnmeasuredEffort", "showWarnings"] as const;
const ROUTER_KEYS = new Set(["models", "compressor", "minimumRatings", "priceRange", ...LEGACY_ROUTER_KEYS]);
const DEFINITION_KEYS = new Set(["model", "capabilityRating", "effort", "costRating", "preferredProvider", "providers", "guidelines", "cautions"]);
const NEW_MODEL_NAMES = NEW_RATED_MODELS.map(({ model }) => model);

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const inner of Object.values(value)) deepFreeze(inner);
	}
	return value;
}
function own(record: UnknownRecord, key: string): boolean { return Object.prototype.hasOwnProperty.call(record, key); }
function keys(value: UnknownRecord, path: string, errors: string[]): string[] {
	try { return Object.keys(value); } catch { errors.push(`${path} fields could not be read.`); return []; }
}
function record(value: unknown): UnknownRecord | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as UnknownRecord : undefined;
}
function read(value: UnknownRecord, key: string, errors: string[], path: string): unknown {
	try { return value[key]; } catch { errors.push(`${path}.${key} could not be read.`); return undefined; }
}
function rating(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;
}
function effort(value: unknown): value is LogicalModelEffort {
	return typeof value === "string" && (LOGICAL_MODEL_EFFORTS as readonly string[]).includes(value);
}
function textList(value: unknown, path: string, errors: string[]): string[] | undefined {
	if (!Array.isArray(value)) { errors.push(`${path} must be an array of strings.`); return undefined; }
	const result: string[] = [];
	for (let index = 0; index < value.length; index++) {
		const item = value[index];
		if (typeof item !== "string" || item.trim() === "") errors.push(`${path}[${index}] must be a non-empty string.`);
		else result.push(item);
	}
	return result;
}
function providerMap(value: unknown, path: string, errors: string[]): Record<string, string> | undefined {
	const input = record(value);
	if (!input) { errors.push(`${path} must be an object with exact provider-to-model bindings.`); return undefined; }
	const result = Object.create(null) as Record<string, string>;
	for (const key of keys(input, path, errors)) {
		const model = read(input, key, errors, path);
		if (!PROVIDER_NAME.test(key) || key === "__proto__" || key === "prototype" || key === "constructor") errors.push(`${path} has invalid provider ${JSON.stringify(key)}.`);
		else if (typeof model !== "string" || !EXACT_ID.test(model)) errors.push(`${path}.${key} must be one exact Pi model identifier.`);
		else result[key] = model;
	}
	if (Object.keys(result).length === 0) errors.push(`${path} must permit at least one exact provider route.`);
	return result;
}
function validPreferred(value: unknown, providers: Readonly<Record<string, string>> | undefined, path: string, errors: string[]): value is string {
	if (typeof value !== "string" || !PROVIDER_NAME.test(value)) errors.push(`${path}.preferredProvider must be one exact provider name.`);
	else if (providers && !own(providers, value)) errors.push(`${path}.preferredProvider must be present in ${path}.providers.`);
	else return true;
	return false;
}
function definition(input: UnknownRecord, path: string, errors: string[], optionalGuidelines = false): LogicalModelDefinition | undefined {
	for (const key of keys(input, path, errors)) if (!DEFINITION_KEYS.has(key)) errors.push(`${path} has unknown field ${JSON.stringify(key)}.`);
	const model = read(input, "model", errors, path);
	const capabilityRating = read(input, "capabilityRating", errors, path);
	const selectedEffort = read(input, "effort", errors, path);
	const costRating = read(input, "costRating", errors, path);
	const preferredProvider = read(input, "preferredProvider", errors, path);
	const providers = providerMap(read(input, "providers", errors, path), `${path}.providers`, errors);
	const guidelines = optionalGuidelines && !own(input, "guidelines") ? [] : textList(read(input, "guidelines", errors, path), `${path}.guidelines`, errors);
	const cautions = textList(read(input, "cautions", errors, path), `${path}.cautions`, errors);
	if (!isLogicalModelName(model)) errors.push(`${path}.model must be one provider-free logical name.`);
	if (!rating(capabilityRating)) errors.push(`${path}.capabilityRating must be an integer from 1 through 100.`);
	if (!effort(selectedEffort)) errors.push(`${path}.effort must be one of: ${LOGICAL_MODEL_EFFORTS.join(", ")}.`);
	if (!rating(costRating)) errors.push(`${path}.costRating must be an integer from 1 through 100.`);
	const preferredValid = validPreferred(preferredProvider, providers, path, errors);
	if (!isLogicalModelName(model) || !rating(capabilityRating) || !effort(selectedEffort) || !rating(costRating) || !preferredValid || !providers || !guidelines || !cautions) return undefined;
	return { model, capabilityRating, effort: selectedEffort, costRating, preferredProvider, providers, guidelines, cautions };
}
function stringArray(value: unknown, path: string, errors: string[]): string[] | undefined {
	if (!Array.isArray(value)) { errors.push(`${path} must be an array of logical model names.`); return undefined; }
	const result: string[] = [];
	const seen = new Set<string>();
	for (let index = 0; index < value.length; index++) {
		const item = value[index];
		if (!isLogicalModelName(item)) errors.push(`${path}[${index}] must be one provider-free logical name.`);
		else if (seen.has(item)) errors.push(`${path} contains duplicate model ${JSON.stringify(item)}.`);
		else { seen.add(item); result.push(item); }
	}
	return result;
}
function objectArray(value: unknown, path: string, errors: string[]): UnknownRecord[] | undefined {
	if (!Array.isArray(value)) { errors.push(`${path} must be an array.`); return undefined; }
	const result: UnknownRecord[] = [];
	const seen = new Set<string>();
	for (let index = 0; index < value.length; index++) {
		const item = record(value[index]);
		if (!item) { errors.push(`${path}[${index}] must be an object with an explicit model field.`); continue; }
		const model = read(item, "model", errors, `${path}[${index}]`);
		if (!isLogicalModelName(model)) {
			errors.push(`${path}[${index}].model must be one provider-free logical name.`);
			result.push(item);
		} else if (seen.has(model)) errors.push(`${path} contains duplicate model ${JSON.stringify(model)}.`);
		else { seen.add(model); result.push(item); }
	}
	return result;
}
function cloneFieldSource(value: LogicalFieldSource): LogicalFieldSource { return { ...value }; }
function cloneSource(value: LogicalModelSource): LogicalModelSource {
	return {
		...(value.capabilityRating ? { capabilityRating: cloneFieldSource(value.capabilityRating) } : {}),
		...(value.costRating ? { costRating: cloneFieldSource(value.costRating) } : {}),
		...(value.guidelines ? { guidelines: cloneFieldSource(value.guidelines) } : {}),
	};
}
function cloneProviders(value: Readonly<Record<string, string>>): Record<string, string> {
	const result = Object.create(null) as Record<string, string>;
	for (const [provider, model] of Object.entries(value)) result[provider] = model;
	return result;
}
function cloneDefinition(value: LogicalModelDefinition): LogicalModelDefinition {
	return { ...value, providers: cloneProviders(value.providers), guidelines: [...value.guidelines], cautions: [...value.cautions], ...(value.source ? { source: cloneSource(value.source) } : {}) };
}
function sameStrings(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}
function readCurrentConfig(projectConfig: unknown, errors: string[], warnings: string[]): UnknownRecord | undefined {
	const root = record(projectConfig);
	if (!root) { if (projectConfig !== undefined) errors.push("slate configuration must be an object."); return undefined; }
	keys(root, "slate", errors);
	for (const key of ["modelFailover", "episodeModel"]) if (own(root, key)) warnings.push(`Legacy key ${key} is ignored. Use router.models or router.compressor.models. No automatic migration is performed.`);
	const routerValue = own(root, "router") ? read(root, "router", errors, "slate") : undefined;
	if (routerValue === undefined) return undefined;
	const router = record(routerValue);
	if (!router) { errors.push("router must be an object."); return undefined; }
	for (const key of keys(router, "router", errors)) if (!ROUTER_KEYS.has(key)) errors.push(`router has unknown field ${JSON.stringify(key)}.`);
	for (const key of LEGACY_ROUTER_KEYS) if (own(router, key)) warnings.push(`Legacy key router.${key} is ignored. No automatic migration is performed.`);
	return router;
}

function readCategorySettings(router: UnknownRecord | undefined, errors: string[]) {
	const minimumRatings: Record<ModelCategory, number> = { ...DEFAULT_MINIMUM_RATINGS };
	if (router && own(router, "minimumRatings")) {
		const path = "router.minimumRatings";
		const values = record(read(router, "minimumRatings", errors, "router"));
		if (!values) errors.push(`${path} must be an object.`);
		else {
			const startErrors = errors.length;
			for (const key of keys(values, path, errors)) {
				if (!MODEL_CATEGORIES.some((category) => key === category)) errors.push(`${path} has unknown category ${JSON.stringify(key)}.`);
			}
			for (const category of MODEL_CATEGORIES) {
				if (!own(values, category)) continue;
				const value = read(values, category, errors, path);
				if (rating(value)) minimumRatings[category] = value;
				else errors.push(`${path}.${category} must be an integer from 1 through 100.`);
			}
			if (errors.length === startErrors
				&& MODEL_CATEGORIES.some((category, index) => index > 0 && minimumRatings[category] <= minimumRatings[MODEL_CATEGORIES[index - 1]!])) {
				errors.push(`${path} values must rise strictly from auxiliary to routine to demanding to critical. The effective values are ${MODEL_CATEGORIES.map((category) => `${category} ${minimumRatings[category]}`).join(", ")}. Missing values come from the defaults.`);
			}
		}
	}
	let priceRange = 0.30;
	if (router && own(router, "priceRange")) {
		const value = read(router, "priceRange", errors, "router");
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) priceRange = value;
		else errors.push("router.priceRange must be a finite number in US dollars, zero or more.");
	}
	return { minimumRatings, priceRange };
}

type Entries<T> = {
	shipped: readonly T[];
	fromAdd: (parsed: LogicalModelDefinition, warnings: string[]) => T;
	replace: (base: T, patch: UnknownRecord, path: string, errors: string[], warnings: string[]) => T | undefined;
};

function readPolicy<T extends { model: string }>(input: ResolveLogicalPolicyInput, entries: Entries<T>, categorized = false) {
	const errors: string[] = [];
	const warnings: string[] = [];
	const router = input.trusted ? readCurrentConfig(input.projectConfig, errors, warnings) : undefined;
	const settings = readCategorySettings(router, errors);
	const definitions = new Map(entries.shipped.map((item) => [item.model, item]));
	const modelsValue = router && own(router, "models") ? read(router, "models", errors, "router") : undefined;
	let models: UnknownRecord | undefined;
	if (modelsValue !== undefined) {
		models = record(modelsValue);
		if (!models) {
			warnings.push("Legacy key router.models is ignored because its array form is not migrated. Use the router.models object grammar.");
			if (!Array.isArray(modelsValue)) errors.push("router.models must be an object.");
		}
	}
	const allowedModelKeys = new Set(["include", "add", "replace", "exclude"]);
	if (models) for (const key of keys(models, "router.models", errors)) if (!allowedModelKeys.has(key)) errors.push(`router.models has unknown field ${JSON.stringify(key)}.`);
	const add = models && own(models, "add") ? objectArray(read(models, "add", errors, "router.models"), "router.models.add", errors) : [];
	const replace = models && own(models, "replace") ? objectArray(read(models, "replace", errors, "router.models"), "router.models.replace", errors) : [];
	const include = models && own(models, "include") ? stringArray(read(models, "include", errors, "router.models"), "router.models.include", errors) : undefined;
	const exclude = models && own(models, "exclude") ? stringArray(read(models, "exclude", errors, "router.models"), "router.models.exclude", errors) : [];
	const addedNames: string[] = [];
	for (let index = 0; index < (add?.length ?? 0); index++) {
		const item = add![index]!;
		const name = read(item, "model", errors, `router.models.add[${index}]`);
		if (typeof name === "string" && definitions.has(name) && !(categorized && NEW_MODEL_NAMES.includes(name))) { errors.push(`router.models.add cannot replace existing model ${JSON.stringify(name)}. Use replace.`); continue; }
		const parsed = definition(item, `router.models.add[${index}]`, errors, categorized);
		if (parsed) { definitions.set(parsed.model, entries.fromAdd(parsed, warnings)); addedNames.push(parsed.model); }
	}
	let replacesProviders = false;
	const replacedNames = new Set<string>();
	for (let index = 0; index < (replace?.length ?? 0); index++) {
		const item = replace![index]!;
		const path = `router.models.replace[${index}]`;
		const name = read(item, "model", errors, path);
		if (!isLogicalModelName(name)) continue;
		if (addedNames.includes(name)) { errors.push(`Model ${JSON.stringify(name)} cannot appear in both add and replace.`); continue; }
		const base = definitions.get(name);
		if (!base) { errors.push(`router.models.replace targets unknown model ${JSON.stringify(name)}.`); continue; }
		const patch: UnknownRecord = Object.create(null);
		for (const key of keys(item, path, errors)) {
			if (!DEFINITION_KEYS.has(key)) errors.push(`${path} has unknown field ${JSON.stringify(key)}.`);
			else if (key !== "model") patch[key] = read(item, key, errors, path);
		}
		if (own(patch, "providers")) replacesProviders = true;
		const updated = entries.replace(base, patch, path, errors, warnings);
		if (updated) { definitions.set(name, updated); replacedNames.add(name); }
	}
	const excluded = new Set(exclude ?? []);
	for (const name of include ?? []) if (!definitions.has(name)) errors.push(`router.models.include references unknown model ${JSON.stringify(name)}.`);
	for (const name of excluded) if (!definitions.has(name)) errors.push(`router.models.exclude references unknown model ${JSON.stringify(name)}.`);
	const compressorValue = router && own(router, "compressor") ? read(router, "compressor", errors, "router") : undefined;
	let compressor = SHIPPED_COMPRESSOR_MODELS.map((item) => ({ ...item }));
	if (compressorValue !== undefined) {
		const compressorObject = record(compressorValue);
		if (!compressorObject) errors.push("router.compressor must be an object.");
		else {
			for (const key of keys(compressorObject, "router.compressor", errors)) if (key !== "models") errors.push(`router.compressor has unknown field ${JSON.stringify(key)}.`);
			if (own(compressorObject, "models")) {
				const rawEntries = read(compressorObject, "models", errors, "router.compressor");
				const entries = objectArray(rawEntries, "router.compressor.models", errors);
				compressor = [];
				for (let index = 0; index < (entries?.length ?? 0); index++) {
					const entry = entries![index]!;
					for (const key of keys(entry, `router.compressor.models[${index}]`, errors)) if (key !== "model" && key !== "effort") errors.push(`router.compressor.models[${index}] has unknown field ${JSON.stringify(key)}.`);
					const model = read(entry, "model", errors, `router.compressor.models[${index}]`);
					const selectedEffort = read(entry, "effort", errors, `router.compressor.models[${index}]`);
					if (typeof model !== "string" || !definitions.has(model)) errors.push(`router.compressor.models[${index}] references unknown model ${JSON.stringify(model)}.`);
					if (!effort(selectedEffort)) errors.push(`router.compressor.models[${index}].effort must be one of: ${LOGICAL_MODEL_EFFORTS.join(", ")}.`);
					if (typeof model === "string" && definitions.has(model) && effort(selectedEffort)) compressor.push({ model, effort: selectedEffort });
				}
				if (Array.isArray(rawEntries) && rawEntries.length === 0) errors.push("router.compressor.models must not be empty. No hidden compressor fallback is approved.");
			}
		}
	}
	if (compressor.length === 0 && !errors.some((message) => message.includes("compressor.models must not be empty"))) errors.push("No usable compressor entry remains.");
	if (errors.length > 0) return { errors, warnings, settings };
	let initial = include ?? DEFAULT_LOGICAL_MODEL_NAMES;
	if (categorized && !include) {
		const restricted = excluded.size > 0 || addedNames.length > 0 || replacesProviders;
		const namesNewModel = NEW_MODEL_NAMES.some((name) => !addedNames.includes(name)
			&& (excluded.has(name) || replacedNames.has(name) || compressor.some((item) => item.model === name)));
		if (restricted && !namesNewModel) {
			const omitted = NEW_MODEL_NAMES.filter((name) => !addedNames.includes(name));
			if (omitted.length > 0) {
				warnings.push(`The default pool omits ${omitted.join(", ")} for this configuration. Use router.models.include to list all models you want to enable.`);
			}
		} else initial = [...initial, ...NEW_MODEL_NAMES];
	}
	const ordinary = [...new Set([...initial, ...addedNames])].filter((name) => !excluded.has(name)).map((name) => definitions.get(name)!);
	const definitionObject = Object.assign(Object.create(null) as Record<string, T>, Object.fromEntries(definitions));
	return { policy: { definitions: definitionObject, ordinary, compressor }, errors, warnings, settings };
}

function replaceLive(base: LogicalModelDefinition, patch: UnknownRecord, path: string, errors: string[]) {
	const effortChanged = effort(patch.effort) && patch.effort !== base.effort;
	if (effortChanged && (!own(patch, "capabilityRating") || !own(patch, "costRating"))) errors.push(`${path} changes effort and must also supply capabilityRating and costRating.`);
	const { source, ...fields } = base;
	const parsed = definition({ ...fields, ...patch }, path, errors);
	if (!parsed) return undefined;
	const inherited = source ? cloneSource(source) : undefined;
	if (inherited) {
		if (effortChanged || parsed.capabilityRating !== base.capabilityRating) delete inherited.capabilityRating;
		if (effortChanged || parsed.costRating !== base.costRating) delete inherited.costRating;
		if (!sameStrings(parsed.guidelines, base.guidelines)) delete inherited.guidelines;
	}
	return { ...parsed, ...(inherited && Object.keys(inherited).length > 0 ? { source: inherited } : {}) };
}

export function resolveLogicalModelPolicy(input: ResolveLogicalPolicyInput): Readonly<LogicalPolicyResolution> {
	const { policy, errors, warnings } = readPolicy(input, {
		shipped: SHIPPED_LOGICAL_MODELS,
		fromAdd: (parsed) => parsed,
		replace: replaceLive,
	});
	if (!policy) return deepFreeze({ errors, warnings });
	const definitions = Object.create(null) as Record<string, LogicalModelDefinition>;
	for (const [name, item] of Object.entries(policy.definitions)) definitions[name] = cloneDefinition(item);
	return deepFreeze({ policy: { definitions, ordinary: policy.ordinary.map(cloneDefinition), compressor: policy.compressor }, errors, warnings });
}

const CAPABILITY_ANCHORS = [[35, 32], [73, 56], [84, 64]] as const;
const COST_ANCHORS = [[2, 22], [9, 105], [15, 293], [17, 460]] as const;

function convertRating(value: number, anchors: readonly (readonly [number, number])[]): number {
	const end = anchors.findIndex(([x], index) => index > 0 && value <= x);
	const index = end === -1 ? anchors.length - 1 : end;
	const [x1, y1] = anchors[index - 1]!;
	const [x2, y2] = anchors[index]!;
	const width = BigInt(x2 - x1);
	const numerator = BigInt(y1) * width + BigInt(value - x1) * BigInt(y2 - y1);
	// Values below one reach the lower limit. Round positive midpoints up.
	return numerator < width ? 1 : Number((2n * numerator + width) / (2n * width));
}
function convertedCapability(value: number): number { return Math.min(100, convertRating(value, CAPABILITY_ANCHORS)); }
function convertedCost(value: number): number { return convertRating(value, COST_ANCHORS); }

function ratedShippedModels(): RatedModel[] {
	return [...SHIPPED_LOGICAL_MODELS, ...NEW_RATED_MODELS].map((definition) => {
		const { model, providers, preferredProvider, cautions } = definition;
		const rows = SHIPPED_VARIANT_RATINGS[model];
		const ratings = rows?.map(([effort, capability, costCents]) => ({ effort, capability, costCents }))
			?? ("effort" in definition ? [{ effort: definition.effort, capability: convertedCapability(definition.capabilityRating), costCents: convertedCost(definition.costRating) }] : []);
		return { model, providers, preferredProvider, cautions, ratings };
	});
}
function warnConverted(warnings: string[], name: string, capability: number | undefined, costCents: number | undefined): void {
	const values = [];
	if (capability !== undefined) values.push(`capability ${capability}`);
	if (costCents !== undefined) values.push(`cost $${(costCents / 100).toFixed(2)}`);
	if (values.length) warnings.push(`Converted ratings for ${JSON.stringify(name)}: ${values.join(", ")}.`);
}
function warnGuidelines(warnings: string[], name: string, guidelines: readonly string[] | undefined): void {
	if (guidelines?.length) warnings.push(`Ignored guidelines for ${JSON.stringify(name)}.`);
}
function addRated(parsed: LogicalModelDefinition, warnings: string[]): RatedModel {
	const { model, providers, preferredProvider, cautions, guidelines, effort } = parsed;
	const capability = convertedCapability(parsed.capabilityRating);
	const costCents = convertedCost(parsed.costRating);
	warnConverted(warnings, model, capability, costCents);
	warnGuidelines(warnings, model, guidelines);
	return { model, providers, preferredProvider, cautions, ratings: [{ effort, capability, costCents }] };
}
function replaceRated(base: RatedModel, patch: UnknownRecord, path: string, errors: string[], warnings: string[]): RatedModel | undefined {
	const { model } = base;
	const startErrors = errors.length;
	const providers = own(patch, "providers") ? providerMap(patch.providers, `${path}.providers`, errors) : base.providers;
	const preferredProvider = own(patch, "preferredProvider") ? patch.preferredProvider : base.preferredProvider;
	const preferredValid = validPreferred(preferredProvider, providers, path, errors);
	const cautions = own(patch, "cautions") ? textList(patch.cautions, `${path}.cautions`, errors) : base.cautions;
	const guidelines = own(patch, "guidelines") ? textList(patch.guidelines, `${path}.guidelines`, errors) : undefined;
	let ratings = base.ratings;
	let capability: number | undefined;
	let costCents: number | undefined;
	const suppliesEffort = own(patch, "effort");
	const suppliesRating = own(patch, "capabilityRating") || own(patch, "costRating");
	if (suppliesEffort || suppliesRating) {
		const former = SHIPPED_LOGICAL_MODELS.find((item) => item.model === model);
		const level = suppliesEffort ? patch.effort : former?.effort;
		if (!suppliesEffort && !former) errors.push(`${path} must supply effort when replacing ratings for ${JSON.stringify(model)}.`);
		else if (!effort(level)) errors.push(`${path}.effort must be one of: ${LOGICAL_MODEL_EFFORTS.join(", ")}.`);
		if (own(patch, "capabilityRating")) {
			if (rating(patch.capabilityRating)) capability = convertedCapability(patch.capabilityRating);
			else errors.push(`${path}.capabilityRating must be an integer from 1 through 100.`);
		}
		if (own(patch, "costRating")) {
			if (rating(patch.costRating)) costCents = convertedCost(patch.costRating);
			else errors.push(`${path}.costRating must be an integer from 1 through 100.`);
		}
		if (effort(level)) {
			const inherited = base.ratings.find((item) => item.effort === level);
			const resolvedCapability = capability ?? inherited?.capability;
			const resolvedCost = costCents ?? inherited?.costCents;
			if (resolvedCapability === undefined && !own(patch, "capabilityRating")) errors.push(`${path}.capabilityRating is required because ${model} has no rating at effort ${level}.`);
			if (resolvedCost === undefined && !own(patch, "costRating")) errors.push(`${path}.costRating is required because ${model} has no rating at effort ${level}.`);
			if (resolvedCapability !== undefined && resolvedCost !== undefined) ratings = [{ effort: level, capability: resolvedCapability, costCents: resolvedCost }];
		}
	}
	if (errors.length !== startErrors || !preferredValid || !providers || !cautions) return undefined;
	warnConverted(warnings, model, capability, costCents);
	warnGuidelines(warnings, model, guidelines);
	return { model, providers, preferredProvider, cautions, ratings };
}

export function resolveCategoryModelPolicy(input: ResolveLogicalPolicyInput): Readonly<{
	policy?: CategoryModelPolicy;
	errors: readonly string[];
	warnings: readonly string[];
}> {
	const { policy, errors, warnings, settings } = readPolicy(input, {
		shipped: ratedShippedModels(), fromAdd: addRated, replace: replaceRated,
	}, true);
	return deepFreeze(policy ? { policy: { ...policy, ...settings }, errors, warnings } : { errors, warnings });
}
