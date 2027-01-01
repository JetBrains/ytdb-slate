import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ThreadManager, type DispatchOptions } from "../extension/threads.ts";
import { SlateStore } from "../extension/state.ts";
import { createLogicalRuntime } from "../extension/logical-model-runtime.ts";
import { REVIEW_PERSPECTIVES, validateReviewPerspectives, loadImplementationReviewGuidance } from "../extension/review-perspectives.ts";
import { REVIEW_COMMON_POLICY_DOC, REVIEW_IMPLEMENTATION_INPUT_DOC, REVIEW_NL_DOC, REVIEW_CB_DOC, WRITING_CHECKER, WRITING_GUIDANCE_DOC } from "../extension/paths.ts";
import { REVIEWER_CHARTER, changeGuidance, workerPreamble, workerSystemPromptBlocks } from "../extension/worker.ts";
import { formBlocks, implementationInputProblems, sameBlocks, wholeImplementationInputProblems } from "../verification/assigned-form-duties.ts";

const runtime = createLogicalRuntime({ trusted: true, projectConfig: { router: { models: { include: [], add: [{ model: "fixture", capabilityRating: 50, effort: "off", costRating: 50, preferredProvider: "test", providers: { test: "worker" }, guidelines: [], cautions: [] }] } } } });
const admittedRuntime = Object.freeze({ ...runtime, validateVariant: async () => ({ ok: true } as const) });
const ctx = { sessionManager: { getSessionId: () => "review-perspectives" }, cwd: process.cwd(), modelRegistry: { find: () => ({ provider: "test", id: "worker" }), hasConfiguredAuth: () => true, getAvailable: async () => [] } } as unknown as ExtensionContext;
const base = { timeLimitMinutes: 30, task: "review this approved range", type: "reviewer", model: "fixture", effort: "off", reason: "review" } as const;
function harness(read?: (file: string) => string) {
  const store = new SlateStore({ appendEntry() {} } as unknown as ExtensionAPI);
  const manager = new ThreadManager(store, {}, undefined, admittedRuntime, undefined, {}, read);
  const calls: Array<{ opts: DispatchOptions; prompt: string; guidance: string | undefined; folder: string }> = [];
  (manager as unknown as { runDispatch: (...args: unknown[]) => unknown }).runDispatch = (_thread: unknown, opts: unknown, _prompt: unknown, _ctx: unknown, _signal: unknown, _progress: unknown, _admission: unknown, _route: unknown, guidance: unknown, _temporary: unknown, folder: unknown) => {
    calls.push({ opts: opts as DispatchOptions, prompt: _prompt as string, guidance: guidance as string | undefined, folder: folder as string });
    return _thread;
  };
  return { manager, store, calls };
}
const occurrences = (whole: string, part: string) => whole.split(part).length - 1;

test("invalid selections refuse before a thread or worker exists", { timeout: 5000 }, async () => {
  const { manager, store, calls } = harness();
  const invalid: Array<[unknown, string, RegExp]> = [
    [[], "reviewer", /non-empty list/], ["Reviewer I", "reviewer", /non-empty list/],
    [["Reviewer I", 3], "reviewer", /non-empty list/],
    [["Other reviewer"], "reviewer", /Unknown review perspective/],
    [["CN"], "reviewer", /Unknown review perspective/],
    [null, "reviewer", /non-empty list/],
    [{ name: "Reviewer I" }, "reviewer", /non-empty list/],
    [["Security reviewer", "Security reviewer"], "reviewer", /Duplicate/],
    [["Reviewer I", "Security reviewer"], "reviewer", /one-item/],
    [["Security reviewer", "Reviewer I"], "reviewer", /one-item/],
    [["Test-quality and structure reviewer", "Security reviewer"], "reviewer", /one-item/],
    [["Reviewer I"], "adversarial", /requires thread type reviewer/],
    [["Reviewer I"], "general", /requires thread type reviewer/],
    [["Reviewer I"], "implementer", /requires thread type reviewer/],
  ];
  for (const [reviewPerspectives, type, error] of invalid) {
    await assert.rejects(manager.dispatch({ ...base, type: type as "reviewer", reviewPerspectives }, ctx, undefined), error);
    assert.equal(store.threads.size, 0);
    assert.equal(calls.length, 0);
  }
  assert.equal(validateReviewPerspectives(["Security reviewer", "Prose reviewer"], "reviewer")?.length, 2);
  assert.deepEqual(validateReviewPerspectives(["Test-quality and structure reviewer"], "reviewer"), ["Test-quality and structure reviewer"]);
});

test("every missing, unreadable, or blank required file refuses before thread creation", { timeout: 5000 }, async () => {
  const required = [REVIEW_COMMON_POLICY_DOC, REVIEW_IMPLEMENTATION_INPUT_DOC, REVIEW_NL_DOC, REVIEW_CB_DOC];
  for (const file of required) {
    for (const failure of ["missing", "unreadable", "blank"] as const) {
      const { manager, store, calls } = harness((path) => {
        if (path === file) {
          if (failure === "blank") return " \n\t";
          throw Object.assign(new Error(failure === "missing" ? "ENOENT" : "EACCES"), { code: failure === "missing" ? "ENOENT" : "EACCES" });
        }
        return readFileSync(path, "utf8");
      });
      await assert.rejects(manager.dispatch({ ...base, reviewPerspectives: ["Non-local logic defect reviewer", "Consumer contract break reviewer"] }, ctx, undefined), (error: Error) => {
        assert.match(error.message, new RegExp(file.split("/").at(-1)!.replace(".", "\\.")));
        assert.match(error.message, failure === "blank" ? /empty after whitespace trimming/ : failure === "missing" ? /ENOENT/ : /EACCES/);
        return true;
      });
      assert.equal(store.threads.size, 0);
      assert.equal(calls.length, 0);
    }
  }
});

test("selected guidance reaches the worker system blocks in selection order, once per file", { timeout: 5000 }, async () => {
  const common = readFileSync(REVIEW_COMMON_POLICY_DOC, "utf8").trim()
    .replaceAll("<installed-writing-checker>", WRITING_CHECKER)
    .replaceAll("<installed-writing-guidance>", WRITING_GUIDANCE_DOC);
  const input = readFileSync(REVIEW_IMPLEMENTATION_INPUT_DOC, "utf8").trim();
  for (const selected of [["Reviewer I"], ["Consumer contract break reviewer", "Non-local logic defect reviewer"], ["Unreported failure reviewer"]] as const) {
    const { manager, calls } = harness();
    await manager.dispatch({ ...base, reviewPerspectives: [...selected] }, ctx, undefined);
    assert.equal(calls.length, 1);
    const expected = [common, input, ...selected.map((name) => readFileSync(REVIEW_PERSPECTIVES.find((role) => role.name === name)!.file, "utf8").trim())].join("\n\n");
    assert.equal(calls[0]!.guidance, expected);
    const blocks = workerSystemPromptBlocks(true, true, calls[0]!.guidance, [], calls[0]!.folder);
    assert.deepEqual(blocks, [workerPreamble(true, true), changeGuidance(undefined, true), expected]);
    assert.equal(occurrences(blocks.join("\n\n"), REVIEWER_CHARTER.trim().slice(0, 22)), 1);
    assert.equal(occurrences(expected, "## Common review policy"), 1);
    assert.equal(occurrences(expected, "## Implementation-review inputs"), 1);
    assert.equal(occurrences(expected, "### Implementation design quality"), 1);
    assert.ok(expected.indexOf("### Implementation design quality") > expected.indexOf("## Common review policy"));
    for (const name of selected) {
      assert.equal(occurrences(expected, `# ${name}\n`), 1);
      assert.ok(expected.indexOf("### Implementation design quality") < expected.indexOf(`# ${name}\n`));
      const charter = readFileSync(REVIEW_PERSPECTIVES.find((role) => role.name === name)!.file, "utf8");
      assert.ok(charter.indexOf("**Charter.**") < charter.indexOf("**Design-quality questions**"));
      assert.ok(charter.indexOf("**Design-quality questions**") < charter.indexOf("**Examples of useful evidence**"));
    }
    // These independent duties fail when the source is lost, even if both generated copies agree.
    assert.match(expected, /In a Slate action with an open change, write the checker diff only in the supplied action folder\./);
    assert.match(expected, /Otherwise, use a private operating-system temporary folder outside the checkout\./);
    assert.match(expected, /Delete only your own diff after use\./);
    assert.equal(occurrences(expected, "write the checker diff only"), 1);
    const openRules = changeGuidance("change-20261008T000000Z-00000000000000000000000000000000", true)!;
    const noChangeRules = changeGuidance(undefined, true);
    assert.match(openRules, /Put the diff in the supplied action folder\./);
    assert.match(openRules, /Delete the diff before finishing/);
    assert.match(noChangeRules, /Put the diff in a private operating-system temporary folder outside the checkout/);
    assert.match(noChangeRules, /Delete the diff and its private folder after use\./);
    assert.equal(calls[0]!.opts.task, base.task);
    assert.equal(calls[0]!.prompt, "Time limit: 30 minutes. At the limit, this action fails and Slate cancels running scripts. You have up to five more minutes to check the work and report.\n\n" + base.task);
    assert.doesNotMatch(calls[0]!.prompt, /research[- ]log|implementer[- ]report|slate-changes\//i);
    const reviewRules = readFileSync(new URL("../docs/review-rules.md", import.meta.url), "utf8");
    assert.match(reviewRules, /The supplied action temporary folder permits only the reviewer's own writing-checker diff and adds no reviewer input\./);
    assert.match(reviewRules, /A reviewer never lists tmp\/ or reads another action's folder\./);
    assert.deepEqual(implementationInputProblems(blocks.join("\n\n")), []);
    assert.doesNotMatch(expected, /may read.*(?:research log|another action)|only.*tracked-range bytes/);
    assert.match(expected, /A design concern is a finding only when evidence links it to a concrete adverse effect/);
    assert.match(expected, /These questions change no trigger, boundary, reviewer count, merge rule, gate, or user authority/);
    assert.match(expected, /Designs provide context, not correctness proof or a duty to repeat whole-design review/);

    assert.equal(occurrences(expected, "Review the range independently first, then check facts in any supplied implementation map."), selected[0] === "Reviewer I" ? 1 : 0);
    if (selected[0] === "Reviewer I") assert.match(expected, /does not absorb an absent specialist charter/);
    if (selected[0] === "Consumer contract break reviewer") {
      assert.match(expected, /record written by the review base and read by the candidate/);
      assert.match(expected, /first run, a repeat run, an interrupted run and a restart/);
    }
    if (selected[0] === "Unreported failure reviewer") {
      assert.match(expected, /Can a fallback, retry, default, partial result, ignored status, or unchecked effect appear to be full success\?/);
      assert.match(expected, /These are examples, not required checks or artifacts/);
    }
  }
});

const neutralOwner = "## Implementation-review inputs";
const neutralPrefix = neutralOwner + "\n\nRound.";
const neutralInput = neutralPrefix + "\n\nRed.";
const neutralDuties = [["round", "Round."], ["red", "Red."]] as const;

async function dispatchInput(source: string) {
  const { manager, calls } = harness((file) =>
    file === REVIEW_IMPLEMENTATION_INPUT_DOC ? source : readFileSync(file, "utf8"));
  await manager.dispatch({ ...base, reviewPerspectives: ["Reviewer I"] }, ctx, undefined);
  assert.equal(calls.length, 1);
  return workerSystemPromptBlocks(true, true, calls[0]!.guidance, [], calls[0]!.folder).join("\n\n");
}

test("delivered input comparison rejects different prose of equal length", { timeout: 5000 }, async () => {
  const different = neutralPrefix + "\n\nTan.";
  assert.notEqual(different, neutralInput);
  assert.equal(Buffer.byteLength(different), Buffer.byteLength(neutralInput));
  assert.deepEqual(implementationInputProblems(await dispatchInput(neutralInput), neutralInput, neutralDuties), []);
  assert.deepEqual(implementationInputProblems(await dispatchInput(different), neutralInput, neutralDuties), [
    neutralOwner + ": prose", "red",
  ]);
});

test("delivered input comparison rejects changed block types and non-plain headings", { timeout: 5000 }, async () => {
  const quoteText = neutralPrefix + '\n\n[["paragraph","Red."]]';
  const cases = [
    [neutralPrefix + "\n\n> Red.", "blocks", quoteText],
    [neutralInput + "\n\n  ## Shade", "plain-heading", neutralInput],
  ] as const;
  for (const [source, reason, expected] of cases) {
    const accepted = reason === "blocks" ? expected : expected + "\n\n## Shade";
    assert.deepEqual(implementationInputProblems(await dispatchInput(accepted), expected, neutralDuties), []);
    const problems = implementationInputProblems(await dispatchInput(source), expected, neutralDuties);
    assert.ok(problems.includes(neutralOwner + ": " + reason), reason + ": " + source);
    assert.ok(problems.includes("red"), "missing red duty: " + source);
  }

  const pale = neutralPrefix + "\n\nPale red.";
  assert.deepEqual(implementationInputProblems(await dispatchInput(neutralPrefix + "\n\nPale\nred."), pale), []);
  assert.ok(implementationInputProblems(await dispatchInput(neutralPrefix + "\n\nPale  \nred."), pale)
    .includes(neutralOwner + ": blocks"), "paragraph hard break");

  const moved = neutralPrefix + "\n\n  ## Shape\n\nRed.";
  const repeated = neutralInput + "\n\n  " + neutralOwner + "\n\nBlue.";
  for (const [source, label] of [[moved, "heading inside input"], [repeated, "repeated input owner"]] as const) {
    assert.ok(implementationInputProblems(await dispatchInput(source), neutralInput)
      .includes(neutralOwner + ": plain-heading"), label);
  }

  const ending = "\n\nBlue.";
  assert.ok(implementationInputProblems(await dispatchInput(neutralPrefix + "\n\n> Red." + ending), quoteText + ending)
    .includes(neutralOwner + ": blocks"), "interior quoted paragraph");
  assert.deepEqual(implementationInputProblems(await dispatchInput(neutralPrefix + "\n\nPale\nred." + ending), pale + ending), []);
  assert.ok(implementationInputProblems(await dispatchInput(neutralPrefix + "\n\nPale  \nred." + ending), pale + ending)
    .includes(neutralOwner + ": blocks"), "interior paragraph hard break");
});

test("production loader preserves whole input for block comparison and plain-heading validation", () => {
  const input = readFileSync(REVIEW_IMPLEMENTATION_INPUT_DOC, "utf8");
  const marker = "implementation input boundary";
  const deliver = (source: string) => loadImplementationReviewGuidance(["Reviewer I"], (file) =>
    file === REVIEW_IMPLEMENTATION_INPUT_DOC ? source : readFileSync(file, "utf8"));
  const frame = deliver(marker).split(marker);
  assert.equal(frame.length, 2);
  const [prefix, suffix] = frame as [string, string];
  const isolated = (delivered: string) => {
    assert.ok(delivered.startsWith(prefix) && delivered.endsWith(suffix));
    return delivered.slice(prefix.length, delivered.length - suffix.length);
  };
  assert.deepEqual(wholeImplementationInputProblems(isolated(deliver(input))), []);
  assert.deepEqual(wholeImplementationInputProblems(isolated(deliver(neutralInput)), neutralInput), []);
  for (const source of ["Blue.\n\n" + neutralInput, neutralInput + "\n\n## Shade\n\nBlue."]) {
    const delivered = deliver(source);
    assert.notEqual(delivered, deliver(neutralInput));
    assert.deepEqual(implementationInputProblems(delivered, neutralInput), []);
    assert.deepEqual(wholeImplementationInputProblems(isolated(delivered), neutralInput), ["implementation-whole-input"], source);
  }
  assert.deepEqual(wholeImplementationInputProblems(isolated(deliver(neutralPrefix)), neutralInput),
    ["implementation-whole-input"], "shorter input");
  assert.deepEqual(implementationInputProblems(deliver(neutralInput + "\n\n## Shade"), neutralInput), []);
  for (const heading of ["## Pale\\-Blue", "## &#00000000000083;hade", "> ## Shade"]) {
    const delivered = deliver(neutralInput + "\n\n" + heading + "\n\nBlue.");
    assert.ok(implementationInputProblems(delivered, neutralInput).includes(neutralOwner + ": plain-heading"), heading);
  }
  const encodedOwner = "## &#00000000000073;mplementation-review inputs\n\nRound.\n\nRed.";
  assert.ok(implementationInputProblems(deliver(encodedOwner), neutralInput)
    .includes(neutralOwner + ": plain-heading"), "encoded input owner");

  const repeatedOwners = [
    ["## &#00000000000073;mplementation-review inputs", "trailing entity input owner"],
    ["## Implementation\\-review inputs", "trailing escaped input owner"],
    ["> " + neutralOwner, "trailing quoted input owner"],
  ] as const;
  for (const [heading, label] of repeatedOwners) {
    const delivered = deliver(neutralInput + "\n\n" + heading + "\n\nBlue.");
    assert.ok(implementationInputProblems(delivered, neutralInput).includes(neutralOwner + ": plain-heading"), label);
  }
});

test("non-plain headings fail even in a reviewer charter outside the input", () => {
  const charter = "# Palette\n\n## Colors\n\n- Blue.\n- Red.\n\n";
  for (const role of REVIEW_PERSPECTIVES) {
    assert.deepEqual(implementationInputProblems(loadImplementationReviewGuidance([role.name])), [], role.name);
    const deliver = (heading: string) => loadImplementationReviewGuidance([role.name], (file) => {
      if (file === REVIEW_COMMON_POLICY_DOC) return "Blue.";
      if (file === REVIEW_IMPLEMENTATION_INPUT_DOC) return neutralInput;
      assert.equal(file, role.file);
      return charter + heading;
    });
    assert.deepEqual(implementationInputProblems(deliver("## Shade"), neutralInput), [], role.name);
    assert.ok(implementationInputProblems(deliver("## **Shade**"), neutralInput)
      .includes(neutralOwner + ": plain-heading"), role.name);
  }
});

test("list and quote prose allow soft wraps but retain structure", () => {
  const input = "> 1. Parent\n>    - Nested item\n>    - Second item\n> 2. Other item";
  const wrapped = input.replace("Nested item", "Nested\n>      item");
  assert.notEqual(wrapped, input);
  assert.ok(sameBlocks(formBlocks(input), formBlocks(wrapped)));
  for (const mutant of [
    wrapped.replace("Nested\n", "Nested  \n"),
    input.replace("- Nested", "+ Nested"),
    input.replace("2. Other", "22. Other"),
    input.replace("   - Nested", "- Nested"),
  ]) {
    assert.notEqual(mutant, input);
    assert.ok(!sameBlocks(formBlocks(input), formBlocks(mutant)));
  }
});

test("all twelve perspectives keep the shared input and only Reviewer I receives map order", () => {
  const input = readFileSync(REVIEW_IMPLEMENTATION_INPUT_DOC, "utf8").trim();
  const order = "Review the range independently first, then check facts in any supplied implementation map.";
  for (const role of REVIEW_PERSPECTIVES) {
    const guidance = loadImplementationReviewGuidance([role.name]);
    assert.equal(occurrences(guidance, input), 1);
    assert.equal(occurrences(guidance, order), role.name === "Reviewer I" ? 1 : 0);
  }
});

test("omitted selection preserves the manual route without automatic policy", { timeout: 5000 }, async () => {
  const { manager, calls, store } = harness(() => { throw new Error("manual dispatch must not read review files"); });
  await manager.dispatch(base, ctx, undefined);
  assert.equal(store.threads.size, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.guidance, undefined);
  assert.deepEqual(workerSystemPromptBlocks(true, true, calls[0]!.guidance, []), [workerPreamble(true, true)]);
  assert.doesNotMatch(workerSystemPromptBlocks(true, true, calls[0]!.guidance, []).join("\n"), /Implementation design quality|Design-quality questions/);
});
