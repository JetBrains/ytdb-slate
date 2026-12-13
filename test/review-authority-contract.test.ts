import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { REVIEW_RI_DOC } from "../extension/paths.ts";

const read = (file: string) => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const reviews = read("docs/review-rules.md");
const workflow = read("docs/track-workflow.md");
const records = read("docs/change-records.md");
const maps = read("docs/maps.md");
const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
const once = (source: string, rule: string) => normalize(source).split(normalize(rule)).length === 2;

test("both approval owners require the user before repair at every severity", () => {
  const confirmation = "At every severity, obtain user design-update approval before a fix adds goals or non-goals, or changes approved guarantees, assumptions or reasoning. Without approval, stop that repair. Record the decision in the owning research log. Existing waiver, deferral and scope routes do not bypass termination.";
  const ordered = "2. Separately, at every severity, obtain user approval before applying a fix that adds a goal or non-goal, or changes an approved guarantee, assumption or reasoning. Use the Confirmation gate design-update approval, not a new escalation event. Without approval, stop that repair. Record the decision in the owning research log. Use existing waiver, deferral or scope routes without bypassing termination.";
  const five = "Five cases require a user decision: a waiver, a scope exception, a pre-existing defect, lowering a blocker, and an implementation-level finding without a recommended fix.";
  const accepts = (w: string, r: string, [confirm, count, second, third, first]: readonly [string, string, string, string, string] = [
    confirmation, five, ordered, "3. Apply recommended fixes", "1. Route the five mandatory user cases before automatic repair.",
  ]) => once(w, confirm) && once(w, count) && once(r, second)
    && r.indexOf(second) < r.indexOf(third) && once(r, first);
  assert.ok(accepts(workflow, reviews));
  const expected = ["Red.", "Round.", "Blue.", "Green.", "Square."] as const;
  const review = "Square. Blue. Green.";
  assert.ok(accepts("Red. Round.", review, expected));
  assert.equal(accepts("Round.", review, expected), false, "workflow confirmation");
  assert.equal(accepts("Red. Round.", "Square. Green.", expected), false, "review confirmation");
  assert.ok(accepts(workflow + "\nUnrelated appendix.", reviews));
  assert.ok(once(reviews, "never lower it because a design approved the behavior"));
  assert.ok(once(reviews, "Record design-level triage with the finding identifier in the owning research log, without adding a finding field."));
  assert.ok(once(workflow, "Record every design-level change in the design update or track package."));
});

test("access delegation and checker readers agree with role-limited map inputs", () => {
  const readerRules = [
    "Read this reference only when assigned to write or compose a map or to check authorized map content.",
    "Design adversaries check baseline facts after independent review.",
    "Reviewer I checks supplied implementation facts after independent range review.",
    "Agentic fix gates check only fixer-selected statements and related questions.",
    "Specialists and user-review fix-range gates get no implementation map.",
    "Stuck-fix consultations get no separate map input.",
    "Questions are map content, not implementer reasoning.",
    "Partial recipients receive only questions tied to supplied statements.",
    "A separate question list grants no wider access.",
  ];
  const inputRules = [
    "It reviews independently before checking baseline facts.",
    "Only Reviewer I receives an implementation map.",
    "The fixer names the map statements its fix relies on.",
    "The orchestrator passes them unread to the agentic fix gate.",
    "A user-review fix-range gate receives no map statements.",
    "Questions follow authorized map inputs.",
    "Partial recipients receive only questions tied to supplied statements.",
    "No separate list expands access.",
  ];
  const accepts = (m: string, r: string, readers = readerRules, inputs = inputRules) =>
    readers.every((rule) => once(m, rule)) && inputs.every((rule) => once(r, rule));
  assert.ok(accepts(maps, reviews));
  const readers = Array.from({ length: 9 }, (_, index) => `Color ${index}.`);
  const inputs = Array.from({ length: 8 }, (_, index) => `Shape ${index}.`);
  const m = readers.join(" "), r = inputs.join(" ");
  assert.ok(accepts(m, r, readers, inputs));
  for (const rule of readers) assert.equal(accepts(m.replace(rule, ""), r, readers, inputs), false, rule);
  for (const rule of inputs) assert.equal(accepts(m, r.replace(rule, ""), readers, inputs), false, rule);
  for (const source of [workflow, records]) {
    assert.match(source, /Reviewer access.*\[review-rules.md\]\(review-rules.md\) § Reviewer input contract/);
    assert.doesNotMatch(source, /Exclude their references and contents from reviewer inputs|approved standalone design remains available to its required design reviewers/);
  }
  assert.match(read("docs/recursive-workflow.md"), /Use \[change-records.md\]\(change-records.md\) § Design authority and privacy/);
  assert.ok(once(workflow, "An empty set adds no map reviewer."));
  assert.ok(once(readFileSync(REVIEW_RI_DOC, "utf8"), "Review the range independently first, then check facts in any supplied implementation map."));
});

test("map prohibition survives in authority and delivered shared input", () => {
  const rule = "Without map authorization, do not read or seek an implementation map, including its question list.";
  const input = read("docs/review-implementation-input.md");
  const accepts = (authority: string, delivered: string, expected = rule) => once(authority, expected) && once(delivered, expected);
  assert.ok(accepts(reviews, input));
  assert.ok(accepts("Red.", "Red.", "Red."));
  assert.equal(accepts("Blue.", "Red.", "Red."), false, "authority");
  assert.equal(accepts("Red.", "Blue.", "Red."), false, "delivered");
  assert.ok(accepts(reviews + "\nUnrelated appendix.", input));
});

test("fixer dispatch, response and coverage expose their duties", () => {
  assert.ok(once(reviews, "It re-reads affected source and names the map statements its fix relies on."));
  assert.ok(once(workflow, "names any map statements its fix relies on and ends with approximate counted lines"));
  const coverage = workflow.split("## Review coverage\n\n")[1]!.split("\n### ")[0]!;
  const pointer = "Use [review-rules.md](review-rules.md) § Reviewer input contract.";
  assert.ok(once(coverage, pointer));
  assert.equal(once("Blue.", "Red."), false, "coverage pointer occurrence");
});

test("all review dispatch routes preserve the input authority and unread checking reference", () => {
  for (const rule of [
    "Manual reviews use this input contract, the common policy and applicable charter. Name [maps.md](maps.md) in authorized map-checking tasks without reading it.",
    "Supply stage-authorized inputs under § Reviewer input contract. Name the map reference in authorized checking tasks without reading it.",
    "diff and authorized designs and map statements under § Reviewer input contract. Name the map reference for checking without reading it.",
    "Supply applicable approved designs under § Reviewer input contract.",
  ]) assert.ok(once(reviews, rule), rule);
  assert.ok(once(workflow, "Stuck-fix consultation uses [review-rules.md](review-rules.md) § Reviewer input contract: applicable approved designs, intact episodes, no separate risk record or area proof."));
});
