# Logical-model routing and recovery

This document defines Slate's provider-free action policy and common recovery
rules. It is reference documentation, not workflow doctrine.

## Action contract

Every action requires a [time limit](configuration.md#action-time-limit). The same clock applies across all routes.

Every `thread` call names one logical `model` and one non-empty `reason` of at
most 200 characters. The caller does not choose effort. Each logical definition
owns one fixed ordinary effort. A definition also owns capability and cost
ratings, a preferred provider, exact provider-to-model permissions, guidance,
and cautions.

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

The orchestrator selects a logical model from action fit, relevant area guidance,
behavioral cautions, capability evidence, and a lower supported cost rating. A
higher capability or cost rating is not enough by itself. Guidance and cautions
direct selection, but Slate does not enforce them at runtime. Shipped preferences
are not rigid rankings and do not guarantee quality. Apply a more specific active
guideline when it states an exception to a general preference. A reference to
another model describes a conditional preference and does not require selecting
an excluded model. Trusted project definitions can replace shipped guidance, and
custom model definitions remain supported. Guidance and cautions create no
runtime eligibility or rejection rules. A track with no proved focus area uses
this same ordinary rule. It has no sourced-tier threshold,
highest-tier fallback, or mandatory user-choice gate.

## Shipped definitions

Capability and cost ratings are fixed project judgments from 1 through 100. A
higher capability rating means stronger expected capability. A higher cost
rating means greater expected expense. Ratings are not percentages,
measurements, price ratios, statistical claims, realized costs, or billing
forecasts. Membership changes do not rescale them.

| logical model | ordinary effort | capability | cost | preferred provider | exact initial permission | guidance | cautions |
| --- | --- | ---: | ---: | --- | --- | --- | --- |
| `luna-6` | `max` | 35 | 2 | `openai` | `openai/gpt-6-luna` | auxiliary tasks only, such as file location, check-result collection, routine text management, or fixed-command Git and issue actions from supplied text / never primary research, implementation, design, or review / consumer-contract work only when auxiliary | Luna cautions below |
| `claude-sonnet-5.5` | `high` | 35 | 25 | `anthropic` | `anthropic/claude-sonnet-5-5` | none | scope caution below |
| `sol-6.2` | `high` | 73 | 9 | `openai` | `openai/gpt-6.2-sol` | default thread choice | Sol 6.2 cautions below |
| `astra-6.2` | `high` | 80 | 19 | `openai` | `openai/gpt-6.2-astra` | Reviewer for each proved DESIGN-TRIGGERING focus area, in adversarial design review and in implementation area review. / Do not select Astra 6.2 as the default implementer. / First choice for a bounded read-only investigation with repair instructions after two failed fix rounds. | Astra 6.2 cautions below |
| `astra-6.3` | `high` | 84 | 17 | `openai` | `openai/gpt-6.3-astra` | Do not select Astra 6.3 as the default implementer. | Astra 6.3 cautions below |
| `sol-6.1` | `high` | 66 | 9 | `openai` | `openai/gpt-6.1-sol` | Default thread choice. | Sol 6.1 cautions below |
| `gemini-3.8-flash` | `medium` | 43 | 14 | `google-vertex` | `google-vertex/gemini-3.8-flash` | Default thread choice. Generally prefer over Luna when available. A more specific active guideline overrides this general Flash preference. | reviewer and evidence caution below |
| `claude-opus-5.5` | `high` | 70 | 30 | `anthropic` | `anthropic/claude-opus-5-5` | Reviewer for each proved DESIGN-TRIGGERING focus area, in adversarial design review and in implementation area review. Do not select Opus 5.5 as the default implementer. | scope caution below |
| `gpt-6-astra` | `medium` | 67 | 28 | `openai` | `openai/gpt-6-astra` | Do not select Astra as the default implementer. Prefer Sol 6.1 over Astra. | none |
| `fable-5-2` | `high` | 84 | 75 | `anthropic` | `anthropic/claude-fable-5-2` | Do not select Fable 5.2 for routine work. | none |
| `opus-5-6` | `high` | 84 | 15 | `anthropic` | `anthropic/claude-opus-5-6` | Reviewer for each proved DESIGN-TRIGGERING focus area, in adversarial design review and in implementation area review. / Do not select Opus 5.6 as the default implementer. / If a lower-capability model repeatedly fails at implementation, such as after two failed fix rounds, first obtain a bounded read-only investigation with detailed repair instructions from Opus 5.6. Let the implementer try those instructions. Use Opus 5.6 as the implementer only if that guided attempt also fails. Treat that use as an exception. A provider content flag is not an implementation failure. Select another suitable model for later implementation work. Existing approval requirements and repair limits still apply. | scope caution below |

Slate ships eleven definitions. The four default models are
`luna-6`, `sol-6.2`, `astra-6.3`, and `opus-5-6`, in that order.

With `include` omitted, `sol-6.1`, `gpt-6-astra`, `astra-6.2`, `claude-opus-5.5`,
`gemini-3.8-flash`, `claude-sonnet-5.5`, and `fable-5-2` are outside the pool.
Slate refuses a dispatch that names one unless `router.models.include` names it.
Routes outside the default pool include `openai/gpt-6.2-astra` and `anthropic/claude-fable-5-2`.
A main session on a route outside its pool has no matching logical model.
Main-session recovery stops and asks for a model choice.
Handoff adoption pauses.

To enable a model outside the default pool, set `router.models.include` to a list of every model you want in the pool.
For example, this configuration selects Sol 6.2 and Fable 5.2:

```json
{"router":{"models":{"include":["sol-6.2","fable-5-2"]}}}
```

The shipped routes for `sol-6.2` and `astra-6.3` require `openai/gpt-6.2-sol` and `openai/gpt-6.3-astra` in the pi model registry.
The shipped route for `astra-6.2` requires `openai/gpt-6.2-astra` in the pi model registry.

With the shipped route, an action that names `opus-5-6` needs the `anthropic/claude-opus-5-6` entry in Pi's model registry and an Anthropic credential.
If the registry entry is missing, Slate stops the dispatch and reports why.
If the credential is missing, Pi can reject the prompt after Slate starts the worker.
Slate then reports a failed action and does not switch to another logical model.
The orchestrator selects another suitable model.

An `add` entry named `opus-5-6` is a configuration error.
Use `replace` to change the shipped definition.
A custom name on the same route gives two matches when both names are in the pool.
The two matches can stop main-session recovery if the trusted session identity does not name either model.
Use `exclude` or an `include` list without `opus-5-6` to remove the second match.

Sonnet 5.5, Opus 5.5, and Opus 5.6 use this scope caution: `May exceed explicit scope or infer permission from earlier requests. Check changes against stated exclusions and approval requirements.`

Luna uses these cautions in order:

1. `May treat supplied repair context as permission to implement despite explicit task limits. Restrict write access for record-only work and verify the changed files.`
2. `Do not use Luna to handle complex texts.`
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
10. `On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task.`

Astra 6.2 uses these cautions in order:

1. `As reviewer or fix gate, may judge runtime behavior from source alone or bar runs or clones. Name the run. The reviewer creates its own disposable Git clone. No task permits edits to the reviewed checkout. Require a reproduced run for each blocker or major runtime claim.`
2. `As reviewer or fix gate, may rate as major a defect that the base branch already has, that a decided limit covers, or that no actual caller reaches. Name every decided limit in the task, and require a comparison with the base branch.`
3. `On storage recovery, race or stress topics, a provider content flag can stop the action without a final text. Use plain engineering words and a short fixed answer form. After a stop, repeat with the same model and a narrower task.`
4. `Broad searches can return text from excluded private paths. State path limits in the task and use path-limited commands.`

Astra 6.3 uses the same cautions in the same order with one more caution in second place:
`May edit the reviewed checkout by mistake. Name the clone in every writing command, and require a final git status of that checkout.`

Flash uses this caution: `Do not use as a reviewer. It relies too much on passing tests and exact-size assertions. Verify source citations and distinguish proposed behavior from existing behavior.`

The independent shipped compressor list contains one entry: `sol-6.2` at `low`.
Ordinary Sol 6.2 keeps effort `high`.
The configured compressor provider receives worker messages, tool input and tool results.
Each script record holds the arguments that the script tool received, including the script text.
The reply that says the script is still running adds no record.
An accepted cancellation also adds no record of its own.
For ordinary calls, Slate shows `[input unknown]` when calls overlap and share an identifier.
The default provider is `openai`.
Arguments can contain secrets typed into a command. Slate does not redact these arguments.
An episode can contain these arguments, including secrets, after successful or failed compression. The orchestrator and later workers can read the episode. Their model providers receive its text.
With the default compressor list, every episode keeps the bounded uncompressed result and the existing compression-failure notice when the `openai/gpt-6.2-sol` route or OpenAI credentials are missing.

Compression requests on OpenAI GPT-6-or-later routes use a context window
of at least 1,050,000 tokens. A larger registered window is kept.
Only the request model changes. Worker sessions, the main session, registry
entries, route identity, prices and cost tiers stay unchanged.

Above 272,000 input tokens, the provider bills long-context rates for the full request.
The provider accepts at most 922,000 input tokens.
It rejects larger input, which produces the existing compression-failure notice.

The transcript limit is 300,000 characters. The output limit is 4,096 tokens.
The instructions, task, status and failure reason, prior episode identifiers, and stored answer reference add input outside the transcript limit.
The request labels and final instruction also add input outside that limit.

`claude-sonnet-5.5` is unused by default.
It can be named in `router.models.include` or `router.compressor.models`.

Sol 6.2 and Astra 6.2 ratings are project judgments dated 2026-11-18.
They have no benchmark source.
The project scales Sol 6.2 capability from Sol 6.1.
It copies Sol 6.2 cost from Sol 6.1.

Astra 6.2 capability is a direct project decision.
The project scales its cost from `gpt-6-astra`.

Astra 6.3 ratings are project judgments dated 2026-12-18.
They have no benchmark source.
The project copies Astra 6.3 capability from Fable 5.2.
It scales Astra 6.3 cost from Fable 5.2.

Opus 5.6 ratings are project judgments dated 2026-12-22.
The project copies the Opus 5.6 capability rating from Fable 5.2.
The project scales the Opus 5.6 cost rating from Fable 5.2.
The Opus 5.6 ratings and guidance have no benchmark source.

The other shipped ratings use project judgments proportionally scaled on 2026-11-12.
Fable 5.2 ratings are project judgments with no
benchmark source. Custom `add` and `replace` ratings are ranked against this
shipped scale. Earlier Sol 6.1 and Sonnet 5.5 judgments had no new benchmark
evidence. DeepSWE v1.1 by DataCurve and reviewed supporting evidence informed
the other earlier judgments. The project retrieved that source on 2026-09-11:
<https://deepswe.datacurve.ai/artifacts/v1.1/leaderboard-live.json>.
The live source has no confirmed licence bridge for every newer result. Slate publishes no raw task, trajectory, leaderboard row, copied
publisher prose, or copied table structure. This attribution is not a new
licence grant.

## Configuration

Slate reads home preferences from `<getAgentDir()>/slate.json` first.
This path defaults to `~/.pi/agent/slate.json` and respects `PI_CODING_AGENT_DIR`.
Trusted project preferences in `.pi/slate.json` override home preferences.

Objects merge recursively. Arrays, scalar values, and explicit `null` replace.
The merged `router` is then validated as one policy. An invalid permitted file
blocks routing even when the other file is valid.

An untrusted project receives home preferences over shipped defaults, without
project router text. When a home configuration file permits a valid policy,
the session retains recovery preferences for successful provider and compressor
selections. These preferences belong to the session, not to the project file.
The resolved parent-session policy is immutable. A configuration edit requires a
new session.

```json
{
  "router": {
    "models": {
      "include": ["luna-6", "claude-sonnet-5.5", "gpt-6-astra"],
      "add": [],
      "replace": [],
      "exclude": []
    },
    "compressor": {
      "models": [{ "model": "claude-sonnet-5.5", "effort": "medium" }]
    }
  }
}
```

Omitted `include` starts with the four default logical models. An explicit
empty `include` starts with an empty ordinary pool. `exclude` applies last and
wins.

Every `add` entry requires exactly these eight fields:

| field | accepted value |
| --- | --- |
| `model` | A new provider-free name. It starts with a lowercase letter or digit. Later characters can also be `.`, `_`, or `-`. |
| `capabilityRating` | An integer from 1 through 100. |
| `effort` | One fixed value from `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. |
| `costRating` | An integer from 1 through 100. |
| `preferredProvider` | One provider name that is also a key in `providers`. A provider name starts with a lowercase letter or digit. Later characters can also be `.`, `_`, or `-`. |
| `providers` | A non-empty object that maps each provider name to one exact Pi model identifier. The provider is the key. The physical model identifier is the value. |
| `guidelines` | An array of non-empty strings. The array can be empty. |
| `cautions` | An array of non-empty strings. The array can be empty. |

A physical model identifier starts with a letter or digit. Later characters can
also include `.`, `_`, `:`, `/`, or `-`. The provider names `__proto__`,
`prototype`, and `constructor` are invalid. The provider map grants only the
exact provider and model pairs that it contains.

Complete `add` example:

```json
{
  "router": {
    "models": {
      "include": [],
      "add": [
        {
          "model": "project-fast",
          "capabilityRating": 48,
          "effort": "medium",
          "costRating": 20,
          "preferredProvider": "acme",
          "providers": {
            "acme": "acme-fast-v2",
            "acme-backup": "acme/fast-v2"
          },
          "guidelines": ["small bounded changes"],
          "cautions": []
        }
      ]
    }
  }
}
```

Every `replace` entry requires `model`. That name must identify an existing
shipped definition. An entry added in the same configuration cannot also appear
in `replace`. A replacement can supply any subset of the other seven definition
fields.
Omitted fields keep their existing values. A replacement that changes `effort`
must also supply both ratings. Repeating the existing effort does not require
the ratings. Every supplied field follows the same rules as an `add` field.

A replacement changes only the definition. It does not change pool membership.
A replaced model outside the default pool stays outside until `include` names it.

Complete `replace` example:

```json
{
  "router": {
    "models": {
      "replace": [
        {
          "model": "sol-6.2",
          "effort": "max",
          "capabilityRating": 73,
          "costRating": 9,
          "preferredProvider": "gateway",
          "providers": { "gateway": "openai/gpt-6.2-sol" },
          "guidelines": ["repository-wide implementation"],
          "cautions": []
        }
      ]
    }
  }
}
```

A supplied provider map, guidance list, or caution list replaces the whole field.
Slate does not merge those values. Replacing an unrelated field preserves source
attribution for unchanged fields. Compressor membership is independent from
ordinary membership. Omitting it inherits Sol 6.2 at `low`. An explicit empty
compressor list is a blocking error. No hidden compressor follows it.

Unknown fields, duplicate names, incomplete definitions, invalid ratings, invalid
efforts, ambiguous operations, and unknown references are critical errors. They
block logical work before dispatch. Slate reports each critical error. Legacy
`modelFailover`, `episodeModel`, array-form `router.models`,
`router.allowUnmeasuredEffort`, and `router.showWarnings` values are named and
ignored. Slate performs no automatic migration.

The shipped names `gpt-5.6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`,
`claude-opus-5`, `sol-6`, and `claude-sonnet-5` are withdrawn. Use `luna-6`
for `gpt-5.6-luna`. Use `sol-6.1` for `gpt-5.6-sol` and `sol-6`. Use
`claude-opus-5.5` for `claude-opus-5` and `claude-sonnet-5.5` for
`claude-sonnet-5` in `include`, `replace`, `exclude`, and compressor entries.
Terra has no replacement. Slate provides no automatic alias. A withdrawn name
in one of those reference positions produces that position's explicit unknown-model
error and blocks routing. A project can still define a withdrawn spelling as a
new custom model through a complete `add` entry. That entry follows the ordinary
custom-model rules and does not restore the former shipped definition.

`/slate effective` separates configured preferred providers from remembered
successful providers. It shows ordinary membership, definitions, fixed efforts,
exact permissions, compressor order, errors, warnings, and evidence limits. It
contains no authentication material.

## Prompt limits

The complete logical-model prompt section includes its instructions, table
header, formatting, and every ordinary row after sanitation. Slate rejects a
policy above 19,400 portable characters or 105 lines. Equality is accepted.
Nothing is truncated. The error identifies a responsible model or field.
Portable measurement removes each installed documentation-directory prefix and
keeps each filename. The whole-doctrine verification ceiling of 28,624 portable
characters is separate. [context-budget.md](context-budget.md) publishes the
current measured fixtures.

## Completion recommendations

Trusted projects can set `workflow.routingRecommendations` to `true`. At change
completion, offer routing advice before final acceptance only when records
support a recommendation. The setting defaults to `false`.

The evidence set contains only current-change action records that name a
dispatched logical model. Current workflow context defines the change boundary.
The orchestrator does not treat all session history as evidence. An action with
no logical-model record supplies no model evidence.

A recorded logical name proves the selection. It does not prove which physical
model executed. Recovery can change the physical route. Final `model` and
`effort` prove only Slate's latest accepted local Pi handoff, under the limits in
§ Action contract. A failover is not evidence that one logical model has better
capability than another.

The advice separates direct observation from tentative inference. Each
recommendation names its evidence. Existing guidance and cautions are the first
adjustment targets. Changes to effort, ratings, provider permissions, provider
preference, or membership need sufficient empirical evidence for that exact
change. One result does not support a broad benchmark or capability claim.

The advice is advisory and ready to copy. When the feature is enabled, the
change package includes its routing field only when records support advice.
Keep a no-advice result only in the research log. Do not invent a recommendation. The feature does
not edit any file. It does not authorize a model selection, a new model, or a
roster change.

## Common recovery

Pi retries the active physical route first with its active effort. Slate begins a
transition only after Pi reports known retry exhaustion for an eligible temporary
connection, timeout, rate-limit, or server failure. Authentication, billing, and
context-window failures do not begin transient recovery. Cancellation and unknown
exhaustion evidence stop recovery visibly.

Recovery tries the remembered successful provider first on later actions. It then
tries an unvisited configured preferred provider and the remaining exact provider
map order. Providers for one logical identity are exhausted before another
logical model or compressor entry. Each exact provider and model pair is entered
at most once in one recovery operation.

Ordinary recovery exhausts untried models at the active capability rating by
ascending cost rating. Configured order resolves equal costs. It then alternates
to the nearest higher and lower occupied ratings. Distance uses rating values.
When one side is exhausted, recovery continues on the other side. A healthy main
session never switches automatically.

Compression follows configured entry order and never moves backward or wraps in
one operation. A successful later entry can become the remembered start for a
later action. Starting there excludes earlier entries until preference reset.
A newer admission wins the freshness comparison only when the publication is
otherwise permitted. Freshness never permits a move to an earlier entry.
If that entry and its tail fail, Slate retains the bounded uncompressed completed
result with a compression-failure notice. This accepted limitation can leave an
earlier healthy compressor unused. The shipped one-entry default cannot reach it.

## Ownership, success, and stops

One recovery operation owns its execution session through validation, switching,
restoration, continuation, and failure handling. Slate also shares saved-default
ownership between main recovery and handoff adoption. An overlapping operation
receives a prompt visible busy refusal. Slate does not queue, replay, or retry the
refused operation automatically. A later request reevaluates live state.

Only a successful action publishes a remembered provider or compressor selection.
Failure, cancellation, interruption, and unknown outcomes publish nothing.
Action admission order defines preference freshness. A later-started success wins
over an earlier-started success. Preference reset invalidates publication from
every earlier admission. Reopening or replacing a session clears preferences.

Main recovery reverse-maps the active physical route. Zero logical matches stop
and request a user model choice. Several matches also stop unless the session has
an explicit trusted logical identity. Slate never chooses the first definition
for an unknown or ambiguous route. Main recovery stays available during handoff
pause. An unresolved stop keeps worker dispatch paused while brief writing waits
for the user choice.

Slate switches the main-session model during failover, handoff adoption, and
[private project model application](configuration.md#private-project-model)
at session start. Pi 1.10.0 applies model and effort switches to the current
session unless the caller asks to save them as defaults.
Handoff adoption restores the saved thinking level when it is valid.
Otherwise, it uses the fixed effort of the logical model.
Failover applies the fixed effort of the logical model that it selects.

Failover and handoff adoption share an optional guard for global Pi model
defaults. The guard attempts to restore only changes that match the switch.
It warns if restoration fails. Private project model application does not use
the guard. The verification ladder covers failover and handoff adoption. A recorded
interactive run checks the private project model switch and the global Pi
settings file.

## Package reliance boundary

`extension/index.ts` is the supported package entry point. Slate also ships the
TypeScript files under `extension/` because Pi loads that entry from source. The
exports in `extension/logical-model-runtime.ts` and the retry-evidence exports in
`extension/logical-model-adapters.ts` are internal implementation details. They
can change without compatibility support. This boundary does not change the
supported extension, tools, commands, configuration, or documented history
formats.

## Durable facts and accepted limits

Slate records the selected logical action name in a new optional history field.
Existing `requestedModel` and `requestedEffort` fields remain physical request
facts. Final model and effort remain actual physical and post-clamp facts.
Existing compressor attribution remains the final physical compressor. Old
history is never reinterpreted as logical data.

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

After freeze, Slate classifies the outcome and saves the worker route provider
preference only when the final outcome is ok. Slate then compresses the bounded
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
