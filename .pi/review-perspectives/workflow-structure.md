# Workflow structure reviewer

::ws-review-trigger After a track completes implementation, the orchestrator checks the whole committed difference from the track's [recorded code-range start](../../docs/change-records.md#identifiers-code-ranges-and-design-markers) to its current head.
A track is one reviewable unit of work within a change.
The orchestrator is the agent that coordinates the change.
Include every fix commit in that comparison.
Check the difference again after fixes, including [closed-range corrections](../../docs/track-workflow.md#closed-range-corrections) requested during user review.
A workflow change adds, edits, deletes, moves or renames a Slate workflow document, a Slate instruction or a test of a Slate workflow document.
See `../../docs/design-principles.md::dp-workflow-scope` for the documents and `../../docs/design-principles.md::dp-need-scope` for the instructions.
A test of a Slate workflow document is any check that compares a Slate workflow document with expected content.
A change to the expected data counts as a change to the test.
A change only to model lists, their guidelines and cautions, and size figures that follow from them is not a workflow change.
Check both paths of a move or rename.

::ws-review-evidence For each track whose difference includes a workflow change, the orchestrator records either the review outcome or the user's explicit skip decision with its reason.
Complete the record before [blocking track acceptance in a multi-track change or final change acceptance in a single-track change](../../docs/track-workflow.md#delivery-and-termination).
The record must cover all workflow changes in the current difference.

::ws-review-compose If a workflow change in the difference lacks the record that `workflow-structure.md::ws-review-evidence` requires, this review applies under the [project charter composition rule](../../docs/review-rules.md#reviewer-sets-merge-rule-and-charters).

::ws-review-scope Review only the changed workflow documents, Slate instructions and tests, and the effects of a deletion or move.
Read unchanged text only as evidence for a finding about the change.
Do not report a defect that exists only in unchanged text.
Judge the change only by `workflow-structure.md::ws-review-criteria`.

See the [reviewer input contract](../../docs/review-rules.md#reviewer-input-contract) for the policy that applies to this review.

::ws-review-reporting The finding prefix under the [common review policy](../../docs/review-common-policy.md) is `WST`, short for workflow structure.

## Review criteria

::ws-review-criteria Judge the change by each applicable principle in this list: P11, P13, P14, P15, P16, P17, P18, P19 and P20.
Under P20, judge each line separately.
The user can justify a line with evidence of a model failure.
See the [design principles](../../docs/design-principles.md).
Do not check the consistency record that `../../docs/design-principles.md::dp-workflow-consistency` requires.

The [reviewer input contract](../../docs/review-rules.md#reviewer-input-contract) keeps that record from reviewers.

## Review boundary

The [prose reviewer](../../docs/review-perspectives/pl.md) judges whether the reader can understand the text under principle P12.
The [governing-rule defect reviewer](../../docs/review-perspectives/gr.md) judges whether duties agree, apply and can be enforced.
