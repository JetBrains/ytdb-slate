# Orchestrator context budget

`contextBudget` in home or trusted project `slate.json` sets the token count at which Slate pauses the orchestrator for a handoff.
Tokens are units of model input.
A handoff resets the conversation in the same session.
This document is reference documentation, not workflow doctrine.

## Why absolute tokens, not a percentage

pi registers `anthropic/claude-sonnet-5-5` and `anthropic/claude-opus-5-5`
with 1,000,000-token context windows. It registers `openai/gpt-6.1-sol`,
`openai/gpt-6-luna` and `openai/gpt-6-astra` with 272,000-token windows.
It registers `google-vertex/gemini-3.8-flash` with 1,048,576 tokens.

One percentage cannot express a consistent budget across these windows.
For example, 40% of the `anthropic/claude-sonnet-5-5` window is 400,000 tokens.
For `openai/gpt-6.1-sol`, 40% is 108,800 tokens.
An absolute budget states the token count directly.

## OpenAI long-context pricing

For `openai/gpt-6.1-sol`, a request above 272,000 input tokens uses long-context
rates for the full request. The input and cache rates double.
The output rate rises by a factor of 1.5.
The registered rates in dollars per million tokens are:

| Token type | Up to 272,000 input tokens | Above 272,000 input tokens |
| --- | ---: | ---: |
| Input | 2 | 4 |
| Output | 10 | 15 |
| Cache read | 0.10 | 0.20 |
| Cache write | 2.50 | 5 |

An agent loop resends the conversation on each turn.
A prompt cache hit can lower the cost of reused input tokens.
Cached tokens still count toward the pricing boundary and the context window.

## Default

The built-in budget is **400,000 tokens** for every provider.
The [clamp](#the-clamp) can lower the effective budget for smaller windows.
The budget is a pause threshold, not a price limit.

## Configuration

Set `contextBudget` in home `<getAgentDir()>/slate.json` or project
`.pi/slate.json`. Project values apply only when the project is trusted.
Objects merge recursively before budget validation. Arrays, scalar values,
and explicit `null` replace the home value. Untrusted projects use home
preferences over the built-in defaults. The [configuration reference](configuration.md)
defines file locations and error handling.

The setting accepts a bare positive integer, shorthand for `{"tokens": N}`,
or an object:

```json
{
  "contextBudget": {
    "tokens": 350000,
    "overrides": [
      { "match": "openai/gpt-6\\.1-sol", "tokens": 240000 }
    ]
  }
}
```

Each override's `match` is a regular expression that matches the full
`provider/id` value. Slate uses the first matching override in file order.
Without a match, Slate uses `tokens` if set, or the built-in default.
Slate warns about invalid input:

- An invalid WHOLE value (bad number, wrong type) is treated as if
  `contextBudget` were unset: legacy percent mode if
  `pauseThresholdPercent` is configured, or the built-in budget otherwise.
- Slate drops an invalid `tokens` value from an otherwise valid object.
  The object still selects budget mode.
- Slate skips an invalid override entry.

Legacy note: `pauseThresholdPercent` is deprecated; it keeps its
exact old semantics only when it is set AND `contextBudget` is
absent or entirely invalid — an invalid budget sanitizes to absent
and never disables the percent. A PARTIALLY invalid object (e.g.
`{"tokens": -1}`) remains a valid budget object: budget mode with
the built-in budget, percent ignored.

## The clamp

The configured budget is clamped against the model's registry
context window:

```
effective = min(budget,
                max(contextWindow − compactionReserve − 32768,
                    ceil(contextWindow / 2)))
```

`compactionReserve` resolves from pi's settings for the active model on every
calculation. The exact `provider/modelId` entry in `compaction.modelOverrides`
takes precedence over ordinary `compaction.reserveTokens`, then the default
of 16,384. Global and trusted project settings merge before this lookup.
Slate keeps one read-only settings snapshot, so model switches take effect
immediately but mid-session settings-file edits do not. If the settings reader
fails, Slate keeps its fallback of 16,384. The formula and half-window floor
above remain unchanged.

With the built-in budget and the default compaction reserve:

| Context window (tokens) | Effective budget (tokens) |
| --- | --- |
| 200,000 | 150,848 |
| 272,000 | 222,848 |
| 400,000 | 350,848 |
| 1,000,000 | 400,000 |

The clamp subtracts a 32,768-token margin from Pi's compaction threshold
(the context window minus the reserve). The half-window floor can reduce
this margin. With a large reserve, the floor can put the pause threshold
above Pi's compaction threshold. Slate can cancel the first threshold
compaction and pause instead. This does not guarantee room for the brief.

## Writing-reminder cadence

The effective context budget does not set the hidden writing-reminder cadence.
With orchestrator mode active, Slate counts completed turns if the project is
trusted or a home configuration file exists. The default interval is 5 turns.
The configured range is 1 through 20 turns. The `writing.remindTurns` key sets the interval.

The `writing.remindOnFinding` key enables a trigger after a measured turn with a
model-visible finding. The trigger defaults to `true`. The `writing.findings`
key disables the trigger when it is `false`. The retired `writing.remindPercent`
key is accepted and ignored with a notice that the cadence changed from a token
share to a turn count.

A turn with a tool result receives a steer. A turn without a tool result receives
next-turn delivery. Slate counts aborted completed turns. It does not count a
provider retry attempt. An abort after a tool turn does not reopen the response
round. The counter restarts after delivery. Only adoption of an older saved handoff
sets `forceNext`. This flag forces the next eligible reminder. It does not bypass
the Slate configuration permission, orchestrator mode, or the pause gate.

The hidden message uses 2,795 UTF-8 bytes without findings. The checked worst
case uses 3,265 bytes and needs 3,429 bytes with five-percent reserve. The
3,429-byte bound meets that requirement. The case counts the
header, two capped quotations, writing, design and interaction blocks,
style rules, separators and scope exclusion.
The count excludes JSONL framing and provider-role overhead. The message enters conversation context only when a
reminder fires. Later requests resend it with the rest of the conversation.

## What always-loaded tool definitions cost the budget

The registered `thread` tool description is 973 UTF-8 bytes. Its serialized
parameter schema is 3,606 bytes from `JSON.stringify(parameters)`. The schema
requires a logical `model`, a `reason`, a `timeLimitMinutes` value and two descriptions for the user.
The `description` limit is 200 characters. The `longDescription` limit is 1,000 characters. The schema includes the bounded `context` list,
the optional implementer `trackNumber` with canonical dotted identifiers,
the built-in `reviewPerspectives` list, and the 200-character reason limit.
The two values total 4,579 bytes before provider
framing. The figure excludes the tool name, prompt text, and outer serialization.
Slate’s `slate_step` description is 177 bytes and its serialized parameter schema is 1,344 bytes.
Together they use 1,521 bytes before provider framing.

## Compaction policy

In orchestrator mode, for budget-driven configs only, a threshold-triggered
compaction while the session is unpaused becomes the Slate pause. Once paused,
threshold compactions pass through as an escape valve. Overflow-recovery
compaction and manual `/compact` remain available outside a reset.
Slate cancels other compactions while a reset is pending or running.

While paused, Slate refuses new user prompts at the Pi input hook. Registered
extension commands run before that hook, so `/slate resume` and `/slate handoff
[focus]` remain available. The `thread` tool applies no pause rule.
The owning orchestrator can use `slate_log` during handoff preparation.
Give the brief after verified saves. If a required save fails or lacks verification,
give a failure brief and write no further handoff entry. Report failed or incomplete
preparation. Say "not written" only for proved no-write. If unknown, say the write
could not be verified. Put the recovery stop and pending repair steps first in the brief.
Follow the handoff rules in [track-workflow.md](track-workflow.md).
Slate reports each refused prompt once.
The orchestrator calls `handoff` promptly with purpose `context-budget`.
It can still wait for workers, but waiting can add input beyond the budget.
See [Handoff](safety-and-trust.md#handoff) for commands and outcomes.

The remote procedure call (RPC) commands `steer` and `follow_up` pass through the Pi input hook.
Pi also applies the hook when it sends input buffered during compaction.
Input accepted before the pause can still reach the agent.

## What the always-loaded doctrine costs the budget

The doctrine is sent in every orchestrator request. Raw size depends on the
installed package path because the doctrine cites shipped documents by absolute
path. A **portable character** count removes every exact installed `docs/`
directory prefix and keeps each filename.

> rendered characters = portable characters + embedded path count × installed
> documentation-directory length

The formula counts only shipped document paths.
The project fixture uses relative labels for the issue rule and the review charter, which is the file that tells a reviewer what to check.
A trusted session that loads the project configuration uses absolute paths for both labels.
For that session, add twice the length of the project root path and its trailing separator.

The logical-model runtime limit and doctrine regression budgets have different
jobs. The runtime accepts a logical section at exactly 19,400 portable characters
and 105 lines. It rejects 19,401 characters or 106 lines. The five-percent reserve
rule applies to measured regression baselines. It does not apply to an input
constructed to equal a runtime rejection boundary.

These measurements execute the real `before_agent_start` doctrine hook. The
capped worker fixture has two units and four tools. Unit labels use 128
characters. Tool names use 64 characters. Descriptions use 140 characters.

| fixture | paths | portable characters | lines |
| --- | ---: | ---: | ---: |
| shipped logical section | 0 | 7,213 | 9 |
| trusted shipped-default doctrine | 5 | 14,464 | 86 |
| untrusted doctrine without a home configuration file | 4 | 2,707 | 33 |
| draft pull requests, shipped policy | 6 | 14,534 | 87 |
| capped workers, shipped policy | 5 | 15,811 | 96 |
| draft plus capped workers | 6 | 15,881 | 97 |
| deferred issues plus capped workers | 5 | 15,885 | 97 |
| routing recommendations plus capped workers | 5 | 15,864 | 97 |
| draft plus deferred issues and capped workers | 6 | 15,955 | 98 |
| draft plus routing recommendations and capped workers | 6 | 15,930 | 98 |
| deferred issues plus routing recommendations and capped workers | 5 | 15,938 | 98 |
| canonical maximal baseline with all workflow options | 6 | 16,004 | 99 |
| maximal baseline with an open change | 6 | 16,202 | 100 |
| maximal baseline with source and legacy root log | 6 | 16,432 | 102 |
| dogfood `.pi/slate.json` with three extension units, the issue rule and project review | 6 | 16,620 | 124 |
| runtime boundary plus draft and capped workers, source and legacy log | 6 | 28,497 | 100 |
| runtime boundary plus draft and deferred issues, source and legacy log | 6 | 28,571 | 101 |
| runtime boundary plus routing recommendations, source and legacy log | 5 | 28,480 | 100 |
| runtime boundary plus deferred issues and routing recommendations, source and legacy log | 5 | 28,554 | 101 |
| runtime boundary plus draft and routing recommendations, source and legacy log | 6 | 28,546 | 101 |
| same boundary composition plus deferred issues | 6 | 28,620 | 102 |
| valid shipped policy plus 88 capped worker tools, source and legacy log | 6 | 34,107 | 185 |

An untrusted session with an empty home `slate.json` receives the same doctrine
as the trusted shipped-default fixture above. Both prompts include routing,
writing and interaction rules. `test/config-loading.test.ts` renders both through the real entry hooks
and checks that equality. Home preferences can change this size, just as trusted
project preferences can.

The canonical maximal baseline uses all four default logical models, all
three workflow options, and the fixed capped worker roster. Its largest variant
has an open change, one direct source folder, and a legacy root log. Its
five-percent requirement is `ceil(16,432 × 1.05) = 17,254`.
The 28,624 whole-doctrine ceiling exceeds it. The table pins all eight
combinations of the three workflow options with the capped worker roster. The
project fixture reads `.pi/slate.json`.
Render the doctrine again when that file, `.pi/issue-workflow.md` or `.pi/review-perspectives/workflow-structure.md` changes.

The four routing-enabled rows from 28,480 through 28,620 are
boundary-composition controls. The 28,497 and 28,571 rows keep the
routing-recommendation feature off as compatibility controls. The largest boundary composition is four characters below the limit.
Each row combines a valid logical section padded to exactly 19,400 characters with supported doctrine tails. The rows do not define reserve-bearing
baselines. Every row remains below the 28,624 portable-character ceiling.
The equality fixture shortens one tool description by 33 characters.
It adds a third worker unit. A 31-character label on that unit reaches 28,624.
A 32-character label reaches 28,625, the first value beyond the ceiling.

The over-cap counterfactual uses a valid shipped logical policy and one supported
worker-extension unit with 88 capped tools. It also includes an open change,
its source, and the legacy root log. Its 34,107 portable characters exceed
the whole-doctrine ceiling by 5,483. The check measures the whole doctrine
directly.
Worker-extension doctrine has no runtime size cap, so the fixture reaches the
whole-doctrine guard rather than failing logical-policy validation first.

Exact literals fail on any fixture size change. Coarse ceilings stop cumulative
growth. A changed fixture requires a fresh production render.
Update matching copies in `docs/context-budget.md` (including the phase-row table),
`verification/README.md`, `verification/resolver-checks.mjs`,
`test/doctrine-contract.test.ts`, `test/config-loading.test.ts`,
`test/logical-model-policy.test.ts`, and `test/focused-decisions-contract.test.ts`.
Check the phase-row table with `test/workflow-context-budget.test.ts`.
The logical-section limits remain 19,400 characters and 105 lines. The
all-tail limit remains 24,600 characters. The whole-doctrine ceiling is 28,624 characters.

The shipped model policy section has a hard limit of 10,000 portable characters
and nine lines. The approval date is 2026-12-17. Do not raise the character limit.
Shorten or remove cautions when new text would exceed the limit.
A fifth default model needs a new user approval.

For the comparison with the fixed earlier commit, both sides receive the same
candidate shipped policy input. The earlier code uses explicit default membership and adds candidate definitions
that it does not define. Trusted project configuration supplies these rows. A check requires equal resolved ordinary policy rows in the same order.
The check compares model names, both ratings, effort, preferred providers,
permitted provider routes, guidelines and cautions. It excludes source metadata.
This comparison does not measure growth of the shipped policy text.
The comparison allows up to 2,389 added portable characters in the full doctrine.
The reduced doctrine allows no growth. Separate controls reject excess text
added per caution row or only when several rows appear.

The review-rules cap is 24,403 UTF-8 bytes, enforced by the resolver checks.
A separate checked ceiling limits the delivered review rules to 24,203 bytes.
For ordinary research with publishing off, the limit formula uses the classification and recovery base values of 81,243 required and 154,549 maximum bytes.
See [Workflow context by phase](#workflow-context-by-phase) for the current limits.
The **protected pool** is context reserved for later workflow documentation.
The protected pool owns 211 bytes (187 + 5 + 17 + 2). This ownership adds no measured headroom.
The safe-write allocation does not draw from that pool.

### Worker writing preamble

The doctrine table does not include the worker preamble. It belongs
to each worker session's system prompt, not to the orchestrator's
per-turn doctrine.

| Worker preamble form | UTF-8 bytes | Increase from base |
| --- | ---: | ---: |
| Base | 1,958 | — |
| Base + complete writing guidance | 3,599 | 1,641 |
| Base + reviewer charter | 4,113 | 2,155 |
| Base + complete writing guidance + reviewer charter | 5,754 | 3,796 |

The preamble explains that the harness runs calls issued in one turn at the
same time. It also explains that cumulative token cost grows with the square of
the number of turns because each turn resends the conversation history.

The writing guidance is 1,640 bytes. It includes the design-scope exception and 447 bytes of description rules.
The reviewer charter constant is 2,154 bytes.
The writing addendum needs one separating space. The reviewer charter addendum
needs one separating newline. The current text uses UTF-8 punctuation, so byte
and character counts can differ.
These figures measure the preamble in the worker system prompt.
Slate assembles it once per session. Each ordinary worker request includes it.
For example, a worker with full guidance that reads a file and then answers
carries the 1,641-byte addition in both requests. The 3,282-byte total measures
logical request content, not billed input.

### Change-folder guidance

Each admitted action adds one change-level system block after the preamble.
Record-writing types share one block. Review types share another.
The canonical change name uses a date stamp and 32 lowercase hexadecimal characters.
Its action path adds `/tmp/action.` and six allocator characters.
Portable review sizes omit the installed documentation directory prefix and keep all other bytes, including the filename.

| Canonical addition | Block bytes | Separator bytes | Complete bytes | Limit |
| --- | ---: | ---: | ---: | ---: |
| Open-change record-writing system | 1282 | 2 | 1284 | 1285 |
| Open-change review system | 695 | 2 | 697 | 700 |
| No-change record-writing system | 149 | 2 | 151 | 180 |
| No-change review system | 613 | 2 | 615 | 700 |
| Open-change hidden action message | 162 | 0 | 162 | 180 |
| No-change hidden action message | 0 | 0 | 0 | 0 |

The message includes both final line feeds. System blocks have no final line feed.
Open-change record-writing system totals are 3,242 or 4,883 bytes without or with writing guidance.
Open-change review system totals (portable) are 4,810 or 6,451 bytes without or with writing guidance.
These totals exclude selected review guidance, prompt documents, base Pi text, and provider framing.

The parent-session cache key stays unchanged.
System blocks vary by change and type group, never by action.
Otherwise matching inputs share a system prefix within that group and change.
Across changes, the shared prefix ends before the changed folder name.

Slate delivers the action path only in its generated hidden action message.
Compression input excludes that message.
Slate keeps the path out of system guidance and generated episode fields.
Worker messages, tool results, and compaction summaries can still quote the path.
Compaction preserves the change-level system block but can lose the hidden action message.
A worker without that path pauses destination-dependent writes.

Scratch placement excepts required outside-checkout tool folders under their own rules.
The record-writing block includes that exception within its 1,285-byte limit.

### Implementer task guidance

Slate adds report instructions to an implementer's task message.
The system preamble and task guidance have separate costs.
The track-3 fixture uses a canonical change folder and no earlier episodes.
Its generated guidance is 1,926 UTF-8 bytes without a source folder.
With a canonical source folder, the guidance is 2,480 bytes.
The portable count removes only the installed documentation-directory prefix.
It keeps the filename and all other bytes.
Two references add twice the prefix's UTF-8 byte length as a separate installation cost.
The count excludes the original task and its separating newlines.

| Writing guidance | System preamble bytes | Task guidance bytes, no source / source | Sum, no source / source |
| --- | ---: | ---: | ---: |
| Off | 1,958 | 1,926 / 2,480 | 3,884 / 4,438 |
| On | 3,599 | 1,926 / 2,480 | 5,525 / 6,079 |

The sums exclude message and provider framing.
They do not join the preamble and task as one system block.
These worker measurements are separate from the doctrine table and raise no budget.

## Worker actions

The budget above applies to the orchestrator. Each worker session runs one action.
Slate does not select worker actions by prompt size. Pi owns worker compaction
and context overflow behavior. `model-routing.md` documents logical selection,
validation, and recovery.

Slate queues one hidden tool reminder per eligible tool round. When writing
is due and permitted, the same reminder adds the full worker writing guidance.
Use pi 1.11.0 to reproduce these UTF-8 byte counts.
The table includes the step sentence.
When a worker extension owns the step tool name, each size is 85 bytes smaller.
An announcement from Slate's step tool alone sends no reminder.

| Worker reminder form | Content | Converted without timestamp | Provider-facing object | Saved JSON Lines record |
| --- | ---: | ---: | ---: | ---: |
| Tools only | 415 | 468 | 494 | 584 |
| Tools with full writing guidance | 2,057 | 2,129 | 2,155 | 2,245 |

The standalone writing form includes its header. It uses 1,659 bytes. Slate caps it at 1,659 content bytes
with no reserve. The combined reminder keeps the tools opening and replaces
the writing header with two line feeds. This adds 1,642 content bytes.
Slate checks the increment against the same cap. The cap does not cover tools
text or serialization.

Pi converts each reminder to a user message with one text part. The
provider-facing figure includes the timestamp. The saved record includes
two eight-character identifiers, a timestamp and the final line feed.
Escaped line feeds make the serialized increase 1,661 bytes per
appearance. The figures measure compact JavaScript Object Notation (JSON).
They include no installed path. They do not measure network bytes or tokens.

| Worker context item | Copies in request N | Cumulative appearances across N requests |
| --- | ---: | ---: |
| Tool reminder, any form | N - 1 | N × (N - 1) / 2 |

The row assumes a fresh session with `N` requests and one normal turn per
request. Each of the first `N - 1` turns sends one tool reminder after a
qualifying result. The next request takes it immediately and every later
request retains it. The number of tool reminders does not show when writing
arrives. A session can retain tools-only reminders without any writing.

In that sequence, an interval of `k` turns makes writing due after turn `k`.
Turn `k + 1` offers the first chance to attach writing if it has an eligible
tool result. Writing must be permitted and fit the cap. The combined send must
return normally. If the next request takes that reminder, writing first appears
in request `k + 2`. It joins again every `k` turns under the same conditions.
If every later request retains it, a combined reminder from turn `i` adds its
serialized increase to each of the next `N - i` requests. Slate sends no
additional reminder for writing.

Queue order, retries, failover and compaction can change delivery and retention.
The row does not bound total request cost. Provider cache reads can reduce billed
input without reducing appearances.

### Implementation reference and specialist charters

The implementation reference is one exact block in each implementation dispatch.
Each of the four specialist charter figures measures its complete shipped file,
including the level-one heading and final line feed. An automatic implementation
review loads the common policy and implementation input once. The input file includes
one shared design-quality rule after the input restrictions. Slate then loads each
selected perspective once in selection order. Each perspective file includes its
questions and examples of useful evidence.

| bounded block | exact UTF-8 bytes |
| --- | ---: |
| implementation-dispatch focused-context reference | 226 |
| non-local logic defect reviewer charter | 2,469 |
| consumer contract break reviewer charter | 2,747 |
| governing-rule defect reviewer charter | 2,865 |
| unreported failure reviewer charter | 2,391 |

Production-rendered injected text replaces the two installed-path placeholders
with absolute shipped paths. The path-normalized count removes the exact
installed `docs/` and `extension/` directory prefixes and keeps each filename.
The generic reviewer evidence charter, task, provider framing, and manually supplied review data are
outside these figures. Counts are UTF-8 bytes, not token or billing estimates.
The two shared files appear once in each total. The shared design-quality rule
appears once inside the implementation input file. Each selected file contributes
its questions and evidence examples once. A merged specialist review adds each
selected file once and does not repeat the shared files.

| selected perspective | rendered injected bytes | path-normalized injected bytes |
| --- | ---: | ---: |
| Reviewer I | 9,271 | 9,148 |
| Concurrency reviewer | 7,933 | 7,810 |
| Data loss and recovery reviewer | 8,128 | 8,005 |
| Security reviewer | 8,075 | 7,952 |
| Performance reviewer | 8,130 | 8,007 |
| Test-quality and structure reviewer | 9,366 | 9,243 |
| Prose reviewer | 8,342 | 8,219 |
| Licensing reviewer | 8,073 | 7,950 |
| Non-local logic defect reviewer | 9,075 | 8,952 |
| Consumer contract break reviewer | 9,353 | 9,230 |
| Governing-rule defect reviewer | 9,471 | 9,348 |
| Unreported failure reviewer | 8,997 | 8,874 |

The rendered column uses installed directory prefixes totaling 123 UTF-8 bytes.
Prefixes totaling 145 bytes add 22 bytes to each rendered row. Portable counts stay unchanged.
These totals exclude the separate change-level review block and hidden action message.
Review threads open `review-write-scope.md` from the generated guidance.
Slate does not insert that document into the system prompt or count it as an orchestrator read.

The focused-reference figure measures one reference copy in one implementation
dispatch. It excludes the research log and every other task input. Worker history
can resend that reference in later model requests. The figure is not a total
conversation-size or billing promise. Each charter row measures one role file.
These figures add no runtime limit and raise no existing budget. The on-demand
P13 author guideline body contains 2,400 UTF-8 bytes. Its subsection heading
and following blank line add 35 bytes. The heading and body together contain
2,435 bytes. Its separate principle-table row contains 201 bytes. Neither enters injected totals or the always-loaded
principle subset.

P14 enters neither injected totals nor the always-loaded principle subset.
Read P14 only when reading [design-principles.md](design-principles.md).
Design-track planning alone does not require design-principles.md.
Explaining or changing Slate can require design-principles.md.
Unusual routing or compaction can also require design-principles.md.
Routine dispatch does not require design-principles.md.

The P14 body contains 431 UTF-8 bytes, including the final line feed.
The heading and body contain 459 bytes.
The separate principle-table row contains 145 bytes without its final line feed.
A blank separator before § 5 of design-principles.md adds one byte outside the 459-byte figure.
The complete design-principles.md document adds 606 bytes for P14.

## Using a larger window for GPT-6.1 Sol

OpenAI accepts at most 922,000 input tokens for `gpt-6.1-sol`.
Pi registers `openai/gpt-6.1-sol` with a 272,000-token window and a maximum output of 128,000 tokens.
The registered window equals the long-context pricing boundary.

Pi replaces older messages with a summary during compaction.
Pi compacts when the token count is above the registered window minus the reserve.
The default reserve is 16,384 tokens.
With a 1,050,000-token window, Pi compacts above 1,033,616 tokens.
That threshold exceeds the input limit.
Use a 922,000-token window so Pi compacts above 905,616 tokens with the default reserve.

First, set `modelOverrides` in `models.json` in Pi's agent directory, normally `~/.pi/agent/models.json`.
Merge this block into the file if it exists.
The [context window notice](configuration.md#context-window-notice) shows the path and the settings for affected models.

```json
{
  "providers": {
    "openai": {
      "modelOverrides": {
        "gpt-6.1-sol": { "contextWindow": 922000 }
      }
    }
  }
}
```

Second, if you also want a higher Slate pause budget, add the override below.
Use `slate.json` in Pi's agent directory or `.pi/slate.json` in a trusted project.
Keep the full nested form shown below.
A bare `{"match": …, "tokens": …}` used as the `contextBudget` value sets
a global token budget. Slate drops its `match`.
Slate reports a warning about the unknown key.

```json
{
  "contextBudget": {
    "overrides": [
      { "match": "openai/gpt-6\\.1-sol", "tokens": 850000 }
    ]
  }
}
```

Then restart Pi to apply both edits in a new session.
If you edited only `models.json`, you can also open `/model`, wait for the list to refresh and select the model again.

With the default 16,384-token compaction reserve, Slate caps the budget at 872,848 tokens for this window.
The configured 850,000-token budget is below that cap.
That budget is about 92.2% of the 922,000-token window.

WARNING: every request above 272,000 input tokens uses the long-context
rates listed above for the full request.

Logical-model routing does not change this context-window setting. Pi's registry
remains the runtime source for context capacity.

Compression requests are the one exception. On an OpenAI GPT-6-or-later route, a
compression request uses a context window of at least 1,050,000 tokens, as
[model-routing.md](model-routing.md) § Shipped definitions describes.

## Accepted limitations

- If the effective pause threshold exceeds the active model's pricing
  boundary, a request can use the higher rates before Slate pauses.
  This can happen with an expanded window or a larger registered window.
  For example, Pi registers `openai-codex/gpt-6.1-sol` with a 500,000-token
  window. With the default reserve, the built-in pause threshold is 400,000
  tokens, above the pricing boundary of 272,000 input tokens.
  To leave more room before the boundary, set a lower budget, such as
  240,000 tokens. Match the override to the active `provider/id`.
  The example override matches only `openai/gpt-6.1-sol`.
  One large turn can still cross the pricing boundary before the pause.
- A large turn can cross both the pause and compaction thresholds.
  If Slate has already paused, Pi can compact the context before the
  orchestrator writes the handoff brief. Episodes and thread state remain
  on disk.
- The doctrine sizes above cover the stated fixtures only. A project that
  injects `doctrineExtraPath` or `orchestratorPromptDocs` pays for those on top.
  A larger worker-extension roster also adds context beyond the representative
  fixtures. Slate imposes no runtime doctrine-size limit. This content simply
  leaves less room under the context budget.


<!-- workflow-phase:start -->
## Workflow context by phase

The doctrine is the workflow guidance rendered for the orchestrator. Each row
adds cumulative required document reads to that guidance. Earlier reads stay
in later rows. A later whole-file read replaces section ranges. Overlapping
ranges count once. Section ranges include headings, subsections, separators,
and final line feeds up to the next heading of the same or higher level.
The phase rows preserve accumulation for single-track work without a handoff.
The orchestrator reads all 522 bytes of the shared diagram rules in phase 1.

Each fixture uses trusted shipped policy, no worker extensions, and one open
change with a 56-character name. It has no source change. Deferred issues and
routing recommendations are off. The doctrine includes the handoff tool instruction.
Ordinary plans have no nested trigger.
Nested plans read the recursive workflow during research. Publishing adds
the publishing document during research. These are allowed compositions,
not maximum configurations. The 36 rows follow the lifecycle order, with four scenarios for each phase.

UTF-8 means Unicode Transformation Format, 8-bit. Bytes use UTF-8 source text.
Only the installed documentation-directory prefix is removed from doctrine.
Filenames and all other text remain. Estimated tokens equal ceil(bytes / 4)
for each complete total. This estimate is not a tokenizer result.
The excluded installed path cost is 5 times the prefix byte length with
publishing off and 6 times that length with publishing on. Tests measure
this cost separately. It depends on the installation path.

The user approved prior limits on 2026-10-16. Each initial byte limit
is ceil(baseline bytes * 1.05). Tests enforce total <= stored literal limit.
The token limit is ceil(byte limit / 4).
The reserve applies at approval and does not change as the text grows.
A maximum includes all applicable optional reads except reads of worker-only documents after a worker failure.
A session with such a read can exceed the published total.
[Issue SLA-752](https://youtrack.jetbrains.com/issue/SLA-752) tracks how to count these reads.
Removing ranges from a measured set cannot increase its size.
The nested research maximum limits are 233,984 bytes with publishing off
and 250,828 bytes with publishing on.
Their estimated token limits are 58,496 and 62,707.
The fixed historical safe-write raise G is 2,593 bytes.
The approval of 2026-11-26 assigns 410 bytes of shipped model policy text to each comparison start.
The same approval assigns 410 bytes to the seven funded ordinary maximum limits.
Each limit uses its approved share minus the read byte saving.
The phase limits include only the measured growth that each row needs for the interaction requirements.
The approvals of 2026-12-17 set the comparison limits and growth ceilings.
A separate approval on that date supplies ten bytes to each of the six ordinary required limits and each of the 24 growth ceilings in phases 7 to 9.
That separate approval permits no other increase.
The table gives the current phase limits.
On 2026-12-19 the user approved increases to 26 read limits for the review document reflow.
For ordinary work with publishing off or on, phases 2 to 4 add 72 bytes to each required and maximum limit.
Phases 5 to 9 add 51 bytes to each required limit.
Phases 5 and 6 add 117 bytes to each maximum limit.
The review document reflow approval sets 66 growth ceilings to measured values after removing the prior review text measurement change.
The table shows the full measured sizes.
The review document reflow approval permits no other increase.
Ordinary research with publishing off measures 94,390 required and 181,490 maximum bytes.
Its limits are 94,390 required and 181,614 maximum bytes.
Each phase row and session read has separate required and maximum growth ceilings.
Each growth ceiling equals the approved byte measurement for that read.
No growth ceiling adds reserve or transfers savings between rows.
The approval of 2026-12-18 applies only to the limits set by the record rule change.
A read that exceeds its comparison limit uses its measured size as its limit.
A read that fits keeps its comparison limit.
Before any later increase, present the proposed literal limit and obtain user approval.
On 2026-12-19 the user also approved increases to 13 read limits for the design document reflow, which covers the design, map and writing documents.
The user approved each literal limit of that increase.
For ordinary work with publishing off or on, phases 1 to 6 add 137 bytes to each maximum limit.
The child research reservation adds 137 bytes to its maximum limit.
The design document reflow approval raises 38 maximum growth ceilings by 137 bytes.
The design document reflow approval permits no other increase.
On 2026-12-21 the user approved these limits for the explanation rule.
For ordinary work in phase 1, the required and maximum limits are 91,575 and 174,093 bytes with publishing off.
With publishing on, the phase 1 limits are 103,087 and 185,605 bytes.
In phases 2 to 4, the required and maximum limits are 127,684 and 210,202 bytes with publishing off.
With publishing on, the limits for phases 2 to 4 are 139,196 and 221,714 bytes.
In phases 5 and 6, the required and maximum limits are 151,848 and 262,249 bytes with publishing off.
With publishing on, the limits for phases 5 and 6 are 163,360 and 273,761 bytes.
In phases 7 to 9, the required and maximum limits are 175,149 and 309,373 bytes with publishing off.
With publishing on, the limits for phases 7 to 9 are 186,661 and 326,218 bytes.
Session reads use the same limits as the corresponding phases.
The required and maximum limits for the child research reservation are 91,575 and 174,093 bytes.
The explanation rule approval sets all 38 required and maximum growth ceiling pairs to their measured values.
The approval sets the hidden reminder bound to 3,030 bytes, the whole-doctrine ceiling to 27,273 portable characters and the original-base growth allowance to 1,014 portable characters.
The explanation rule approval permits no other increase.

On 2026-12-22 the user approved these maximum limits for the user request rule.
For ordinary work in phase 1, the required and maximum limits are 92,701 and 176,541 bytes with publishing off.
With publishing on, the phase 1 limits are 104,213 and 188,053 bytes.
In phases 2 to 4, the required and maximum limits are 128,810 and 212,650 bytes with publishing off.
With publishing on, the limits for phases 2 to 4 are 140,322 and 224,162 bytes.
In phases 5 and 6, the required and maximum limits are 152,974 and 264,697 bytes with publishing off.
With publishing on, the limits for phases 5 and 6 are 164,486 and 276,209 bytes.
In phases 7 to 9, the required and maximum limits are 177,556 and 309,373 bytes with publishing off.
With publishing on, the limits for phases 7 to 9 are 189,068 and 326,218 bytes.
Session reads use the corresponding phase limits.
The maximum approved limits for the child research reservation are 92,701 required and 176,541 maximum bytes.
The active limits use the measured sizes where an increase is needed.
The user request rule approval sets all 38 required and maximum growth ceiling pairs to their measured values.
The approval sets the hidden reminder bound to 3,437 bytes and the whole-doctrine ceiling to 27,664 portable characters.
The original-base growth allowance is 1,405 portable characters for the full doctrine and zero for the reduced doctrine.
The user request rule approval permits no other increase.

On 2026-12-22 the user approved these maximum limits for the handoff rules.
For ordinary work in phase 1, the required and maximum limits are 93,596 and 177,417 bytes with publishing off.
With publishing on, the phase 1 limits are 105,108 and 188,929 bytes.
In phases 2 to 4, the required and maximum limits are 129,705 and 213,526 bytes with publishing off.
With publishing on, the limits for phases 2 to 4 are 141,217 and 225,038 bytes.
In phases 5 and 6, the required and maximum limits are 153,869 and 265,573 bytes with publishing off.
With publishing on, the limits for phases 5 and 6 are 165,381 and 277,085 bytes.
In phases 7 to 9, the required and maximum limits are 178,432 and 309,373 bytes with publishing off.
With publishing on, the limits for phases 7 to 9 are 189,944 and 326,218 bytes.
Session reads use the corresponding phase limits.
The maximum approved limits for the child research reservation are 93,596 required and 177,417 maximum bytes.
Active limits use the measured sizes where they increase. Nested limits stay fixed.
The handoff rule approval sets all 38 growth ceiling pairs to measured sizes.
The full doctrine may add 1,430 portable characters.
The reduced doctrine allows no growth.
The handoff rule approval permits no other increase.

On 2026-12-26 the user approved these maximum limits for the separation principle.
For ordinary work in phase 1, the maximum limits are 179,337 bytes with publishing off and 190,849 bytes with publishing on.
In phases 2 to 4, the maximum limits are 215,446 bytes with publishing off and 226,958 bytes with publishing on.
In phases 5 and 6, the maximum limits are 267,493 bytes with publishing off and 279,005 bytes with publishing on.
The child research maximum limit is 179,337 bytes.
The separation principle approval raises 38 maximum growth ceilings by 1,973 bytes each.
The separation principle approval permits no other increase.

On 2027-01-01 the user approved upper bounds for the need principle.
For ordinary work in phase 1, the upper bounds are 180,837 bytes with publishing off and 192,349 bytes with publishing on.
In phases 2 to 4, the upper bounds are 216,946 bytes with publishing off and 228,458 bytes with publishing on.
In phases 5 and 6, the upper bounds are 268,993 bytes with publishing off and 280,505 bytes with publishing on.
The upper bound for child research is 180,837 bytes.
The user approved an increase of at most 1,600 bytes for each of the 38 maximum growth ceilings.
The active limits use the measured sizes.
For ordinary work in phase 1, the active limits are 180,837 bytes with publishing off and 192,349 bytes with publishing on.
In phases 2 to 4, the active limits are 216,946 bytes with publishing off and 228,458 bytes with publishing on.
In phases 5 and 6, the active limits are 268,993 bytes with publishing off and 280,505 bytes with publishing on.
The active child research maximum limit is 180,837 bytes.
The 38 active maximum growth ceilings are 1,600 bytes higher.
The need principle approval permits no other increase.

On 2027-01-01 the user approved upper bounds for the long work rule.
The whole doctrine may reach 28,661 portable characters.
The full doctrine may grow by 2,430 portable characters from the original base.
The reduced doctrine allows no growth.
The active figures are 28,624 and 2,389.
The table gives the approved limits for ordinary work.

| Phase | Publishing off, required / maximum bytes | Publishing on, required / maximum bytes |
| --- | ---: | ---: |
| 1 | 94,588 / 181,837 | 106,100 / 193,349 |
| 2 to 4 | 130,697 / 217,946 | 142,209 / 229,458 |
| 5 and 6 | 154,861 / 269,993 | 166,373 / 281,505 |
| 7 to 9 | 179,424 / 309,373 | 190,936 / 326,218 |

Child research shares the phase 1 publishing-off bounds.
Each of the 38 growth ceiling pairs may add at most 1,000 bytes to each side.
The measured increase is 959 bytes on each side.
The active phase limits use the measured values where an increase is needed.
Nested limits stay fixed.
The long work rule approval permits no other increase.

The protected pool owns 211 bytes (187 + 5 + 17 + 2). This ownership adds no measured headroom. Unused share moves only by recorded user decision.

| Phase | Publishing | Plan | Required bytes | Estimated tokens | Byte limit | Token limit | Conditional maximum bytes | Estimated tokens | Byte limit | Token limit |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1. Research | off | ordinary | 94390 | 23598 | 94390 | 23598 | 181490 | 45373 | 181614 | 45404 |
| 1. Research | off | nested | 109703 | 27426 | 130031 | 32508 | 196803 | 49201 | 233984 | 58496 |
| 1. Research | on | ordinary | 105902 | 26476 | 105902 | 26476 | 193002 | 48251 | 193126 | 48282 |
| 1. Research | on | nested | 121215 | 30304 | 146875 | 36719 | 208315 | 52079 | 250828 | 62707 |
| 2. Risk assessment | off | ordinary | 130499 | 32625 | 130499 | 32625 | 217599 | 54400 | 217723 | 54431 |
| 2. Risk assessment | off | nested | 145812 | 36453 | 168576 | 42144 | 232912 | 58228 | 242768 | 60692 |
| 2. Risk assessment | on | ordinary | 142011 | 35503 | 142011 | 35503 | 229111 | 57278 | 229235 | 57309 |
| 2. Risk assessment | on | nested | 157324 | 39331 | 185420 | 46355 | 244424 | 61106 | 259612 | 64903 |
| 3. Design validation | off | ordinary | 130499 | 32625 | 130499 | 32625 | 217599 | 54400 | 217723 | 54431 |
| 3. Design validation | off | nested | 145812 | 36453 | 168576 | 42144 | 232912 | 58228 | 242768 | 60692 |
| 3. Design validation | on | ordinary | 142011 | 35503 | 142011 | 35503 | 229111 | 57278 | 229235 | 57309 |
| 3. Design validation | on | nested | 157324 | 39331 | 185420 | 46355 | 244424 | 61106 | 259612 | 64903 |
| 4. Focus reconfirmation | off | ordinary | 130499 | 32625 | 130499 | 32625 | 217599 | 54400 | 217723 | 54431 |
| 4. Focus reconfirmation | off | nested | 145812 | 36453 | 168576 | 42144 | 232912 | 58228 | 242768 | 60692 |
| 4. Focus reconfirmation | on | ordinary | 142011 | 35503 | 142011 | 35503 | 229111 | 57278 | 229235 | 57309 |
| 4. Focus reconfirmation | on | nested | 157324 | 39331 | 185420 | 46355 | 244424 | 61106 | 259612 | 64903 |
| 5. Adversarial design review | off | ordinary | 154663 | 38666 | 154663 | 38666 | 269646 | 67412 | 269770 | 67443 |
| 5. Adversarial design review | off | nested | 169976 | 42494 | 192928 | 48232 | 284959 | 71240 | 296293 | 74074 |
| 5. Adversarial design review | on | ordinary | 166175 | 41544 | 166175 | 41544 | 281158 | 70290 | 281282 | 70321 |
| 5. Adversarial design review | on | nested | 181488 | 45372 | 209772 | 52443 | 296471 | 74118 | 313137 | 78285 |
| 6. Final design approval | off | ordinary | 154663 | 38666 | 154663 | 38666 | 269646 | 67412 | 269770 | 67443 |
| 6. Final design approval | off | nested | 169976 | 42494 | 192928 | 48232 | 284959 | 71240 | 296293 | 74074 |
| 6. Final design approval | on | ordinary | 166175 | 41544 | 166175 | 41544 | 281158 | 70290 | 281282 | 70321 |
| 6. Final design approval | on | nested | 181488 | 45372 | 209772 | 52443 | 296471 | 74118 | 313137 | 78285 |
| 7. Track loop | off | ordinary | 179226 | 44807 | 179226 | 44807 | 297536 | 74384 | 309373 | 77344 |
| 7. Track loop | off | nested | 194539 | 48635 | 217559 | 54390 | 297536 | 74384 | 309373 | 77344 |
| 7. Track loop | on | ordinary | 190738 | 47685 | 190738 | 47685 | 309048 | 77262 | 326218 | 81555 |
| 7. Track loop | on | nested | 206051 | 51513 | 234403 | 58601 | 309048 | 77262 | 326218 | 81555 |
| 8. Final acceptance | off | ordinary | 179226 | 44807 | 179226 | 44807 | 297536 | 74384 | 309373 | 77344 |
| 8. Final acceptance | off | nested | 194539 | 48635 | 217559 | 54390 | 297536 | 74384 | 309373 | 77344 |
| 8. Final acceptance | on | ordinary | 190738 | 47685 | 190738 | 47685 | 309048 | 77262 | 326218 | 81555 |
| 8. Final acceptance | on | nested | 206051 | 51513 | 234403 | 58601 | 309048 | 77262 | 326218 | 81555 |
| 9. Delivery | off | ordinary | 179226 | 44807 | 179226 | 44807 | 297536 | 74384 | 309373 | 77344 |
| 9. Delivery | off | nested | 194539 | 48635 | 217559 | 54390 | 297536 | 74384 | 309373 | 77344 |
| 9. Delivery | on | ordinary | 190738 | 47685 | 190738 | 47685 | 309048 | 77262 | 326218 | 81555 |
| 9. Delivery | on | nested | 206051 | 51513 | 234403 | 58601 | 309048 | 77262 | 326218 | 81555 |

### Session reads

A verified reset restarts the fixed-document reads in the same Pi session.
A refusal, failure, cancellation or resume without transfer keeps the current set.
Single-track work has no mandatory handoff.

Each start rereads the accumulated fixed-document set for its phase and plan.
Nested phase-1 resume starts include design-track entry and optional handoffs.
Their required sets cover unchanged-record reconciliation without added definitions.
Their conditional maxima add focus and coverage definitions for renewed focus judgment.
These two ranges in [blast-radius.md](blast-radius.md) add 29,840 bytes.
Root research starts add neither range, including with a nested plan.
From phase 2, the whole [blast-radius.md](blast-radius.md) already contains both ranges.

| Session start | Entry phase | Plan | Added required reads | Added conditional reads |
| --- | --- | --- | --- | --- |
| Root research | 1 | ordinary or nested | none | none |
| Optional handoff | 1 | ordinary | none | none |
| Design track or optional handoff | 1 | nested | none | [Focus areas and their gates](blast-radius.md#focus-areas-and-their-gates), including Judged proof and risk record, plus [Review coverage and the coverage register](blast-radius.md#review-coverage-and-the-coverage-register) |
| Code track, including the second boundary | 7 | ordinary or nested | none | none |
| Parent return | continuing phase 2–9 | ordinary or nested | none | none |
| Optional handoff | continuing phase 2–9 | ordinary or nested | none | none |

All starts use the corresponding phase limits. Only nested phase-1 resume maxima
differ from the phase totals. Their measured entry totals follow.

| Publishing | Required bytes | Estimated tokens | Conditional maximum bytes | Estimated tokens | Byte limit | Token limit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| off | 109703 | 27426 | 226643 | 56661 | 233984 | 58496 |
| on | 121215 | 30304 | 238155 | 59539 | 250828 | 62707 |

The doctrine requires common change records at every start. Nested planning
and resume load recursive workflow. A new set cannot reuse prior context
to skip review rules, rationale, or unusual-prose guidance when applicable.
Resume reconciles records, accepted history, focus, coverage, and the live difference.
Variable records remain required evidence but are outside fixed-document bytes.
Tests compare document identities, conditions, and selected range unions.
Current source rules release no fixed-document read at a handoff.

A handoff saves retained conversation content, including messages, episodes,
and variable records. It does not save required fixed-document reads.
These tables exclude that conversation content and repeated reads.
They do not measure the total context saving from a handoff.

Conditional sets have the following whole-document costs. Early notes cost
zero extra after required notes enter phase 7. Unusual prose costs zero extra
when manual review already includes writing guidance. Nested plans already
include the recursive workflow. Ordinary plans add it to their maximum from
phase 7 before a split proposal. Manual review includes common policy, writing
guidance, and all twelve charters from phase 5. Built-in review loads its
implementation input for workers only. It adds no orchestrator read.
| Conditional set | Bytes | Estimated tokens |
| --- | ---: | ---: |
| Rationale | 38860 | 9715 |
| Unusual prose | 28477 | 7120 |
| Early notes | 11986 | 2997 |
| Ordinary split | 15313 | 3829 |
| Manual review | 56360 | 14090 |
| Record exception | 7777 | 1945 |

Maps and designs have soft guidelines of about 1,500 and 2,500 words.
Diagrams do not count. The map reference is 3,680 bytes per full read.
See [maps.md](maps.md) for its worker readers.
The design reference is 3,900 bytes per full read.
Diagram authors also read the 522-byte shared rules.
Count 4,202 bytes for map authors and 4,422 bytes for design authors.
Name [design-format.md](design-format.md) in design-writing tasks.
Count each worker read, including repeats.
Worker reads, record text and composed drafts are separate costs outside the fixed orchestrator rows.
The safe-write section is 14,793 bytes and includes privacy rules.
Only its worker read is a separate excluded cost. Its orchestrator read enters phase totals.
Whole applicable designs supplied to reviewers are excluded costs that repeat across reviewers and fix-gate rounds.
Several maps can exceed fixed-row headroom. These totals do not bound the whole conversation.

Private evidence, designs, reports, source chains, project additions, configured
prompt documents, provider framing, tools, results, message wrappers, repeated
reads, and the incoming system prompt are excluded. These variable costs can
exceed every total. Compaction can reduce retained text but not this metric.
The reference scanner checks filenames and reviewed contexts, not read semantics.
A reviewer checks recipients, conditions, dependencies, and first-read phases.
After any resume, handoff, or reread duty changes, reconcile session-entry
assignments against source duties even when tests pass. Follow
[Workflow-phase context maintenance](https://github.com/JetBrains/ytdb-slate/blob/main/verification/README.md#workflow-phase-context-maintenance)
and record either the updated assignments, expectations, and publication or a no-change decision.
<!-- workflow-phase:end -->

The whole workflow rules measure 62,305 bytes.
The whole common record rules measure 17,370 bytes.
The whole rationale measures 38,860 bytes.
The whole recovery rules measure 7,777 bytes.
The worker-only safe-record-write.md reference measures 13,990 bytes.
Its separate and repeated reads are excluded from fixed orchestrator context.
The task's installed reference path and shell quoting add variable worker costs.
Command source and optional help reads are also excluded costs.
Each non-help command call has a 2,304-byte output bound.
That bound includes a 2,048-byte report and 256 standard-error bytes.
Uncapped creation retries have no cumulative output bound.
The preservation route allows two ordinary attempts and two recovery attempts per record operation across dispatches.
Those four attempts have a 9,216-byte output bound.
Accepted occupied fresh checks consume no attempt and each adds at most 2,304 output bytes.
Repeated fresh checks have no cumulative output bound.
Output bounds grant no preservation permission.
Command help measures 999 bytes within its 1,024-byte bound.

