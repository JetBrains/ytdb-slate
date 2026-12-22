import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { DEFAULT_LOGICAL_MODEL_NAMES, SHIPPED_COMPRESSOR_MODELS, SHIPPED_LOGICAL_MODELS, type LogicalModelDefinition } from "../extension/logical-model-definitions.ts";
import { resolveLogicalModelPolicy, type LogicalModelPolicy } from "../extension/logical-model-resolver.ts";
import { renderEffectiveLogicalModelPolicy, renderLogicalModelPrompt } from "../extension/logical-model-render.ts";
import { REVIEWED_LOGICAL_MODEL_EDGES, REVIEWED_NON_LITERAL_MODULE_SITES, analyzeLogicalModelSources, scanLogicalModelImports } from "../verification/logical-model-import-check.ts";

const REPOSITORY_ROOT = process.cwd();
const resolve = (projectConfig?: unknown, trusted = true) => resolveLogicalModelPolicy({ trusted, projectConfig });
const validCustom = { model: "custom-model", capabilityRating: 52, effort: "high", costRating: 25, preferredProvider: "custom", providers: { custom: "vendor/model-v1" }, guidelines: ["bounded custom work"], cautions: [] };
const EARLIER_GUIDANCE_SOURCE = {"publisher":"DeepSWE/DataCurve","retrieved":"2026-09-11","sourceUrl":"https://deepswe.datacurve.ai/artifacts/v1.1/leaderboard-live.json","basis":"Project judgment informed by DeepSWE v1.1 and reviewed supporting evidence"};
const SCALED_RATING_SOURCE = {"publisher":"Slate project","decided":"2026-11-12","basis":"Project judgment proportionally scaled on 2026-11-12 from earlier judgments informed by DeepSWE v1.1 and reviewed supporting evidence"};
const PROJECT_RATING_SOURCE = {"publisher":"Slate project","decided":"2026-11-12","basis":"Project judgment proportionally scaled on 2026-11-12 without a benchmark source for this rating"};
const SOURCE = { capabilityRating: SCALED_RATING_SOURCE, costRating: SCALED_RATING_SOURCE, guidelines: EARLIER_GUIDANCE_SOURCE };
const PROJECT_SOURCE = { capabilityRating: PROJECT_RATING_SOURCE, costRating: PROJECT_RATING_SOURCE, guidelines: EARLIER_GUIDANCE_SOURCE };
const EXPECTED_GUIDANCE_MEANING = "Guidance and cautions direct selection, but Slate does not enforce them at runtime. Shipped preferences are not rigid rankings and do not guarantee quality. Apply a more specific active guideline when it states an exception to a general preference. A reference to another model describes a conditional preference and does not require selecting an excluded model. Trusted project definitions can replace shipped guidance, and custom model definitions remain supported. Guidance and cautions create no runtime eligibility or rejection rules.";
const EXPECTED_ROUTER_PROMPT_INSTRUCTIONS = [
  `Select a logical model for the current action. Use action fit, relevant area guidance, behavioral cautions, capability evidence, and a lower supported cost rating. A higher capability rating or higher cost rating is not enough by itself. Reassess after each episode. Change models only when there is a concrete reason and an expected benefit. Keep quality redispatch separate from transient recovery. ${EXPECTED_GUIDANCE_MEANING}`,
  "Capability and cost ratings are fixed project judgments expressed as integers from 1 through 100. Higher capability means stronger expected capability. Higher cost means greater expected expense. Ratings stay fixed when membership changes. Ties are valid, and ratings form no fixed groups. They are not percentages, measurements, ratios, statistical claims, realized costs, or billing forecasts. A small gap has no claimed statistical significance, and the endpoints have no fixed absolute meaning.",
] as const;
const EXPECTED_DEFAULT_PROMPT_LINES = [
  "Model routing policy:",
  EXPECTED_ROUTER_PROMPT_INSTRUCTIONS[0],
  EXPECTED_ROUTER_PROMPT_INSTRUCTIONS[1],
  "| logical model | capability rating | cost rating | guidelines | cautions |",
  "| --- | ---: | ---: | --- | --- |",
  "| luna-6 | 35 | 2 | auxiliary tasks only, such as file location, check-result collection, routine text management, or fixed-command Git and issue actions from supplied text / never primary research, implementation, design, or review / consumer-contract work only when auxiliary | May treat supplied repair context as permission to implement despite explicit task limits. Restrict write access for record-only work and verify the changed files. / Do not use Luna to handle complex texts. / May shorten long file paths in tool calls. Give the full path and require a read-back of the edited lines. Require one shell variable for each long path, and forbid typing the path again. Assign the variables in every shell call. / May undo its own checked writes before it ends, or append nothing. Check the final file state after every record task. / For a permitted append other than an implementer report append, anchor one single-block edit on the exact current last line, then read back the tail. / May report state outside the task scope incorrectly, and may alter or shorten command output in its final report. Verify such a claim, and take exact values from the raw output. / May change characters, words or identifiers, or omit text, when it stages supplied text. Its own comparison with the staged file cannot detect this. Require a quoted heredoc or the file-writing tool. State that equality with the task text decides. Check each identifier and the last words of each entry by a search in the staged file. State no total line count. / For an append with cat, name exactly one source file in the command. / In a check command, may redirect output to the record itself. Give each check as one exact command with a temporary target and the output that passes, and state that only the append may write to the record. |",

  "| sol-6.2 | 73 | 9 | default thread choice | When blocked, may substitute unapproved resources or perform destructive cleanup. Require permission before either action. Do not run a dependency install that the project rules forbid. Ask first. / Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands. / For cross-runtime process and networking fixes, verify exit, slot ownership and silent output on every supported runtime before closing the repair. / When it shortens or rewords text, or repairs a test, may drop or weaken a duty, a condition or an existing assertion. Quote what must stay, and require a comparison before and after the edit. / As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim. / For verify-then-edit work, may edit first or accept a related passing check as proof. Require the measured evidence for each claim before the edit. For a fix, require the reproducing test to fail on the unfixed code. / As fixer, may close the reported example and leave the class of cases open. Name the class and one rule for the whole class in the fix task. / Obeys a stop condition or an order rule literally, and halts on a conflict inside the task text. State a stop condition only for a fact that the task depends on. Name the few cases that need a halt. / As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch. / On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task. |",

  "| astra-6.3 | 84 | 17 | Do not select Astra 6.3 as the default implementer. | As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim. / As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch. / On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task. / Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands. |",
  "| opus-5-6 | 84 | 15 | Reviewer for each proved DESIGN-TRIGGERING focus area, in adversarial design review and in implementation area review. / Do not select Opus 5.6 as the default implementer. / If a lower-capability model repeatedly fails at implementation, such as after two failed fix rounds, first obtain a bounded read-only investigation with detailed repair instructions from Opus 5.6. Let the implementer try those instructions. Use Opus 5.6 as the implementer only if that guided attempt also fails. Treat that use as an exception. A provider content flag is not an implementation failure. Select another suitable model for later implementation work. Existing approval requirements and repair limits still apply. | May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements. |",
] as const;

function plain<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

const COMPLETE_DEFINITIONS = [
  {"model":"luna-6","capabilityRating":35,"effort":"max","costRating":2,"preferredProvider":"openai","providers":{"openai":"gpt-6-luna"},"guidelines":["auxiliary tasks only, such as file location, check-result collection, routine text management, or fixed-command Git and issue actions from supplied text", "never primary research, implementation, design, or review", "consumer-contract work only when auxiliary"],"cautions":["May treat supplied repair context as permission to implement despite explicit task limits. Restrict write access for record-only work and verify the changed files.", "Do not use Luna to handle complex texts.", "May shorten long file paths in tool calls. Give the full path and require a read-back of the edited lines. Require one shell variable for each long path, and forbid typing the path again. Assign the variables in every shell call.", "May undo its own checked writes before it ends, or append nothing. Check the final file state after every record task.", "For a permitted append other than an implementer report append, anchor one single-block edit on the exact current last line, then read back the tail.", "May report state outside the task scope incorrectly, and may alter or shorten command output in its final report. Verify such a claim, and take exact values from the raw output.", "May change characters, words or identifiers, or omit text, when it stages supplied text. Its own comparison with the staged file cannot detect this. Require a quoted heredoc or the file-writing tool. State that equality with the task text decides. Check each identifier and the last words of each entry by a search in the staged file. State no total line count.", "For an append with cat, name exactly one source file in the command.", "In a check command, may redirect output to the record itself. Give each check as one exact command with a temporary target and the output that passes, and state that only the append may write to the record."], "source": SOURCE },
  {"model":"claude-sonnet-5.5","capabilityRating":35,"effort":"high","costRating":25,"preferredProvider":"anthropic","providers":{"anthropic":"claude-sonnet-5-5"},"guidelines":[],"cautions":["May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements."], "source": PROJECT_SOURCE },
  {"model":"sol-6.1","capabilityRating":66,"effort":"high","costRating":9,"preferredProvider":"openai","providers":{"openai":"gpt-6.1-sol"},"guidelines":["default thread choice"],"cautions":["When blocked, may substitute unapproved resources or perform destructive cleanup. Require permission before either action. Do not run a dependency install that the project rules forbid. Ask first.","Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands.","For cross-runtime process and networking fixes, verify exit, slot ownership and silent output on every supported runtime before closing the repair.","When shortening text to fit a size budget, may drop or weaken duties. Require a duty-by-duty comparison of the text before and after the cut.","As reviewer or fix gate, may judge runtime behavior from source reading alone. When a run is available, name it in the task and require a reproduced run for each blocker or major runtime claim.","For verify-then-edit work, may edit first or accept a related passing check as proof. Require the measured evidence for each claim before the edit."], "source": PROJECT_SOURCE },
  {"model":"gemini-3.8-flash","capabilityRating":43,"effort":"medium","costRating":14,"preferredProvider":"google-vertex","providers":{"google-vertex":"gemini-3.8-flash"},"guidelines":["default thread choice","generally prefer over Luna when available","a more specific active guideline overrides this general Flash preference"],"cautions":["Do not use as a reviewer. It relies too much on passing tests and exact-size assertions. Verify source citations and distinguish proposed behavior from existing behavior."], "source": SOURCE },
  {"model":"claude-opus-5.5","capabilityRating":70,"effort":"high","costRating":30,"preferredProvider":"anthropic","providers":{"anthropic":"claude-opus-5-5"},"guidelines":["Reviewer for each proved DESIGN-TRIGGERING focus area, in adversarial design review and in implementation area review.","Do not select Opus 5.5 as the default implementer."],"cautions":["May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements."], "source": SOURCE },
  {"model":"gpt-6-astra","capabilityRating":67,"effort":"medium","costRating":28,"preferredProvider":"openai","providers":{"openai":"gpt-6-astra"},"guidelines":["Do not select Astra as the default implementer.","Prefer Sol 6.1 over Astra."],"cautions":[], "source": SOURCE },
  {"model":"fable-5-2","capabilityRating":84,"effort":"high","costRating":75,"preferredProvider":"anthropic","providers":{"anthropic":"claude-fable-5-2"},"guidelines":["Do not select Fable 5.2 for routine work."],"cautions":[], "source": PROJECT_SOURCE },
  {"model":"sol-6.2","capabilityRating":73,"effort":"high","costRating":9,"preferredProvider":"openai","providers":{"openai":"gpt-6.2-sol"},"guidelines":["default thread choice"],"cautions":["When blocked, may substitute unapproved resources or perform destructive cleanup. Require permission before either action. Do not run a dependency install that the project rules forbid. Ask first.", "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands.", "For cross-runtime process and networking fixes, verify exit, slot ownership and silent output on every supported runtime before closing the repair.", "When it shortens or rewords text, or repairs a test, may drop or weaken a duty, a condition or an existing assertion. Quote what must stay, and require a comparison before and after the edit.", "As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.", "For verify-then-edit work, may edit first or accept a related passing check as proof. Require the measured evidence for each claim before the edit. For a fix, require the reproducing test to fail on the unfixed code.", "As fixer, may close the reported example and leave the class of cases open. Name the class and one rule for the whole class in the fix task.", "Obeys a stop condition or an order rule literally, and halts on a conflict inside the task text. State a stop condition only for a fact that the task depends on. Name the few cases that need a halt.", "As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.", "On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task."], "source": { capabilityRating: { publisher: "Slate project", decided: "2026-11-18", basis: "Project judgment scaled from Sol 6.1 without a benchmark source" }, costRating: { publisher: "Slate project", decided: "2026-11-18", basis: "Project judgment copied from Sol 6.1 without a benchmark source" }, guidelines: EARLIER_GUIDANCE_SOURCE } },
  {"model":"astra-6.2","capabilityRating":80,"effort":"high","costRating":19,"preferredProvider":"openai","providers":{"openai":"gpt-6.2-astra"},"guidelines":["Reviewer for each proved DESIGN-TRIGGERING focus area, in adversarial design review and in implementation area review.", "Do not select Astra 6.2 as the default implementer.", "First choice for a bounded read-only investigation with repair instructions after two failed fix rounds."],"cautions":["As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.", "As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.", "On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task.", "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands."], "source": { capabilityRating: { publisher: "Slate project", decided: "2026-11-18", basis: "Direct project decision without a benchmark source" }, costRating: { publisher: "Slate project", decided: "2026-11-18", basis: "Project judgment scaled from gpt-6-astra without a benchmark source" }, guidelines: { publisher: "Slate project", decided: "2026-11-18", basis: "Direct project decision without a benchmark source" } } },
  {"model":"astra-6.3","capabilityRating":84,"effort":"high","costRating":17,"preferredProvider":"openai","providers":{"openai":"gpt-6.3-astra"},"guidelines":["Do not select Astra 6.3 as the default implementer."],"cautions":["As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.", "As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.", "On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task.", "Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands."], "source": { capabilityRating: { publisher: "Slate project", decided: "2026-12-18", basis: "Project judgment copied from Fable 5.2 without a benchmark source" }, costRating: { publisher: "Slate project", decided: "2026-12-18", basis: "Project judgment scaled from Fable 5.2 without a benchmark source" }, guidelines: { publisher: "Slate project", decided: "2026-12-18", basis: "Project judgment copied from Astra 6.2 without a benchmark source" } } },
  {"model":"opus-5-6","capabilityRating":84,"effort":"high","costRating":15,"preferredProvider":"anthropic","providers":{"anthropic":"claude-opus-5-6"},"guidelines":["Reviewer for each proved DESIGN-TRIGGERING focus area, in adversarial design review and in implementation area review.", "Do not select Opus 5.6 as the default implementer.", "If a lower-capability model repeatedly fails at implementation, such as after two failed fix rounds, first obtain a bounded read-only investigation with detailed repair instructions from Opus 5.6. Let the implementer try those instructions. Use Opus 5.6 as the implementer only if that guided attempt also fails. Treat that use as an exception. A provider content flag is not an implementation failure. Select another suitable model for later implementation work. Existing approval requirements and repair limits still apply."],"cautions":["May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements."], "source": { capabilityRating: { publisher: "Slate project", decided: "2026-12-22", basis: "Project judgment copied from Fable 5.2 without a benchmark source" }, costRating: { publisher: "Slate project", decided: "2026-12-22", basis: "Project judgment scaled from Fable 5.2 without a benchmark source" }, guidelines: { publisher: "Slate project", decided: "2026-12-22", basis: "Direct project decision without a benchmark source" } } },
];
const DEFAULT_NAMES = ["luna-6", "sol-6.2", "astra-6.3", "opus-5-6"];
const COMPLETE_DEFAULTS = DEFAULT_NAMES.map((name) => COMPLETE_DEFINITIONS.find((row) => row.model === name)!);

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
  assert.deepEqual(resolution.policy?.ordinary.map(({ source: _source, ...row }) => plain(row)),
    COMPLETE_DEFAULTS.map(({ source: _source, ...row }) => row));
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
  const expectedReplacement = {
    model: "sol-6.2",
    capabilityRating: 73,
    effort: "max",
    costRating: 9,
    preferredProvider: "gateway",
    providers: { gateway: "openai/gpt-6.2-sol" },
    guidelines: ["repository-wide implementation"],
    cautions: [],
  };
  assert.deepEqual(plain(replaced.policy?.definitions["sol-6.2"]), expectedReplacement);
  assert.deepEqual(plain(replaced.policy?.ordinary.find((row) => row.model === "sol-6.2")),
    expectedReplacement);
});

test("shipped definitions match the complete approved literal", () => {
  assert.deepEqual(DEFAULT_LOGICAL_MODEL_NAMES, DEFAULT_NAMES);
  assert.deepEqual(plain(SHIPPED_LOGICAL_MODELS), COMPLETE_DEFINITIONS);
  assert.deepEqual(SHIPPED_COMPRESSOR_MODELS, [{ model: "sol-6.2", effort: "low" }]);
  assert.equal(SHIPPED_LOGICAL_MODELS.length, 11);
  assert.deepEqual(plain(SHIPPED_LOGICAL_MODELS[6]), COMPLETE_DEFINITIONS[6]);
  assert.equal(SHIPPED_LOGICAL_MODELS.every((row) => Object.isFrozen(row) && Object.isFrozen(row.providers) && Object.isFrozen(row.guidelines) && Object.isFrozen(row.cautions) && Object.isFrozen(row.source) && Object.isFrozen(row.source?.capabilityRating)), true);
});

test("shipped policy section enforces its approved character and line limits", () => {
  const within = (text: string) => text.length <= 10000 && text.split("\n").length <= 9;
  const text = renderLogicalModelPrompt(resolve().policy!).text!;
  assert.equal(within(text), true);
  assert.equal(text.split("\n").length, 9);
  const fifth = renderLogicalModelPrompt(resolve({ router: { models: { include: [...DEFAULT_NAMES, "gpt-6-astra"] } } }).policy!).text!;
  assert.equal(fifth.split("\n").length, 10);
  assert.equal(within(fifth), false);
  const at = text + "x".repeat(10000 - text.length);
  assert.equal(at.length, 10000);
  assert.equal(within(at), true);
  assert.equal(within(at + "x"), false, "10,001 characters fail");
  assert.equal((text + "\nextra row").split("\n").length, 10);
  assert.equal(within(text + "\nextra row"), false, "tenth line fails");
});

test("older definitions remain exact and explicit membership restores their rows", () => {
  const ordinary = resolve().policy!;
  for (const name of ["sol-6.1", "gpt-6-astra", "claude-opus-5.5", "claude-sonnet-5.5", "gemini-3.8-flash", "astra-6.2", "fable-5-2"]) {
    const expected = COMPLETE_DEFINITIONS.find((row) => row.model === name)!;
    assert.deepEqual(plain(ordinary.definitions[name]), expected);
    assert.equal(ordinary.ordinary.some((row) => row.model === name), false);
    assert.equal(renderLogicalModelPrompt(ordinary).text!.includes(`| ${name} |`), false);
    const included = resolve({ router: { models: { include: [name] } } }).policy!;
    assert.deepEqual(plain(included.ordinary), [expected]);
    assert.ok(renderLogicalModelPrompt(included).text!.includes(`| ${name} | ${expected.capabilityRating} | ${expected.costRating} |`));
    const replaced = resolve({ router: { models: { replace: [{ model: name, costRating: 1 }] } } }).policy!;
    assert.equal(replaced.definitions[name]!.costRating, 1);
    assert.deepEqual(replaced.ordinary, ordinary.ordinary);
  }
  assert.deepEqual(resolve({ router: { models: { add: [validCustom], exclude: ["sol-6.2"] } } }).policy!.ordinary.map((row) => row.model),
    ["luna-6", "astra-6.3", "opus-5-6", "custom-model"]);
});

test("Fable has a distinct shipped name and exact permitted route", () => {
  assert.deepEqual(resolve({ router: { models: { include: ["fable-5-2"] } } }).errors, []);
  const row = resolve().policy!.definitions["fable-5-2"]!;
  assert.deepEqual([row.model, row.capabilityRating, row.costRating, row.effort, row.preferredProvider, { ...row.providers }, row.cautions],
    ["fable-5-2", 84, 75, "high", "anthropic", { anthropic: "claude-fable-5-2" }, []]);
  assert.match(resolve({ router: { models: { add: [{ ...validCustom, model: "fable-5-2" }] } } }).errors.join("\n"), /cannot replace existing model/);
});

test("Opus 5.6 is a shipped name and cannot be added again", () => {
  assert.match(resolve({ router: { models: { add: [{ ...validCustom, model: "opus-5-6" }] } } }).errors.join("\n"), /cannot replace existing model "opus-5-6"\. Use replace/);
});

test("default ratings remain fixed and the policy is deeply immutable", () => {
  const result = resolve();
  assert.deepEqual(result.policy?.ordinary.map((row) => [row.model, row.capabilityRating, row.costRating]), COMPLETE_DEFAULTS.map((row) => [row.model, row.capabilityRating, row.costRating]));
  assert.equal(Object.isFrozen(result) && Object.isFrozen(result.policy) && Object.isFrozen(result.policy?.ordinary) && Object.isFrozen(result.policy?.definitions), true);
  assert.throws(() => (result.policy!.ordinary[0]!.guidelines as string[]).push("mutation"), TypeError);
});

test("trusted membership applies include then add then exclusion while compressors stay independent", () => {
  const result = resolve({ router: { models: { include: ["sol-6.1"], add: [validCustom], exclude: ["sol-6.1"] }, compressor: { models: [{ model: "claude-sonnet-5.5", effort: "medium" }, { model: "custom-model", effort: "high" }] } } });
  assert.deepEqual(result.policy?.ordinary.map((row) => row.model), ["custom-model"]);
  assert.deepEqual(result.policy?.ordinary.map((row) => [row.capabilityRating, row.costRating]), [[52, 25]]);
  assert.deepEqual(result.policy?.compressor, [{ model: "claude-sonnet-5.5", effort: "medium" }, { model: "custom-model", effort: "high" }]);
});

test("include empty is distinct from omission and add still applies", () => {
  assert.deepEqual(resolve({ router: { models: { include: [] } } }).policy?.ordinary, []);
  assert.deepEqual(resolve({ router: { models: { include: [], add: [validCustom] } } }).policy?.ordinary.map((row) => row.model), ["custom-model"]);
  assert.equal(resolve().policy?.ordinary.length, 4);
});

test("replace inherits fields and replaces maps and lists as whole values", () => {
  const result = resolve({ router: { models: { replace: [{ model: "sol-6.1", preferredProvider: "gateway", providers: { gateway: "openai/gpt-6.1-sol" }, guidelines: ["new guide"], cautions: [] }] } } });
  const row = result.policy?.definitions["sol-6.1"];
  assert.ok(row);
  assert.deepEqual([row.capabilityRating, row.effort, row.costRating], [66, "high", 9]);
  assert.deepEqual({ ...row.providers }, { gateway: "openai/gpt-6.1-sol" });
  assert.deepEqual(row.guidelines, ["new guide"]);
  assert.deepEqual(row.cautions, []);
  assert.ok(row.source?.capabilityRating && row.source.costRating);
  assert.equal(row.source.guidelines, undefined);
});

test("field attribution survives equal and unrelated replacements and clears only changed facts", () => {
  const cases = [
    [{ preferredProvider: "gateway", providers: { gateway: "sol-6.1" } }, [true, true, true]],
    [{ cautions: ["changed"] }, [true, true, true]],
    [{ guidelines: ["default thread choice"] }, [true, true, true]],
    [{ capabilityRating: 66 }, [true, true, true]],
    [{ costRating: 9 }, [true, true, true]],
    [{ capabilityRating: 59 }, [false, true, true]],
    [{ costRating: 21 }, [true, false, true]],
    [{ guidelines: ["changed"] }, [true, true, false]],
    [{ effort: "max", capabilityRating: 66, costRating: 9 }, [false, false, true]],
  ] as const;
  for (const [change, expected] of cases) {
    const row = resolve({ router: { models: { replace: [{ model: "sol-6.1", ...change }] } } }).policy?.definitions["sol-6.1"];
    assert.ok(row, JSON.stringify(change));
    assert.deepEqual([!!row.source?.capabilityRating, !!row.source?.costRating, !!row.source?.guidelines], expected, JSON.stringify(change));
  }
});

test("repeated effort needs no ratings while an actual change needs both", () => {
  assert.equal(resolve({ router: { models: { replace: [{ model: "sol-6.1", effort: "high" }] } } }).policy?.definitions["sol-6.1"]?.effort, "high");
  const bad = resolve({ router: { models: { replace: [{ model: "sol-6.1", effort: "max" }] } } });
  assert.equal(bad.policy, undefined);
  assert.deepEqual(bad.errors.filter((error) => error.includes("changes effort")), ["router.models.replace[0] changes effort and must also supply capabilityRating and costRating."]);
  assert.equal(resolve({ router: { models: { replace: [{ model: "sol-6.1", effort: "max", capabilityRating: 59, costRating: 21 }] } } }).policy?.definitions["sol-6.1"]?.effort, "max");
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
    ["compressor entry", { router: { compressor: { models: [{ model: "claude-sonnet-5.5", effort: "medium", unexpected: true }] } } }, "router.compressor.models[0] has unknown field \"unexpected\"."],
  ] as const;
  for (const [label, config, expected] of cases) {
    const result = resolve(config);
    assert.equal(result.policy, undefined, label);
    assert.deepEqual(result.errors, [expected], label);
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
  assert.equal(result.policy?.ordinary.length, 4);
  assert.deepEqual([result.errors, result.warnings], [[], []]);
});

test("the default prompt equals one complete independent literal for every row and column", () => {
  const rendered = renderLogicalModelPrompt(resolve().policy!);
  assert.equal(rendered.text, EXPECTED_DEFAULT_PROMPT_LINES.join("\n"));
  assert.equal(rendered.lines, EXPECTED_DEFAULT_PROMPT_LINES.length);
  assert.equal(rendered.portableCharacters, EXPECTED_DEFAULT_PROMPT_LINES.join("\n").length);
  assert.equal(rendered.error, undefined);
});

test("prompt rendering pins exact instructions, columns, sanitation, and determinism", () => {
  const result = resolve({ router: { models: { replace: [{ model: "sol-6.2", guidelines: ["safe | forged\n| row | <tag> `code` \u202esecret"], cautions: [] }] } } });
  const first = renderLogicalModelPrompt(result.policy!);
  assert.deepEqual(first, renderLogicalModelPrompt(result.policy!));
  assert.ok(first.text);
  assert.equal(first.text.split("\n").slice(1, 3).join("\n"), EXPECTED_ROUTER_PROMPT_INSTRUCTIONS.join("\n"));
  assert.match(first.text, /\| logical model \| capability rating \| cost rating \| guidelines \| cautions \|/);
  assert.ok(first.text.includes("safe") && first.text.includes("forged"));
  assert.doesNotMatch(first.text, /forged\n|<tag>|`code`|\u202e|preferredProvider=|fixedEffort=|permission [a-z]+\//i);
  assert.doesNotMatch(first.text, /benchmark|raw rate|capability band|relative reference cost/i);
});

test("trusted replacements remove shipped model rules from prompt and effective output", () => {
  const shippedPhrases = [
    ["luna-6", "never primary research, implementation, design, or review"],
    ["sol-6.2", "default thread choice"],
    ["gemini-3.8-flash", "generally prefer over Luna when available"],
    ["astra-6.3", "Do not select Astra 6.3 as the default implementer."],
  ] as const;
  const makeInclude = () => [...DEFAULT_NAMES, "gemini-3.8-flash"];
  const unreplaced = resolve({ router: { models: { include: makeInclude() } } });
  assert.ok(unreplaced.policy);
  const unreplacedPrompt = renderLogicalModelPrompt(unreplaced.policy).text;
  const unreplacedEffective = renderEffectiveLogicalModelPolicy(unreplaced);
  const resolution = resolve({ router: { models: {
    include: makeInclude(),
    replace: shippedPhrases.map(([model]) => ({ model, guidelines: [`custom guidance for ${model}`] })),
  } } });
  assert.ok(resolution.policy);
  const prompt = renderLogicalModelPrompt(resolution.policy).text;
  const effective = renderEffectiveLogicalModelPolicy(resolution);
  assert.ok(prompt);
  for (const [model] of shippedPhrases) {
    const literalModel = model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const guidance = new RegExp(`custom guidance for ${literalModel}`);
    assert.match(prompt, guidance);
    assert.match(effective, guidance);
  }
  const promptGuidance = (text: string | undefined, model: string) => {
    const rows = text?.split("\n").filter((line) => line.startsWith(`| ${model} |`)) ?? [];
    assert.equal(rows.length, 1, `${model}: expected one prompt row`);
    const columns = rows[0]!.split("|");
    assert.equal(columns.length, 7, `${model}: expected five prompt cells`);
    const guidance = columns[4]!;
    assert.match(guidance, /^ .* $/, `${model}: expected prompt cell padding`);
    return guidance.slice(1, -1);
  };
  const effectiveGuidance = (text: string, model: string) => {
    const blocks = text.split(/^- /m).slice(1).filter((block) => block.startsWith(`${model}:`));
    assert.equal(blocks.length, 1, `${model}: expected one effective output entry`);
    const fields = blocks[0]!.split("\n").filter((line) => line.startsWith("  guidelines:"));
    assert.equal(fields.length, 1, `${model}: expected one effective output guidelines line`);
    const prefix = "  guidelines: ";
    assert.ok(fields[0]!.startsWith(prefix), `${model}: expected effective output guidelines prefix`);
    return fields[0]!.slice(prefix.length);
  };
  for (const [model, phrase] of shippedPhrases) {
    assert.equal(promptGuidance(unreplacedPrompt, model)?.includes(phrase), true, `${model}: unreplaced prompt must contain ${phrase}`);
    assert.equal(effectiveGuidance(unreplacedEffective, model)?.includes(phrase), true, `${model}: unreplaced effective output must contain ${phrase}`);
    assert.equal(promptGuidance(prompt, model)?.includes(phrase), false, `${model}: replaced prompt must omit ${phrase}`);
    assert.equal(effectiveGuidance(effective, model)?.includes(phrase), false, `${model}: replaced effective output must omit ${phrase}`);
  }
  for (const [model] of shippedPhrases) {
    const expected = `custom guidance for ${model}`;
    assert.equal(promptGuidance(prompt, model), expected, `${model}: replaced prompt must equal custom guidance`);
    assert.equal(effectiveGuidance(effective, model), expected, `${model}: replaced effective output must equal custom guidance`);
  }
  for (const staleRule of [
    "The Sol governing-rule preference for changes that amend governing rules expressed in prose overrides the general Flash preference.",
    "It does not override the Astra preference for design and code reviews of focus areas that trigger high-level design.",
    "The shipped Luna guidance restricts selection to auxiliary tasks.",
  ]) {
    assert.equal(prompt.includes(staleRule), false);
    assert.equal(effective.includes(staleRule), false);
  }
  assert.ok(prompt.includes(EXPECTED_GUIDANCE_MEANING));
  assert.ok(effective.includes(EXPECTED_GUIDANCE_MEANING));
  // These digests pin both complete replacement outputs. An intended output change needs a reviewed update.
  assert.equal(createHash("sha256").update(prompt).digest("hex"), "47d92baaf03a9c5191d7aa913685c3880eaba13524ede87cd22e3924a13b5e25", "complete replacement prompt");
  assert.equal(createHash("sha256").update(effective).digest("hex"), "4347a4df17146a5ac3f18a4df33ab9087d37d96097b84282ac41f6fdb602051d", "complete replacement effective output");
});

test("remaining active guidance may refer to an excluded model without selecting it", () => {
  const resolution = resolve({ router: { models: { include: ["gpt-6-astra"], exclude: ["sol-6.1"] } } });
  assert.ok(resolution.policy);
  const prompt = renderLogicalModelPrompt(resolution.policy).text;
  const effective = renderEffectiveLogicalModelPolicy(resolution);
  assert.ok(prompt);
  assert.match(prompt, /Prefer Sol 6\.1 over Astra\./);
  assert.match(effective, /Prefer Sol 6\.1 over Astra\./);
  assert.equal(prompt.includes("| sol-6.1 |"), false);
  assert.equal(effective.includes("- sol-6.1:"), false);
});

function clonePolicy(policy: LogicalModelPolicy, ordinary: LogicalModelDefinition[]): LogicalModelPolicy {
  return { definitions: policy.definitions, ordinary, compressor: policy.compressor };
}
function paddedPolicy(target: number): LogicalModelPolicy {
  const base = resolve({ router: { models: { include: ["sol-6.1"] } } }).policy!;
  const row = base.ordinary[0]!;
  const zero = renderLogicalModelPrompt(clonePolicy(base, [{ ...row, guidelines: ["x"] }]));
  const padding = target - zero.portableCharacters + 1;
  assert.ok(padding > 0);
  return clonePolicy(base, [{ ...row, guidelines: ["x".repeat(padding)] }]);
}

test("prompt character budget accepts 19400 and rejects 19401 with sanitized attribution", () => {
  const accepted = renderLogicalModelPrompt(paddedPolicy(19_400));
  assert.equal(accepted.portableCharacters, 19_400);
  assert.ok(accepted.text);
  const rejected = renderLogicalModelPrompt(paddedPolicy(19_401));
  assert.equal(rejected.portableCharacters, 19_401);
  assert.equal(rejected.text, undefined);
  assert.equal(rejected.responsibleField, "sol-6.1.guidelines");
  assert.match(rejected.error ?? "", /Nothing was truncated/);
});

function linePolicy(rows: number): LogicalModelPolicy {
  const base = resolve().policy!;
  const template = { ...base.ordinary[0]!, guidelines: [], cautions: [] };
  const ordinary = Array.from({ length: rows }, (_, index) => ({ ...template, model: `m${index}` }));
  return clonePolicy(base, ordinary);
}

test("prompt line budget accepts 105 and rejects 106 with membership attribution", () => {
  const accepted = renderLogicalModelPrompt(linePolicy(100));
  assert.equal(accepted.lines, 105);
  assert.ok(accepted.text);
  const rejected = renderLogicalModelPrompt(linePolicy(101));
  assert.equal(rejected.lines, 106);
  assert.equal(rejected.text, undefined);
  assert.equal(rejected.responsibleField, "ordinary membership (101 model rows)");
});

test("effective output is a complete literal for success and compressor-only permission", () => {
  const resolution = resolve({ modelFailover: {}, router: { models: { include: ["sol-6.1"] }, compressor: { models: [{ model: "claude-sonnet-5.5", effort: "medium" }] } } });
  assert.equal(renderEffectiveLogicalModelPolicy(resolution, { providers: { "sol-6.1": "openai" }, compressorModel: "claude-sonnet-5.5" }), `Effective logical model policy
Status: usable.
Warnings and ignored legacy keys:
- Legacy key modelFailover is ignored. Use router.models or router.compressor.models. No automatic migration is performed.
Ordinary membership in configured order after exclusion: sol-6.1
Definitions used by ordinary or compressor policy:
- sol-6.1: capabilityRating=66; costRating=9; fixedEffort=high; preferredProvider=openai; rememberedProvider=openai
  permission openai/gpt-6.1-sol
  guidelines: default thread choice
  cautions: When blocked, may substitute unapproved resources or perform destructive cleanup. Require permission before either action. Do not run a dependency install that the project rules forbid. Ask first. / Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands. / For cross-runtime process and networking fixes, verify exit, slot ownership and silent output on every supported runtime before closing the repair. / When shortening text to fit a size budget, may drop or weaken duties. Require a duty-by-duty comparison of the text before and after the cut. / As reviewer or fix gate, may judge runtime behavior from source reading alone. When a run is available, name it in the task and require a reproduced run for each blocker or major runtime claim. / For verify-then-edit work, may edit first or accept a related passing check as proof. Require the measured evidence for each claim before the edit.
- claude-sonnet-5.5: capabilityRating=35; costRating=25; fixedEffort=high; preferredProvider=anthropic; rememberedProvider=none
  permission anthropic/claude-sonnet-5-5
  guidelines: none
  cautions: May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements.
Compressor order is independent from ordinary membership:
1. claude-sonnet-5.5 @ medium
Remembered compressor selection: claude-sonnet-5.5
Remembered selections are runtime facts. Static preferred providers are configuration facts.
${EXPECTED_GUIDANCE_MEANING}
Rating meaning: capability and cost ratings are fixed project judgments expressed as integers from 1 through 100. Higher capability means stronger expected capability. Higher cost means greater expected expense. Ratings stay fixed when membership changes. Ties are valid, and ratings form no fixed groups.
Rating limits: ratings are not percentages, measurements, ratios, statistical claims, realized costs, or billing forecasts. A small gap has no claimed statistical significance, and the endpoints have no fixed absolute meaning.
Runtime evidence limits: static policy does not prove task quality, registry presence, credentials, authorization, provider equivalence, or availability.`);
});

test("effective output is a complete literal for blocked diagnostics", () => {
  const text = renderEffectiveLogicalModelPolicy(resolve({ episodeModel: "old", router: { compressor: { models: [] } } }));
  assert.equal(text, `Effective logical model policy
Status: blocked. No usable policy was produced.
Errors:
- router.compressor.models must not be empty. No hidden compressor fallback is approved.
Warnings and ignored legacy keys:
- Legacy key episodeModel is ignored. Use router.models or router.compressor.models. No automatic migration is performed.
Ordinary membership: unavailable because validation blocked the policy.
Compressor order: unavailable because validation blocked the policy.
${EXPECTED_GUIDANCE_MEANING}
Rating meaning: capability and cost ratings are fixed project judgments expressed as integers from 1 through 100. Higher capability means stronger expected capability. Higher cost means greater expected expense. Ratings stay fixed when membership changes. Ties are valid, and ratings form no fixed groups.
Rating limits: ratings are not percentages, measurements, ratios, statistical claims, realized costs, or billing forecasts. A small gap has no claimed statistical significance, and the endpoints have no fixed absolute meaning.
Runtime evidence limits: static policy does not prove task quality, registry presence, credentials, authorization, provider equivalence, or availability.`);
});

test("effective output is a complete literal for invalid remembered values", () => {
  const resolution = resolve({ router: { models: { include: ["sol-6.1"] }, compressor: { models: [{ model: "claude-sonnet-5.5", effort: "medium" }] } } });
  const text = renderEffectiveLogicalModelPolicy(resolution, { providers: { "sol-6.1": "secret; forged=value" }, compressorModel: "secret-compressor" });
  assert.equal(text, `Effective logical model policy
Status: usable.
Warnings: none.
Ordinary membership in configured order after exclusion: sol-6.1
Definitions used by ordinary or compressor policy:
- sol-6.1: capabilityRating=66; costRating=9; fixedEffort=high; preferredProvider=openai; rememberedProvider=invalid or unavailable
  permission openai/gpt-6.1-sol
  guidelines: default thread choice
  cautions: When blocked, may substitute unapproved resources or perform destructive cleanup. Require permission before either action. Do not run a dependency install that the project rules forbid. Ask first. / Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands. / For cross-runtime process and networking fixes, verify exit, slot ownership and silent output on every supported runtime before closing the repair. / When shortening text to fit a size budget, may drop or weaken duties. Require a duty-by-duty comparison of the text before and after the cut. / As reviewer or fix gate, may judge runtime behavior from source reading alone. When a run is available, name it in the task and require a reproduced run for each blocker or major runtime claim. / For verify-then-edit work, may edit first or accept a related passing check as proof. Require the measured evidence for each claim before the edit.
- claude-sonnet-5.5: capabilityRating=35; costRating=25; fixedEffort=high; preferredProvider=anthropic; rememberedProvider=none
  permission anthropic/claude-sonnet-5-5
  guidelines: none
  cautions: May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements.
Compressor order is independent from ordinary membership:
1. claude-sonnet-5.5 @ medium
Remembered compressor selection: invalid or unavailable
Remembered selections are runtime facts. Static preferred providers are configuration facts.
${EXPECTED_GUIDANCE_MEANING}
Rating meaning: capability and cost ratings are fixed project judgments expressed as integers from 1 through 100. Higher capability means stronger expected capability. Higher cost means greater expected expense. Ratings stay fixed when membership changes. Ties are valid, and ratings form no fixed groups.
Rating limits: ratings are not percentages, measurements, ratios, statistical claims, realized costs, or billing forecasts. A small gap has no claimed statistical significance, and the endpoints have no fixed absolute meaning.
Runtime evidence limits: static policy does not prove task quality, registry presence, credentials, authorization, provider equivalence, or availability.`);
  assert.doesNotMatch(text, /secret|forged/);
});

test("the shared syntax check detects every approved literal form and ignores ordinary prose", () => {
  const longGap = " ".repeat(2_001);
  const sources = [
    { path: "extension/fixtures/named.ts", source: 'import { value } from "../logical-model-render.ts";' },
    { path: "extension/fixtures/commented.ts", source: 'import { value } from /* legal comment */ "../logical-model-resolver.ts";' },
    { path: "extension/fixtures/side-effect.ts", source: 'import /* legal comment */ "../logical-model-definitions.ts";' },
    { path: "extension/fixtures/type-only.ts", source: "import type { Value }\nfrom '../logical-model-render.ts';" },
    { path: "extension/fixtures/export-named.ts", source: 'export { value } from /* legal comment */ "../logical-model-render.js";' },
    { path: "extension/fixtures/export-star.ts", source: 'export * from "../logical-model-definitions";' },
    { path: "extension/fixtures/dynamic.ts", source: 'void import /* legal comment */ ("../logical-model-render.ts");' },
    { path: "extension/fixtures/template.ts", source: "void import(`../logical-model-resolver.ts`);" },
    { path: "extension/fixtures/require.ts", source: 'require("../logical-model-render.cjs");' },
    { path: "extension/fixtures/import-equals.ts", source: 'import Value = require("../logical-model-definitions.mts");' },
    { path: "extension/fixtures/long.ts", source: `import { value }${longGap}from "../logical-model-render.ts";` },
    { path: "extension/fixtures/runtime.mjs", source: 'export { value } from "../logical-model-resolver.jsx";' },
    { path: "extension/fixtures/harmless.ts", source: 'const note = "migration from \\\"../logical-model-render.ts\\\" is deferred";\n// import from "../logical-model-resolver.ts"' },
  ];
  const result = analyzeLogicalModelSources(sources, REPOSITORY_ROOT);
  const forbidden = result.issues.filter((issue) => issue.kind === "forbidden-reference");
  assert.equal(forbidden.length, 12);
  assert.deepEqual(new Set(forbidden.map((issue) => issue.target)), new Set([
    "extension/logical-model-definitions",
    "extension/logical-model-resolver",
    "extension/logical-model-render",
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
  const targets = ["logical-model-definitions", "logical-model-resolver", "logical-model-render", "logical-model-recovery", "logical-model-adapters"];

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
    for (const file of ["logical-model-definitions.ts", "logical-model-resolver.ts", "logical-model-render.ts", "logical-model-recovery.ts", "logical-model-adapters.ts"]) {
      writeFileSync(join(extension, file), "export {};\n");
    }
    writeFileSync(join(extension, "logical-model-render.mjs"), 'import "./logical-model-resolver.ts";');
    writeFileSync(join(extension, "nested", "logical-model-render.ts"), 'import "../logical-model-render.ts";');
    writeFileSync(join(extension, "nested", "logical-model-resolver.mjs"), 'export { value } from "../logical-model-definitions.ts";');
    writeFileSync(join(extension, "nested", "runtime.mjs"), 'void import("../logical-model-resolver.js");');
    writeFileSync(join(extension, "clean.ts"), 'const note = "from \\\"./logical-model-render.ts\\\"";');
    const result = scanLogicalModelImports(extension, []);
    assert.deepEqual(result.files, [
      "extension/clean.ts",
      "extension/logical-model-adapters.ts",
      "extension/logical-model-definitions.ts",
      "extension/logical-model-recovery.ts",
      "extension/logical-model-render.mjs",
      "extension/logical-model-render.ts",
      "extension/logical-model-resolver.ts",
      "extension/nested/logical-model-render.ts",
      "extension/nested/logical-model-resolver.mjs",
      "extension/nested/runtime.mjs",
    ]);
    assert.deepEqual(result.issues.map((issue) => [issue.kind, issue.path]), [
      ["forbidden-reference", "extension/logical-model-render.mjs"],
      ["forbidden-reference", "extension/nested/logical-model-render.ts"],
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
    assert.match(full.output, /^== summary: 244 pass, 0 fail, 0 not run \(244 result lines = 243 expected checks \+ this roster audit\) ==$/m);
    assert.doesNotMatch(full.output, /EXCLUDED|NOTE --exclude|NOTE executed mutation counts/);
    assert.equal([...full.output.matchAll(/^CHECK +\S+ +PASS\b/gm)].length, 244);
    for (const id of ids) assert.match(full.output, new RegExp(`^CHECK +${id} +PASS\\b`, "m"));

    const args = ["--exclude", ids.join(",")];
    const bounded = run(wrapper, args);
    assert.equal(bounded.status, 0, bounded.output);
    assert.match(bounded.output, /^NOTE --exclude doctrine-original-base,doctrine-original-controls$/m);
    assert.deepEqual([...bounded.output.matchAll(/^CHECK +(\S+) +EXCLUDED\b/gm)].map((match) => match[1]), ids);
    assert.doesNotMatch(bounded.output, /^CHECK +doctrine-original-(?:base|controls) +(?:PASS|NOT RUN)\b/m);
    assert.match(bounded.output, /^== summary: 242 pass, 0 fail, 0 not run, 2 excluded \(244 result lines = 243 expected checks \+ this roster audit\) ==$/m);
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
    assert.match(missing.output, /^== summary: 240 pass, 1 fail, 0 not run, 2 excluded \(243 result lines = 243 expected checks \+ this roster audit, −1 unaccounted/m);
    const deletedExcluded = source.replace(/^\s*check\("doctrine-original-base",[^\n]+\n/m, "\n");
    assert.notEqual(deletedExcluded, source, "excluded-check fixture must delete an actual check");
    writeFileSync(driver, deletedExcluded);
    const missingExcluded = run(join(root, "verification/run-resolver-checks.sh"), args);
    assert.equal(missingExcluded.status, 1, missingExcluded.output);
    assert.match(missingExcluded.output, /^CHECK +roster +FAIL\b/m);
    assert.match(missingExcluded.output, /none missing → \["doctrine-original-base"\]/);
    assert.match(missingExcluded.output, /^== summary: 241 pass, 1 fail, 0 not run, 1 excluded \(243 result lines = 243 expected checks \+ this roster audit, −1 unaccounted/m);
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
  for (const path of ["extension/logical-model-definitions.ts", "extension/logical-model-resolver.ts", "extension/logical-model-render.ts", "extension/logical-model-recovery.ts", "extension/logical-model-adapters.ts"]) {
    assert.doesNotMatch(readFileSync(path, "utf8"), retired, path);
  }
});
