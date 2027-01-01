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

const SONNET_OPUS_CAUTION = "May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements.";
const SOL_CAUTION = "When blocked, may substitute unapproved resources or perform destructive cleanup. Require permission before either action. Do not run a dependency install that the project rules forbid. Ask first.";
const SOL_REVIEW_CAUTION = "As reviewer or fix gate, may judge runtime behavior from source reading alone. When a run is available, name it in the task and require a reproduced run for each blocker or major runtime claim.";
const SOL_VERIFY_CAUTION = "For verify-then-edit work, may edit first or accept a related passing check as proof. Require the measured evidence for each claim before the edit.";
const LUNA_CAUTION = "May treat supplied repair context as permission to implement despite explicit task limits. Restrict write access for record-only work and verify the changed files.";
const FLASH_CAUTION = "Do not use as a reviewer. It relies too much on passing tests and exact-size assertions. Verify source citations and distinguish proposed behavior from existing behavior.";

function providers(provider: string, model: string): Record<string, string> {
	const result = Object.create(null) as Record<string, string>;
	result[provider] = model;
	return result;
}

export const DEFAULT_LOGICAL_MODEL_NAMES: readonly string[] = deepFreeze([
	"luna-6", "sol-6.2", "astra-6.3", "opus-5-6",
]);

export const SHIPPED_COMPRESSOR_MODELS: readonly LogicalCompressorEntry[] = deepFreeze([
	{ model: "sol-6.2", effort: "low" },
]);

export interface VariantRating {
	readonly effort: LogicalModelEffort;
	readonly capability: number;
	readonly costCents: number;
}

export interface RatedModel extends Readonly<ModelRoutes> {
	readonly ratings: readonly VariantRating[];
}

export const NEW_RATED_MODELS = deepFreeze([
	{ model: "sonnet-5-6", preferredProvider: "anthropic", providers: providers("anthropic", "claude-sonnet-5-6"), cautions: [SONNET_OPUS_CAUTION] },
	{ model: "gemini-4-neon", preferredProvider: "google", providers: providers("google", "gemini-4-neon"), cautions: [] },
	{ model: "gemini-helium", preferredProvider: "google", providers: providers("google", "gemini-helium"), cautions: [] },
]);

// These are Slate project estimates from January 2027 evidence.
// Slate combines Ramp SWE-Bench results into one family.
// Estimates with one benchmark family are also Slate calculations, not copies of a source table.
// Slate uses LiveBench scores (https://livebench.ai/) under the Creative Commons
// Attribution 4.0 license (https://creativecommons.org/licenses/by/4.0/).
// Slate normalizes the LiveBench scores and combines them with the other evidence.
// The estimates also use CursorBench, Terminal-Bench and effort comparisons
// that OpenAI and Anthropic published.
// Costs include the Google charge announced for January 12, 2027.
export const SHIPPED_VARIANT_RATINGS: Readonly<Record<string, readonly (readonly [LogicalModelEffort, number, number])[]>> = deepFreeze({
	"luna-6": [["off", 10, 10], ["low", 14, 2], ["medium", 24, 7], ["high", 28, 8], ["xhigh", 30, 11], ["max", 32, 22]],
	"sol-6.2": [["low", 40, 36], ["medium", 52, 76], ["high", 56, 105], ["xhigh", 56, 123], ["max", 58, 169]],
	"astra-6.3": [["low", 46, 90], ["medium", 58, 214], ["high", 64, 460], ["xhigh", 64, 627], ["max", 66, 989]],
	"opus-5-6": [["low", 60, 205], ["medium", 60, 226], ["high", 64, 293], ["xhigh", 64, 444], ["max", 68, 1696]],
	"sonnet-5-6": [["low", 50, 79], ["medium", 52, 100], ["high", 56, 168], ["xhigh", 58, 277], ["max", 62, 772]],
	"gemini-4-neon": [["low", 46, 139], ["medium", 60, 338], ["high", 64, 760], ["xhigh", 64, 1064]],
	"gemini-helium": [["minimal", 24, 18], ["low", 28, 23], ["medium", 46, 84], ["high", 56, 219], ["xhigh", 60, 293]],
	"sol-6.1": [["high", 40, 84]],
	"astra-6.2": [["high", 64, 434]],
	"claude-opus-5.5": [["high", 56, 302]],
	"claude-sonnet-5.5": [["high", 44, 95]],
	"fable-5-2": [["high", 58, 996]],
	// Slate estimates informed by DeepSWE v1.1 by DataCurve and other evidence.
	"gemini-3.8-flash": [["medium", 37, 262]],
	"gpt-6-astra": [["medium", 52, 1379]],
});

// Default level for a replacement that supplies a rating but no level.
export const DEFAULT_REPLACEMENT_EFFORT: Readonly<Partial<Record<string, LogicalModelEffort>>> = deepFreeze({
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
	"opus-5-6": "high"
});

export const SHIPPED_RATED_MODELS: readonly RatedModel[] = deepFreeze([
	{ model: "luna-6", preferredProvider: "openai", providers: providers("openai", "gpt-6-luna"),
		cautions: [LUNA_CAUTION, "Do not use Luna to handle complex texts.", "May shorten long file paths in tool calls. Assign one full path to a shell variable in every shell call, derive every other path from it, and forbid typing a path again. Require a read-back of edited lines.", "May report state outside the task scope incorrectly, and may alter or shorten command output in its final report. Verify such a claim, and take exact values from the raw output.", "May change or omit characters, words or identifiers when it stages supplied text. Its own comparison cannot detect this. Require a quoted heredoc or the file-writing tool. State that equality with the task text decides. Search the staged file for each identifier, the last words of each entry and any null byte. State no count you did not measure.", "In a check command, may redirect output to the record. Give each check as one exact command with a temporary target and the output that passes."] },
	{ model: "claude-sonnet-5.5", preferredProvider: "anthropic", providers: providers("anthropic", "claude-sonnet-5-5"),
		cautions: [SONNET_OPUS_CAUTION] },
	{ model: "sol-6.1", preferredProvider: "openai", providers: providers("openai", "gpt-6.1-sol"),
		cautions: [SOL_CAUTION, "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands.", "For cross-runtime process and networking fixes, verify exit, slot ownership and silent output on every supported runtime before closing the repair.", "When shortening text to fit a size budget, may drop or weaken duties. Require a duty-by-duty comparison of the text before and after the cut.", SOL_REVIEW_CAUTION, SOL_VERIFY_CAUTION] },
	{ model: "gemini-3.8-flash", preferredProvider: "google-vertex", providers: providers("google-vertex", "gemini-3.8-flash"),
		cautions: [FLASH_CAUTION] },
	{ model: "claude-opus-5.5", preferredProvider: "anthropic", providers: providers("anthropic", "claude-opus-5-5"),
		cautions: [SONNET_OPUS_CAUTION] },
	{ model: "gpt-6-astra", preferredProvider: "openai", providers: providers("openai", "gpt-6-astra"),
		cautions: [] },
	{ model: "fable-5-2", preferredProvider: "anthropic", providers: providers("anthropic", "claude-fable-5-2"),
		cautions: [] },
	{ model: "sol-6.2", preferredProvider: "openai", providers: providers("openai", "gpt-6.2-sol"),
		cautions: [SOL_CAUTION, "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands.", "For cross-runtime process and networking fixes, verify exit, slot ownership and silent output on every supported runtime before closing the repair.", "When it shortens or rewords text, or repairs a test, may drop or weaken a duty, a condition or an existing assertion. Quote what must stay, and compare before and after the edit. Under a size limit, give the exact final sentences.", "As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.", "For verify-then-edit work, may edit first or accept a related passing check as proof. Require the measured evidence for each claim before the edit. For a fix, require the reproducing test to fail on the unfixed code. Forbid a pipe when exit status is proof.", "As fixer, may close the reported example and leave the class of cases open. Name the class, state one rule for it in the words of the approved requirement, and require a list of all sites before and after the edit.", "Obeys a stop condition or an order rule literally, and halts on a conflict inside the task text. State a stop condition only for a fact that the task depends on. Name the few cases that need a halt, accepted tool versions and expected non-pass verdicts. State no count you did not measure. In a record task, list every step and check, and forbid others.", "As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.", "On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task."] },
	{ model: "astra-6.2", preferredProvider: "openai", providers: providers("openai", "gpt-6.2-astra"),
		cautions: ["As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.", "As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.", "On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task.", "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands."] },
	{ model: "astra-6.3", preferredProvider: "openai", providers: providers("openai", "gpt-6.3-astra"),
		cautions: ["As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.", "May edit the reviewed checkout by mistake. Name the clone in every writing command, and require a final git status of that checkout.", "As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.", "On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task.", "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands."] },
	{ model: "opus-5-6", preferredProvider: "anthropic", providers: providers("anthropic", "claude-opus-5-6"),
		cautions: [SONNET_OPUS_CAUTION] },
	...NEW_RATED_MODELS,
].map((definition) => ({
	...definition,
	ratings: SHIPPED_VARIANT_RATINGS[definition.model]!.map(([effort, capability, costCents]) => ({ effort, capability, costCents })),
})));
