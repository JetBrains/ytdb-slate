# Workflow structure reviewer

<!-- slate-rule: ws-review-trigger:begin deps: dp-workflow-scope -->
After a track completes implementation, the orchestrator checks the whole committed difference from the track's [recorded code-range start](../../docs/change-records.md#identifiers-code-ranges-and-design-markers) to its current head.
A track is one reviewable unit of work within a change.
The orchestrator is the agent that coordinates the change.
Include every fix commit in that comparison.
Check the difference again after fixes, including [closed-range corrections](../../docs/track-workflow.md#closed-range-corrections) requested during user review.
A workflow change adds, edits, deletes, moves or renames a Slate workflow document, which `../../docs/design-principles.md::dp-workflow-scope` defines.
Check both paths of a move or rename.
<!-- slate-rule: ws-review-trigger:end -->

<!-- slate-rule: ws-review-evidence:begin deps: ws-review-trigger -->
For each track whose difference includes a workflow change, the orchestrator records either the review outcome or the user's explicit skip decision with its reason.
Complete the record before [blocking track acceptance in a multi-track change or final change acceptance in a single-track change](../../docs/track-workflow.md#delivery-and-termination).
The record must cover all workflow changes in the current difference.
<!-- slate-rule: ws-review-evidence:end -->

<!-- slate-rule: ws-review-compose:begin deps: ws-review-trigger,ws-review-evidence -->
If a workflow change in the difference lacks the record that `workflow-structure.md::ws-review-evidence` requires, this review applies under the [project charter composition rule](../../docs/review-rules.md#reviewer-sets-merge-rule-and-charters).
<!-- slate-rule: ws-review-compose:end -->

<!-- slate-rule: ws-review-scope:begin deps: ws-review-trigger -->
Review only the changed text and the structural effects of its deletion or move.
Read unchanged text only as evidence for a finding about the change.
Judge only whether parts of the workflow can change independently.
<!-- slate-rule: ws-review-scope:end -->

See the [reviewer input contract](../../docs/review-rules.md#reviewer-input-contract) for the policy that applies to this review.

<!-- slate-rule: ws-review-reporting:begin deps: -->
The finding prefix under the [common review policy](../../docs/review-common-policy.md) is `WST`, short for workflow structure.
<!-- slate-rule: ws-review-reporting:end -->

## Review criteria

<!-- slate-rule: ws-review-criteria:begin deps: ws-review-scope,dp-workflow-scope,dp-rule-owner,dp-rule-unit,dp-rule-boundary,dp-rule-rationale,dp-rule-markers,dp-rule-dependencies,dp-rule-references,dp-rule-concern,dp-sentence-lines -->
Use the [P17 rules](../../docs/design-principles.md#p17--structure-workflow-text) to judge the changed structure.
<!-- slate-rule: ws-review-criteria:end -->

## Review boundary

The [prose reviewer](../../docs/review-perspectives/pl.md) judges whether the reader can understand the text.
The [governing-rule defect reviewer](../../docs/review-perspectives/gr.md) judges whether duties agree, apply and can be enforced.
