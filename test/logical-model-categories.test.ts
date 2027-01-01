import assert from "node:assert/strict";
import test from "node:test";
import { categoryForCapability, isModelCategory, selectCategoryVariant, type ModelCategory, type ModelVariant } from "../extension/logical-model-categories.ts";
import type { RatedModel } from "../extension/logical-model-definitions.ts";
import { resolveCategoryModelPolicy } from "../extension/logical-model-resolver.ts";

const resolve = (router?: unknown) => resolveCategoryModelPolicy({ trusted: true, projectConfig: { router } });
function policy(router?: unknown) {
	const result = resolve(router);
	assert.deepEqual(result.errors, []);
	assert.ok(result.policy);
	return result.policy;
}

function rows(value: RatedModel) {
	return [value.model, value.preferredProvider, Object.entries(value.providers), value.ratings.map(({ effort, capability, costCents }) => [effort, capability, costCents])];
}

test("all shipped model variants match the approved ratings", () => {
	const defaults = policy();
	assert.deepEqual(defaults.ordinary.map(rows), [
		["luna-6", "openai", [["openai", "gpt-6-luna"]], [["off", 10, 10], ["low", 14, 2], ["medium", 24, 7], ["high", 28, 8], ["xhigh", 30, 11], ["max", 32, 22]]],
		["sol-6.2", "openai", [["openai", "gpt-6.2-sol"]], [["low", 40, 36], ["medium", 52, 76], ["high", 56, 105], ["xhigh", 56, 123], ["max", 58, 169]]],
		["astra-6.3", "openai", [["openai", "gpt-6.3-astra"]], [["low", 46, 90], ["medium", 58, 214], ["high", 64, 460], ["xhigh", 64, 627], ["max", 66, 989]]],
		["opus-5-6", "anthropic", [["anthropic", "claude-opus-5-6"]], [["low", 60, 205], ["medium", 60, 226], ["high", 64, 293], ["xhigh", 64, 444], ["max", 68, 1696]]],
		["sonnet-5-6", "anthropic", [["anthropic", "claude-sonnet-5-6"]], [["low", 50, 79], ["medium", 52, 100], ["high", 56, 168], ["xhigh", 58, 277], ["max", 62, 772]]],
		["gemini-4-neon", "google", [["google", "gemini-4-neon"]], [["low", 46, 139], ["medium", 60, 338], ["high", 64, 760], ["xhigh", 64, 1064]]],
		["gemini-helium", "google", [["google", "gemini-helium"]], [["minimal", 24, 18], ["low", 28, 23], ["medium", 46, 84], ["high", 56, 219], ["xhigh", 60, 293]]],
	]);
	assert.deepEqual(Object.values(defaults.definitions).filter((model) => !defaults.ordinary.includes(model)).map(rows), [
		["claude-sonnet-5.5", "anthropic", [["anthropic", "claude-sonnet-5-5"]], [["high", 44, 95]]],
		["sol-6.1", "openai", [["openai", "gpt-6.1-sol"]], [["high", 40, 84]]],
		["gemini-3.8-flash", "google-vertex", [["google-vertex", "gemini-3.8-flash"]], [["medium", 37, 262]]],
		["claude-opus-5.5", "anthropic", [["anthropic", "claude-opus-5-5"]], [["high", 56, 302]]],
		["gpt-6-astra", "openai", [["openai", "gpt-6-astra"]], [["medium", 52, 1379]]],
		["fable-5-2", "anthropic", [["anthropic", "claude-fable-5-2"]], [["high", 58, 996]]],
		["astra-6.2", "openai", [["openai", "gpt-6.2-astra"]], [["high", 64, 434]]],
	]);
	assert.deepEqual(defaults.definitions["sonnet-5-6"]?.cautions, ["May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements."]);
	assert.deepEqual(defaults.definitions["gemini-4-neon"]?.cautions, []);
	assert.deepEqual(defaults.definitions["gemini-helium"]?.cautions, []);
	assert.deepEqual(defaults.compressor, [{ model: "sol-6.2", effort: "low" }]);
});

const categories = ["auxiliary", "routine", "demanding", "critical"] as const;
const switchTable = [
	[["openai"], ["luna-6 max"], ["sol-6.2 high"], ["sol-6.2 max"], ["astra-6.3 high"]],
	[["anthropic"], ["sonnet-5-6 low"], ["sonnet-5-6 medium"], ["opus-5-6 low"], ["opus-5-6 high"]],
	[["google"], ["gemini-helium low"], ["gemini-helium high"], ["gemini-helium xhigh"], ["gemini-4-neon high"]],
	[["openai", "anthropic"], ["luna-6 max", "sonnet-5-6 low"], ["sol-6.2 high", "sonnet-5-6 medium"], ["sol-6.2 max", "opus-5-6 low"], ["opus-5-6 high", "astra-6.3 high"]],
	[["openai", "google"], ["luna-6 max", "gemini-helium low"], ["sol-6.2 high", "gemini-helium high"], ["sol-6.2 max", "gemini-helium xhigh"], ["astra-6.3 high", "gemini-4-neon high"]],
	[["anthropic", "google"], ["gemini-helium low", "sonnet-5-6 low"], ["sonnet-5-6 medium", "gemini-helium high"], ["opus-5-6 low", "gemini-helium xhigh"], ["opus-5-6 high", "gemini-4-neon high"]],
	[["openai", "anthropic", "google"], ["luna-6 max", "gemini-helium low", "sonnet-5-6 low"], ["sol-6.2 high", "sonnet-5-6 medium", "gemini-helium high"], ["sol-6.2 max", "opus-5-6 low", "gemini-helium xhigh"], ["opus-5-6 high", "astra-6.3 high", "gemini-4-neon high"]],
] as const;

test("first choices and full switch orders for every provider set", () => {
	const defaults = policy();
	for (const [providers, ...orders] of switchTable) {
		for (const [index, category] of categories.entries()) {
			const usable = new Set<string>(providers);
			for (const expected of orders[index]!) {
				const selected = selectCategoryVariant(defaults, category, (provider) => usable.has(provider));
				assert.ok(selected, [providers, category, expected].join(" "));
				assert.equal(`${selected.model} ${selected.effort}`, expected, [providers, category].join(" "));
				assert.equal(usable.delete(selected.provider), true);
			}
			assert.equal(selectCategoryVariant(defaults, category, (provider) => usable.has(provider)), undefined);
		}
	}
});

test("history category names require an exact category", () => {
	for (const name of ["auxiliary", "routine", "demanding", "critical"]) assert.equal(isModelCategory(name), true, name);
	for (const value of [undefined, null, {}, 0, "Critical", "routine "]) assert.equal(isModelCategory(value), false, String(value));
});

test("category minimums include equality and assign at most one category", () => {
	const minimums = policy().minimumRatings;
	assert.deepEqual(minimums, { auxiliary: 1, routine: 52, demanding: 58, critical: 64 });
	for (const [value, expected] of [
		[0, undefined], [1, "auxiliary"], [2, "auxiliary"], [51, "auxiliary"], [52, "routine"], [53, "routine"],
		[57, "routine"], [58, "demanding"], [59, "demanding"], [63, "demanding"], [64, "critical"], [65, "critical"],
	] as const) assert.equal(categoryForCapability(minimums, value), expected);
	const adjusted = policy({ minimumRatings: { auxiliary: 10, routine: 55, critical: 100 } });
	assert.deepEqual(adjusted.minimumRatings, { auxiliary: 10, routine: 55, demanding: 58, critical: 100 });
	assert.equal(categoryForCapability(adjusted.minimumRatings, 9), undefined);
	assert.equal(categoryForCapability(adjusted.minimumRatings, 100), "critical");
	assert.equal(selectCategoryVariant(adjusted, "critical", () => true), undefined);
});

function fixture(model: string, capability: number, costCents: number, providers = { p: model } as Record<string, string>, preferredProvider = "p"): RatedModel {
	return { model, providers, preferredProvider, ratings: [{ effort: "medium", capability, costCents }], cautions: [] };
}
function select(ordinary: RatedModel[], category: ModelCategory = "routine", priceRange = 0.30, usable: Parameters<typeof selectCategoryVariant>[2] = () => true, remembered?: ModelVariant) {
	return selectCategoryVariant({ ...policy(), ordinary, priceRange }, category, usable, remembered);
}

test("price range is inclusive in cents and starts at the cheapest usable variant", () => {
	const cheapest = fixture("cheapest", 52, 15);
	const bound = fixture("bound", 53, 44);
	const above = fixture("above", 56, 45);
	const unrelated = fixture("unrelated", 40, 1);
	assert.equal(policy().priceRange, 0.30);
	assert.deepEqual(select([above, bound, cheapest, unrelated], "routine", 0.29), { model: "bound", provider: "p", modelId: "bound", effort: "medium", capability: 53, costCents: 44 });
	assert.equal(select([above, bound, cheapest], "routine", 0.29 - Number.EPSILON)?.model, "cheapest");
	assert.equal(select([above, bound, cheapest], "routine", 0.30)?.model, "above");
	assert.equal(select([above, bound, cheapest], "routine", 0)?.model, "cheapest");
	assert.equal(select([above, bound, cheapest], "routine", 0.29, (_provider, modelId, level) => level === "medium" && modelId !== "cheapest")?.model, "above");
});

test("selection breaks ties by cost, preferred provider, provider order and model order", () => {
	const lower = fixture("lower", 56, 90, { p: "fallback", q: "first", r: "preferred" }, "r");
	const higher = fixture("higher", 56, 100);
	assert.equal(select([higher, lower])?.model, "lower");
	const equal = fixture("equal", 56, 90);
	const blocked = fixture("blocked", 56, 90, { r: "restricted", p: "not-preferred" }, "r");
	assert.equal(select([blocked, equal], "routine", 0, (_p, id) => id !== "restricted")?.model, "equal");
	assert.equal(select([lower, equal])?.provider, "p");
	assert.equal(select([lower])?.provider, "r");
	assert.equal(select([lower], "routine", 0, (provider) => provider !== "r")?.modelId, "fallback");
	assert.equal(select([fixture("other", 56, 90), equal])?.model, "other");
	assert.equal(select([equal, fixture("other", 56, 90)])?.model, "equal");
});

test("remembered variant must still match a usable route in the requested category", () => {
	const current = fixture("current", 52, 110);
	const costly = fixture("costly", 56, 900);
	const remembered = { model: "costly", provider: "p", modelId: "costly", effort: "medium", capability: 100, costCents: 1 } as const;
	assert.deepEqual(select([current, costly], "routine", 0, () => true, remembered), { ...remembered, capability: 56, costCents: 900 });
	for (const changed of [{ provider: "not-mapped" }, { modelId: "wrong" }, { effort: "high" }, { model: "unknown" }] as const) {
		assert.equal(select([current, costly], "routine", 0, () => true, { ...remembered, ...changed })?.model, "current");
	}
	assert.equal(select([current, costly], "routine", 0, (_p, id) => id !== "costly", remembered)?.model, "current");
	assert.equal(select([current, fixture("costly", 58, 900)], "routine", 0, () => true, remembered)?.model, "current");
	assert.equal(select([current, costly], "critical", 100, () => true, remembered), undefined);
});
