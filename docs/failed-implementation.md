# Repeated implementation failure

Only the orchestrator reads this document, and only after an implementer twice failed to implement the same task.
A fix of the same task counts as an attempt.
The routing rule in the orchestrator prompt defines the categories.

::fi-failure-count Do not count a provider failure or refusal, missing credentials or a broken environment as an implementation failure.

::fi-investigation If two failed fix rounds leave the same approved requirement incomplete, complete the requirement investigation in [track-workflow.md](track-workflow.md#confirmation-gate) first, even with one open finding.
That investigation can use the next higher category.
It then takes the place of finding the cause in `failed-implementation.md::fi-sequence`.

::fi-sequence Start from the highest category that a failed attempt used, and follow this order:
1. Use the next higher category to find the cause and write repair instructions.
2. Let the implementer try those instructions in its own category.
3. Use the higher category to implement only if that attempt fails.
4. Ask the user if the higher category fails or if no higher category is available.

::fi-limits This sequence adds no fix round and keeps every existing limit and approval.
Steps 2 and 3 use the remaining fix rounds or need a user grant.
The sequence replaces neither the requirement investigation nor the [stuck-fix consultation](review-rules.md#stuck-fix-consultation).

::fi-later Choose the category of later tasks by the ordinary routing rule.
