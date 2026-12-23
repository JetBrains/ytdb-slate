import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { readWorkflowRules } from "../verification/workflow-rule-reader.ts";

const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

test("the document owners state the internal record and conversation duties exactly", () => {
  const { rules } = readWorkflowRules(process.cwd());
  const expected = [
    ["track-workflow", "tw-design-presentation", [
      "Present an approved high-level design before and after the track.",
      "Omit the before phase only when approval state covers the track design.",
      "Approval state is the last approved design plus recorded changes that need no approval.",
      "Omit the after presentation when implementation did not change the design.",
      "Do not skip the track review.",
      "Follow `track-workflow.md::tw-subject-comparison` for design updates.",
      "Apply the self-contained message test in [Confirmation gate](#confirmation-gate).",
      "When no approved high-level design exists, neither presentation applies.",
      "A material deviation instead follows [blast-radius.md](blast-radius.md) § Halt and focus re-derivation.",
    ]],
    ["track-workflow", "tw-subject-explanation", [
      "The orchestrator alone explains the full meaning of the design, current behavior and delivered behavior to the user.",
      "Read and assess the relevant records first.",
      "Use your own words and forms.",
      "Never present a record word for word.",
      'Use "design" for the proposed solution, "current behavior" for the baseline and "delivered behavior" for the result.',
      "State the required design content: every goal, non-goal, guarantee, decision, risk and open question.",
      "Omit only other details that the user needs neither for meaning nor for a decision.",
    ]],
    ["track-workflow", "tw-subject-comparison", [
      "Present the design, plan and delivered behavior fully once.",
      "Present current behavior fully once when a baseline map is supplied.",
      "Base delivered behavior on the implementation map when one is supplied.",
      "For later presentations, compare with the last one shown to the user, or else the last approved or accepted one.",
      "Keep internal revisions distinct from presentations.",
      "State only changes, including every addition, change or removal to the required design content.",
      "Add only the context needed to understand a change.",
      "If unchanged, give one short no-change sentence.",
      "Neither presentation nor a no-change statement grants approval.",
      "Give a full recap on request.",
    ]],
    ["track-workflow", "tw-explanation-rule", [
      "The orchestrator gives this explanation when first presenting a problem, finding, investigation result, solution, design update or decision request to the user.",
      "Skip the explanation for a status line, a confirmation or a statement that nothing changed.",
      "Apply this rule to a new decision in a confirmation or confirmation request.",
      "In approval and acceptance messages, apply this rule only to those subjects when they are new or changed.",
      "In a track or change package, put each explanation after the package in the same message.",
      "Read the relevant source or evidence first.",
      "Make each scenario and block of pseudocode match that evidence.",
      "A summary table may accompany the explanation but never replaces it.",
      "Keep each step from cause to effect even in short text.",
      "The explained behavior determines the length.",
      "Before sending, check that a reader who knows software but not this project can explain why each problem occurs without a further question.",
      "If you present a solution, check that the reader can also explain how it prevents the problems it addresses.",
      "Also apply the self-contained message test in [Confirmation gate](#confirmation-gate).",
      "In later presentations, apply this rule to each changed subject.",
      "Give the changed steps and enough context to understand them on their own.",
      "Follow `track-workflow.md::tw-subject-comparison` for changes and recaps.",
      "If the user explicitly asks for a shorter explanation, skip this rule for that message only.",
      "All other rules for user messages still apply.",
      "Use this order within the explanation, after any required opening.",
      "Omit a part only when its subject does not apply.",
      "Do not invent a problem, solution or decision to fill a part.",
      "1. Normal behavior.",
      "   Show how the affected part normally works in numbered steps before naming any problem.",
      "   Refer to those steps later in the explanation.",
      "2. Facts.",
      "   State each fact about existing code, a library or another program that a problem depends on.",
      "   Give each fact its own statement.",
      "3. Problems.",
      "   Give one scenario per problem.",
      "   State the starting condition, the events in order and the wrong result someone can observe.",
      "   State whether an ordinary user action, another component or only a fault can cause that sequence.",
      "4. Behavior comparison.",
      "   Put current behavior beside proposed behavior.",
      "   Use the same form for both.",
      "5. Cause.",
      "   Explain what produces each wrong result.",
      "   If an earlier repair failed, explain why it left the cause in place.",
      "6. Coverage.",
      "   For each rule in the solution, state which problems it prevents and which it does not prevent.",
      "7. Unchanged behavior.",
      "   State which relevant behavior stays the same under the proposal.",
      "8. Decisions.",
      "   Give the current behavior for each decision.",
      "   Follow `track-workflow.md::tw-user-request`.",
    ]],
    ["track-workflow", "tw-user-request", [
      "When the orchestrator asks the user for a decision, approval, acceptance or information, the message answers these questions in plain words and any order.",
      "Omit a question only when it does not apply.",
      "Invent no option and state relevant unknowns.",
      "Put an identifier or workflow term only after its plain description, and explain the term at first use.",
      "A required track label may stand as a heading when the first sentence after it describes the work.",
      "1. Which work does the request concern?",
      "2. What happened, and why is the answer needed now?",
      "3. What is the current state, including committed work, whether that work is safe to keep and what does not work?",
      "4. What does each option mean, what approved content does it change, and what follows for product behavior, remaining work, later approvals and other planned work?",
      "5. If the evidence supports one, which option does the orchestrator recommend, and why?",
      "6. How does the user reply?",
    ]],
    ["user-notes", "un-escalation-wording", [
      "The orchestrator words each escalation under `track-workflow.md::tw-user-request`.",
      "For an option below, give its meaning and its effect in the actual case.",
      "In this list, a repair attempt is one ordinary round, and an extra analysis is one stuck-fix consultation.",
      "- Redesign: stop repairing the current approach and plan a different one, which the user approves before more code is written.",
      "- Waive: leave the named defect unrepaired and accept its effect.",
      "- Split: continue the repair as smaller repair tasks, each with its own repair attempts and extra analysis.",
      "- Accept the regression: keep the repair together with the new defect that it caused.",
      "- Holistic solution: one repair plan for the full requirement, which adds no repair attempts by itself.",
      "- Confirm the lowering: give the defect a lower severity, so the rules for that severity apply.",
      "- Keep the blocker: require a repair or a waiver of the defect before acceptance.",
      "- Accept the amendment: change the approved design to fix the flaw that the extra analysis found.",
      "- Override with a reason: keep the approved design despite the extra analysis and record why.",
      "- Grant another consultation: allow one more extra analysis of the failed repairs, which adds no repair attempt.",
    ]],
    ["track-workflow", "tw-record-disclosure", [
      "The high-level design, baseline map, implementation map, research log, observation files and episode records are orchestrator tools.",
      "Only the orchestrator informs the user.",
      "Unless the user asks, do not mention the design or map records, who writes them or how they are drafted, stored, versioned or hashed.",
      "For review and decision requests, explain the subject and its consequences without naming or locating these three records.",
      "For other artifacts, name and locate the artifact under review and explain a needed artifact at first use in each session.",
      "Keep no explanation-history register across handoffs.",
    ]],
    ["track-workflow", "tw-record-request", [
      "Answer a direct question about a design or map record truthfully and answer only what the user asks.",
      "Give the exact file or the local path that opens it only on an explicit request to locate, open or receive the file.",
      "Ask which file the user wants when several fit.",
      "Say when none exists or is available.",
      "Never substitute a different file.",
      "Access does not replace the explanation, grant approval, authorize publication or add delivery history.",
    ]],
    ["track-workflow", "tw-candidate-replacement", [
      "If an answer changes required design content, assign a worker to prepare a separate candidate and supply the comparison design.",
      "Explain what changed while leaving the stored design unchanged.",
      "A review request that withholds approval does not authorize replacement.",
      "At the existing gate, validation or approval of the explained changes authorizes replacement with that exact candidate.",
      "Use the safe write rules in [change-records.md](change-records.md).",
      "Record approval only after the stored design matches the approved content.",
      "Keep validation separate from final approval when both apply.",
    ]],
    ["track-workflow", "tw-change-close", [
      "After delivery and verified owning-log accounting, or on abandonment at any stage, the orchestrator waits for success or complete recovery of every record write.",
      "It then sends `slate_change close` in a later message.",
    ]],
    ["track-workflow", "tw-archive-offer", [
      "On abandonment, first offer the working records for archival without listing the design or maps or giving their paths.",
      "On explicit request, provide the working records under `track-workflow.md::tw-record-request`.",
    ]],
    ["track-workflow", "tw-current-duties", [
      "Current conversation duties apply in every orchestrator session, including a resumed change.",
    ]],
    ["track-workflow", "tw-current-writer-rules", [
      "For an assigned design or map, the worker follows the current [design](design-format.md) or [map](maps.md) reference.",
      "Current writer rules do not create a new assignment, change edit permissions or alter existing records or approvals.",
    ]],
    ["writing-guidance", "writing-internal-scope", [
      "Apply all ten writing requirements to internal designs and maps.",
      "They also cover documents, code comments, package drafts, README text, pull request and commit text, issues, review comments, release notes and user messages.",
      "Research logs, worker task text and this repository's own agent instruction file are excluded from those requirements.",
      "A high-level design is governed prose even while it lives inside an otherwise excluded research log.",
      "The separate current-state documentation rule covers the agent instruction file as stated above.",
    ]],
    ["delivery-packages", "pkg-reference-privacy", [
      "Apply `track-workflow.md::tw-record-disclosure` to every package reference.",
    ]],
    ["recursive-workflow", "recursive-acceptance-references", [
      "Show child-evidence and delivery references only when the decision needs them.",
      "Follow `track-workflow.md::tw-record-disclosure`.",
    ]],
    ["user-notes", "notes-package-references", [
      "Show record and diff references only when a decision needs them.",
      "Follow `track-workflow.md::tw-record-disclosure`.",
    ]],
  ] as const;
  for (const [file, id, lines] of expected) {
    const rule = rules.get(id);
    assert.equal(rule?.path, `docs/${file}.md`, id);
    assert.equal(rule?.body.toString(), lines.join("\n") + "\n", id);
  }
});
const duties: Record<string, string[]> = {
  "track-workflow.md": [
    "Omit the before phase only when approval state covers the track design.",
    "Approval state is the last approved design plus recorded changes that need no approval.",
    "Present the design, plan and delivered behavior fully once.",
    "Present current behavior fully once when a baseline map is supplied.",
    "The orchestrator alone explains the full meaning of the design, current behavior and delivered behavior to the user.",
    "Use your own words and forms.",
    "Omit only other details that the user needs neither for meaning nor for a decision.",
    "For later presentations, compare with the last one shown to the user, or else the last approved or accepted one.",
    "State only changes, including every addition, change or removal to the required design content.",
    "If unchanged, give one short no-change sentence.",
    "Neither presentation nor a no-change statement grants approval.",
    "Give a full recap on request.",
    "Which work does the request concern?",
    "For other artifacts, name and locate the artifact under review and explain a needed artifact at first use in each session.",
    "Keep no explanation-history register across handoffs.",
    "Put all open decisions in one section with separate choices for each decision.",
    "present a short plan for approval of behavior, scope, and necessary user choices.",
    "chooses the split without approval.",
    "Announce each added track and its reason, then complete its applicable gates.",
    "The announcement authorizes neither a scope exception nor a changed design.",
    "Lead each request with one recommended outcome and its reason.",
    "List the other allowed outcomes and their consequences.",
    "Let the user accept or reject each fix separately. Keep one commit per fix.",
    "A single-track change sends one change package without a track name and asks only final acceptance.",
    "Show references only for decisions.",
    "Follow [review-rules.md](review-rules.md) § Findings and output for severity, required fixes, minor dispositions, and moot or rejected findings in both review phases.",
  ],
  "delivery-packages.md": [
    "Lead with the track or change intention.",
    "Keep failed checks, unmet targets, missing measurements, and known limits that affect acceptance visible.",
    "Show names, finding details, and accounting references only when a decision needs them.",
    "The package asks for blocking track acceptance for every code track in a multi-track change, regardless of proved areas.",
    "Final change acceptance remains separate.",
    "A single-track change sends one completion message using the change package.",
    "Use no track name and ask only for final change acceptance.",
    "Do not send a separate track package.",
    "Keep a no-advice result only in the research log and omit the field.",
    "Link the diff only when a decision needs it.",
    "Disclose merge state and unmerged dependencies when acceptance needs them.",
    "Report delivery state only when a decision needs it.",
    "Show record and range references only when a decision needs them.",
  ],
  "user-notes.md": [
    "- the action to take. - when the action will happen. - its effect on other work.",
    "Show identifiers and internal routes only when a decision needs them.",
    "Keep repeated post-drain cycles internal until escalation needs a choice.",
    "Only the owning research log carries the ignored-finding index.",
    "Do not copy routine minor findings, dispositions, or reasons to pull requests or delivery records.",
    "A mandatory exception still discloses the information its decision needs.",
    "A single-track change sends one change package without a track name and asks only final acceptance.",
    "Show record and diff references only when a decision needs them.",
    "A single-track change sends no separate track package.",
  ],
  "pr-publishing.md": [
    "Author and maintain it without presenting it for approval.",
    "With a high-level design, create it after final design approval.",
    "Ask for ready-for-review permission.",
    "Keep commits, accounting, and the ignored-finding index in the owning research log.",
    "The behavior summary replaces presentation of the final description.",
    "The description remains available on request.",
    "Before merge, summarize behavior changes since the previous summary.",
    "Keep the skipped late-area design-gate record visible at final acceptance.",
    "Ask one batch acceptance question with each fix separately selectable.",
    "Report delivery state only when a decision needs it.",
    "Record the observed delivery result and accepted-head comparison only in the owning research log.",
    "Ready status and the merge act supply no missing whole-subtree or root final acceptance.",
  ],
  "configuration.md": [
    "Show the field only when records support advice.",
    "Keep no-advice results in the research log. Never edit routing files.",
  ],
  "model-routing.md": [
    "change package includes its routing field only when records support advice.",
    "offer routing advice before final acceptance only when records support a recommendation.",
    "Keep a no-advice result only in the research log. Do not invent a recommendation.",
  ],
  "context-budget.md": [
    "Its 33,115 portable characters exceed the whole-doctrine ceiling by 5,262.",
  ],
  "change-records.md": [
    "Keep that endpoint in the owning research log.",
    "Show child-range and delivery references only when a decision needs them.",
  ],
  "recursive-workflow.md": [
    "Show child-evidence and delivery references only when the decision needs them.",
    "Keep the change delivery state in the owning research log.",
  ],
  "design-principles.md": [
    "**P15 — Hide workflow details unless needed.**",
    "Show a workflow detail only when a decision or required user action needs it.",
    "**P16 — Present only what the current need requires.**",
    "Presentation grants no approval.",
  ],
};

const unconditionalCopies: Record<string, string[]> = {
  "pr-publishing.md": ["The root final package lists every level delivery.", "Report the delivery state in the next applicable package."],
  "user-notes.md": ["The package references those records and the diff.", "A single-track change uses the combined package"],
  "delivery-packages.md": ["Reference those owning records and accepted ranges.", "A design package distinguishes merged levels from every level waiting for merge", "Report the delivery state in the next applicable package."],
  "track-workflow.md": ["Intermediate packages reference those sources", "Every completed track reaches the user through the track package"],
  "recursive-workflow.md": ["It identifies the approved design, accepted child evidence, and every subtree level delivery.", "Use its § Change package for the root's complete level-delivery list."],
  "change-records.md": ["Record that exact endpoint in the final package.", "Its package references accepted child ranges and level deliveries in aggregate."],
};

const omitsAll = (text: string, rules: string[]) => rules.every((rule) => !text.includes(rule));
const includesAll = (text: string, rules: string[]) => rules.every((rule) => text.includes(rule));

test("package copies reject unconditional reference and single-track duties", () => {
  for (const [file, forbidden] of Object.entries(unconditionalCopies)) {
    const source = normalize(readFileSync(new URL(`../docs/${file}`, import.meta.url), "utf8"));
    assert.ok(omitsAll(source, forbidden), file);
  }
  assert.equal(omitsAll("Red. Blue.", ["Blue."]), false, "forbidden sample phrase");
  assert.equal(omitsAll("Red.", ["Red.", "Blue."]), false, "one forbidden phrase is present");
});

for (const [file, rules] of Object.entries(duties)) {
  test(`focused decisions preserve each duty in ${file}`, () => {
    const source = normalize(readFileSync(new URL(`../docs/${file}`, import.meta.url), "utf8"));
    assert.ok(includesAll(source, rules));
    if (file === "track-workflow.md") {
      assert.equal(includesAll("Red.", ["Blue."]), false, "missing sample duty");
      assert.equal(includesAll("Red.", ["Red.", "Blue."]), false, "one required phrase is absent");
    }
  });
}
