# Model routing and recovery

Slate uses a category to select a model for a worker action.
A category groups variants by the capability an action needs.
A thinking level is a setting for how much reasoning a model can use. The call field is `effort`.
A provider is the service that Pi calls to run a model.
A variant is one model from one provider at one thinking level.
A logical name is the Slate name for a model, independent of the provider.
The active pool is the ordered list of logical models enabled for worker actions.

## Action contract

Every action requires a [time limit](configuration.md#action-time-limit). The same clock applies across all routes.

A `thread` call requires a non-empty `reason` of at most 200 characters and one of these forms:

- Supply `category` alone for routing. State the evidence for the category in `reason`.
- Supply a concrete `model` and its rated thinking level as `effort`. You can also name one permitted `provider`.

Use the concrete form when the user names a model or a report starting with `Variant refused:` directs the next call.
The model must be in the active pool.
When no provider is named, Slate checks the preferred provider first and then the other providers in settings order.
Slate does not switch a concrete call after a failure.

A physical route is one exact provider and Pi model identifier. Slate never
infers provider equivalence from aliases, names, registry entries, or benchmark
deployments. Pi owns discovery, authentication, credentials, and execution.
Slate validates each planned route against the immutable policy and Pi's current
registry and credential result before a switch.

Every managed worker request also crosses Pi's provider-neutral stream input.
Slate checks the current exact physical provider and model, the action owner and
session lifetime, and Pi's request reasoning value. Undefined reasoning is the
normal representation of `off`. The same check covers initial work, later turns,
recovery continuation, and worker history compaction.

The first refused request permanently closes its action. Slate refuses every
later request of that action before Pi handoff. Slate also refuses a later
request that carries the pair the action expects now. Slate starts no ordinary,
recovery, substitute, or replay request after that refusal.

A closed action fails visibly. It keeps the work that it completed before the
refusal. It also keeps the pair that it accepted last. This rule is not the busy
refusal for overlapping recovery, which the ownership section below describes.

Slate blocks cancelled requests and requests that arrive after the action ends.
Slate records no refusal and reports: “Slate did not send the request because it was cancelled or its action had ended.”
Slate checks for a stop and validates the route in the same synchronous step that hands the request to Pi and records the accepted pair.
Cancellation after that step does not remove the accepted pair. The accepted pair proves only Slate's local Pi handoff. It does not prove
transport, provider-native payload fields, the model served by a remote gateway,
or billing.

`requestedModel` and `requestedEffort` remain the initial physical pair before
failover. Final `model` and `effort` identify only the latest accepted local
handoff. A blocked request cannot replace them. An action with no accepted
request has no final pair.

## Categories and selection

| category | when to choose it | default minimum capability rating |
| --- | --- | ---: |
| auxiliary | No judgment is needed. | 1 |
| routine | Judgment is needed and no signal applies. | 52 |
| demanding | One signal applies. | 58 |
| critical | At least two signals apply, or the harm cannot be undone. | 64 |

Signals are an unclear task, several interacting constraints, a result that is hard to verify, and possible harm to security, data, production or people outside the project.
Length, file count, urgency, wording and request type are not signals.
Choose the higher category when two are plausible.
No role or focus area sets a category.
The orchestrator prompt owns the routing rule.

Each variant belongs to the highest category whose minimum its capability rating meets.
Slate uses the remembered variant first when it remains usable in the category.
Otherwise Slate starts at the cost of the cheapest usable variant in that category.
Slate considers other usable variants up to and including that cost plus the configured price range.
The default range is $0.30 in United States (US) dollars.
Slate selects the highest capability in that range.
Ties favor lower cost, then a model's preferred provider, then earlier provider position, then earlier model position in the settings.
A remembered variant can cost more than the price range permits.

Slate requires the exact provider and Pi model identifier in the registry.
Pi must support the rated thinking level and have credentials configured for the model.
Worker actions and main recovery exclude Pi virtual models.
Slate checks that Pi can resolve credentials before it uses a variant.
The registry check does not prove that the provider accepts a request.

If no variant is usable before dispatch, Slate names the nearest usable higher category, if one exists.
The orchestrator can use that category without asking.
If Slate names only usable lower categories, the orchestrator asks once before using a lower category.
The answer holds for the session.
If no category is usable, check the registry, thinking levels and credentials.

## Shipped definitions

The [default model list](../extension/default-model-list.json) defines the shipped models and their January 2027 ratings.
Use the file as a reference for the installed version of Slate.
Do not edit it because a Slate update replaces it.

Each row gives the exact provider and Pi model identifier for one permitted route.

| logical model | provider | Pi model identifier |
| --- | --- | --- |
| `luna-6` | `openai` | `gpt-6-luna` |
| `sol-6.2` | `openai` | `gpt-6.2-sol` |
| `astra-6.3` | `openai` | `gpt-6.3-astra` |
| `opus-5-6` | `anthropic` | `claude-opus-5-6` |
| `sonnet-5-6` | `anthropic` | `claude-sonnet-5-6` |
| `gemini-4-neon` | `google` | `gemini-4-neon` |
| `gemini-helium` | `google` | `gemini-helium` |
| `claude-sonnet-5.5` | `anthropic` | `claude-sonnet-5-5` |
| `sol-6.1` | `openai` | `gpt-6.1-sol` |
| `gemini-3.8-flash` | `google-vertex` | `gemini-3.8-flash` |
| `claude-opus-5.5` | `anthropic` | `claude-opus-5-5` |
| `gpt-6-astra` | `openai` | `gpt-6-astra` |
| `fable-5-2` | `anthropic` | `claude-fable-5-2` |
| `astra-6.2` | `openai` | `gpt-6.2-astra` |

Capability is a Slate estimate on a scale from 1 through 100.
Cost is an estimate in US dollars per finished benchmark task.
These estimates compare variants. They are not success probabilities, provider rates or quotes for your task.
The category column uses the default minimums.

| logical model | thinking level | capability | cost in US dollars | default category |
| --- | --- | ---: | ---: | --- |
| luna-6 | off | 10 | 0.10 | auxiliary |
| luna-6 | low | 14 | 0.02 | auxiliary |
| luna-6 | medium | 24 | 0.07 | auxiliary |
| luna-6 | high | 28 | 0.08 | auxiliary |
| luna-6 | xhigh | 30 | 0.11 | auxiliary |
| luna-6 | max | 32 | 0.22 | auxiliary |
| sol-6.2 | low | 40 | 0.36 | auxiliary |
| sol-6.2 | medium | 52 | 0.76 | routine |
| sol-6.2 | high | 56 | 1.05 | routine |
| sol-6.2 | xhigh | 56 | 1.23 | routine |
| sol-6.2 | max | 58 | 1.69 | demanding |
| astra-6.3 | low | 46 | 0.90 | auxiliary |
| astra-6.3 | medium | 58 | 2.14 | demanding |
| astra-6.3 | high | 64 | 4.60 | critical |
| astra-6.3 | xhigh | 64 | 6.27 | critical |
| astra-6.3 | max | 66 | 9.89 | critical |
| opus-5-6 | low | 60 | 2.05 | demanding |
| opus-5-6 | medium | 60 | 2.26 | demanding |
| opus-5-6 | high | 64 | 2.93 | critical |
| opus-5-6 | xhigh | 64 | 4.44 | critical |
| opus-5-6 | max | 68 | 16.96 | critical |
| sonnet-5-6 | low | 50 | 0.79 | auxiliary |
| sonnet-5-6 | medium | 52 | 1.00 | routine |
| sonnet-5-6 | high | 56 | 1.68 | routine |
| sonnet-5-6 | xhigh | 58 | 2.77 | demanding |
| sonnet-5-6 | max | 62 | 7.72 | demanding |
| gemini-4-neon | low | 46 | 1.39 | auxiliary |
| gemini-4-neon | medium | 60 | 3.38 | demanding |
| gemini-4-neon | high | 64 | 7.60 | critical |
| gemini-4-neon | xhigh | 64 | 10.64 | critical |
| gemini-helium | minimal | 24 | 0.18 | auxiliary |
| gemini-helium | low | 28 | 0.23 | auxiliary |
| gemini-helium | medium | 46 | 0.84 | auxiliary |
| gemini-helium | high | 56 | 2.19 | routine |
| gemini-helium | xhigh | 60 | 2.93 | demanding |
| claude-sonnet-5.5 | high | 44 | 0.95 | auxiliary |
| sol-6.1 | high | 40 | 0.84 | auxiliary |
| gemini-3.8-flash | medium | 37 | 2.62 | auxiliary |
| claude-opus-5.5 | high | 56 | 3.02 | routine |
| gpt-6-astra | medium | 52 | 13.79 | routine |
| fable-5-2 | high | 58 | 9.96 | demanding |
| astra-6.2 | high | 64 | 4.34 | critical |

The ratings are Slate estimates based on evidence from January 2027.
Slate combines the results from Ramp SWE-Bench into one set.
Slate calculates each estimate, even when it uses only one set of benchmark results.
Slate does not copy those estimates from a source table.

Slate uses [LiveBench](https://livebench.ai/) scores under the [Creative Commons Attribution 4.0 license](https://creativecommons.org/licenses/by/4.0/).
Slate normalizes the scores to put them on a common scale.
Slate combines the normalized scores with the other evidence.
Slate also uses results from CursorBench and Terminal-Bench.
Slate uses comparisons of thinking levels that OpenAI and Anthropic published.
Costs include the Google charge announced for January 12, 2027.

DeepSWE v1.1 by DataCurve and other evidence inform the Slate estimates for `gemini-3.8-flash` and `gpt-6-astra`.

The default pool has seven models in this order: `luna-6`, `sol-6.2`, `astra-6.3`, `opus-5-6`, `sonnet-5-6`, `gemini-4-neon` and `gemini-helium`.
The two Gemini models use the Google provider.
With a Gemini credential in Pi, Slate can send worker content and retained main-session content to Google by default.

The shipped names outside the default pool are `claude-sonnet-5.5`, `sol-6.1`, `gemini-3.8-flash`, `claude-opus-5.5`, `gpt-6-astra`, `fable-5-2` and `astra-6.2`.
Name a model in `router.models.include` to enable it for worker actions.

### Cautions

Cautions describe observed behavior. They do not set eligibility, category or provider permissions.
The orchestrator uses them to write tasks and check results.
Sonnet 5.5, Sonnet 5.6, Opus 5.5 and Opus 5.6 use this caution:
`May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements.`

Luna uses these cautions in order:

1. `May treat supplied repair context as permission to implement despite explicit task limits. Restrict write access for record-only work and verify the changed files.`
2. `May handle complex texts poorly. Compare its result with the source text.`
3. `May shorten long file paths in tool calls. Assign one full path to a shell variable in every shell call, derive every other path from it, and forbid typing a path again. Require a read-back of edited lines.`
4. `May report state outside the task scope incorrectly, and may alter or shorten command output in its final report. Verify such a claim, and take exact values from the raw output.`
5. `May change or omit characters, words or identifiers when it stages supplied text. Its own comparison cannot detect this. Require a quoted heredoc or the file-writing tool. State that equality with the task text decides. Search the staged file for each identifier, the last words of each entry and any null byte. State no count you did not measure.`
6. `In a check command, may redirect output to the record. Give each check as one exact command with a temporary target and the output that passes.`

Sol 6.1 uses these cautions in order:

1. `When blocked, may substitute unapproved resources or perform destructive cleanup. Require permission before either action. Do not run a dependency install that the project rules forbid. Ask first.`
2. `Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands.`
3. `For cross-runtime process and networking fixes, verify exit, slot ownership and silent output on every supported runtime before closing the repair.`
4. `When shortening text to fit a size budget, may drop or weaken duties. Require a duty-by-duty comparison of the text before and after the cut.`
5. `As reviewer or fix gate, may judge runtime behavior from source reading alone. When a run is available, name it in the task and require a reproduced run for each blocker or major runtime claim.`
6. `For verify-then-edit work, may edit first or accept a related passing check as proof. Require the measured evidence for each claim before the edit.`

Sol 6.2 uses these cautions in order:

1. `When blocked, may substitute unapproved resources or perform destructive cleanup. Require permission before either action. Do not run a dependency install that the project rules forbid. Ask first.`
2. `Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands.`
3. `For cross-runtime process and networking fixes, verify exit, slot ownership and silent output on every supported runtime before closing the repair.`
4. `When it shortens or rewords text, or repairs a test, may drop or weaken a duty, a condition or an existing assertion. Quote what must stay, and compare before and after the edit. Under a size limit, give the exact final sentences.`
5. `As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.`
6. `For verify-then-edit work, may edit first or accept a related passing check as proof. Require the measured evidence for each claim before the edit. For a fix, require the reproducing test to fail on the unfixed code. Forbid a pipe when exit status is proof.`
7. `As fixer, may close the reported example and leave the class of cases open. Name the class, state one rule for it in the words of the approved requirement, and require a list of all sites before and after the edit.`
8. `Obeys a stop condition or an order rule literally, and halts on a conflict inside the task text. State a stop condition only for a fact that the task depends on. Name the few cases that need a halt, accepted tool versions and expected non-pass verdicts. State no count you did not measure. In a record task, list every step and check, and forbid others.`
9. `As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.`
10. `On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form.`

Astra 6.2 uses these cautions in order:

1. `As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.`
2. `As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.`
3. `On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form.`
4. `Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands.`

Astra 6.3 uses the same cautions in the same order with one more caution in second place:
`May edit the reviewed checkout by mistake. Name the clone in every writing command, and require a final git status of that checkout.`

Flash uses this caution: `Relies too much on passing tests and exact-size assertions. Verify source citations and distinguish proposed behavior from existing behavior.`

## Configuration

Slate merges [home and trusted project settings](configuration.md) before it resolves one policy for the session.
Trusted project settings override home settings.
An untrusted project contributes no settings. Its orchestrator receives the routing rule with the home policy or shipped defaults.
Restart the session after you edit settings.
An invalid permitted file or policy blocks model work, even if the other file is valid.

Set `router.minimumRatings` to an object with category names as keys and integers from 1 through 100 as values.
A category that the project omits keeps its home value.
The shipped minimum fills a category only when neither file sets it.
Check that the effective values still rise strictly from auxiliary to critical. Otherwise, the policy blocks model work.
Set `router.priceRange` to a finite number in US dollars, zero or more.

```json
{
  "router": {
    "minimumRatings": { "routine": 54 },
    "priceRange": 0.50
  }
}
```

### Pool membership

`router.models.include` sets the starting pool. An empty array starts with no models.
`add` enables each added model. `replace` changes a definition, not membership.
`exclude` removes names last and takes precedence.

Without `include`, a configuration uses the first four default models when both of these conditions apply:

- It has a non-empty `exclude` or `add` list, or a `replace` entry supplies a provider map.
- It does not reference Sonnet 5.6, Gemini 4 Neon or Gemini Helium in `exclude`, `replace` or the compressor list as a shipped definition.

Slate keeps any explicit additions and warns with the names it omits.
Set `include` to list the models you want.

### Custom definitions

An `add` entry requires a logical `model` name plus the fields below, except `guidelines`.
An add entry can use a new name or the shipped name `sonnet-5-6`, `gemini-4-neon` or `gemini-helium`.
A name starts with a lowercase letter or a digit. Later characters can also be `.`, `_` or `-`.

| field | accepted value |
| --- | --- |
| `capabilityRating` and `costRating` | Integers from 1 through 100 on the compatibility scale. |
| `effort` | One of `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. |
| `preferredProvider` | A provider name present in `providers`. |
| `providers` | A non-empty object that maps each permitted provider to one exact Pi model identifier. |
| `cautions` | An array of nonblank strings. The array can be empty. |
| `guidelines` | An optional array of nonblank strings. Slate ignores the values and warns if the array has entries. |

Provider names follow the logical name syntax. The names `__proto__`, `prototype` and `constructor` are not allowed.
A Pi model identifier starts with a letter or digit. Later characters can also be `.`, `_`, `:`, `/` or `-`.

A `replace` entry names a shipped model with `model` and supplies the fields to change.
The same name cannot appear in `add` and `replace`.
A supplied provider map or caution list replaces that field in full.
Without a rating or effort change, Slate keeps the ratings for all levels.
With a rating or effort change, Slate keeps only the selected level.
If the selected level has a shipped rating, that rating supplies any omitted value. Otherwise supply both ratings.
Supply `effort` explicitly when changing ratings. A replacement without `effort` uses the compatibility default for that name, if one exists.

Complete `add` example:

```json
{
  "router": {
    "models": {
      "include": [],
      "add": [{
        "model": "project-fast",
        "capabilityRating": 48,
        "costRating": 20,
        "effort": "medium",
        "preferredProvider": "acme",
        "providers": { "acme": "acme-fast-v2", "acme-backup": "acme/fast-v2" },
        "cautions": []
      }]
    }
  }
}
```

Complete `replace` example:

```json
{
  "router": {
    "models": {
      "replace": [{
        "model": "sol-6.2",
        "capabilityRating": 73,
        "costRating": 9,
        "effort": "max",
        "preferredProvider": "gateway",
        "providers": { "gateway": "openai/gpt-6.2-sol" },
        "cautions": []
      }]
    }
  }
}
```

Slate converts the supplied compatibility ratings and warns with the converted values.
For capability, the input and output pairs are 35 to 32, 73 to 56, and 84 to 64.
For cost in cents, the pairs are 2 to 22, 9 to 105, 15 to 293, and 17 to 460.
Slate uses a straight line between each pair and extends the first or last segment outside the anchors.
Slate rounds to the nearest integer, with halves up.
Capability stays in 1 through 100. Cost stays at or above one cent.

Unknown references or fields, repeated names in a list, and invalid values in the routing policy block dispatch.
Slate accepts and ignores compatibility keys `modelFailover`, `episodeModel`, array-form `router.models`, `router.allowUnmeasuredEffort` and `router.showWarnings` with a warning.

## Prompt limits and current choices

The routing rule appears in every orchestrator prompt.
Slate renders one caution line per active model with caution text.
In model names, cautions and policy error text, Slate replaces line breaks and other control characters with spaces.
Slate also replaces unpaired surrogates with spaces. A surrogate is one part of a two-part character code.
Slate then removes invisible formatting characters from all three.
Slate replaces Markdown markers only in model names and cautions.
Slate removes leading list and rule markers only from cautions.
The rule may contain at most 19,400 portable characters and 105 lines.
Slate counts the rule without its number or leading line break and counts only the filename of the installed procedure document.
Slate cuts no rule text to meet the limit.
If the rule exceeds either limit, one critical error blocks model work and appears in the prompt and dispatch refusal.
The error gives the measured size, both limits, and the largest caution field or, for a line excess, the number of models.
[Context budget](context-budget.md) covers the separate whole-prompt verification limit.

A hidden message in orchestrator mode shows the current choice for each category, or says when none is usable.
It is a snapshot, not a promise of which variant will run.
The thread result names the selected variant. It does not prove a provider received a request.
Pi can save a hidden message after a turn with tool results.
If the write fails, Pi ends the run and reports its error.

## Completion recommendations

Trusted projects can enable `workflow.routingRecommendations`. The default is `false`.
At change completion, offer routing advice before final acceptance only when records support a recommendation.
Use only current-change action records that name a dispatched logical model.
It does not treat the whole session history as evidence.
A logical name proves selection, not the model that executed after recovery.

The orchestrator states direct observations separately from inferences and recommends changes to existing cautions first.
Each other recommendation needs evidence for that specific change.
The change package includes its routing field only when records support advice.
Keep a no-advice result only in the research log. Do not invent a recommendation.
The advice edits no file and grants no permission to select or add a model.

## Common recovery

Pi retries the active variant first.
Slate starts transient recovery only when Pi reports known retry exhaustion for an eligible temporary failure.
Missing evidence, cancellation and context overflow do not start a provider switch.

Worker recovery stays in the requested category.
Slate excludes each failed or skipped provider for that recovery operation and selects again from the remaining usable variants.
If all candidates fail, the report lists failures and any skips. Ask the user before using a higher category.
A single provider offers no cross-provider failover.

A permanent provider refusal ends the current action and produces a report starting with `Variant refused:`.
If the report names a usable variant at another provider in the same category, use the concrete form only as the report directs.
For a credential, payment or access refusal, you may continue with the named variant. Tell the user about the refusal.
For a content refusal, an unclear reason or no alternate variant, ask the user how to continue.
Do not return to the provider that refused the same task.
A permanent refusal does not clear category memory, so the provider normally remains the first choice for later category calls.

Workers and main recovery share one remembered variant per category.
Slate saves a successful category variant, including one reached during recovery. Concrete worker calls do not update category memory.
Main recovery matches the current exact provider, model and thinking level to rated entries in the active pool.
It uses the matched category, with routine as the minimum, and excludes the failed provider.
Main recovery continues only within that category. A healthy main session never switches automatically.

### Compression

The compressor turns a completed action into a short episode.
`router.compressor.models` sets its separate ordered list of logical models and thinking levels.
The default is `sol-6.2` at `low`. An empty list blocks the policy.
Compressor entries can name definitions outside the active worker pool.
Slate requires a permitted route, credentials, and a supported thinking level for each compressor request.
The compressor tries providers for one entry before proceeding to the next.
Its remembered provider comes first, then the preferred provider, then providers in settings order.
Only the compressor updates its memory.
A successful later entry can become the starting entry for later actions.
The compressor never goes back to earlier entries in the same session memory.
If the remembered entry and all later entries fail, Slate keeps the bounded uncompressed result with a notice, even when an earlier entry is healthy.

## Ownership, success, and stops

One recovery operation owns its execution session through validation, switching,
restoration, continuation, and failure handling.
Only one main recovery can run at a time.
This limit also applies when Pi replaces the session.
If another recovery still runs, Slate reports it at once and starts no second model switch.
Slate does not queue, replay, or retry the refused operation automatically.
Slate checks the current state on a later request.

Only a successful worker action or main recovery publishes a category variant.
Only successful compression publishes a compressor selection.
Failure, cancellation, interruption, and unknown outcomes publish nothing.
Action admission order defines preference freshness. A later-started success wins
over an earlier-started success. Preference reset invalidates publication from
every earlier admission. Reopening or replacing a session clears preferences.

Main recovery stops and asks the user to choose a model if no rated match exists.
Several rated matches also stop unless a trusted session identity resolves them. Slate never chooses the first definition
for an unknown or ambiguous route. Main recovery stays available during handoff
pause. An unresolved stop keeps worker dispatch paused while brief writing waits
for the user choice.

Slate can switch the main-session model during failover.
Slate can also apply a [private project model](configuration.md#private-project-model) at session start.
Pi applies these switches to the current session.
Pi saves them as defaults only when the caller requests it.
Failover applies the thinking level of the selected variant.

Failover can use a guard for global Pi model defaults.
The guard attempts to restore only changes that match the switch.
The guard warns if restoration fails.
The verification ladder checks the failover switch and the settings file.
Private project model application does not use the guard.
A separate interactive check covers the private project model switch and the settings file.

## Package reliance boundary

`extension/index.ts` is the supported package entry point. Slate also ships the
TypeScript files under `extension/` because Pi loads that entry from source. The
exports in `extension/logical-model-runtime.ts` and the retry-evidence exports in
`extension/logical-model-adapters.ts` are internal implementation details. They
can change without compatibility support. This boundary does not change the
supported extension, tools, commands, configuration, or documented history
formats.

## Durable facts and accepted limits

The optional `category` field records the requested category for a category call.
The `logicalModel` field records the selected logical name when known.
The `requestedModel` and `requestedEffort` fields record the initial physical pair.
The final `model` and `effort` fields record the latest accepted local Pi handoff.
Compressor attribution records the physical compressor.

Slate never automatically resubmits a completed recorded tool call. Recovery
continues from retained worker state and persisted tool results. A model can still
issue a new equivalent call after recovery. Slate has no effect ledger and makes
no zero-repetition claim.

A completed fact is a completed tool result or nonblank assistant text observed
at `message_end`. Finalized text counts for every stop reason, including
`error`, `aborted`, and `length`. Streaming deltas, blank finalized text, and a
tool-call-only assistant message are not completed facts. Empty and non-text
tool results still record their completion. Slate need not retain image or
binary bytes. An ordinary completed top-level call records the requested input
from its start event. A top-level call comes from the worker, not from another
tool. Each script record instead uses the arguments that the script tool
received. Slate keeps the first 4,000 characters of the argument text. The
`[input shortened]` mark shows when Slate cuts that text. This mark is
separate from the record's omission marker.

Completed-fact capture starts before `session_start`. It continues through
ordinary turns, retry, compaction, recovery, cancellation, and teardown.
Slate bounds each fact as it reads the input. The record holds up to 300,000
characters. When space runs out, Slate removes the oldest tool fact first.
Slate removes the oldest worker message only when no tool fact is left.
Kept facts stay in completion order. One omission marker shows when Slate
drops facts or cuts fact content.
Mutable Pi message history is not the retention authority. Managed-operation
bookkeeping tracks active operations and keeps the first failure signal for the
action. A settled operation leaves the active set. Pi command errors reported
during the action fail it, including an ordinary command that replies before it
throws and a command deferred by Pi. Slate reads the command error event, not
the text of the warning.

The pre-finalization worker execution starts with worker startup. Message calls
admitted during startup, including calls started by those calls, finish before
the ordinary action starts. Startup replies remain completed facts but do not
decide the ordinary action result. The execution includes prompting, retry and
recovery. It also includes extension message calls, later turns, history
reduction started by those calls and Pi idle confirmation. It excludes capture
freeze, final outcome classification, compression, episode write, final state
save, worker shutdown, and disposal. Independent background tasks are also
excluded.

A terminal transition closes managed-operation and provider-request admission
before it requests abort. Slate then awaits the pre-finalization worker execution.
Every included operation admitted before closure remains joined. A post-closure
operation does not invoke Pi and does not create a route-contract refusal. Slate
freezes completed facts once after that settlement. The check before settlement
decides only retry and recovery. Slate records terminal assistant failures as
they occur, even when Pi later removes a turn from its projected history. A Pi
retry replaces its own failed attempt when a new assistant response arrives.
A cancelled retry without a new response keeps that failure. A successful
overflow continuation replaces only its own failed attempt. Successful logical
recovery replaces the original failed attempt and the exhausted recovery routes
in the same chain. Failed included turns outside that chain and command errors
remain failures when a later turn succeeds. All terminal callers share one
finalization outcome.

After freeze, Slate classifies the outcome.
Only a successful category action can save a category preference. Slate then compresses the bounded
record or builds its bounded fallback. Slate writes episode bytes and saves the
state reference before worker shutdown and disposal. Manager teardown starts
or joins finalization from outside the pre-finalization worker execution.
It awaits the whole sequence without making that execution wait for its own
finalization. Episode write, final state save, shutdown, and disposal each run at
most once for that outcome. Independent failures remain visible. Compression
failure never replaces the worker outcome. A state-save failure can leave episode
bytes without a proved durable reference.

Cancellation or manager teardown after a completed fact creates a durable failed
episode. Cancellation before any completed fact can end without an episode even
when Slate accepted a request. The action time limit and spare time govern worker work.
For settlement after cancellation, Slate sets no new timeout. A startup handler,
tool, provider, or included extension message call that ignores abort can keep
settlement pending. Slate tracks its own background scripts. It does not track
independent work started outside its managed operations.

Worker messages, requested tool arguments, and tool results can appear in local worker and episode files.
The process umask and parent directory permissions govern access to these files.
The umask limits the permissions of newly created files.
Slate adds no separate access control for this content.
Slate does not migrate or replay this content.
Slate keeps no queue, attempt ledger, or accepted-pair ledger for this content.
A file write failure can prevent episode storage. Slate reports that failure.
