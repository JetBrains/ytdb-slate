# Repeated implementation failure

Only the orchestrator reads this document, and only after an implementer twice failed to implement the same task.
The routing rule in the orchestrator prompt defines the categories and states what counts as a failure.

::fi-investigation If the trigger of the requirement investigation in [track-workflow.md](track-workflow.md#confirmation-gate) applies, complete that investigation first, even with one open finding.
That investigation can use the next higher category.
It then takes the place of finding the cause in `failed-implementation.md::fi-sequence`.

::fi-sequence Start from the highest category that a failed attempt used.
For a concrete call, start from the higher of two categories: the one that its task needs and the one of its variant, if it has one.
Follow this order:
1. Use the next higher category to find the cause and write repair instructions.
2. Let the implementer try those instructions in its own category. For a concrete call, use the same model.
3. Use the higher category to implement only if that attempt fails. If the user named the model, ask the user first.
4. Ask the user if the higher category fails or if no higher category is available.

::fi-limits This sequence adds no fix round and keeps every existing limit and approval.
Steps 2 and 3 use the remaining fix rounds.
After the last fix round, use the [escalation options](user-notes.md#mandatory-escalation-set).
The sequence replaces neither the requirement investigation nor the [stuck-fix consultation](review-rules.md#stuck-fix-consultation).

::fi-later Choose the category of later tasks by the ordinary routing rule.
