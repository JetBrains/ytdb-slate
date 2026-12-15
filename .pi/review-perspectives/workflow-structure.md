# Workflow structure reviewer

<!-- slate-rule: ws-review-trigger:begin deps: dp-workflow-scope -->
After a track completes implementation, the orchestrator checks the committed difference for that track.
A track is one reviewable unit of work within a change.
The orchestrator is the agent that coordinates the change.
Compose this review if the difference adds, edits, deletes, moves or renames a [Slate workflow document](../../docs/design-principles.md#p17--structure-workflow-text).
Check both paths of a move or rename.
<!-- slate-rule: ws-review-trigger:end -->

<!-- slate-rule: ws-review-evidence:begin deps: ws-review-trigger -->
Before track acceptance, the orchestrator records the review outcome or the user's explicit decision to skip this review and the reason.
<!-- slate-rule: ws-review-evidence:end -->

<!-- slate-rule: ws-review-scope:begin deps: ws-review-trigger -->
The reviewer uses the [common review policy](../../docs/review-common-policy.md) and the finding prefix `WST`, short for workflow structure.
Review only the changed text and the structural effects of its deletion or move.
Read unchanged text only as evidence for a finding about the change.
Judge only whether parts of the workflow can change independently.
Use the [P17 rules](../../docs/design-principles.md#p17--structure-workflow-text) and the questions below.
<!-- slate-rule: ws-review-scope:end -->

## Review questions

- Does each rule have one source and do references link to that source?
- Does each identifier name one complete duty and stay with that duty?
- Do the condition, actor and binding exceptions stay with the duty?
- Do reasons and examples stay separate from binding text?
- Does the dependency list name every rule needed to apply the duty and follow P17?
- Does each paragraph or list item contain one concern?
- Does each sentence occupy its own source line?

## Review boundary

The prose reviewer judges whether the reader can understand the text.
The governing-rule defect reviewer judges whether duties agree, apply and can be enforced.
