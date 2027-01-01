import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { resolveCategoryModelPolicy } from "../extension/logical-model-resolver.ts";
import { selectCategoryVariant, type CategoryModelPolicy } from "../extension/logical-model-categories.ts";
import type { RatedModel } from "../extension/logical-model-definitions.ts";
import { REVIEWED_LOGICAL_MODEL_EDGES, REVIEWED_NON_LITERAL_MODULE_SITES, analyzeLogicalModelSources, scanLogicalModelImports } from "../verification/logical-model-import-check.ts";

const REPOSITORY_ROOT = process.cwd();
const resolve = (projectConfig?: unknown, trusted = true) => resolveCategoryModelPolicy({ trusted, projectConfig });
const validCustom = { model: "custom-model", capabilityRating: 52, effort: "high", costRating: 25, preferredProvider: "custom", providers: { custom: "vendor/model-v1" }, guidelines: ["bounded custom work"], cautions: [] };
const resolveRated = (router?: unknown) => resolveCategoryModelPolicy({ trusted: true, projectConfig: { router } });
function ratedPolicy(router?: unknown) {
	const result = resolveRated(router);
	assert.deepEqual(result.errors, []);
	assert.ok(result.policy);
	return result.policy;
}
const names = (value: CategoryModelPolicy) => value.ordinary.map(({ model }) => model);
const formerPool = ["luna-6", "sol-6.2", "astra-6.3", "opus-5-6"];
const fullPool = [...formerPool, "sonnet-5-6", "gemini-4-neon", "gemini-helium"];
const legacyModel = { model: "custom", effort: "medium", capabilityRating: 73, costRating: 9, providers: { custom: "example/model" }, preferredProvider: "custom", cautions: [] };
function ratedRows(value: RatedModel) {
	return [value.model, value.preferredProvider, Object.entries(value.providers), value.ratings.map(({ effort, capability, costCents }) => [effort, capability, costCents])];
}

test("settings reject invalid category values", () => {
	const cases: readonly (readonly [unknown, RegExp])[] = [
		[{ minimumRatings: null }, /router.minimumRatings must be an object/],
		[{ minimumRatings: [] }, /router.minimumRatings must be an object/],
		[{ minimumRatings: 1 }, /router.minimumRatings must be an object/],
		[{ minimumRatings: { unsupported: 20 } }, /router.minimumRatings has unknown category "unsupported"/],
		[{ minimumRatings: { auxiliary: 0 } }, /router.minimumRatings.auxiliary must be an integer from 1 through 100/],
		[{ minimumRatings: { routine: 53.5 } }, /router.minimumRatings.routine must be an integer/],
		[{ minimumRatings: { demanding: "60" } }, /router.minimumRatings.demanding must be an integer/],
		[{ minimumRatings: { demanding: null } }, /router.minimumRatings.demanding must be an integer/],
		[{ minimumRatings: { critical: 101 } }, /router.minimumRatings.critical must be an integer/],
		[{ minimumRatings: { auxiliary: 52 } }, /router.minimumRatings values must rise strictly/],
		[{ minimumRatings: { routine: 60 } }, /router.minimumRatings values must rise strictly/],
		[{ minimumRatings: { critical: 58 } }, /router.minimumRatings values must rise strictly/],
		...[null, -0.01, Infinity, -Infinity, NaN, "0.30", [], {}].map((priceRange) => [{ priceRange }, /router.priceRange must be a finite number in US dollars, zero or more/] as const),
	];
	for (const [router, message] of cases) {
		const rated = resolveRated(router);
		assert.equal(rated.policy, undefined);
		assert.match(rated.errors.join("\n"), message);
	}
	assert.equal(ratedPolicy({ priceRange: 0 }).priceRange, 0);
	assert.equal(ratedPolicy({ priceRange: Number.MAX_VALUE }).priceRange, Number.MAX_VALUE);
	assert.deepEqual(ratedPolicy({ minimumRatings: {} }).minimumRatings, { auxiliary: 1, routine: 52, demanding: 58, critical: 64 });
	assert.deepEqual(ratedPolicy({ minimumRatings: { auxiliary: 97, routine: 98, demanding: 99, critical: 100 } }).minimumRatings, { auxiliary: 97, routine: 98, demanding: 99, critical: 100 });
});

test("the category policy accepts an explicit minimum of one", () => {
	const router = { minimumRatings: { auxiliary: 1 } };
	assert.equal(ratedPolicy(router).minimumRatings.auxiliary, 1);
});

test("the category policy accepts a fractional price range and selection uses it", () => {
	const router = { priceRange: 0.25 };
	const policy = ratedPolicy(router);
	assert.equal(policy.priceRange, 0.25);
	const usable = (_provider: string, modelId: string) => modelId === "gpt-6.2-sol";
	assert.equal(selectCategoryVariant(policy, "routine", usable)?.effort, "medium");
	assert.equal(selectCategoryVariant(ratedPolicy(), "routine", usable)?.effort, "high");
});

test("the category policy checks minimum order only after validating the supplied values", () => {
	const invalid = resolveRated({ minimumRatings: { auxiliary: 60, routine: "70", demanding: 80, critical: 90 } });
	assert.equal(invalid.policy, undefined);
	assert.deepEqual(invalid.errors, ["router.minimumRatings.routine must be an integer from 1 through 100."]);
	const wrongOrder = resolveRated({ minimumRatings: { auxiliary: 60, routine: 59, demanding: 80, critical: 90 } });
	assert.equal(wrongOrder.policy, undefined);
	assert.deepEqual(wrongOrder.errors, ["router.minimumRatings values must rise strictly from auxiliary to routine to demanding to critical. The effective values are auxiliary 60, routine 59, demanding 80, critical 90. Missing values come from the defaults."]);
});

const poolWarningSuffix = "for this configuration. Use router.models.include to list all models you want to enable.";
const fullPoolWarning = `The default pool omits sonnet-5-6, gemini-4-neon, gemini-helium ${poolWarningSuffix}`;

test("repeating the shipped provider map in replace keeps the former pool", () => {
	const actual = resolveRated({ models: { replace: [{ model: "sol-6.2", providers: { openai: "gpt-6.2-sol" } }] } });
	assert.deepEqual(actual.errors, []);
	assert.ok(actual.policy);
	assert.deepEqual(names(actual.policy), formerPool);
	assert.deepEqual(actual.warnings, [fullPoolWarning]);
});

test("without include, only the three conditions together retain the former pool", () => {
	const add = [{ ...legacyModel, guidelines: [] }];
	const replace = [{ model: "sol-6.2", providers: { openai: "gateway/sol" } }];
	const exclude = ["luna-6"];
	const omit = fullPoolWarning;
	for (const [models, expected] of [
		[{ exclude }, ["sol-6.2", "astra-6.3", "opus-5-6"]],
		[{ add }, [...formerPool, "custom"]],
		[{ replace }, formerPool],
		[{ exclude, add, replace }, ["sol-6.2", "astra-6.3", "opus-5-6", "custom"]],
	] as const) {
		const actual = resolveRated({ models });
		assert.ok(actual.policy);
		assert.deepEqual(names(actual.policy), expected);
		assert.equal(actual.warnings.filter((message) => message === omit).length, 1);
	}
	for (const models of [{}, { exclude: [], add: [], replace: [] }, { replace: [{ model: "sol-6.2", cautions: [] }] }]) {
		const actual = resolveRated({ models });
		assert.ok(actual.policy);
		assert.deepEqual(names(actual.policy), fullPool);
		assert.deepEqual(actual.warnings, []);
	}
	for (const [router, expected] of [
		[{ models: { include: [], exclude, add, replace } }, ["custom"]],
		[{ models: { include: ["custom", "sonnet-5-6", "luna-6"], add, exclude: ["sonnet-5-6"] } }, ["custom", "luna-6"]],
		[{ models: { include: ["luna-6"], add: [...add, { ...legacyModel, model: "second" }] } }, ["luna-6", "custom", "second"]],
		[{ models: { exclude: ["sonnet-5-6"] } }, [...formerPool, "gemini-4-neon", "gemini-helium"]],
		[{ models: { exclude, replace: [{ model: "gemini-4-neon", cautions: [] }] } }, ["sol-6.2", "astra-6.3", "opus-5-6", "sonnet-5-6", "gemini-4-neon", "gemini-helium"]],
		[{ models: { replace: [{ model: "gemini-helium", preferredProvider: "openai", providers: { openai: "test/helium" } }] } }, fullPool],
		[{ models: { add }, compressor: { models: [{ model: "gemini-helium", effort: "off" }] } }, [...fullPool, "custom"]],
	] as const) {
		const actual = resolveRated(router);
		assert.ok(actual.policy);
		assert.deepEqual(names(actual.policy), expected);
		assert.ok(!actual.warnings.includes(omit));
	}
});

test("earlier custom names can override new shipped models without enabling other new models", () => {
	for (const model of ["sonnet-5-6", "gemini-4-neon", "gemini-helium"]) {
		const add = [{ ...legacyModel, model }];
		const compressor = { models: [{ model, effort: "high" }] };
		const custom = ratedPolicy({ models: { add }, compressor });
		assert.deepEqual(names(custom), [...formerPool, model]);
		assert.deepEqual(custom.compressor, [{ model, effort: "high" }]);
		assert.deepEqual(ratedRows(custom.definitions[model]!), [model, "custom", [["custom", "example/model"]], [["medium", 56, 105]]]);
		assert.deepEqual(names(ratedPolicy({ models: { add, exclude: [model] }, compressor })), formerPool);
		assert.match(resolveRated({ models: { add, replace: [{ model }] } }).errors.join("\n"), /cannot appear in both add and replace/);
	}
	assert.match(resolveRated({ models: { add: [{ ...legacyModel, model: "opus-5-6" }] } }).errors.join("\n"), /add cannot replace existing model "opus-5-6"/);
});

test("the pool warning names only the new models absent after one custom addition", () => {
	const actual = resolveRated({ models: { add: [{ ...legacyModel, model: "gemini-helium" }] } });
	assert.deepEqual(actual.errors, []);
	assert.ok(actual.policy);
	assert.deepEqual(names(actual.policy), [...formerPool, "gemini-helium"]);
	assert.deepEqual(actual.warnings, [
		'Converted ratings for "gemini-helium": capability 56, cost $1.05.',
		`The default pool omits sonnet-5-6, gemini-4-neon ${poolWarningSuffix}`,
	]);
});

test("the pool warning is absent when custom additions supply all new models", () => {
	const added = ["sonnet-5-6", "gemini-4-neon", "gemini-helium"];
	const actual = resolveRated({ models: { add: added.map((model) => ({ ...legacyModel, model })) } });
	assert.deepEqual(actual.errors, []);
	assert.ok(actual.policy);
	assert.deepEqual(names(actual.policy), fullPool);
	assert.deepEqual(actual.warnings, added.map((model) => `Converted ratings for "${model}": capability 56, cost $1.05.`));
});

test("the pool warning is absent for a rejected configuration", () => {
	const actual = resolveRated({ models: {
		exclude: ["luna-6"],
		replace: [{ model: "gemini-helium", capabilityRating: 84 }],
	} });
	assert.equal(actual.policy, undefined);
	assert.deepEqual(actual.errors, ['router.models.replace[0] must supply effort when replacing ratings for "gemini-helium".']);
	assert.deepEqual(actual.warnings, []);
});

test("replacing a Luna rating without a level keeps max and inherits its cost", () => {
	const policy = ratedPolicy({ models: { replace: [{ model: "luna-6", capabilityRating: 84 }] } });
	assert.deepEqual(policy.definitions["luna-6"]?.ratings, [{ effort: "max", capability: 64, costCents: 22 }]);
});

test("an older model replacement keeps its level and unmodified cost", () => {
	for (const [model, costCents] of [["gemini-3.8-flash", 262], ["gpt-6-astra", 1379]] as const) {
		const policy = ratedPolicy({ models: { include: [model], replace: [{ model, capabilityRating: 73 }] } });
		assert.deepEqual(policy.ordinary[0]?.ratings, [{ effort: "medium", capability: 56, costCents }]);
	}
});

test("replacing only capability warns with only the converted capability", () => {
	const actual = resolveRated({ models: { replace: [{ model: "sol-6.2", capabilityRating: 84 }] } });
	assert.deepEqual(actual.errors, []);
	assert.ok(actual.policy);
	assert.deepEqual(actual.warnings, ['Converted ratings for "sol-6.2": capability 64.']);
});

test("replace applies metadata at every level and inherits only matching ratings", () => {
	const meta = ratedPolicy({ models: { replace: [{ model: "sol-6.2", providers: { proxy: "exact-sol" }, preferredProvider: "proxy", cautions: ["precise scope"] }] } });
	assert.deepEqual(ratedRows(meta.definitions["sol-6.2"]!), ["sol-6.2", "proxy", [["proxy", "exact-sol"]], [["low", 40, 36], ["medium", 52, 76], ["high", 56, 105], ["xhigh", 56, 123], ["max", 58, 169]]]);
	assert.deepEqual(meta.definitions["sol-6.2"]?.cautions, ["precise scope"]);
	assert.equal(selectCategoryVariant(meta, "routine", (provider, modelId, level) => provider === "proxy" && modelId === "exact-sol" && level === "medium")?.effort, "medium");
	const replacements = [
		["sol-6.2", { effort: "medium" }, "medium", 52, 76],
		["sol-6.2", { capabilityRating: 84 }, "high", 64, 105],
		["sonnet-5-6", { effort: "xhigh", capabilityRating: 73 }, "xhigh", 56, 277],
		["gemini-helium", { effort: "low", costRating: 16 }, "low", 28, 377],
		["gemini-4-neon", { effort: "off", costRating: 2, capabilityRating: 35 }, "off", 32, 22],
		["claude-opus-5.5", { costRating: 9 }, "high", 56, 105],
	] as const;
	for (const [model, patch, effort, capability, costCents] of replacements) {
		assert.deepEqual(ratedPolicy({ models: { replace: [{ model, ...patch }] } }).definitions[model]?.ratings, [{ effort, capability, costCents }]);
	}
	for (const [model, patch, message] of [
		["sonnet-5-6", { capabilityRating: 84 }, /must supply effort/],
		["sonnet-5-6", { effort: "off", capabilityRating: 1 }, /costRating is required/],
		["astra-6.2", { effort: "medium", costRating: 25 }, /capabilityRating is required/],
		["sol-6.2", { effort: "huge" }, /effort must be one of/],
		["sol-6.2", { effort: undefined }, /effort must be one of/],
		["sol-6.2", { capabilityRating: 101, costRating: null }, /capabilityRating must be an integer.*costRating must be an integer/s],
		["sol-6.2", { providers: { extra: "model" } }, /preferredProvider must be present/],
		["sol-6.2", { providers: null }, /providers must be an object/],
		["sol-6.2", { preferredProvider: "Wrong" }, /preferredProvider must be one exact provider/],
		["sol-6.2", { guidelines: null, cautions: [""] }, /cautions\[0\] must be a non-empty string.*guidelines must be an array/s],
	] as const) {
		const actual = resolveRated({ models: { replace: [{ model, ...patch }] } });
		assert.equal(actual.policy, undefined);
		assert.match(actual.errors.join("\n"), message);
	}
	assert.deepEqual(resolveRated({ models: { replace: [{ model: "sol-6.2", effort: "off" }] } }).errors, [
		"router.models.replace[0].capabilityRating is required because sol-6.2 has no rating at effort off.",
		"router.models.replace[0].costRating is required because sol-6.2 has no rating at effort off.",
	]);
});

test("legacy conversion uses exact anchors, interpolation, extrapolation and midpoint rounding", () => {
	for (const [capabilityRating, costRating, capability, costCents] of [
		[35, 2, 32, 22], [73, 9, 56, 105], [84, 15, 64, 293], [84, 17, 64, 460],
		[54, 12, 44, 199], [79, 16, 60, 377], [1, 1, 11, 10], [100, 28, 76, 1379], [100, 100, 76, 7391],
	] as const) {
		const actual = ratedPolicy({ models: { add: [{ ...legacyModel, capabilityRating, costRating }] } });
		assert.deepEqual(actual.definitions.custom?.ratings, [{ effort: "medium", capability, costCents }]);
	}
	const result = resolveRated({ models: {
		include: [],
		add: [{ ...legacyModel, guidelines: ["old guidance"] }, { ...legacyModel, model: "silent-guidelines", guidelines: [] }],
		replace: [{ model: "sol-6.2", costRating: 16, guidelines: ["old guidance"] }, { model: "luna-6", guidelines: [] }],
	} });
	assert.deepEqual(result.warnings, [
		'Converted ratings for "custom": capability 56, cost $1.05.', 'Ignored guidelines for "custom".',
		'Converted ratings for "silent-guidelines": capability 56, cost $1.05.',
		'Converted ratings for "sol-6.2": cost $3.77.', 'Ignored guidelines for "sol-6.2".',
	]);
});

test("documented configurations still resolve model names and compressor order", () => {
	assert.deepEqual(names(ratedPolicy({ models: { include: ["sol-6.2", "fable-5-2"] } })), ["sol-6.2", "fable-5-2"]);
	const example = ratedPolicy({ models: { include: ["luna-6", "claude-sonnet-5.5", "gpt-6-astra"], add: [], replace: [], exclude: [] }, compressor: { models: [{ model: "claude-sonnet-5.5", effort: "medium" }] } });
	assert.deepEqual(names(example), ["luna-6", "claude-sonnet-5.5", "gpt-6-astra"]);
	assert.deepEqual(example.compressor, [{ model: "claude-sonnet-5.5", effort: "medium" }]);
	const add = ratedPolicy({ models: { include: [], add: [{ model: "project-fast", capabilityRating: 48, effort: "medium", costRating: 20, preferredProvider: "acme", providers: { acme: "acme-fast-v2", "acme-backup": "acme/fast-v2" }, guidelines: ["small bounded changes"], cautions: [] }] } });
	assert.deepEqual(add.ordinary.map(ratedRows), [["project-fast", "acme", [["acme", "acme-fast-v2"], ["acme-backup", "acme/fast-v2"]], [["medium", 40, 711]]]]);
	const replace = ratedPolicy({ models: { replace: [{ model: "sol-6.2", effort: "max", capabilityRating: 73, costRating: 9, preferredProvider: "gateway", providers: { gateway: "openai/gpt-6.2-sol" }, guidelines: ["repository-wide implementation"], cautions: [] }] } });
	assert.deepEqual(names(replace), formerPool);
	assert.deepEqual(ratedRows(replace.definitions["sol-6.2"]!), ["sol-6.2", "gateway", [["gateway", "openai/gpt-6.2-sol"]], [["max", 56, 105]]]);
	assert.deepEqual(ratedPolicy({ models: { include: [], exclude: ["gemini-helium"] }, compressor: { models: [{ model: "gemini-helium", effort: "max" }, { model: "luna-6", effort: "off" }] } }).compressor, [{ model: "gemini-helium", effort: "max" }, { model: "luna-6", effort: "off" }]);
	for (const model of ["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "claude-opus-5", "sol-6", "claude-sonnet-5"]) {
		for (const router of [{ models: { include: [model] } }, { models: { exclude: [model] } }, { models: { replace: [{ model }] } }, { compressor: { models: [{ model, effort: "high" }] } }]) {
			assert.match(resolveRated(router).errors.join("\n"), new RegExp(`unknown model ${JSON.stringify(model)}`));
		}
		assert.deepEqual(names(ratedPolicy({ models: { include: [], add: [{ ...legacyModel, model }] } })), [model]);
	}
	assert.match(resolveRated({ compressor: { models: [] } }).errors.join("\n"), /must not be empty/);
	const legacy = { trusted: true, projectConfig: { modelFailover: {}, episodeModel: "old", router: { models: [], showWarnings: true, allowUnmeasuredEffort: true } } };
	const warnings = resolveCategoryModelPolicy(legacy).warnings;
	assert.equal(warnings.length, 5);
	assert.deepEqual(warnings, [
		"Legacy key modelFailover is ignored. Use router.models or router.compressor.models. No automatic migration is performed.",
		"Legacy key episodeModel is ignored. Use router.models or router.compressor.models. No automatic migration is performed.",
		"Legacy key router.allowUnmeasuredEffort is ignored. No automatic migration is performed.",
		"Legacy key router.showWarnings is ignored. No automatic migration is performed.",
		"Legacy key router.models is ignored because its array form is not migrated. Use the router.models object grammar.",
	]);
});

test("category policy ignores untrusted configuration and freezes every published collection", () => {
	const inaccessible = new Proxy({}, { ownKeys: () => assert.fail("read untrusted configuration"), get: () => assert.fail("read untrusted configuration") });
	const result = resolveCategoryModelPolicy({ trusted: false, projectConfig: inaccessible });
	assert.deepEqual(result, resolveRated());
	const value = result.policy!;
	for (const object of [result, result.errors, result.warnings, value, value.minimumRatings, value.ordinary, value.definitions, value.compressor, value.compressor[0], value.ordinary[0], value.ordinary[0]?.ratings, value.ordinary[0]?.ratings[0], value.ordinary[0]?.providers, value.ordinary[0]?.cautions]) {
		assert.ok(object !== undefined && Object.isFrozen(object));
	}
});

test("project configuration selects the exact approved logical defaults", () => {
  const config = JSON.parse(readFileSync(join(process.cwd(), ".pi", "slate.json"), "utf8"));
  assert.deepEqual(config, {
    orchestratorModeDefault: true,
    workflow: { draftPRs: true, routingRecommendations: true },
    workerExtensions: ["pi-smart-fetch", "pi-web-search", "pi-mcp-adapter"],
    doctrineExtraPath: ".pi/issue-workflow.md",
    reviewPerspectivesPath: ".pi/review-perspectives/workflow-structure.md",
    workerPromptDocs: [".pi/worker-mcp-guidance.md"],
  });
  assert.equal(Object.hasOwn(config, "router"), false);
  const resolution = resolve(config);
  assert.deepEqual(resolution.policy?.ordinary.map(({ model }) => model), fullPool);
  assert.deepEqual(resolution.policy?.compressor, [{ model: "sol-6.2", effort: "low" }]);
});

test("project adapter configuration matches the approved settings", () => {
  const config = JSON.parse(readFileSync(join(process.cwd(), ".pi", "mcp-adapter.json"), "utf8"));
  assert.deepEqual(config, {
    settings: {
      allowInstall: false,
      hostConfigDiscovery: "off",
      deferWithMissingMetadata: true,
      directTools: false,
      namespaceProxyTools: false,
      semanticSearch: false,
    },
  });
});

test("configured project prompt documents exist and contain text", () => {
  const root = process.cwd();
  const config = JSON.parse(readFileSync(join(root, ".pi", "slate.json"), "utf8"));
  for (const path of [config.doctrineExtraPath, ...config.workerPromptDocs]) {
    assert.ok(readFileSync(join(root, path), "utf8").trim(), `${path} is blank`);
  }
});

test("every shipped model has the exact approved cautions", () => {
  const definitions = resolve({}).policy!.definitions;
  assert.deepEqual(Object.fromEntries(Object.entries(definitions).map(([model, definition]) => [model, definition.cautions])), {
    "luna-6": [
      "May treat supplied repair context as permission to implement despite explicit task limits. Restrict write access for record-only work and verify the changed files.",
      "Do not use Luna to handle complex texts.",
      "May shorten long file paths in tool calls. Assign one full path to a shell variable in every shell call, derive every other path from it, and forbid typing a path again. Require a read-back of edited lines.",
      "May report state outside the task scope incorrectly, and may alter or shorten command output in its final report. Verify such a claim, and take exact values from the raw output.",
      "May change or omit characters, words or identifiers when it stages supplied text. Its own comparison cannot detect this. Require a quoted heredoc or the file-writing tool. State that equality with the task text decides. Search the staged file for each identifier, the last words of each entry and any null byte. State no count you did not measure.",
      "In a check command, may redirect output to the record. Give each check as one exact command with a temporary target and the output that passes."
    ],
    "claude-sonnet-5.5": [
      "May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements."
    ],
    "sol-6.1": [
      "When blocked, may substitute unapproved resources or perform destructive cleanup. Require permission before either action. Do not run a dependency install that the project rules forbid. Ask first.",
      "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands.",
      "For cross-runtime process and networking fixes, verify exit, slot ownership and silent output on every supported runtime before closing the repair.",
      "When shortening text to fit a size budget, may drop or weaken duties. Require a duty-by-duty comparison of the text before and after the cut.",
      "As reviewer or fix gate, may judge runtime behavior from source reading alone. When a run is available, name it in the task and require a reproduced run for each blocker or major runtime claim.",
      "For verify-then-edit work, may edit first or accept a related passing check as proof. Require the measured evidence for each claim before the edit."
    ],
    "gemini-3.8-flash": [
      "Do not use as a reviewer. It relies too much on passing tests and exact-size assertions. Verify source citations and distinguish proposed behavior from existing behavior."
    ],
    "claude-opus-5.5": [
      "May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements."
    ],
    "gpt-6-astra": [],
    "fable-5-2": [],
    "sol-6.2": [
      "When blocked, may substitute unapproved resources or perform destructive cleanup. Require permission before either action. Do not run a dependency install that the project rules forbid. Ask first.",
      "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands.",
      "For cross-runtime process and networking fixes, verify exit, slot ownership and silent output on every supported runtime before closing the repair.",
      "When it shortens or rewords text, or repairs a test, may drop or weaken a duty, a condition or an existing assertion. Quote what must stay, and compare before and after the edit. Under a size limit, give the exact final sentences.",
      "As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.",
      "For verify-then-edit work, may edit first or accept a related passing check as proof. Require the measured evidence for each claim before the edit. For a fix, require the reproducing test to fail on the unfixed code. Forbid a pipe when exit status is proof.",
      "As fixer, may close the reported example and leave the class of cases open. Name the class, state one rule for it in the words of the approved requirement, and require a list of all sites before and after the edit.",
      "Obeys a stop condition or an order rule literally, and halts on a conflict inside the task text. State a stop condition only for a fact that the task depends on. Name the few cases that need a halt, accepted tool versions and expected non-pass verdicts. State no count you did not measure. In a record task, list every step and check, and forbid others.",
      "As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.",
      "On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task."
    ],
    "astra-6.2": [
      "As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.",
      "As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.",
      "On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task.",
      "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands."
    ],
    "astra-6.3": [
      "As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.",
      "May edit the reviewed checkout by mistake. Name the clone in every writing command, and require a final git status of that checkout.",
      "As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.",
      "On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task.",
      "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands."
    ],
    "opus-5-6": [
      "May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements."
    ],
    "sonnet-5-6": [
      "May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements."
    ],
    "gemini-4-neon": [],
    "gemini-helium": []
  });
});

test("the published Sol and Astra clone cautions match the routed text", () => {
  const document = readFileSync(join(process.cwd(), "docs", "model-routing.md"), "utf8");
  const caution = "As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.";
  const policy = resolve({}).policy!;
  assert.equal(policy.definitions["sol-6.2"]!.cautions[4], caution);
  assert.equal(policy.definitions["astra-6.2"]!.cautions[0], caution);
  assert.equal(policy.definitions["astra-6.3"]!.cautions[0], caution);
  const published = document.split("\n").filter((line) => /^(?:5|1)\. .*disposable Git clone/.test(line));
  assert.deepEqual(published, [`5. \`${caution}\``, `1. \`${caution}\``]);
});

test("documented add and replace JSON examples resolve through production policy", () => {
  const document = readFileSync(join(process.cwd(), "docs", "model-routing.md"), "utf8");
  const example = (label: "add" | "replace"): unknown => {
    const match = new RegExp("Complete `" + label + "` example:\\n\\n```json\\n([\\s\\S]*?)\\n```").exec(document);
    assert.ok(match?.[1], `missing ${label} JSON example`);
    return JSON.parse(match[1]);
  };

  const added = resolve(example("add"));
  assert.deepEqual(added.errors, []);
  assert.deepEqual(added.policy?.ordinary.map((row) => row.model), ["project-fast"]);
  assert.deepEqual({ ...added.policy?.definitions["project-fast"]?.providers }, {
    acme: "acme-fast-v2",
    "acme-backup": "acme/fast-v2",
  });

  const replaced = resolve(example("replace"));
  assert.deepEqual(replaced.errors, []);
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
  const expectedReplacement = {
    model: "sol-6.2",
    ratings: [{ effort: "max", capability: 56, costCents: 105 }],
    preferredProvider: "gateway",
    providers: { gateway: "openai/gpt-6.2-sol" },
    cautions: [],
  };
  assert.deepEqual(plain(replaced.policy?.definitions["sol-6.2"]), expectedReplacement);
  assert.deepEqual(plain(replaced.policy?.ordinary.find((row) => row.model === "sol-6.2")),
    expectedReplacement);
});

test("Opus 5.6 is a shipped name and cannot be added again", () => {
  assert.match(resolve({ router: { models: { add: [{ ...validCustom, model: "opus-5-6" }] } } }).errors.join("\n"), /cannot replace existing model "opus-5-6"\. Use replace/);
});

test("trusted membership applies include then add then exclusion while compressors stay independent", () => {
  const result = resolve({ router: { models: { include: ["sol-6.1"], add: [validCustom], exclude: ["sol-6.1"] }, compressor: { models: [{ model: "claude-sonnet-5.5", effort: "medium" }, { model: "custom-model", effort: "high" }] } } });
  assert.deepEqual(result.policy?.ordinary.map((row) => row.model), ["custom-model"]);
  assert.deepEqual(result.policy?.ordinary.map((row) => row.ratings), [[{effort: "high", capability: 43, costCents: 1128}]]);
  assert.deepEqual(result.policy?.compressor, [{ model: "claude-sonnet-5.5", effort: "medium" }, { model: "custom-model", effort: "high" }]);
});

test("include empty is distinct from omission and add still applies", () => {
  assert.deepEqual(resolve({ router: { models: { include: [] } } }).policy?.ordinary, []);
  assert.deepEqual(resolve({ router: { models: { include: [], add: [validCustom] } } }).policy?.ordinary.map((row) => row.model), ["custom-model"]);
  assert.equal(resolve().policy?.ordinary.length, 7);
});

test("replace retains the rating and replaces the provider map and cautions", () => {
  const result = resolve({ router: { models: { replace: [{ model: "sol-6.1", preferredProvider: "gateway", providers: { gateway: "openai/gpt-6.1-sol" }, guidelines: ["new guide"], cautions: [] }] } } });
  const row = result.policy?.definitions["sol-6.1"];
  assert.ok(row);
  assert.deepEqual(row.ratings, [{ effort: "high", capability: 40, costCents: 84 }]);
  assert.deepEqual({ ...row.providers }, { gateway: "openai/gpt-6.1-sol" });
  assert.deepEqual(row.cautions, []);
  assert.ok(result.warnings.includes('Ignored guidelines for "sol-6.1".'));
});

test("unrated replacement levels need both ratings", () => {
  assert.equal(resolve({ router: { models: { replace: [{ model: "sol-6.1", effort: "high" }] } } }).policy?.definitions["sol-6.1"]?.ratings[0]?.effort, "high");
  const bad = resolve({ router: { models: { replace: [{ model: "sol-6.1", effort: "max" }] } } });
  assert.equal(bad.policy, undefined);
  assert.deepEqual(bad.errors, ["router.models.replace[0].capabilityRating is required because sol-6.1 has no rating at effort max.", "router.models.replace[0].costRating is required because sol-6.1 has no rating at effort max."]);
  assert.equal(resolve({ router: { models: { replace: [{ model: "sol-6.1", effort: "max", capabilityRating: 59, costRating: 21 }] } } }).policy?.definitions["sol-6.1"]?.ratings[0]?.effort, "max");
});

test("one-defect definition fixtures independently block each validation rule", () => {
  const cases: [string, unknown, RegExp][] = [
    ["logical name", { ...validCustom, model: "bad/name" }, /model must be one provider-free logical name/],
    ["capability low", { ...validCustom, capabilityRating: 0 }, /capabilityRating must be an integer from 1 through 100/],
    ["capability fractional", { ...validCustom, capabilityRating: 50.5 }, /capabilityRating must be an integer from 1 through 100/],
    ["capability high", { ...validCustom, capabilityRating: 101 }, /capabilityRating must be an integer from 1 through 100/],
    ["cost low", { ...validCustom, costRating: 0 }, /costRating must be an integer from 1 through 100/],
    ["cost fractional", { ...validCustom, costRating: 50.5 }, /costRating must be an integer from 1 through 100/],
    ["cost high", { ...validCustom, costRating: 101 }, /costRating must be an integer from 1 through 100/],
    ["effort", { ...validCustom, effort: "med" }, /effort must be one of/],
    ["provider name", { ...validCustom, preferredProvider: "bad provider", providers: { custom: "vendor/model-v1" } }, /preferredProvider must be one exact provider name/],
    ["provider membership", { ...validCustom, preferredProvider: "missing" }, /preferredProvider must be present/],
    ["physical identifier", { ...validCustom, providers: { custom: "bad id" } }, /must be one exact Pi model identifier/],
    ["guidelines", { ...validCustom, guidelines: [""] }, /guidelines\[0\] must be a non-empty string/],
    ["cautions", { ...validCustom, cautions: "wrong" }, /cautions must be an array of strings/],
  ];
  for (const [label, candidate, expected] of cases) {
    const result = resolve({ router: { models: { add: [candidate] } } });
    assert.equal(result.policy, undefined, label);
    assert.match(result.errors.join("\n"), expected, label);
  }
});

test("unknown fields at every router level independently block", () => {
  const cases = [
    ["router models typo", { router: { modles: {} } }, "router has unknown field \"modles\"."],
    ["router compressor typo", { router: { compresor: {} } }, "router has unknown field \"compresor\"."],
    ["complete add", { router: { models: { add: [{ ...validCustom, unexpected: true }] } } }, "router.models.add[0] has unknown field \"unexpected\"."],
    ["partial replace", { router: { models: { replace: [{ model: "sol-6.1", unexpected: true }] } } }, "router.models.replace[0] has unknown field \"unexpected\"."],
    ["models section", { router: { models: { unexpected: true } } }, "router.models has unknown field \"unexpected\"."],
    ["compressor section", { router: { compressor: { unexpected: true } } }, 'router.compressor has unknown field "unexpected".'],
    ["compressor entry", { router: { compressor: { models: [{ model: "claude-sonnet-5.5", effort: "medium", unexpected: true }] } } }, "router.compressor.models[0] has unknown field \"unexpected\"."],
  ] as const;
  for (const [label, config, expected] of cases) {
    const result = resolve(config);
    assert.equal(result.policy, undefined, label);
    assert.deepEqual(result.errors, [expected], label);
  }
});

test("invalid provider maps and unreadable fields independently block", () => {
  const add = (providers: object) => ({ router: { models: { add: [{ ...validCustom, providers }] } } });
  const cases = [
    [add({ ...validCustom.providers, "bad provider": "some-model" }), ['router.models.add[0].providers has invalid provider "bad provider".']],
    [add({}), ["router.models.add[0].providers must permit at least one exact provider route.", "router.models.add[0].preferredProvider must be present in router.models.add[0].providers."]],
    [{ get router() { throw new Error("fixture read error"); } }, ["slate.router could not be read."]],
  ] as const;
  for (const [config, errors] of cases) {
    const result = resolve(config);
    assert.equal(result.policy, undefined);
    assert.deepEqual(result.errors, errors);
  }
});

test("one-defect membership and compressor fixtures independently block", () => {
  const cases: [string, unknown, RegExp][] = [
    ["unknown include", { router: { models: { include: ["absent"] } } }, /include references unknown model/],
    ["unknown exclude", { router: { models: { exclude: ["absent"] } } }, /exclude references unknown model/],
    ["duplicate include", { router: { models: { include: ["sol-6.1", "sol-6.1"] } } }, /contains duplicate model/],
    ["duplicate add", { router: { models: { add: [validCustom, validCustom] } } }, /contains duplicate model/],
    ["existing add", { router: { models: { add: [{ ...validCustom, model: "sol-6.1" }] } } }, /cannot replace existing model/],
    ["unknown replace", { router: { models: { replace: [{ model: "absent", guidelines: [] }] } } }, /replace targets unknown model/],
    ["ambiguous add replace", { router: { models: { add: [validCustom], replace: [{ model: "custom-model", guidelines: [] }] } } }, /both add and replace/],
    ["empty compressor", { router: { compressor: { models: [] } } }, /compressor.models must not be empty/],
    ["unknown compressor", { router: { compressor: { models: [{ model: "absent", effort: "medium" }] } } }, /references unknown model/],
  ];
  for (const [label, config, expected] of cases) {
    const result = resolve(config);
    assert.equal(result.policy, undefined, label);
    assert.match(result.errors.join("\n"), expected, label);
  }
});

test("withdrawn shipped references report exact errors while custom add stays available", () => {
  const retired = ["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "claude-opus-5", "sol-6", "claude-sonnet-5"];
  for (const model of retired) {
    const cases = [
      [resolve({ router: { models: { include: [model] } } }), [`router.models.include references unknown model "${model}".`]],
      [resolve({ router: { models: { replace: [{ model, guidelines: [] }] } } }), [`router.models.replace targets unknown model "${model}".`]],
      [resolve({ router: { models: { exclude: [model] } } }), [`router.models.exclude references unknown model "${model}".`]],
      [resolve({ router: { compressor: { models: [{ model, effort: "medium" }] } } }), [`router.compressor.models[0] references unknown model "${model}".`, "No usable compressor entry remains."]],
    ] as const;
    for (const [result, errors] of cases) {
      assert.equal(result.policy, undefined, model);
      assert.deepEqual(result.errors, errors, model);
    }
  }
  const custom = resolve({ router: { models: { include: [], add: [{ ...validCustom, model: retired[0] }] } } });
  assert.deepEqual(custom.errors, []);
  assert.deepEqual(custom.policy?.ordinary.map((row) => row.model), [retired[0]]);
});

test("null-prototype dictionaries survive every clone and index build", () => {
  const policy = resolve().policy!;
  for (const row of [...policy.ordinary, ...Object.values(policy.definitions)]) assert.equal(Object.getPrototypeOf(row.providers), null);
  assert.equal(Object.getPrototypeOf(policy.definitions), null);
  for (const key of ["toString", "constructor", "__proto__"]) {
    assert.equal(policy.definitions[key], undefined);
    assert.equal(policy.ordinary[0]?.providers[key], undefined);
  }
});

test("legacy keys warn visibly and current configuration wins without migration", () => {
  const result = resolve({ modelFailover: {}, episodeModel: "old", router: { allowUnmeasuredEffort: true, showWarnings: false, models: { include: ["sol-6.1"] } } });
  assert.deepEqual(result.policy?.ordinary.map((row) => row.model), ["sol-6.1"]);
  assert.deepEqual(result.warnings, [
    "Legacy key modelFailover is ignored. Use router.models or router.compressor.models. No automatic migration is performed.",
    "Legacy key episodeModel is ignored. Use router.models or router.compressor.models. No automatic migration is performed.",
    "Legacy key router.allowUnmeasuredEffort is ignored. No automatic migration is performed.",
    "Legacy key router.showWarnings is ignored. No automatic migration is performed.",
  ]);
  const array = resolve({ router: { models: ["openai/gpt-6.1-sol"] } });
  assert.ok(array.policy);
  assert.match(array.warnings.join("\n"), /array form is not migrated/);
});

test("the trust gate does not consume or report untrusted project values", () => {
  let reads = 0;
  const value = Object.defineProperty({}, "router", { enumerable: true, get() { reads++; throw new Error("must not read"); } });
  const result = resolve(value, false);
  assert.equal(reads, 0);
  assert.equal(result.policy?.ordinary.length, 7);
  assert.deepEqual([result.errors, result.warnings], [[], []]);
});

test("the shared syntax check detects every approved literal form and ignores ordinary prose", () => {
  const longGap = " ".repeat(2_001);
  const sources = [
    { path: "extension/fixtures/named.ts", source: 'import { value } from "../logical-model-categories.ts";' },
    { path: "extension/fixtures/commented.ts", source: 'import { value } from /* legal comment */ "../logical-model-resolver.ts";' },
    { path: "extension/fixtures/side-effect.ts", source: 'import /* legal comment */ "../logical-model-definitions.ts";' },
    { path: "extension/fixtures/type-only.ts", source: "import type { Value }\nfrom '../logical-model-categories.ts';" },
    { path: "extension/fixtures/export-named.ts", source: 'export { value } from /* legal comment */ "../logical-model-categories.js";' },
    { path: "extension/fixtures/export-star.ts", source: 'export * from "../logical-model-definitions";' },
    { path: "extension/fixtures/dynamic.ts", source: 'void import /* legal comment */ ("../logical-model-categories.ts");' },
    { path: "extension/fixtures/template.ts", source: "void import(`../logical-model-resolver.ts`);" },
    { path: "extension/fixtures/require.ts", source: 'require("../logical-model-categories.cjs");' },
    { path: "extension/fixtures/import-equals.ts", source: 'import Value = require("../logical-model-definitions.mts");' },
    { path: "extension/fixtures/long.ts", source: `import { value }${longGap}from "../logical-model-categories.ts";` },
    { path: "extension/fixtures/runtime.mjs", source: 'export { value } from "../logical-model-resolver.jsx";' },
    { path: "extension/fixtures/harmless.ts", source: 'const note = "migration from \\\"../logical-model-categories.ts\\\" is deferred";\n// import from "../logical-model-resolver.ts"' },
  ];
  const result = analyzeLogicalModelSources(sources, REPOSITORY_ROOT);
  const forbidden = result.issues.filter((issue) => issue.kind === "forbidden-reference");
  assert.equal(forbidden.length, 12);
  assert.deepEqual(new Set(forbidden.map((issue) => issue.target)), new Set([
    "extension/logical-model-definitions",
    "extension/logical-model-resolver",
    "extension/logical-model-categories",
  ]));
  assert.deepEqual(result.issues.filter((issue) => issue.path.endsWith("harmless.ts")), []);
  assert.deepEqual(result.issues.filter((issue) => issue.kind !== "forbidden-reference"), []);
});

test("the shared syntax check fails closed for parse errors and unreviewed computed references", () => {
  const result = analyzeLogicalModelSources([
    { path: "extension/fixtures/computed.ts", source: "void import(target);" },
    { path: "extension/fixtures/broken.ts", source: 'import { from "./broken.ts";' },
  ], REPOSITORY_ROOT);
  assert.deepEqual(result.issues.map((issue) => issue.kind).sort(), ["computed-reference", "parse-error"]);
  assert.equal(result.issues.find((issue) => issue.kind === "computed-reference")?.expression, "target");
  assert.match(result.issues.find((issue) => issue.kind === "parse-error")?.message ?? "", /expected|declaration/i);
});

test("only the reviewed writing-checker computed import is accepted once", () => {
  const once = analyzeLogicalModelSources([{ path: "extension/writing.ts", source: "void import(WRITING_CHECKER_URL);" }], REPOSITORY_ROOT);
  assert.deepEqual(once.reviewedNonLiteralSites, REVIEWED_NON_LITERAL_MODULE_SITES);
  assert.deepEqual(once.issues, []);
  const twice = analyzeLogicalModelSources([{ path: "extension/writing.ts", source: "void import(WRITING_CHECKER_URL); void import(WRITING_CHECKER_URL);" }], REPOSITORY_ROOT);
  assert.deepEqual(twice.reviewedNonLiteralSites, REVIEWED_NON_LITERAL_MODULE_SITES);
  assert.deepEqual(twice.issues.map((issue) => issue.kind), ["computed-reference"]);
});

test("dormant target matching follows pinned jiti path and decoration behavior", { timeout: 15_000 }, async (t) => {
  if (process.env.NODE_V8_COVERAGE) {
    // Jiti byte offsets do not match native TypeScript coverage.
    const namePattern = `^${t.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
    const child = spawnSync(process.execPath, ["--test", `--test-name-pattern=${namePattern}`, fileURLToPath(import.meta.url)], {
      cwd: process.cwd(), encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined },
    });
    assert.equal(child.error, undefined, String(child.error));
    assert.equal(child.status, 0, child.stdout + child.stderr);
    return;
  }
  const jitiUrl = pathToFileURL(join(REPOSITORY_ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "jiti", "lib", "jiti-static.mjs")).href;
  const { createJiti } = await import(jitiUrl) as { createJiti(id: string, options?: object): { import(id: string): Promise<Record<string, unknown>> } };
  const nestedImporter = join(REPOSITORY_ROOT, "extension", "fixtures", "probe.ts");
  const jiti = createJiti(nestedImporter, { interopDefault: true, moduleCache: false });
  const targets = ["logical-model-definitions", "logical-model-resolver", "logical-model-categories", "logical-model-recovery", "logical-model-adapters"];

  const check = async (specifier: string, expectedTarget: string | undefined, loads: boolean) => {
    if (loads) await jiti.import(specifier);
    else await assert.rejects(jiti.import(specifier), (error: unknown) => error instanceof Error, specifier);
    const result = analyzeLogicalModelSources([{ path: "extension/fixtures/probe.ts", source: `import ${JSON.stringify(specifier)};` }], REPOSITORY_ROOT);
    assert.deepEqual(result.issues.map((issue) => [issue.kind, issue.specifier, issue.target]), expectedTarget ? [["forbidden-reference", specifier, `extension/${expectedTarget}`]] : [], specifier);
  };

  for (const target of targets) {
    const absolute = join(REPOSITORY_ROOT, "extension", `${target}.ts`);
    await check(`../${target}.ts`, target, true);
    await check(absolute, target, true);
    await check(pathToFileURL(absolute).href, target, true);
  }

  const adapterPath = join(REPOSITORY_ROOT, "extension", "logical-model-adapters.ts");
  const adapterUrl = pathToFileURL(adapterPath).href;
  for (const specifier of [`../logical-model-adapters.ts?live`, `../logical-model-adapters.ts#live`, `${adapterPath}?live`, `${adapterPath}#live`, `${adapterUrl}?live`, `${adapterUrl}#live`, `${adapterUrl}%3Flive`, `${adapterUrl}%23live`]) {
    await check(specifier, "logical-model-adapters", true);
  }
  for (const specifier of [`../logical-model-adapters.ts%3Flive`, `${adapterPath}%3Flive`, `${adapterUrl}%253Flive`]) {
    await check(specifier, undefined, false);
  }

  const externalRoot = mkdtempSync(join(tmpdir(), "slate-logical-external-"));
  let passed = false;
  try {
    const external = join(externalRoot, "extension", "logical-model-adapters.ts");
    mkdirSync(join(externalRoot, "extension"), { recursive: true });
    writeFileSync(external, "export const marker = 77;\n");
    const externalSpecifier = `${pathToFileURL(external).href}?live`;
    const loaded = await jiti.import(externalSpecifier);
    assert.equal(loaded.marker, 77);
    await check(externalSpecifier, undefined, true);
    passed = true;
  } finally {
    if (passed) rmSync(externalRoot, { recursive: true, force: true });
    else process.stderr.write(`external same-tail fixture retained at ${externalRoot}\n`);
  }
});

test("recursive runtime-source scanning uses exact dormant paths and includes nested TypeScript and JavaScript", () => {
  const root = mkdtempSync(join(tmpdir(), "slate-logical-import-fixture-"));
  let passed = false;
  try {
    const extension = join(root, "extension");
    mkdirSync(join(extension, "nested"), { recursive: true });
    for (const file of ["logical-model-definitions.ts", "logical-model-resolver.ts", "logical-model-categories.ts", "logical-model-recovery.ts", "logical-model-adapters.ts"]) {
      writeFileSync(join(extension, file), "export {};\n");
    }
    writeFileSync(join(extension, "logical-model-categories.mjs"), 'import "./logical-model-resolver.ts";');
    writeFileSync(join(extension, "nested", "logical-model-categories.ts"), 'import "../logical-model-categories.ts";');
    writeFileSync(join(extension, "nested", "logical-model-resolver.mjs"), 'export { value } from "../logical-model-definitions.ts";');
    writeFileSync(join(extension, "nested", "runtime.mjs"), 'void import("../logical-model-resolver.js");');
    writeFileSync(join(extension, "clean.ts"), 'const note = "from \\\"./logical-model-categories.ts\\\"";');
    const result = scanLogicalModelImports(extension, []);
    assert.deepEqual(result.files, [
      "extension/clean.ts",
      "extension/logical-model-adapters.ts",
      "extension/logical-model-categories.mjs",
      "extension/logical-model-categories.ts",
      "extension/logical-model-definitions.ts",
      "extension/logical-model-recovery.ts",
      "extension/logical-model-resolver.ts",
      "extension/nested/logical-model-categories.ts",
      "extension/nested/logical-model-resolver.mjs",
      "extension/nested/runtime.mjs",
    ]);
    assert.deepEqual(result.issues.map((issue) => [issue.kind, issue.path]), [
      ["forbidden-reference", "extension/logical-model-categories.mjs"],
      ["forbidden-reference", "extension/nested/logical-model-categories.ts"],
      ["forbidden-reference", "extension/nested/logical-model-resolver.mjs"],
      ["forbidden-reference", "extension/nested/runtime.mjs"],
    ]);
    passed = true;
  } finally {
    if (passed) rmSync(root, { recursive: true, force: true });
    else process.stderr.write(`logical-model import fixture retained at ${root}\n`);
  }
});

test("the real resolver wrapper refuses a missing exact-pinned TypeScript compiler", { timeout: 15_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "slate-resolver-no-typescript-"));
  let passed = false;
  try {
    mkdirSync(join(root, "extension"), { recursive: true });
    writeFileSync(join(root, "extension", "worker-extensions.ts"), "export {};\n");
    writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: { typescript: "5.9.3" } }));
    const result = spawnSync("bash", [join(process.cwd(), "verification", "run-resolver-checks.sh"), "--repo", root, "--strict"], {
      encoding: "utf8",
      timeout: 10_000,
      killSignal: "SIGKILL",
      env: { ...process.env, TMPDIR: process.env.TMPDIR ?? tmpdir() },
    });
    assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /verification: refused to start — exact-pinned TypeScript compiler unavailable/);
    passed = true;
  } finally {
    if (passed) rmSync(root, { recursive: true, force: true });
    else process.stderr.write(`missing-TypeScript wrapper fixture retained at ${root}\n`);
  }
});

test("resolver exclusions are explicit and preserve the complete default roster", { timeout: 240_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "slate-resolver-options-"));
  const repo = process.cwd();
  const ids = ["doctrine-original-base", "doctrine-original-controls"];
  const wrapper = join(repo, "verification/run-resolver-checks.sh");
  const run = (script: string, args: string[] = [], strict = true, inputRepo = repo) => {
    const result = spawnSync("bash", [script, "--repo", inputRepo, ...(strict ? ["--strict"] : []), ...args], {
      encoding: "utf8", timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.error, undefined, output);
    assert.equal(result.signal, null, output);
    return { status: result.status, output };
  };
  try {
    const full = run(wrapper);
    assert.equal(full.status, 0, full.output);
    assert.match(full.output, /^== summary: 241 pass, 0 fail, 0 not run \(241 result lines = 240 expected checks \+ this roster audit\) ==$/m);
    assert.doesNotMatch(full.output, /EXCLUDED|NOTE --exclude|NOTE executed mutation counts/);
    assert.equal([...full.output.matchAll(/^CHECK +\S+ +PASS\b/gm)].length, 241);
    for (const id of ids) assert.match(full.output, new RegExp(`^CHECK +${id} +PASS\\b`, "m"));

    const args = ["--exclude", ids.join(",")];
    const bounded = run(wrapper, args);
    assert.equal(bounded.status, 0, bounded.output);
    assert.match(bounded.output, /^NOTE --exclude doctrine-original-base,doctrine-original-controls$/m);
    assert.deepEqual([...bounded.output.matchAll(/^CHECK +(\S+) +EXCLUDED\b/gm)].map((match) => match[1]), ids);
    assert.doesNotMatch(bounded.output, /^CHECK +doctrine-original-(?:base|controls) +(?:PASS|NOT RUN)\b/m);
    assert.match(bounded.output, /^== summary: 239 pass, 0 fail, 0 not run, 2 excluded \(241 result lines = 240 expected checks \+ this roster audit\) ==$/m);
    for (const value of ["unknown-check", "", `${ids[0]},unknown-check`, `${ids[0]},${ids[0]}`]) {
      const rejected = run(wrapper, ["--exclude", value]);
      assert.equal(rejected.status, 2, rejected.output);
      assert.doesNotMatch(rejected.output, /^CHECK /m);
    }
    for (const args of [["--exclude"], ["--exclude", ids[0]!, "--exclude", ids[1]!]]) {
      const rejected = run(wrapper, args);
      assert.equal(rejected.status, 2, rejected.output);
      assert.doesNotMatch(rejected.output, /^CHECK /m);
    }
    const direct = spawnSync(process.execPath, [join(repo, "verification/resolver-checks.mjs"), repo, "unused-jiti", root, "strict", "--exclude", "unknown-check"], {
      encoding: "utf8", timeout: 10_000,
    });
    assert.equal(direct.status, 2, direct.stdout + direct.stderr);
    assert.match(direct.stderr, /unknown exclusion id 'unknown-check'/);

    const selectedIds = ["contract-heading-regions", "contract-delivery-packages"];
    for (const selection of [selectedIds, [...selectedIds].reverse()]) {
      const selected = run(wrapper, ["--only", selection.join(",")], false);
      assert.equal(selected.status, 0, selected.output);
      assert.deepEqual([...selected.output.matchAll(/^CHECK +(\S+) /gm)].map((match) => match[1]), [...selectedIds, "roster"]);
      assert.doesNotMatch(selected.output, /^NOTE executed mutation counts:/m);
      assert.match(selected.output, /^== summary: 3 pass, 0 fail, 0 not run \(3 result lines = 2 selected checks \+ this roster audit\) ==$/m);
    }
    const historyId = "contract-review-history";
    const mixedIds = [historyId, ...selectedIds];
    for (const selection of [mixedIds, [...mixedIds].reverse()]) {
      const selected = run(wrapper, ["--only", selection.join(",")], false);
      assert.equal(selected.status, 0, selected.output);
      assert.deepEqual([...selected.output.matchAll(/^CHECK +(\S+) /gm)].map((match) => match[1]), [...mixedIds, "roster"]);
      assert.doesNotMatch(selected.output, /^NOTE executed mutation counts:/m);
      assert.match(selected.output, /^== summary: 4 pass, 0 fail, 0 not run \(4 result lines = 3 selected checks \+ this roster audit\) ==$/m);
    }
    for (const args of [
      ["--only"], ["--only", ""], ["--only", "unknown-check"], ["--only", "roster"],
      ["--only", `${selectedIds[0]},`], ["--only", `,${selectedIds[0]}`],
      ["--only", `${selectedIds[0]},${selectedIds[0]}`],
      ["--only", selectedIds[0]!, "--only", selectedIds[1]!],
      ["--only", selectedIds[0]!, "--exclude", ids[0]!],
      ["--exclude", ids[0]!, "--only", selectedIds[0]!],
    ]) {
      const rejected = run(wrapper, args);
      assert.equal(rejected.status, 2, rejected.output);
      assert.match(rejected.output, /verification: refused to start —/);
      assert.doesNotMatch(rejected.output, /^CHECK /m);
    }
    cpSync(join(repo, "verification"), join(root, "verification"), { recursive: true });
    symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "junction");
    mkdirSync(join(root, "docs"));
    mkdirSync(join(root, "extension"));
    cpSync(join(repo, "extension/worker-extensions.ts"), join(root, "extension/worker-extensions.ts"));
    cpSync(join(repo, "package.json"), join(root, "package.json"));
    const emptyHistory = run(join(root, "verification/run-resolver-checks.sh"), ["--only", historyId], false, root);
    assert.equal(emptyHistory.status, 1, emptyHistory.output);
    assert.deepEqual([...emptyHistory.output.matchAll(/^CHECK +(\S+) +(\S+) /gm)].map((match) => match.slice(1, 3)), [
      [historyId, "FAIL"], ["roster", "PASS"],
    ]);
    assert.match(emptyHistory.output, /current history rules and independent history examples agree → no Markdown sources under docs\//);
    assert.doesNotMatch(emptyHistory.output, /^NOTE executed mutation counts:/m);
    assert.match(emptyHistory.output, /^== summary: 1 pass, 1 fail, 0 not run \(2 result lines = 1 selected checks \+ this roster audit\) ==$/m);
    const driver = join(root, "verification/resolver-checks.mjs");
    const source = readFileSync(driver, "utf8");
    // Require the named failure in each copied resolver.
    for (const [name, before, after, failed, reason] of [
      ["surviving predicate", "=> rules.every(([, owner, rule]) => {", "=> true || rules.every(([, owner, rule]) => {", "contract-level-publishing", "fabricated safeguard rejection →"],
      ["policy-unit predicate", "return result.count === 1 && result.text === unit.expected;\n};\nconst survivingSafeguards", "return true || result.count === 1 && result.text === unit.expected;\n};\nconst survivingSafeguards", "contract-level-publishing", "fabricated policy unit rejection →"],
      ["mixed heading ownership", 'const expectedHeadingRegionIds = [\n\t\t\t\t"identifiers-ranges", "manual-records"', 'const expectedHeadingRegionIds = [\n\t\t\t\t"identifiers-ranges", "color"', "contract-heading-regions", "the exact region roster resolves once and matches independent expectations →"],
    ] as const) {
      assert.ok(source.includes(before), name);
      writeFileSync(driver, source.replace(before, after));
      const result = run(join(root, "verification/run-resolver-checks.sh"), args);
      assert.equal(result.status, 1, name + "\n" + result.output);
      assert.match(result.output, new RegExp(`^CHECK +${failed} +FAIL\\b`, "m"));
      assert.ok(result.output.includes(reason), result.output);
      assert.match(result.output, /^CHECK +roster +PASS\b/m);
    }
    const target = 'checkAll("contract-delivery-packages",';
    const controls: [string, string, string, string, string][] = [
      ["missing", target, "void (", selectedIds[1]!, "roster"],
      ["duplicate", target, 'check("contract-delivery-packages", true, "duplicate control"); ' + target, selectedIds[1]!, "roster"],
      ["unexpected", target, 'check("unexpected-control", true, "unexpected control"); ' + target, selectedIds[1]!, "roster"],
      ["NOT RUN", target, 'skip("contract-delivery-packages", "control"); void (', selectedIds[1]!, "roster"],
      ["crash", target, 'throw new Error("selected control crash"); ' + target, selectedIds.join(","), "roster"],
      ["driver crash", 'if (startupError) throw startupError;', 'throw new Error("driver control crash");', selectedIds[1]!, "roster"],
    ];
    for (const [name, before, after, selection, failedId] of controls) {
      assert.ok(source.includes(before), `${name}: control must change driver code`);
      writeFileSync(driver, source.replace(before, after));
      const result = run(join(root, "verification/run-resolver-checks.sh"), ["--only", selection], false);
      assert.equal(result.status, 1, `${name}\n${result.output}`);
      assert.match(result.output, new RegExp(`^CHECK +${failedId} +FAIL\\b`, "m"));
      if (name === "crash") {
        assert.match(result.output, /^CHECK +contract-heading-regions +PASS\b/m);
        assert.match(result.output, /^CHECK +doctrine-contracts-crash +FAIL\b/m);
      }
      if (name === "driver crash") assert.match(result.output, /^CHECK +driver +FAIL\b/m);
    }
    for (const [before, after, status] of [
      ['() => jiti.import(`${REPO}/extension/worker-extensions.ts`)', '() => { throw new Error("unneeded import control"); }', 0],
      ['const A = mkpkg', 'throw new Error("unneeded setup control"); const A = mkpkg', 0],
      ['() => jiti.import(`${REPO}/extension/paths.ts`)', '() => { throw new Error("required import control"); }', 1],
    ] as const) {
      assert.ok(source.includes(before));
      writeFileSync(driver, source.replace(before, after));
      const result = run(join(root, "verification/run-resolver-checks.sh"), ["--only", selectedIds[1]!]);
      assert.equal(result.status, status, result.output);
      assert.match(result.output, new RegExp(`^CHECK +roster +${status ? "FAIL" : "PASS"}\\b`, "m"));
    }
    const deleted = source.replace(/^\s*check\("off-inert",[^\n]+\n/m, "\n");
    assert.notEqual(deleted, source, "missing-check fixture must delete an actual check");
    writeFileSync(driver, deleted);
    const missing = run(join(root, "verification/run-resolver-checks.sh"), args);
    assert.equal(missing.status, 1, missing.output);
    assert.match(missing.output, /^CHECK +roster +FAIL\b/m);
    assert.match(missing.output, /none missing → \["off-inert"\]/);
    assert.deepEqual([...missing.output.matchAll(/^CHECK +(\S+) +EXCLUDED\b/gm)].map((match) => match[1]), ids);
    assert.match(missing.output, /^== summary: 237 pass, 1 fail, 0 not run, 2 excluded \(240 result lines = 240 expected checks \+ this roster audit, −1 unaccounted/m);
    const deletedExcluded = source.replace(/^\s*check\("doctrine-original-base",[^\n]+\n/m, "\n");
    assert.notEqual(deletedExcluded, source, "excluded-check fixture must delete an actual check");
    writeFileSync(driver, deletedExcluded);
    const missingExcluded = run(join(root, "verification/run-resolver-checks.sh"), args);
    assert.equal(missingExcluded.status, 1, missingExcluded.output);
    assert.match(missingExcluded.output, /^CHECK +roster +FAIL\b/m);
    assert.match(missingExcluded.output, /none missing → \["doctrine-original-base"\]/);
    assert.match(missingExcluded.output, /^== summary: 238 pass, 1 fail, 0 not run, 1 excluded \(240 result lines = 240 expected checks \+ this roster audit, −1 unaccounted/m);
    const earlyRoster = source.replace('check("off-inert",', 'check("roster", true, "early result"); check("off-inert",');
    assert.notEqual(earlyRoster, source, "early roster fixture must add a result");
    writeFileSync(driver, earlyRoster);
    const premature = run(join(root, "verification/run-resolver-checks.sh"), args);
    assert.equal(premature.status, 1, premature.output);
    assert.match(premature.output, /^CHECK +roster +FAIL\b/m);
    assert.match(premature.output, /none unexpected → \["roster"\]/);

    const presence = 'presenceAudit.record("harness-presence", presenceMutations';
    for (const [name, transform] of [
      ["omitted", ".slice(1)"],
      ["duplicate", ".concat(presenceMutations[0])"],
      ["extra", '.concat({ ...presenceMutations[0], id: "unexpected-launch-case" })'],
      ["ineffective", ".map((row, i) => i ? row : { ...row, original: row.source })"],
      ["accepted", ".map((row, i) => i ? row : { ...row, source: row.original, original: row.source })"],
    ] as const) {
      assert.ok(source.includes(presence), name);
      writeFileSync(driver, source.replace(presence, presence + transform));
      const broken = run(join(root, "verification/run-resolver-checks.sh"), args);
      assert.equal(broken.status, 1, broken.output);
      assert.match(broken.output, /^CHECK +worker-preamble +FAIL\b/m);
      assert.match(broken.output, /five independent removal and late-move mutations execute once and fail their launch rows →/);
      assert.match(broken.output, /^CHECK +roster +PASS\b/m);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a late resolver import fault fails the run without changing its result roster", { timeout: 240_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "slate-resolver-late-import-"));
  try {
    for (const path of [
      ".pi/issue-workflow.md", ".pi/review-perspectives/workflow-structure.md", ".pi/slate.json",
      "AGENTS.md", "README.md", "docs", "extension", "package.json", "test", "verification",
    ]) {
      cpSync(join(REPOSITORY_ROOT, path), join(root, path), { recursive: true });
    }
    symlinkSync(join(REPOSITORY_ROOT, "node_modules"), join(root, "node_modules"), "junction");
    const threads = join(root, "extension/threads.ts");
    const cause = "threads top-level sentinel";
    const source = readFileSync(threads, "utf8");
    writeFileSync(threads, `${source}\nthrow new Error("${cause}");\n`);
    const run = (args: string[]) => {
      const result = spawnSync("bash", [join(root, "verification/run-resolver-checks.sh"), "--repo", root, ...args], {
        encoding: "utf8", timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null, result.stderr);
      return result;
    };

    for (const options of [[], ["--strict"]]) {
      const result = run([...options, "--exclude", "doctrine-original-base,doctrine-original-controls"]);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /^resolver-checks\.mjs: could not load extension\/threads\.ts: Error: threads top-level sentinel$/m);
      assert.match(result.stdout, /^CHECK +worker-reminder-compression +NOT RUN\b/m);
      assert.match(result.stdout, /^CHECK +roster +PASS\b[^\n]*\n== summary: \d+ pass, 0 fail, 1 not run, 2 excluded\b/m);
    }

    writeFileSync(threads, `${source}\nthrow { stack: Symbol("threads stack sentinel") };\n`);
    const nonError = run(["--exclude", "doctrine-original-base,doctrine-original-controls"]);
    assert.equal(nonError.status, 1, nonError.stdout + nonError.stderr);
    assert.match(nonError.stderr, /^resolver-checks\.mjs: could not load extension\/threads\.ts: Symbol\(threads stack sentinel\)$/m);
    assert.match(nonError.stdout, /^CHECK +worker-reminder-compression +NOT RUN\b/m);
    assert.match(nonError.stdout, /^CHECK +roster +PASS\b[^\n]*\n== summary: \d+ pass, 0 fail, 1 not run, 2 excluded\b/m);

    writeFileSync(threads, `${source}\nthrow new Error("${cause}");\n`);
    const selected = run(["--only", "contract-delivery-packages,contract-heading-regions,contract-review-history"]);
    assert.equal(selected.status, 0, selected.stdout + selected.stderr);
    assert.doesNotMatch(selected.stderr, /threads top-level sentinel/);
    assert.deepEqual([...selected.stdout.matchAll(/^CHECK +(\S+) +PASS\b/gm)].map((match) => match[1]), [
      "contract-review-history", "contract-heading-regions", "contract-delivery-packages", "roster",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the active logical-model graph equals the exact reviewed edge roster", () => {
  const result = scanLogicalModelImports("extension");
  assert.ok(result.files.length > 20);
  assert.equal(result.files.some((path) => path.endsWith(".mjs")), true);
  assert.deepEqual(result.reviewedLiteralEdges, REVIEWED_LOGICAL_MODEL_EDGES);
  assert.deepEqual(result.reviewedNonLiteralSites, REVIEWED_NON_LITERAL_MODULE_SITES);
  assert.deepEqual(result.issues, []);

  const one = "extension/consumer.ts|import|extension/logical-model-runtime";
  const source = [{ path: "extension/consumer.ts", source: 'import "./logical-model-runtime.ts";' }];
  assert.deepEqual(analyzeLogicalModelSources(source, REPOSITORY_ROOT, [], [one]).issues, []);
  assert.deepEqual(analyzeLogicalModelSources([], REPOSITORY_ROOT, [], [one]).issues.map((issue) => issue.kind), ["missing-reviewed-edge"]);
  assert.deepEqual(analyzeLogicalModelSources([{ ...source[0]!, source: `${source[0]!.source}\n${source[0]!.source}` }], REPOSITORY_ROOT, [], [one]).issues.map((issue) => issue.kind), ["forbidden-reference"]);
  assert.deepEqual(analyzeLogicalModelSources(source, REPOSITORY_ROOT, [], []).issues.map((issue) => issue.kind), ["forbidden-reference"]);
  assert.deepEqual(analyzeLogicalModelSources([{ path: "extension/failover.ts", source: "const forged = value as OpenModel;" }], REPOSITORY_ROOT, [], []).issues.map((issue) => issue.kind), ["unsafe-brand-cast"]);
});

test("the brand guard rejects exactly the approved assertion shapes in its bounded consumer", () => {
  const approved = [
    "value as SessionBaseline",
    "value as OpenModel",
    "value as unknown as SessionBaseline",
    "value as unknown as OpenModel",
    "value as any as SessionBaseline",
    "value as any as OpenModel",
    "<SessionBaseline>value",
    "<OpenModel>value",
    "value as never",
  ];
  for (const expression of approved) {
    const result = analyzeLogicalModelSources([{ path: "extension/threads.ts", source: `const forged = ${expression};` }], REPOSITORY_ROOT, [], []);
    assert.deepEqual(result.issues.map((issue) => issue.kind), ["unsafe-brand-cast"], expression);
    assert.equal(result.issues[0]?.expression, expression);
  }
  const producer = analyzeLogicalModelSources(approved.map((expression, index) => ({
    path: "extension/logical-model-runtime.ts",
    source: `const forged${index} = ${expression};`,
  })), REPOSITORY_ROOT, [], []);
  assert.deepEqual(producer.issues, [], "the exact authorized producer stays exempt");
  const secondConsumer = analyzeLogicalModelSources([
    { path: "extension/failover.ts", source: "const forgedBaseline = value as SessionBaseline;" },
    { path: "extension/failover.ts", source: "const forgedModel = value as OpenModel;" },
  ], REPOSITORY_ROOT, [], []);
  assert.deepEqual(secondConsumer.issues.map((issue) => issue.kind), ["unsafe-brand-cast", "unsafe-brand-cast"], "direct named as-assertions stay forbidden throughout the nonproducer scan scope");
  const outsideBound = analyzeLogicalModelSources([
    { path: "extension/tools.ts", source: "const renderAdapter = value as never;" },
    { path: "extension/fixture/consumer.ts", source: "const alias = value as Alias;" },
    { path: "extension/failover.ts", source: "const angle = <OpenModel>value;" },
  ], REPOSITORY_ROOT, [], []);
  assert.deepEqual(outsideBound.issues, [], "as-never and angle assertions stay bounded, and alias resolution stays outside scope");
});

test("the disconnected policy contains no retired external score or ratio vocabulary", () => {
  const retired = new RegExp(["Artificial", "Analysis|artificialanalysis\\.ai|referenceCostUsd|capabilityScore|relativeCost|displayRelativeCost|capabilityBand"].join(" "));
  for (const path of ["extension/logical-model-definitions.ts", "extension/logical-model-resolver.ts", "extension/logical-model-categories.ts", "extension/logical-model-recovery.ts", "extension/logical-model-adapters.ts"]) {
    assert.doesNotMatch(readFileSync(path, "utf8"), retired, path);
  }
});
