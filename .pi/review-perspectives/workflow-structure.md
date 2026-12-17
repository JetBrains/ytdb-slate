# Workflow structure reviewer

::ws-review-trigger After a track completes implementation, the orchestrator checks the whole committed difference from the track's [recorded code-range start](../../docs/change-records.md#identifiers-code-ranges-and-design-markers) to its current head.
A track is one reviewable unit of work within a change.
The orchestrator is the agent that coordinates the change.
Include every fix commit in that comparison.
Check the difference again after fixes, including [closed-range corrections](../../docs/track-workflow.md#closed-range-corrections) requested during user review.
A workflow change adds, edits, deletes, moves or renames a Slate workflow document, which `../../docs/design-principles.md::dp-workflow-scope` defines.
A workflow change also adds, edits or deletes a dependency list, which `../../docs/design-principles.md::dp-rule-dependencies` defines.
Check both paths of a move or rename.

::ws-review-evidence For each track whose difference includes a workflow change, the orchestrator records either the review outcome or the user's explicit skip decision with its reason.
Complete the record before [blocking track acceptance in a multi-track change or final change acceptance in a single-track change](../../docs/track-workflow.md#delivery-and-termination).
The record must cover all workflow changes in the current difference.

::ws-review-compose If a workflow change in the difference lacks the record that `workflow-structure.md::ws-review-evidence` requires, this review applies under the [project charter composition rule](../../docs/review-rules.md#reviewer-sets-merge-rule-and-charters).

::ws-review-scope Review only the changed text and the structural effects of its deletion or move.
Read unchanged text only as evidence for a finding about the change.
Judge only whether parts of the workflow can change independently.

See the [reviewer input contract](../../docs/review-rules.md#reviewer-input-contract) for the policy that applies to this review.

::ws-review-reporting The finding prefix under the [common review policy](../../docs/review-common-policy.md) is `WST`, short for workflow structure.

## Review criteria

::ws-review-criteria Use the [P17 rules](../../docs/design-principles.md#p17--structure-workflow-text) to judge the changed structure.

## Review boundary

The [prose reviewer](../../docs/review-perspectives/pl.md) judges whether the reader can understand the text.
The [governing-rule defect reviewer](../../docs/review-perspectives/gr.md) judges whether duties agree, apply and can be enforced.
