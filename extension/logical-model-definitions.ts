export const LOGICAL_MODEL_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type LogicalModelEffort = (typeof LOGICAL_MODEL_EFFORTS)[number];

export type LogicalFieldSource = {
	publisher: "DeepSWE/DataCurve";
	retrieved: "2026-09-11";
	sourceUrl: "https://deepswe.datacurve.ai/artifacts/v1.1/leaderboard-live.json";
	basis: "Project judgment informed by DeepSWE v1.1 and reviewed supporting evidence";
} | {
	publisher: "Slate project";
	decided: "2026-11-12";
	basis: "Project judgment proportionally scaled on 2026-11-12 without a benchmark source for this rating"
		| "Project judgment proportionally scaled on 2026-11-12 from earlier judgments informed by DeepSWE v1.1 and reviewed supporting evidence";
} | {
	publisher: "Slate project";
	decided: "2026-11-18";
	basis: "Project judgment scaled from Sol 6.1 without a benchmark source"
		| "Project judgment copied from Sol 6.1 without a benchmark source"
		| "Project judgment scaled from gpt-6-astra without a benchmark source"
		| "Direct project decision without a benchmark source";
} | {
	publisher: "Slate project";
	decided: "2026-12-18";
	basis: "Project judgment copied from Fable 5.2 without a benchmark source"
		| "Project judgment scaled from Fable 5.2 without a benchmark source"
		| "Project judgment copied from Astra 6.2 without a benchmark source";
} | {
	publisher: "Slate project";
	decided: "2026-12-22";
	basis: "Project judgment copied from Fable 5.2 without a benchmark source"
		| "Project judgment scaled from Fable 5.2 without a benchmark source"
		| "Direct project decision without a benchmark source";
};

export interface LogicalModelSource {
	capabilityRating?: Readonly<LogicalFieldSource>;
	costRating?: Readonly<LogicalFieldSource>;
	guidelines?: Readonly<LogicalFieldSource>;
}

export interface LogicalModelDefinition {
	model: string;
	capabilityRating: number;
	effort: LogicalModelEffort;
	costRating: number;
	preferredProvider: string;
	providers: Readonly<Record<string, string>>;
	guidelines: readonly string[];
	cautions: readonly string[];
	source?: Readonly<LogicalModelSource>;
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

function fieldSource(): LogicalFieldSource {
	return {
		publisher: "DeepSWE/DataCurve",
		retrieved: "2026-09-11",
		sourceUrl: "https://deepswe.datacurve.ai/artifacts/v1.1/leaderboard-live.json",
		basis: "Project judgment informed by DeepSWE v1.1 and reviewed supporting evidence",
	};
}

function source(projectRatings = false): LogicalModelSource {
	const ratingSource: LogicalFieldSource = {
		publisher: "Slate project", decided: "2026-11-12",
		basis: projectRatings
			? "Project judgment proportionally scaled on 2026-11-12 without a benchmark source for this rating"
			: "Project judgment proportionally scaled on 2026-11-12 from earlier judgments informed by DeepSWE v1.1 and reviewed supporting evidence",
	};
	return { capabilityRating: ratingSource, costRating: ratingSource, guidelines: fieldSource() };
}

const SHIPPED_DEFINITIONS: LogicalModelDefinition[] = [
	{
		model: "luna-6", capabilityRating: 35, effort: "max", costRating: 2,
		preferredProvider: "openai", providers: providers("openai", "gpt-6-luna"),
		guidelines: ["auxiliary tasks only, such as file location, check-result collection, routine text management, or fixed-command Git and issue actions from supplied text", "never primary research, implementation, design, or review", "consumer-contract work only when auxiliary"],
		cautions: [LUNA_CAUTION, "Do not use Luna to handle complex texts.", "May shorten long file paths in tool calls. Give the full path and require a read-back of the edited lines. Require one shell variable for each long path, and forbid typing the path again. Assign the variables in every shell call.", "May undo its own checked writes before it ends, or append nothing. Check the final file state after every record task.", "For a permitted append other than an implementer report append, anchor one single-block edit on the exact current last line, then read back the tail.", "May report state outside the task scope incorrectly, and may alter or shorten command output in its final report. Verify such a claim, and take exact values from the raw output.", "May change characters, words or identifiers, or omit text, when it stages supplied text. Its own comparison with the staged file cannot detect this. Require a quoted heredoc or the file-writing tool. State that equality with the task text decides. Check each identifier and the last words of each entry by a search in the staged file. State no total line count.", "For an append with cat, name exactly one source file in the command.", "In a check command, may redirect output to the record itself. Give each check as one exact command with a temporary target and the output that passes, and state that only the append may write to the record."], source: source(),
	},
	{
		model: "claude-sonnet-5.5", capabilityRating: 35, effort: "high", costRating: 25,
		preferredProvider: "anthropic", providers: providers("anthropic", "claude-sonnet-5-5"),
		guidelines: [], cautions: [SONNET_OPUS_CAUTION], source: source(true),
	},
	{
		model: "sol-6.1", capabilityRating: 66, effort: "high", costRating: 9,
		preferredProvider: "openai", providers: providers("openai", "gpt-6.1-sol"),
		guidelines: ["default thread choice"], cautions: [SOL_CAUTION, "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands.", "For cross-runtime process and networking fixes, verify exit, slot ownership and silent output on every supported runtime before closing the repair.", "When shortening text to fit a size budget, may drop or weaken duties. Require a duty-by-duty comparison of the text before and after the cut.", SOL_REVIEW_CAUTION, SOL_VERIFY_CAUTION], source: source(true),
	},
	{
		model: "gemini-3.8-flash", capabilityRating: 43, effort: "medium", costRating: 14,
		preferredProvider: "google-vertex", providers: providers("google-vertex", "gemini-3.8-flash"),
		guidelines: ["default thread choice", "generally prefer over Luna when available", "a more specific active guideline overrides this general Flash preference"],
		cautions: [FLASH_CAUTION], source: source(),
	},
	{
		model: "claude-opus-5.5", capabilityRating: 70, effort: "high", costRating: 30,
		preferredProvider: "anthropic", providers: providers("anthropic", "claude-opus-5-5"),
		guidelines: ["Reviewer for each proved DESIGN-TRIGGERING focus area, in adversarial design review and in implementation area review.", "Do not select Opus 5.5 as the default implementer."], cautions: [SONNET_OPUS_CAUTION], source: source(),
	},
	{
		model: "gpt-6-astra", capabilityRating: 67, effort: "medium", costRating: 28,
		preferredProvider: "openai", providers: providers("openai", "gpt-6-astra"),
		guidelines: ["Do not select Astra as the default implementer.", "Prefer Sol 6.1 over Astra."],
		cautions: [], source: source(),
	},
	{
		model: "fable-5-2", capabilityRating: 84, effort: "high", costRating: 75,
		preferredProvider: "anthropic", providers: providers("anthropic", "claude-fable-5-2"),
		guidelines: ["Do not select Fable 5.2 for routine work."], cautions: [], source: source(true),
	},
	{
		model: "sol-6.2", capabilityRating: 73, effort: "high", costRating: 9,
		preferredProvider: "openai", providers: providers("openai", "gpt-6.2-sol"),
		guidelines: ["default thread choice"], cautions: [SOL_CAUTION, "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands.", "For cross-runtime process and networking fixes, verify exit, slot ownership and silent output on every supported runtime before closing the repair.", "When it shortens or rewords text, or repairs a test, may drop or weaken a duty, a condition or an existing assertion. Quote what must stay, and require a comparison before and after the edit.", "As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.", "For verify-then-edit work, may edit first or accept a related passing check as proof. Require the measured evidence for each claim before the edit. For a fix, require the reproducing test to fail on the unfixed code.", "As fixer, may close the reported example and leave the class of cases open. Name the class and one rule for the whole class in the fix task.", "Obeys a stop condition or an order rule literally, and halts on a conflict inside the task text. State a stop condition only for a fact that the task depends on. Name the few cases that need a halt.", "As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.", "On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task."], source: { capabilityRating: { publisher: "Slate project", decided: "2026-11-18", basis: "Project judgment scaled from Sol 6.1 without a benchmark source" }, costRating: { publisher: "Slate project", decided: "2026-11-18", basis: "Project judgment copied from Sol 6.1 without a benchmark source" }, guidelines: fieldSource() },
	},
	{
		model: "astra-6.2", capabilityRating: 80, effort: "high", costRating: 19,
		preferredProvider: "openai", providers: providers("openai", "gpt-6.2-astra"),
		guidelines: ["Reviewer for each proved DESIGN-TRIGGERING focus area, in adversarial design review and in implementation area review.", "Do not select Astra 6.2 as the default implementer.", "First choice for a bounded read-only investigation with repair instructions after two failed fix rounds."], cautions: ["As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.", "As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.", "On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task.", "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands."],
		source: { capabilityRating: { publisher: "Slate project", decided: "2026-11-18", basis: "Direct project decision without a benchmark source" }, costRating: { publisher: "Slate project", decided: "2026-11-18", basis: "Project judgment scaled from gpt-6-astra without a benchmark source" }, guidelines: { publisher: "Slate project", decided: "2026-11-18", basis: "Direct project decision without a benchmark source" } },
	},
	{
		model: "astra-6.3", capabilityRating: 84, effort: "high", costRating: 17,
		preferredProvider: "openai", providers: providers("openai", "gpt-6.3-astra"),
		guidelines: ["Do not select Astra 6.3 as the default implementer."], cautions: ["As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.", "As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.", "On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task.", "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands."],
		source: { capabilityRating: { publisher: "Slate project", decided: "2026-12-18", basis: "Project judgment copied from Fable 5.2 without a benchmark source" }, costRating: { publisher: "Slate project", decided: "2026-12-18", basis: "Project judgment scaled from Fable 5.2 without a benchmark source" }, guidelines: { publisher: "Slate project", decided: "2026-12-18", basis: "Project judgment copied from Astra 6.2 without a benchmark source" } },
	},
	{
		model: "opus-5-6", capabilityRating: 84, effort: "high", costRating: 15,
		preferredProvider: "anthropic", providers: providers("anthropic", "claude-opus-5-6"),
		guidelines: ["Reviewer for each proved DESIGN-TRIGGERING focus area, in adversarial design review and in implementation area review.", "Do not select Opus 5.6 as the default implementer.", "If a lower-capability model repeatedly fails at implementation, such as after two failed fix rounds, first obtain a bounded read-only investigation with detailed repair instructions from Opus 5.6. Let the implementer try those instructions. Use Opus 5.6 as the implementer only if that guided attempt also fails. Treat that use as an exception. A provider content flag is not an implementation failure. Select another suitable model for later implementation work. Existing approval requirements and repair limits still apply."],
		cautions: [SONNET_OPUS_CAUTION],
		source: { capabilityRating: { publisher: "Slate project", decided: "2026-12-22", basis: "Project judgment copied from Fable 5.2 without a benchmark source" }, costRating: { publisher: "Slate project", decided: "2026-12-22", basis: "Project judgment scaled from Fable 5.2 without a benchmark source" }, guidelines: { publisher: "Slate project", decided: "2026-12-22", basis: "Direct project decision without a benchmark source" } },
	},
];

export const DEFAULT_LOGICAL_MODEL_NAMES: readonly string[] = deepFreeze([
	"luna-6", "sol-6.2", "astra-6.3", "opus-5-6",
]);

export const SHIPPED_LOGICAL_MODELS: readonly LogicalModelDefinition[] = deepFreeze(SHIPPED_DEFINITIONS);

export const SHIPPED_COMPRESSOR_MODELS: readonly LogicalCompressorEntry[] = deepFreeze([
	{ model: "sol-6.2", effort: "low" },
]);

export const LOGICAL_MODEL_SOURCE_NOTES = deepFreeze({
	ratings: "The project set ratings for Sol 6.2 and Astra 6.2 on 2026-11-18 without benchmark sources. Sol 6.2 capability is scaled from Sol 6.1 and its cost is copied from Sol 6.1. Astra 6.2 capability is a direct project decision and its cost is scaled from gpt-6-astra. The project set Astra 6.3 ratings on 2026-12-18 without benchmark sources. Astra 6.3 capability is copied from Fable 5.2 and its cost is scaled from Fable 5.2. The project set Opus 5.6 ratings on 2026-12-22 without benchmark sources. Opus 5.6 capability is copied from Fable 5.2 and its cost is scaled from Fable 5.2. The other shipped ratings use project judgments proportionally scaled on 2026-11-12. Fable 5.2 ratings are project judgments with no benchmark source. Earlier Sol 6.1 and Sonnet 5.5 judgments had no new benchmark evidence. DeepSWE v1.1 by DataCurve and reviewed supporting evidence informed the other earlier judgments",
	guidance: "Project-authored advisory guidance informed by DeepSWE v1.1 focus analysis and approved project inference",
	source: "https://deepswe.datacurve.ai/artifacts/v1.1/leaderboard-live.json",
	retrieved: "2026-09-11",
	limits: "Ratings are not percentages, measurements, price ratios, quality guarantees, realized costs, or billing forecasts",
});
