# Configuration

The [How Slate works](../README.md#how-slate-works) section defines orchestrator mode, worker thread, and main session.

## Configuration files and merging

Slate reads two optional configuration files at session start:

- Home: `<getAgentDir()>/slate.json`, normally `~/.pi/agent/slate.json`. Pi's `PI_CODING_AGENT_DIR` environment variable can select another agent directory.
- Project: `<cwd>/.pi/slate.json`, read **only when the project is trusted**.

Project values override home values. Objects merge recursively. Arrays, scalar values, and explicit `null` replace the home value. Arrays never append. Slate applies its setting validators after the merge.

The `notifications` group has a separate source rule. Only home settings can permit channels and text detail. A trusted project can turn channels off and lower detail. Push destinations and credentials come only from home settings.

A missing file is valid. An unreadable file, invalid JSON, or a root that is not an object produces a warning naming that file. Any such error in a permitted file blocks model routing, even when the other file is valid.

Home preferences also apply in untrusted projects. Without a home file, existing project behavior and defaults stay unchanged. Configuration edits require a new session.

Paths in `orchestratorPromptDocs`, `workerPromptDocs`, `doctrineExtraPath`, and `reviewPerspectivesPath` belong to the file that supplies the value. Relative home paths start at the agent directory. Relative project paths start at the project root, not `.pi`. Absolute paths stay absolute. See [Safety and trust](safety-and-trust.md) for the security boundary.

Pi can refresh a prompt cache by sending background requests. Slate disables those requests in every worker. Ordinary worker requests can still use prompt caching. The main session and saved Pi settings stay unchanged.

## Context window notice

The context window is the total number of tokens that a model accepts for its input and output.
The check requires an interactive terminal session with orchestrator mode on.
Slate checks the registered window at session start and when you turn orchestrator mode on.
The check covers the main model and permitted worker models with configured credentials.
When you select a different main model, Slate checks only that model.
Each affected model appears in a notice at most once per session start.

Slate reports windows below 922,000 tokens for `gpt-6-luna`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.2-sol`, `gpt-6.2-astra` and `gpt-6.3-astra`.
The notice requires Pi's `openai` provider at `https://api.openai.com`.
Slate skips other models, other providers and other addresses.
Slate also skips routes used only for episode compression, which summarizes worker results.

With a low window, Pi summarizes older worker messages earlier.
Slate can also pause the main session earlier.
The [context budget](context-budget.md) explains the separate limit for a Slate pause.

Add the JavaScript Object Notation (JSON) from the notice to `models.json` at the path it shows.
Merge it into the file if the file exists.
Restart Pi to use the new window.
You can also open `/model`, wait for the list to refresh and select the model again.
Above 272,000 input tokens, OpenAI charges 2 times the input rate and 1.5 times the output rate for the whole request.
Slate changes no settings.
To stop the notice, set `"contextWindowCheck": false` in `slate.json` in Pi's agent directory.
The notice shows the exact path.
You can also set the key in `.pi/slate.json` of a trusted project.
Start a new session to apply the setting.

## Startup workflow summary

The short workflow summary is off by default. Run `/slate summary on` to save an opt-in. This command does not show the panel immediately. Slate shows it at the next interactive terminal startup with orchestrator mode on, or when you next turn that mode on. A saved `startupSummary: false` choice stops both automatic displays. The summary explains the workflow steps. It disappears when you send your first prompt to the model. The summary says that the orchestrator calls `handoff` at required boundaries.

`/slate off` and `/slate summary off` remove a visible summary. Toggling orchestrator mode off with `/slate` also removes it. Other slash commands leave it visible unless they reload or replace the session. `/reload`, `/new`, `/resume`, and `/fork` clear the panel when they reload or replace the session. Slate then shows it only when orchestrator mode is on and the saved choice allows automatic display. Run `/slate summary` to show it on demand in any mode, even when automatic display is off. Run `/slate summary off` to stop automatic display. Run `/slate summary on` to save automatic display for the next opportunity.

Slate stores this choice as the boolean `startupSummary` key in `<getAgentDir()>/slate-preferences.json`. Pi uses `PI_CODING_AGENT_DIR` when that environment variable sets the agent directory. A missing file or key means the summary is off. Invalid values and read errors warn and enable the summary. This file does not grant home configuration permission in untrusted projects. A `startupSummary` key in either `slate.json` has no effect.

## Private project model

Run `/slate model save` to save the current model and thinking level of the main session.
Changing the session model does not save a choice.
Slate keeps the choice in the **private store**, `slate-preferences.json` in the Pi agent directory.

Slate applies the private project model at the start of an interactive main session with no conversation messages on any branch.
A fresh launch and `/new` can meet this condition.
The rule applies with orchestrator mode on or off.

A handoff reset does not apply a private project model.
Slate also excludes sessions opened by `/resume`, `/fork`, or the `--fork` option.
At startup, Slate skips a saved session whose file names a parent session.
Slate does not apply the choice on `/reload`.
Slate does not apply the choice in print mode, JSON mode, remote procedure call (RPC) mode, or worker threads.

Model selection uses this order from lowest to highest priority:

1. User Pi settings.
2. Project Pi settings. Pi uses values from `.pi/settings.json` only when it trusts the project.
3. Private project model.
4. Explicit `--model`.

When you specify a model with `--model`, Slate applies neither the stored model nor the stored thinking level.
With `--thinking` alone, Slate uses that thinking level with the stored model.
The **requested thinking level** is the command-line level when present and the stored level otherwise.
Slate sets it after switching the model.
The **effective thinking level** is the level Pi uses.

When Slate applies the choice, one notice names the model and the effective thinking level.
If both already match, Slate changes nothing and shows no notice.
If the project has no entry, Slate remains silent.
Slate warns and keeps the model Pi selected if:

- Slate cannot determine the project key.
- Slate cannot read the private store.
- The entry is invalid.
- Pi does not know the model.
- The model has no configured credentials.
- Pi refuses the switch or the switch fails before changing the session.

If a switch fails after changing the session, Slate warns and names the model and thinking level in use.
Slate records that live state.
If the requested and effective thinking levels differ, Slate reports both levels.

The **project key** identifies the project in `slate-preferences.json`.
Run `/slate model` to show the saved choice and its project key.
If the project has no stored model, Slate shows the key and reports the absence.
Slate warns if the stored entry is invalid.
Run `/slate model clear` to remove the choice.
If there is no entry to clear, Slate reports that and leaves the file unchanged.

Slate treats any input whose first word after `/slate` starts with `model` as a model command.
Letter case does not matter.
For any form other than the three listed above, Slate shows the valid forms.
Slate leaves orchestrator mode unchanged.

A worktree is a directory where Git checks out files.
The **Git common directory** holds Git data shared by all worktrees of one clone.
Slate uses its real path as the project key.
All worktrees of one clone share one key.
A bare repository has no worktree and uses its own directory as the Git common directory.

Slate searches the working directory and its parents.
The nearest directory with a `.git` entry or with Git data of its own decides the key.
A `.git` entry can be a directory or a file that points to a Git directory.
If Slate finds damaged or unreadable Git data there, it refuses to use a key.
Slate does not use a repository further up.

An empty or broken `.git` entry inside a repository also causes this refusal.
Remove the empty or broken entry to continue.
A hand-made `.git` file that points to another valid repository uses that repository's entry.
If you run `/slate model clear` inside a nested repository, Slate uses that repository's key.
A subdirectory shares its worktree's key unless a nearer `.git` entry or Git directory decides the result.
If Slate cannot read or validate that nearer entry or directory, it reports that it cannot determine the key.
If Slate finds no Git directory or `.git` entry, it uses the real path of the working directory as the key.
If Slate cannot determine the key, none of the commands uses a substitute.
Git environment variables such as `GIT_DIR` do not affect the key.

The key matches the real path of the Git common directory that Git reports for these layouts:

- A normal clone, which is a local copy of a repository.
- A linked worktree, which shares Git data with another worktree.
- A bare repository.
- A nested repository, which sits inside another repository.
- A submodule, which is a repository that another repository tracks.
- A worktree with a separate Git directory.
- A working directory inside a Git directory. Slate uses the key of the repository that owns that Git directory.
- A working directory that you reach through a symbolic link. A symbolic link is a file system entry that points to another path.

A new repository with no commits uses the same key as it does after its first commit.
The key stays the same with a detached `HEAD`, which points to a commit instead of a branch.
Git references name commits or other references.
The key also stays the same with packed references or with reftable, two ways Git stores references.

Slate checks the structure of Git files.
Slate limits how much it reads from each file.
Slate reads no Git configuration.
Slate does not check who owns the repository.
Slate does not stop when the search crosses a file system boundary.
Slate gives an otherwise valid repository a key even if Git refuses it for one of these reasons.

Slate refuses to use a key if the real path of the working directory or a Git directory is not valid text.
Slate refuses to read or write the private store if its real path is not valid text.
Before it creates the store, Slate checks the real path of the closest parent folder that exists.
Slate refuses to create the store if that path is not valid text.

Separate clones use separate Git common directories and do not share an entry.
A normal clone stores its Git common directory at `<clone>/.git`, so moving the clone changes the key.
A checkout that points to the same Git common directory after a move keeps its key.
A new clone uses the earlier entry if it has the same Git common directory path.
An entry stays until you remove it.

You can edit the file by hand. The optional `projectModels` key holds a JSON object.
Each property name is a project key. Its value holds a `model` and a `thinkingLevel`:

```json
{
  "startupSummary": true,
  "projectModels": {
    "/home/dev/project/.git": {
      "model": "anthropic/claude-sonnet-4-5",
      "thinkingLevel": "medium"
    }
  }
}
```

Use `provider/id` for `model`, not a name from Slate routing.
Slate reads the text before the first slash as the provider.
Slate cannot save a provider name with a slash or model text with white space.
The thinking level is one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`.
Remove a property from `projectModels` to remove its entry by hand.
Slate refuses to save or clear if the file or `projectModels` is not a JSON object.
You can save over an invalid entry for the current project or clear it.
Slate does not validate other projects' entries during a save or clear.
The file stays after the last clear.

Each write replaces the whole file. If writes overlap, the later write wins.
Slate keeps other keys and writes the file with two-space indentation.
A number in a key that Slate does not own changes on rewrite if JavaScript cannot represent it exactly.
Negative zero in such a key becomes zero on rewrite.

After replacing the file, Slate asks the operating system to write the folder entry to disk.
This operation is a **folder flush**.
Slate warns if the folder flush fails.
Slate gives no such warning on Windows or on a file system that offers no folder flush.

## Common starting point

Create `.pi/slate.json` when you want new interactive sessions to start in orchestrator mode:

```json
{
  "orchestratorModeDefault": true
}
```

The project must be trusted before Slate reads this file. Start a new session after any configuration change.

Routine updates to a running `thread` row occur at most once per second after its first update.
A script failure updates the row at once.
The final update appears at once.

The fact line lists details about the work.
It starts with the thread type, such as reviewer, only when `threadDevMode` is on.
Next it lists the model and its thinking level as one item.
Then it lists the cost and the context size.
The times come last.
Slate separates items with commas and leaves out missing items.

A token is a unit of text, such as a word or part of a word.
For context size, Slate shows the number of tokens the provider reports for the latest model response with a positive count.
The count can include input, output and cached text.

Slate records `started at:` when a thread gets a running place.
The row adds the requested limit to that time and shows it as `time limit at:`, followed by the limit in minutes.
The action clock starts when Slate sends the task, after it prepares the worker.
The row shows `last step at:` beside the other facts only when it shows a `Step:` line.
The last step time marks when Slate accepted that step.
Slate uses local 24-hour time and adds the date if the time is not from today.
After a thread ends, the row shows its duration as `total time:` if the thread held a running place.
A waiting row shows no cost or times.
The running panel keeps the elapsed time until the thread leaves the panel.
The panel colors the whole thread entry with the theme's warning color at 80 percent of the action time limit.
It uses the theme's error color from the limit until the entry leaves the panel.

The `thread` tool requires two descriptions for the user: `description` and `longDescription`.
Slate rejects blank descriptions.
The short description holds up to 200 characters.
The long description holds up to 1,000 characters.
Both forms show the short description in the title.
The long form also shows the long description below the title.
In fullscreen mode, click a row outside `[transcript]` to switch forms.
In either display mode, use the tool output key to switch all rows.
The default is Ctrl+O, which means Control and O together.
The line below the panel shows a hint on the left from 46 columns.
From 80 columns it also explains how to show long descriptions.

The transcript dialog shows the saved conversation and tool calls for one thread.
When a `codemode` script moves to the background, its row stays pending and hides the interim reply.
The dialog title counts these scripts while they run in the background.
When a script ends, its row shows the output with a success or error color.
Cancellation uses the error color.

A worker calls `slate_step` with two required strings: `label` and `longDescription`.
The label names the next group of actions.
The running row shows at most 120 characters of the label.
Slate shows at most 1,000 characters of the long description.
A blank label leaves the current step and its time in place.
Each accepted step replaces both descriptions and the step time, even when the label repeats.
A blank long description leaves only the label visible.
Both forms of a running row show the label in the `Step:` line.
The long form shows the long step description below that line.
In fullscreen mode, the `[transcript]` link has its own line below the descriptions and step when the link fits.
In the transcript dialog, press `o` or the tool output key to show the long step descriptions below the dividers.
In fullscreen mode, you can also click a step to show its long description.
The compact form shows the latest activity until the worker sends a step.
Waiting and ended rows show no step.
The worker can call the step tool directly, but a script cannot call it.

Slate adds the step tool for every worker type, even with a restricted tool list.
Worker extensions should use a name other than `slate_step` for their tools.
If Slate detects that an extension owns the name, it warns.
The extension tool works as an ordinary tool.
Slate omits the step instruction from reminders it prepares while the extension owns the name.

Slate warns once per interactive session if a thread starts while pi uses the regular display mode.
The notice recommends setting pi's `tuiMode` to `fullscreen`.
The notice does not appear in the row or the tool result.

Programs must not rely on fields whose names start with `display` in `thread` progress events or saved results.
The live preview can show commands and other text from tool calls.
Slate saves the model summary in the row only if Slate stored the episode.
It also saves the end of the last worker message.
Slate does not save the live preview.

## Complete option reference

| Key | Type | Default | Semantics |
| --- | --- | --- | --- |
| `orchestratorModeDefault` | boolean | `false` | Start fresh interactive sessions with orchestrator mode ON. |
| `contextWindowCheck` | boolean | `true` | Show the [context window notice](#context-window-notice). An invalid value warns and uses `true`. |
| `threadDevMode` | boolean | `false` | Both forms of the row show the thread type only with `true`. With `false`, the collapsed `thread` view of a running or successful action shows no warnings or failed tool calls. A failed or cancelled action shows its status, reason, failed tool calls and warning summary even with `false`. With `true`, every action shows warnings and failed tool calls. The expanded `thread` row shows the reason and warnings. It shows up to 50 screen lines of recent activity for a running thread. For a finished thread it shows up to 50 screen lines of the saved summary, or the end of the last worker message. A non-boolean value warns and uses `false`. |
| `notifications.terminal`, `notifications.native`, `notifications.bell` | boolean | `true` | Channel permissions. A trusted project can turn a channel off but cannot enable a home-disabled channel. Configuration validation does not send notifications. |
| `notifications.push.enabled` | boolean | `false` | Home permission for phone push. A trusted project can disable it but cannot enable it. Configuration validation does not contact a server. |
| `notifications.detail` | `generic` \| `project` \| `message` | `generic` | Text permission for terminal and native channels. `generic` permits event text. `project` also permits the folder name. `message` also permits the agent message. A trusted project can only lower the home permission. |
| `notifications.pushDetail` | `generic` \| `project` \| `message` | `generic` | Independent text permission for push, with the same levels. Only home can raise it. A trusted project can lower it. General detail does not raise push detail. |
| `notifications.minimumDelayMs` | number | `120000` | Minimum interval since input, in milliseconds. Accept a nonnegative safe integer. A trusted project value wins. |
| `notifications.cooldownMs` | number | ignored | This removed setting has no effect. Slate reports it at session start for each source that contains it. Remove it from `slate.json`. |
| `notifications.sequences` | `auto` \| string[] | `auto` | An explicit list must contain distinct values from `osc9`, `osc777`, and `osc99`. The list must not be empty. List order is preserved. A trusted project value wins. |
| `notifications.push.server` | string | — | Accept HTTPS (Hypertext Transfer Protocol Secure) addresses from home configuration for encrypted web traffic. Accept HTTP (Hypertext Transfer Protocol) only for loopback addresses, which refer to this computer. Allow `localhost`, IPv4 (Internet Protocol version 4) addresses starting with `127.`, or `::1`. HTTP connections also require a resolved loopback address. Reject embedded credentials, query strings, and fragments. The request path ends with `/`. An invalid address disables push with a generic warning. Slate ignores project destination and credential fields with one generic warning. |
| `notifications.push.topic` | string | — | Home-only topic name of 1 to 64 characters. Accept ASCII (American Standard Code for Information Interchange) letters `A-Z` and `a-z`, digits `0-9`, `_`, or `-`. Enabled push requires both server and topic. An invalid or missing destination disables push. |
| `notifications.push.token` | string | — | Home-only authentication token. Accept only characters allowed in HTTP headers, without control characters. Do not combine it with username and password. Invalid credentials disable push. |
| `notifications.push.username`, `notifications.push.password` | string | — | Home-only authentication pair. Supply both values or neither. Credentials must be nonempty and contain no control characters. A username cannot contain `:`. Invalid credentials disable push. |
| `workerTools` | string[] | `["read", "bash", "edit", "write", "grep", "find", "ls"]` | Select built-in worker tools only, as does the dispatch `tools` list. An empty list uses the default. Slate adds worker-extension tools, the step tool, and its own `codemode` and `codemode_cancel` tools. Codemode runs JavaScript that can call other tools. Lists accept names, `*` patterns, or only `+name`/`-name` modifiers. Slate adds tools in the same form. The list cannot exclude either owned tool. A worker can call `bash` only from a script and only while `bash` is active. An action fails before its task if either owned script tool is unavailable. |
| `workerExtensions` | string[] | `[]` | Regex patterns (matched **unanchored**) selecting which of the host session's already-loaded extensions also load into every worker thread. Each matched extension's tools are added **on top of** `workerTools`. Slate withholds a worker extension that registers `codemode` or `codemode_cancel` and reports a warning. Empty (default) means workers load no project or discovered extensions. Slate supplies the step tool, the worker reminder, codemode, and the component that tracks calls made by other tools. The orchestrator keeps its restricted tool set but its doctrine is told what was whitelisted. Invalid patterns are dropped with a warning at session start. |
| `cacheKeyEnabled` | boolean | `true` | Add one OpenAI Responses prompt cache key to all workers in the current main Slate session. Another main session receives another key. `false` disables key injection. Provider requests with `cacheRetention: "none"`, including worker summaries, keep that opt-out and receive no forced key. |
| `cacheKeyShards` | number | ignored | This removed partitioning key has no effect. Slate reports it once at session start. Remove it from `slate.json`. |
| `requestThrottle` | any | ignored | This setting has no effect. Slate reports it once at session start. Remove it from `slate.json`. |
| `maxConcurrent` | number | `8` | Maximum concurrent worker actions per manager. Accepts positive safe integers only. Invalid input warns and selects 8. Excess actions wait for a slot. Every action has its own thread. See the worker-limit guidance below and `docs/design-principles.md` §5. |
| `workerAskIntervalMinutes` | number | `120` | Set the [interval for asking before long work](#action-time-limit) in whole minutes from 1 to 1,440. An invalid value warns and selects 120. |
| `contextBudget` | number \| object | `400000` | Sets the orchestrator's pause threshold in tokens. Slate lowers the threshold when the model's context window requires it. See [Orchestrator context budget](context-budget.md) for the handoff and per-model overrides. |
| `orchestratorPromptDocs` | string[] | `[]` | Markdown files whose paths follow the source rules above and whose **contents** are appended to the orchestrator system prompt. |
| `workerPromptDocs` | string[] | `[]` | Markdown files whose **contents** are appended to every worker-thread system prompt. |
| `workflow.draftPRs` | boolean | `false` | Enable one draft pull request for the whole change on one branch. See [pr-publishing.md](pr-publishing.md) § One draft pull request and § Creation. |
| `workflow.followUpIssues` | boolean | `false` | When true, the orchestrator asks which deferred items become tracked issues. Deferred items are always reported whatever the value. |
| `workflow.routingRecommendations` | boolean | `false` | Before final acceptance, add an evidence-bounded model-routing field for logical models dispatched during the current change. Show the field only when records support advice. Keep no-advice results in the research log. Never edit routing files. |
| `workflow.asyncThreadScheduling` | boolean | `false` | This temporary setting enables `thread_status` and `thread_result` in the main session. Both tools look up a thread by its generated identifier and do not wait for the thread. See [Thread lookup tools](#thread-lookup-tools). The setting also stops background workers when Pi reports that the active run of the main session was aborted. See [Background workers](#background-workers). |
| `workflow.inSessionHandoff` | any | ignored | This key has no effect. Slate reports it once at session start when present in the merged configuration. Remove it from `slate.json`. Every handoff requests a reset in the same session. See [Handoff](safety-and-trust.md#handoff). |
| `writing.check` | boolean | ignored | This ignored writing key remains accepted for compatibility. Remove it from `slate.json`. Guidance is automatic with permitted settings. The orchestrator also needs active orchestrator mode. See [`docs/writing-guidance.md`](writing-guidance.md). |
| `writing.remind` | boolean | ignored | This ignored writing key remains accepted for compatibility. Remove it from `slate.json`. Orchestrator and worker reminders have separate delivery rules. See [`docs/writing-guidance.md`](writing-guidance.md). |
| `writing.remindPercent` | number | ignored | This retired key remains accepted and ignored. Slate emits a notice. Replace it with `writing.remindTurns`, which counts completed turns instead of a token-budget share. |
| `writing.remindTurns` | number | `5` | Set the cadence for orchestrator and worker writing reminders. The value must be a whole number from 1 through 20. An invalid value warns and uses `5`. Workers read the value at session open and include due writing only in an eligible tool reminder. See [`docs/writing-guidance.md`](writing-guidance.md). |
| `writing.remindOnFinding` | boolean | `true` | Send an orchestrator reminder after a measured turn with a finding the model can see. An invalid value warns and falls back to `true`. `writing.findings: false` disables this trigger. |
| `writing.sentenceWordLimit` | number \| boolean | `25` | Set the sentence-length house-style limit in words. The value must be a whole number from 10 through 200, inclusive, or `false` to turn the rule off. See [`docs/writing-guidance.md`](writing-guidance.md). |
| `writing.statusWindowTurns` | number | `10` | Set the whole-number status window from 3 through 100 measured turns. An invalid value warns and falls back to `10`. When `writing.showStatus` is true, the status line reports model-visible fail and style counts in this window. |
| `writing.showStatus` | boolean | `false` | Show the writing part of the status line. An invalid value warns and falls back to `false`. Measurement and reminders continue when it is `false`. |
| `writing.findings` | boolean | `true` | Include a summary of the latest model-visible writing findings in the hidden orchestrator reminder. Advisory findings alone do not produce a findings section. An invalid value warns and falls back to `true`. Measurement continues when this value is `false`. The status line follows `writing.showStatus`. |
| `doctrineExtraPath` | string | — | Markdown whose **content** is appended to the orchestrator doctrine (project-specific workflow additions). |
| `reviewPerspectivesPath` | string | — | Review charters, each declaring its own finding-ID prefix. The doctrine references this **path**; the orchestrator reads the file alongside the shipped review rules. |
| `router.models` | object | shipped default pool of seven models | See [Pool membership](model-routing.md#pool-membership) for the compatibility exception. Ordinary membership and definitions. `include` replaces the starting membership, including with an empty list. `add` accepts complete new definitions. `replace` changes selected fields. `exclude` applies last. Within each model definition, lists and provider maps replace shipped fields. The home and project configuration files merge first. |
| `router.minimumRatings` | object | `1`, `52`, `58`, `64` from auxiliary to critical | Use category names as keys and integers from 1 through 100 as values. The effective values must rise strictly from auxiliary to critical. An invalid value blocks model work. |
| `router.priceRange` | number | `0.30` US dollars | Use a finite number in US dollars, zero or more. An invalid value blocks model work. |
| `router.compressor.models` | array of `{ model, effort }` | `[{"model":"sol-6.2","effort":"low"}]` | Independent ordered compressor list. An explicit empty list blocks work. |

Notification settings define permissions and text policy. Slate validates these settings at session start. Slate registers terminal, bell, native and push delivery channels. A channel is one delivery route. Slate registers no notification tool. See [Notifications](#notifications) for automatic delivery and setup.

Invalid values produce generic warnings that name the setting and its home or project source without showing supplied values. Invalid channel values use the channel defaults, combined with home permission for project values. Invalid detail falls back to `generic`. An invalid minimum delay uses its default. Invalid sequence selection uses `auto`. Invalid or incomplete push destinations disable push.

## Action time limit

Set `timeLimitMinutes` on every `thread` call. Supply a whole number from 1 to 1,440. Choose a limit that fits the work. Slate refuses a missing or invalid limit before it creates a thread.

The clock starts when Slate sends the task. Slot waits and worker startup do not count. Provider waits, retries and history compaction count during the action. For a task that Pi reads as a slash command, Slate keeps the command text intact and gives the limit to the next model turn as hidden context. Compaction after a complete response and settled work does not count unless the worker resumes work.

At 80 percent of the limit, Slate can send a warning to the worker. At the limit, Slate saves the limit fact and fixes the action outcome as failed. Slate cancels running scripts that have no earlier cancellation claim. Direct tools keep running.

The worker has up to five fixed minutes after the limit. The whole interval counts from the original limit, even if Slate detects it late. The worker can check the work, start scripts and write a report. At the end of spare time, Slate stops the action and its work. A caller stop, session teardown or failure can end the action sooner.

The limit notice asks the worker to check the work and report what is done, what remains and how much more time it needs. A warning or notice can join a due request or wake a worker that is waiting for scripts or their results. Neither message makes a request for a finished worker. A message due during a retry or compaction waits until the end of the next eligible turn. If no request is due, a cancelled background script can delay the notice until a result is ready or the action stops.

The warning and the notice are hidden messages. Identify them by their role `custom` and their `customType` value `slate-action-timing`. Do not rely on the message text.

Slate measures used time before it waits for work to stop. After an interrupted session, used time may be unavailable.

Slate gives the main session the long work instruction only in orchestrator mode, in a trusted project or when it loads home preferences in an untrusted project.
The main session asks the user before long work.
It gives notice before it continues work that reached its limit.
The question replaces the notice when both are due.
Slate instructs the model. It does not check totals or refuse work under this rule.

Slate validates `workerAskIntervalMinutes` after it merges home and permitted project settings.
Changes take effect at the next session start.

When Slate records that an action reached its limit, it adds a reminder to the `thread` result and the complete `thread_result`, including error results that record the limit was reached. The reminder tells the main session to check finished work instead of repeating it and to follow the long work rule before a worker continues.

The result and episode show used time and the limit. Slate uses the last complete report if scripts ran, the action reached its limit or the action did not end normally. A complete report is a finished text response without tool calls. It must arrive while no script is running and no result waits for delivery. If no complete report exists, the result and episode say so.

## Thread lookup tools

Set `workflow.asyncThreadScheduling` to `true` to enable thread lookup in the main session.
Use `thread_status` to read the state of one thread.
Use `thread_result` to read its finished result.
The status of a running action shows the limit and whether the action reached it. Both tools show used time and the limit after the action ends.
Pass the generated thread identifier, such as `t1`.
A thread can reach a terminal state while Slate still closes the worker and handles temporary files.
The result becomes complete after that work ends.
Both tools depend on this temporary setting.
Their answer format can change, including the text layout, fields in `details` and error messages.

If the setting turns off in a running Pi session, Pi keeps both names registered until it reloads its extensions or restarts.
Slate offers neither tool and refuses calls while the setting is off.
A reload or restart with the setting off leaves both names free for other extensions.

Pi respects an allowed list set with `--tools`.
Use the hard exclusion `--exclude-tools thread_status,thread_result` to block both lookup tools.
A hard exclusion blocks the named tools even when an allowed list includes them.
The removal modifier `--tools -thread_result` does not remove a lookup tool.
Pi applies that modifier before Slate defines the lookup tools.

Slate reserves both names in workers even when thread lookup is off.
Slate rejects a selected worker extension that defines either name.

## Background workers

A background worker continues its action after the tool call that started it has returned.
Slate has no tool that starts a background worker.
With `workflow.asyncThreadScheduling` set to `true`, Slate applies these rules:

- When Pi reports that the active run of the main session was aborted, Slate asks all unfinished background workers of that session to stop. The rule includes workers that wait for a slot.
- Escape, quit or `/compact` during a run can abort the run.
- The normal end of a run and automatic compaction do not stop background workers. Escape while Pi waits before an automatic retry does not stop them.
- A reset in the same session does not stop background workers. The reset message states how many threads were in progress when Slate prepared the reset.

## Running thread panel

In orchestrator mode, Slate shows running worker threads at the top of Pi.
The panel appears only in fullscreen display mode.
Each entry shows the thread identifier, elapsed time and description.
The panel shortens the description to fit.
When a thread waits or not all running threads fit, the panel shows the total counts.
The panel reserves one line for every five terminal lines, up to three.
The panel keeps that height when no threads run.
A separator spans the line below the panel when the terminal has at least six lines.
Click a thread in the panel to read its transcript, the record of its messages and tool activity.
You can also click `[transcript]` in the thread tool row when the label fits.
Use `/thread <ID>` to open a transcript by thread identifier in either display mode.

## Action concurrency and script workers

A positive safe integer is a whole number from 1 through `Number.MAX_SAFE_INTEGER`.
Missing `maxConcurrent` selects 8 without warning.
Other invalid values produce one fixed warning:

> slate: maxConcurrent must be a positive safe integer. Using 8.

Slate does not convert strings or round fractions.
Both action admission and the derived script-worker limit use the validated value.
A script worker executes one script. A script slot holds a script until it and its tool calls end.
Each worker has four script slots. A script waiting for a script worker uses a slot.
Slate sets `PI_CODEMODE_MAX_WORKERS` to four times the action limit at session startup
when the variable is absent or still holds Slate's last written string.
A present external value remains exact, including empty and invalid strings.
Pi interprets those overrides and applies its own fallback.

Configuration reload takes effect at the next session startup.
The latest committed startup updates the Slate-owned process default.
Earlier managers keep their action limits, but scripts use the current process pool.
An external change revokes Slate ownership. Deletion permits a fresh default.
An external rewrite to exactly Slate's current string cannot be detected.
A later startup may replace that same string. Shutdown does not restore a value.

The worker-limit variable is per process.
Child processes inherit it, including bash tool commands and nested pi sessions.
Each nested pi has its own pool of the inherited size.
Users can set the variable explicitly for children, for example
`PI_CODEMODE_MAX_WORKERS=2 pi`.
Separate pools multiply possible script workers across processes.
They do not share one capacity limit.

A decrease does not stop running scripts.
An increase does not itself wake pi waiters.
Pi reevaluates capacity on its next admission or release.

`codemode` runs JavaScript that can call tools. The call waits up to 10 seconds.
A longer script returns a number. Its result enters a hidden message at the end of a turn.
Scripts and ready results stay in the action when Pi retries after a model failure.
Slate delivers a ready result only in a run that can accept it.
Slate does not repeat a failed delivery.
If the action cannot continue, Slate stops its scripts and keeps available output in the action record.
History compaction replaces part of the message history with a summary.
If compaction leaves no worker response for a nested tool call, the call waits for the next response.
The hidden message enters the model context but not the normal terminal view.
For a longer script, an extension's `tool_result` handler sees only the reply that says the script is still running.
The extension can inspect or change the later `slate-worker-script-result` message in Pi's `context` event before the model sees it.
Each worker `codemode` call takes an object with the script body in `code` and a whole number from 1 to 15 in `heartbeatMinutes`.

```json
{"code":"text(await tools.read({path: 'README.md'}))","heartbeatMinutes":5}
```

Pi's codemode guide describes the script body, not the form of the worker call.
Slate refuses a missing or invalid interval before starting a script.
There is no default or setting for the interval.

A heartbeat is a hidden progress message for one running script.
The heartbeat shows the script number and elapsed time. The first heartbeat in a request also shows used and remaining action time. During spare time, the remaining time counts down to the final stop.
It lists the running tool calls with short arguments and recent output.
For each call, the heartbeat shows the time since the last output and how long the last line has stayed the same.

A heartbeat shows partial output from a tool before an extension's `tool_result` handler runs.
That handler does not change the sampled output.
An extension can change the heartbeat message that the model receives in Pi's `context` event.
Identify the message by its role `custom` and its `customType` value `slate-worker-script-heartbeat`.
Do not rely on the message text.
When a heartbeat wakes a waiting worker, it adds a model request and its cost.

Nested tool events use a parent identifier that differs from the `codemode` call identifier.
Extensions must not rely on the form of the parent identifier.
A refused direct `bash` call reaches `tool_call` and `tool_execution_*` handlers.
It does not reach `tool_result` handlers.
A `bash` call from a script reaches all of these handlers.
Its result does not enter the history as a separate message.

A selected extension that first registers `codemode` or `codemode_cancel` at worker startup makes startup fail.
The action also fails before its task if either script tool is missing, inactive or not owned by Slate.
The first task request requires both active tools to belong to Slate.
After that request, the action result shows one warning if `codemode` becomes inactive or another extension owns it.
Pi keeps `bash` registered and uses the live tool selection to decide whether scripts can call it.
The worker does not see a direct `bash` declaration.
A tool that the worker calls directly cannot forward to `bash`.
The script tool describes shell rules only when `bash` is active.
The action fails if Slate cannot deliver a script result or a script has not settled when the action ends.

Call `codemode_cancel` directly with a running script's number to stop the script and receive its partial result.
The action record distinguishes script success, failure and cancellation.
Cancellation records its cause and keeps partial output once.
Nested calls of a cancelled script keep their actual outcomes in the record without marking the calls as failed in the thread row.
Slate adds the cost that each worker tool reports when its call ends.
Slate records a reported zero. If no tool reports a valid cost, Slate leaves the tool cost absent and does not mark the total as partial.
For the worker model, episode compression and history compaction, Slate counts zero cost and tokens when it knows the source made no model call.
Otherwise, Slate marks any missing cost or token count as partial.
Tool cost has its own episode field, separate from model cost and worker token counts.
Cancellation stops the script and asks Pi to stop its tool calls.
On Linux and macOS, Slate first stops the shell and the processes it can find below it.
Slate allows one second to find and stop the process trees for one cancellation.
Slate reports a warning if it cannot complete the search.
Pi then signals the shell's process group, a set of processes that receive one signal together.
Pi alone handles the `bash` timeout value.
When a forwarding tool starts a shell without waiting for it, the shell continues after the script returns and the action waits for it.
A process that leaves the tree before Slate finds it can survive.
A job left running with `&` can outlive its shell.
Slate cannot stop programs on another computer or programs that run as another user.
The tree stop does not run if Pi crashes or ends abnormally.
On Windows, Slate relies on Pi to stop the shell.
A cancelled Git Bash command can continue without a warning.
If it keeps writing output, it can delay the end of the action.
The actions share the pool of script workers in the process.

## Notifications

Slate automatically attempts delivery when the main session needs attention.
Channel settings control automatic delivery. There is no separate enable setting.
Notifications work with orchestrator mode on or off.
Worker threads do not trigger their own Slate notifications.

Slate sends notifications only in pi's interactive terminal mode.
Print mode and Remote Procedure Call mode, abbreviated RPC, send none.
Terminal sequences and bells also require standard output to be a real terminal.
Captured or redirected output receives no notification controls.

### Automatic waits and timing

A run wait starts after pi reports that the main run has settled.
Settlement means the run has ended, including retries and queued continuations.
Slate also waits for its own model recovery to finish.
A normal outcome sends **Input needed**. A final error sends **Error**.
Successful recovery does not send the intermediate error.

Slate skips the run **Input needed** wait when both conditions hold:

- The last assistant message contains at least one call to `thread` and no calls to another tool. Slate checks the exact tool name, `thread`.
- No finalized assistant message in the run contains visible text. A text block counts as visible when it is not empty after trimming leading and trailing white space.

Slate keeps the normal wait if it cannot verify both conditions for the whole run.
The rule does not change **Error** waits, cancellation, dialog waits or delivery checks.
Slate judges each run alone. A run that only starts threads can cancel an earlier run's pending wait without starting a new wait.

An open extension dialog can also start an **Input needed** wait.
Slate observes extension dialog start and end events.
A blocking dialog waits for your answer before work can continue.
Closing the dialog cancels its pending wait.
These events can also describe nonblocking overlays.
An event proves an outstanding interaction, not that the agent has stopped.

The default minimum delay is 120,000 milliseconds, or two minutes.
The same delay applies to run waits and dialog waits.
The delay starts at settlement or dialog opening, whichever wait applies.
Observed activity restarts the delay for a pending wait.

Each wait can notify after its delay if the other delivery checks pass.
No cooldown limits delivery between waits.
Slate does not repeatedly notify about the same wait.

Before delivery, Slate checks that the wait still belongs to the current session.
A run wait also requires an idle agent, no queued message and no active Slate recovery.
A dialog wait requires an open observed dialog.
Each channel permits at most one attempt at a time.
A busy channel does not block the other channels.

Change the delay in home or trusted project configuration:

```json
{
  "notifications": {
    "minimumDelayMs": 120000
  }
}
```

### Observed activity and stop limits

Slate restarts pending waits for these observed actions:

- Terminal input that reaches Slate's listener, including typing and navigation keys.
- An interactive prompt submission or a `!` shell command.
- Session tree navigation, which selects another point in conversation history.
- Model selection or a change to the model's thinking effort.
- A session information change, such as renaming the session.
- Manual compaction, which shortens conversation history.

Model requests do not count as user activity.
Activity alone never sends a notification.
After Slate admits delivery, later activity does not recall that attempt.

The listener cannot observe every human action.
Earlier extension listeners and full-screen input consumers can hide keys.
Built-in pi dialogs may emit no extension dialog events.
Reading output without keys can outlast the delay and cause a notification.
Rare terminal replies and extension-caused activity events can postpone a notification.
Slate does not detect terminal focus or replace the editor.

A final response marked as aborted suppresses the run notification.
An observed aborted run signal also suppresses it.
Slate cannot detect a stop when pi supplies neither form of evidence.

A stop before an automatic retry can leave the earlier error visible to Slate.
Slate can then send **Error**.
A stop during another extension's end-of-run handler can leave a normal outcome.
Slate can then send **Input needed**.
Slate does not infer a stop from Esc, which also closes dialogs and menus.

### Session replacement and reload limits

A handler is an extension callback that pi calls for an event.
Slate observes replacement requests through its `session_before_switch` and `session_before_fork` handlers.
Outgoing-session notifications stop when Slate's handler observes the request.

The built-in commands include `/new`, `/fork`, `/resume`, `/import` and `/clone`.
Other extensions can also request replacement.
An extension can delay or cancel a request.
Pi supplies no final cancellation result for a request.

Pi calls these handlers in extension order and waits for each to finish.
An earlier handler can delay or cancel `/new` or a fork before Slate observes the request.
An existing outgoing-session wait can still deliver while that earlier handler runs.
No new prompt is needed.
If the earlier handler cancels the request, Slate's handler does not run.

Sending a request for a reset does not suppress outgoing notifications.

The next interactive prompt submitted while the agent is idle clears Slate's pending replacement state.
Notifications then resume.
A `!` shell command alone does not resume notifications.

After Slate observes a request, one outgoing notification can still occur during a delayed replacement when all these conditions hold:

1. Another extension delays the request without a pi dialog.
2. You submit a prompt while the agent is idle during that delay.
3. The new run settles or a dialog opens before replacement finishes.

A replacement that proceeds aborts any run started during that delay.
Running `/reload` during a pending replacement creates a Slate instance that does not know about that request.
The new instance can send one outgoing notification before replacement finishes.

Slate cannot recall a notification that a channel has already accepted.
A started native helper or sent push request can finish after replacement or reload.
Native and push attempts retain their time limits.
A crash or emergency exit can skip cleanup and leave a started helper to finish.

### Text detail and permissions

Terminal and native text follow `notifications.detail`.
Push text follows the independent `notifications.pushDetail` setting.
Both default to `generic`.
Raising general detail does not raise push detail.
Only home configuration can permit higher detail.
A trusted project can only lower either home permission.

| Detail | Permitted text |
| --- | --- |
| `generic` | Only the event type, **Input needed** or **Error**. |
| `project` | The event type and current folder name. |
| `message` | The event type, folder name and end of the latest agent text. |

Message detail copies at most 200 bytes of UTF-8, the Unicode text encoding, with a leading `…`.
Slate copies text, not thinking or tool data.
For an error without agent text, message detail can copy provider error text instead.
Provider error text reaches push only at a home-authorized `message` level.
Slate removes terminal controls and text direction controls.
Channel size limits can shorten text further.

Home configuration permits terminal, native and bell channels by default.
Push defaults to off. A trusted project can disable any channel but cannot grant home-denied permission.
To turn all delivery off, set these home or trusted project values:

```json
{
  "notifications": {
    "terminal": false,
    "native": false,
    "bell": false,
    "push": { "enabled": false }
  }
}
```

### Terminal client delivery and the bell

Native delivery uses the operating system on the host that runs pi.
Terminal delivery sends control sequences to the terminal client that displays pi.
A control sequence is a fixed byte request that a terminal can interpret.
Over Secure Shell, abbreviated SSH, the host and terminal client can be different computers.
Native delivery on a remote host does not notify the client desktop.
Terminal delivery depends on the client terminal's support and permissions.

Slate supports three Operating System Command protocols, abbreviated OSC: `osc9`, `osc777` and `osc99`.
The default `sequences: "auto"` selects protocols from terminal identity hints.
Outside tmux, a terminal program that manages multiple windows and panes, Slate chooses at most one protocol:

| Identified terminal | Automatic choice |
| --- | --- |
| iTerm2 | `osc9` |
| WezTerm or Ghostty | `osc777` |
| kitty or foot | `osc99` |
| Konsole | `osc777` |
| Visual Studio Code terminal | `osc99` |
| Windows Terminal, GNOME Terminal, Alacritty, macOS Terminal.app or an unknown terminal | No sequence. The independent bell remains available. |

Windows Terminal Preview 1.26.2734.0 or later can show OSC 777 notifications as Windows toasts, which are desktop notifications.
Set the profile setting `compatibility.allowOSC777` to `true`.
The Settings path is Profiles → Terminal Emulation → **Allow OSC 777 (Desktop Notification) to show toast notifications**.
Automatic selection sends no sequence to Windows Terminal, so select `["osc777"]` explicitly.

Windows Terminal can hide the toast while its window is active and the sending tab and pane are selected.
Selecting another Windows Terminal tab while waiting avoids this.
Windows Terminal shows at most one notification every 5 seconds.
Terminal delivery works for remote pi sessions reached through SSH, including from a Windows Subsystem for Linux (WSL) shell.

Automatic selection uses environment variables and cannot prove every connection arrangement.
Hints inherited across SSH can describe a different terminal.
Slate queries attached tmux clients when possible.
For several identified clients, automatic selection reaches as many as possible without duplicate sequence notifications to any identified client.
Some clients can receive no sequence notification.
A failed query or no identified client causes a fallback to environment hints.

Tmux requires your `allow-passthrough` permission to forward notification sequences.
On tmux 3.4, `allow-passthrough on` delivers no notification sequence from an inactive window.
Use `all` on tmux 3.4 or later to permit sequences from invisible panes too:

```sh
tmux set-option -g allow-passthrough all
```

An attached client must belong to a session containing the producing window.
Slate does not change this permission.
In tmux automatic mode, the bell can wait up to one second for the client query.
The query and other channel preparation finish before delivery starts.

An explicit list bypasses automatic selection and sends every listed protocol in order:

```json
{
  "notifications": { "sequences": ["osc777"] }
}
```

Choose only protocols your client supports.
Several entries can cause duplicate notifications.
An explicit list cannot override an ambiguous route with multiple multiplexer hints.

A multiplexer is a program such as tmux, GNU screen or Zellij that manages terminal sessions.
Slate suppresses sequences for multiple such hints and warns once per session.
The bell stays independent.
Slate wraps sequences for tmux and GNU screen.
Zellij receives unwrapped requests and controls their forwarding through its own settings.

The bell is a separate alert byte, not a notification sequence.
An unsupported terminal receives no automatic sequence but can still handle the bell.
Your terminal or tmux bell settings can mute it or turn it into a visual alert.
Terminal notification permissions and focus rules can suppress display despite correct bytes.
Slate does not detect focus or override those rules.

When pi runs directly on Windows, its standard output is the Windows console.
Write order in that console has not been validated by hand.
Slate therefore makes no terminal compatibility claim for pi running directly on Windows.

### Native host delivery

Native delivery needs the host's desktop notification service and permission to show notifications.
A remote host without a desktop service can provide no native display.
Missing helpers, denied permission and delivery failures show no warning.
A native failure does not stop other channels.

| Host | Native route and prerequisites | Delivery attempt limit |
| --- | --- | --- |
| Linux | `notify-send` from an absolute search-path directory outside the project and `node_modules`. A desktop display and a user notification service must be available in pi's environment. | 5,000 milliseconds |
| macOS | `/usr/bin/osascript` uses the user's notification service. Check the notification permission for the sender on your machine. | 5,000 milliseconds |
| Windows | Windows PowerShell 5.1 at the system path. Slate needs a registered entry in the Start applications folder. | 10,000 milliseconds |

Slate selects the first entry named `Windows PowerShell`, ignoring case.
If no entry has that name, Slate compares each entry's registered application identity with one fixed value.
That value is the identity Windows registers for the system Windows PowerShell executable.
Slate selects the first match.
Slate does not inspect shortcut targets.
The Start applications folder is the application list that `Get-StartApps` enumerates.
The production helper reads that folder directly and disables PowerShell module auto-loading.

A toast is a Windows desktop notification.
Hosted Windows checks read back toast history through the operating system.
History read-back proves retention, not visible presentation.

Libnotify is the library that supplies `notify-send` on Linux.
Linux native delivery requires a helper that supports `--app-name`.
Slate passes `--app-name=Slate` on every Linux native attempt.
Older stock `notify-send` helpers without `--app-name` reject Slate's `--app-name=Slate` argument before creating a notification.
Native delivery then fails without a warning.

A desktop entry is a file that identifies an application to the desktop environment.
On KDE Plasma, notifications use the application name `Slate` without a desktop entry, so Plasma applies its **Other Applications** notification settings.
The **Show in history** setting controls whether notifications stay in history, not whether visible banners appear.

Slate doubles body backslashes before the helper parses escape sequences.
Use [Check delivery by hand](#check-delivery-by-hand) to check local helper support and visible delivery.

### Phone push through ntfy

Ntfy is a notification server with phone applications that subscribe to topics.
A topic is a named destination that receives messages for its subscribers.
Put push destinations and credentials in the home file, normally `~/.pi/agent/slate.json`.
A trusted project cannot supply or replace them.

For a public-server check, choose a long random topic name and keep text generic:

```json
{
  "notifications": {
    "pushDetail": "generic",
    "push": {
      "enabled": true,
      "server": "https://ntfy.sh",
      "topic": "replace-with-random-topic"
    }
  }
}
```

Replace the topic placeholder before starting pi.
Install an ntfy phone application and subscribe to the same server and topic.
Allow phone notifications and follow the application's background-delivery instructions.
Start a new interactive pi session after saving the home file.

Follow [Check delivery by hand](#check-delivery-by-hand) to isolate push and check the effective settings.
The effective settings are the values Slate uses after resolving home and trusted project configuration.
Send a short prompt.
After the response settles, leave the session untouched for the effective `notifications.minimumDelayMs`, then allow time for delivery.
The default delay is two minutes.
Check actual phone receipt, not just a successful subscription.

A public topic is not private storage.
Anyone who knows its name may subscribe unless the server enforces access control.
A random name reduces accidental discovery but is not authentication.
The server can read and retain notification text.
HTTPS encrypts the network connection, not the message from the server.
Slate provides no end-to-end encryption between pi and your phone.

For private text, use an authenticated server that you host and control.
Configure the server to deny unauthenticated topic access.
Grant your account publish and subscribe access only to the required topic.
For example, use a server-issued access token in the home file:

```json
{
  "notifications": {
    "push": {
      "enabled": true,
      "server": "https://ntfy.example.com",
      "topic": "slate-alerts",
      "token": "replace-with-server-issued-token"
    }
  }
}
```

Configure the phone subscription with credentials that permit reading that topic.
Follow your server's mobile-delivery setup instructions.
Slate also accepts `username` and `password` instead of a token.
Supply both values. Do not combine the pair with a token.
Keep credentials out of project configuration and version control.

Push detail defaults to `generic` independently of `notifications.detail`.
Only a home-authorized higher `pushDetail` can disclose the folder name or agent message text.
At `message`, an error without agent text can also disclose provider error text.
On a public server, the server and other topic subscribers can read the added text.
A trusted project can lower push detail but cannot raise it.

#### Push validation and connection limits

- Topic names contain 1 to 64 ASCII letters, digits, underscores or hyphens.
- Credentials must be nonempty and contain no control characters.
- Tokens must also use characters allowed in HTTP headers.
- A username cannot contain `:`.
- A server address cannot contain embedded credentials, a query string or a fragment.
- Slate adds a trailing `/` to the server request path when needed.
- HTTPS supports remote servers. HTTP accepts only configured loopback names or addresses.
- An HTTP connection starts only when its selected resolved address is loopback.
- Slate tries one address per attempt, with no alternate-address retry or redirect.
- The push attempt limit is 5,000 milliseconds, including name lookup and connection work.
- Slate ignores proxy environment variables. Push does not work where a proxy is required.

Ordinary Node uses a child process for system lookup, which preserves hosts-file entries.
Bun and Node single executable applications use Domain Name System lookup, abbreviated DNS, instead.
A single executable application bundles Node and application code into one executable.
Those runtimes read no hosts file for push lookup.
They supply loopback answers for `localhost` and names below it without reading a hosts file or querying DNS.
Other names require DNS answers.

Invalid configuration warns at startup. Push delivery failures show no warning.

### Check delivery by hand

Sending, retention and visible presentation are different results:

- **Sending:** Slate writes terminal bytes, starts a native helper or sends a push request.
- **Retention:** A service keeps the notification in its history or store.
- **Visible presentation:** The user's desktop or phone shows the notification.

Correct terminal bytes do not prove that the terminal interpreted them.
Native history read-back does not prove a visible banner.
A server accepting push does not prove phone receipt.
Slate shows no warning for native or push delivery failure.
No failure warning does not mean delivery succeeded.
Configuration warnings still identify invalid settings.

Use the effective settings for each check, not just the defaults.
Slate resolves these values from home and trusted project configuration.

1. Enable the channel under test in home configuration. Turn the other channels off.
   Use `notifications.terminal`, `notifications.native`, `notifications.bell` and `notifications.push.enabled` to select channels.
   For push, also supply the home destination described in [Phone push through ntfy](#phone-push-through-ntfy).
2. Check trusted project configuration for settings that disable the selected channel.
   Check `notifications.minimumDelayMs` for a timing override.
   Remove `notifications.cooldownMs` if present.
   Slate ignores that key and warns at session start for each source that contains it.
3. On Linux, check that `notify-send --help` lists `--app-name` before a native check.
   A helper without that option cannot deliver Slate's native notification.
4. Start a new interactive session in a terminal with the required permissions.
   Send a short prompt, such as `Reply with OK`.
5. After the response settles, leave the session untouched for the effective `notifications.minimumDelayMs`, then allow time for delivery.
   The default delay is two minutes.
   Check the intended desktop or phone for **Input needed**.
   For a bell-only check, check the terminal's audible or visual bell instead.
6. Open a blocking extension dialog if one is available.
   No cooldown requires a pause after the previous notification.
   Leave it untouched for the effective `notifications.minimumDelayMs`, then allow time for delivery.
   Check the selected channel, then answer the dialog.

Repeat the run check without an extra pause between waits.
Each wait can notify after its minimum delay if the other delivery checks pass.
Timing or channel settings can cause silence even when delivery works.

Check operating system and terminal notification permissions if nothing appears.
Check Focus or Do Not Disturb settings, which can suppress visible alerts.
Check history separately from visible display.
For SSH, check the client desktop for terminal delivery and the host desktop for native delivery.
Repeat from an inactive tmux window with the documented passthrough permission.

Record the host, client, versions, settings and observed result.
Do not report unavailable checks as successful delivery.

## Default routing and compression

The default pool enables seven models. A pool is the list of models available for worker actions.
See [shipped definitions](model-routing.md#shipped-definitions) for the list and its rated thinking levels.
See [pool membership](model-routing.md#pool-membership) for the four-model compatibility rule.
Set `router.minimumRatings` to change category minimums and `router.priceRange` to change the price range in US dollars.
[Routing configuration](model-routing.md#configuration) defines both settings and gives an example.

The default compressor is `sol-6.2` at `low`.
The configured compressor provider receives worker messages, tool input and tool results.
Each script record holds the arguments that the script tool received, including the script text.
The reply that says the script is still running adds no record.
An accepted cancellation also adds no record of its own.
For ordinary calls, Slate shows `[input unknown]` when calls overlap and share an identifier.
The default provider is `openai`.
Arguments can contain secrets typed into a command. Slate does not redact these arguments.
An episode can contain these arguments, including secrets, after successful or failed compression. The orchestrator and later workers can read the episode. Their model providers receive its text.
With the default compressor list, every episode keeps the bounded uncompressed result and the existing compression-failure notice when the `openai/gpt-6.2-sol` route or OpenAI credentials are missing.
Compression requests on OpenAI GPT-6-or-later routes use a context window of at least 1,050,000 tokens.
A larger registered window is kept. Only the compression request model changes.
Worker sessions, the main session, registry entries, prices and route identity stay unchanged.

Above 272,000 input tokens, the provider bills long-context rates for the full request.
The provider accepts at most 922,000 input tokens.
It rejects larger input, which produces the existing compression-failure notice.

The transcript limit is 300,000 characters. The output limit is 4,096 tokens.
The instructions, task, status and failure reason, prior episode identifiers, and stored answer reference add input outside the transcript limit.
The request labels and final instruction also add input outside that limit.

`claude-sonnet-5.5` is unused by default.
It can be named in `router.models.include` or `router.compressor.models`.

## Extended example

The `docs/agents/...` values below are placeholders. Point them at Markdown files that exist in your project.

```json
{
  "orchestratorModeDefault": true,
  "cacheKeyEnabled": true,
  "maxConcurrent": 8,
  "orchestratorPromptDocs": ["docs/agents/orchestrator-guidelines.md"],
  "workerPromptDocs": ["docs/agents/thread-guidelines.md"],
  "workflow": { "draftPRs": true, "followUpIssues": false, "routingRecommendations": false },
  "writing": { "remindTurns": 4, "remindOnFinding": true, "sentenceWordLimit": 25, "statusWindowTurns": 10, "findings": true },
  "doctrineExtraPath": "docs/agents/workflow-additions.md",
  "reviewPerspectivesPath": "docs/agents/review-perspectives.md",
  "router": {
    "models": { "include": ["luna-6", "claude-opus-5.5"] },
    "compressor": { "models": [{ "model": "claude-sonnet-5.5", "effort": "medium" }] }
  }
}
```

Remove `writing.check` and `writing.remind` when copying an older configuration. Current Slate reports these ignored writing keys.

## Built-in implementation review

Pass the optional `reviewPerspectives` list to `thread` with type `reviewer` for a built-in implementation review. Use the perspective names in [review-rules.md](review-rules.md) § Built-in implementation perspectives. The list must be nonempty and contain distinct names. Reviewer I and Test-quality and structure reviewer each run alone. Other specialists may share a list only when their code scope and required evidence match.

Slate loads the shared policy, implementation inputs, and selected charters before opening a worker. An invalid list or a missing, unreadable, or blank required file refuses dispatch before worker creation. An omitted list keeps the manual review route. The list does not enter saved thread state. Prefixes identify findings and do not select perspectives.

## Document path warning

> **Silent skip:** document-path errors produce no warning. Slate skips missing, unreadable, or empty files selected by `orchestratorPromptDocs`, `workerPromptDocs`, and `doctrineExtraPath`. For `reviewPerspectivesPath`, Slate omits the pointer only when the file is missing. Slate does not read that file at injection time, so an unreadable or empty file is still cited. Verify your paths after copying the example.
