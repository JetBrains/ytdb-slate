# Workflow structure reviewer

<!-- slate-rule: ws-review-trigger:begin deps: dp-workflow-scope -->
After a track completes implementation, the orchestrator checks the whole committed difference for that track.
A track is one reviewable unit of work within a change.
The orchestrator is the agent that coordinates the change.
Include every fix commit in that comparison.
Check the difference again after fixes, including [closed-range corrections](../../docs/track-workflow.md#closed-range-corrections) requested during user review.
A workflow change adds, edits, deletes, moves or renames a [Slate workflow document](../../docs/design-principles.md#p17--structure-workflow-text).
Compose this review if the difference includes a workflow change without a recorded review outcome or skip.
Check both paths of a move or rename.
<!-- slate-rule: ws-review-trigger:end -->

<!-- slate-rule: ws-review-evidence:begin deps: ws-review-trigger -->
For each applicable track, the orchestrator records the review outcome or the user's explicit decision to skip this review and the reason.
Record the decision before [blocking track acceptance in a multi-track change or final change acceptance in a single-track change](../../docs/track-workflow.md#delivery-and-termination).
The record must cover all workflow changes in the current difference.
<!-- slate-rule: ws-review-evidence:end -->

<!-- slate-rule: ws-review-scope:begin deps: ws-review-trigger -->
Review only the changed text and the structural effects of its deletion or move.
Read unchanged text only as evidence for a finding about the change.
Judge only whether parts of the workflow can change independently.
<!-- slate-rule: ws-review-scope:end -->

<!-- slate-rule: ws-review-policy:begin deps: ws-review-trigger -->
The reviewer uses the [common review policy](../../docs/review-common-policy.md).
<!-- slate-rule: ws-review-policy:end -->

<!-- slate-rule: ws-review-reporting:begin deps: ws-review-policy -->
The finding prefix is `WST`, short for workflow structure.
<!-- slate-rule: ws-review-reporting:end -->

## Review criteria

<!-- slate-rule: ws-review-criteria:begin deps: ws-review-scope,dp-workflow-scope,dp-rule-owner,dp-rule-unit,dp-rule-boundary,dp-rule-rationale,dp-rule-markers,dp-rule-dependencies,dp-rule-concern,dp-sentence-lines -->
Use the [P17 rules](../../docs/design-principles.md#p17--structure-workflow-text) to judge the changed structure.
<!-- slate-rule: ws-review-criteria:end -->

## Review boundary

The [prose reviewer](../../docs/review-perspectives/pl.md) judges whether the reader can understand the text.
The [governing-rule defect reviewer](../../docs/review-perspectives/gr.md) judges whether duties agree, apply and can be enforced.
