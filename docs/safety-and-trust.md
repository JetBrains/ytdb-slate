# Safety and trust

The [How Slate works](../README.md#how-slate-works) section defines orchestrator mode, worker thread, and main session.

## Handoff

A handoff lets the orchestrator continue work with a brief.
A brief is a short account of what the orchestrator needs to continue.
The handoff requests a reset in the same session.
After a reset, the model input starts with the brief.
Pi calls this operation compaction.

### Start a handoff

Both commands need active orchestrator mode.
Use `/slate handoff [focus]` to ask the orchestrator to write a brief and call the `handoff` tool.
Focus is optional text that says what to address first.
After the normal command, Slate keeps the pending focus in memory only.
A restart drops the pending focus.
Use `/slate handoff --hard [focus]` to reset without a new model reply.
Slate uses the latest usable reply as the brief or says that no brief exists.

Put `--hard` immediately after `handoff`.
If the first focus word starts with `--`, Slate shows one usage notice and starts nothing.
Later words remain part of the focus text.

A purpose names the reason for a handoff.
The normal command requests `user-request`.
The hard command reuses the saved purpose of an unfinished handoff or uses `user-request`.
Without a user command, the orchestrator calls `handoff` at the model input limit with `context-budget`.
It uses `track-boundary` at a planned work boundary and `post-check` after a check that requires another handoff.
A purpose alone proves no transfer.
The orchestrator finishes and checks its record writes before calling the `handoff` tool.
A hard reset does not wait for those checks.
The hard reset message warns that records can be incomplete.
Check the records before continuing after a hard reset.
See the [mandatory boundary rules](track-workflow.md#confirmation-gate) for the required records and proof.

### Read the result

The reset keeps the session, model, thinking level, history, Slate records, change folder, running workers and displayed cost.
The first message after the reset, called the reset message, holds the brief.
The reset message also explains how to find threads and episodes from before the reset.
The `threads` tool lists threads since the latest reset by default.
When [background workers](configuration.md#background-workers) are enabled, the reset message also reports how many threads were in progress.

In the terminal, the completion notice and result warnings appear after Pi redraws the chat.
Without a chat, Slate reports the result through the console.
Slate does not save the terminal notices in session history.
For a normal reset, Slate also saves a hidden report of each reset warning or failure for the model to read.
An export can contain a hidden report.
Slate can warn that a final step failed after a successful reset.
This warning does not mean that the reset failed.
The reset stays in effect.

| Outcome | What to do |
| --- | --- |
| Slate sent the request, but no reset follows. | Run `/slate handoff [focus]` again. If no reset follows, run `/slate handoff --hard [focus]`. |
| A reset is in progress. | Wait for its result notice. |
| Pi refuses a normal reset because the history is short. No pause is active. | Slate normally continues in the same session with the unchanged conversation. If Slate then reports a problem with the next run, send a message to continue. Work can proceed at a mandatory boundary. |
| Pi refuses a normal reset because the history is short. A pause is active. | Slate starts no run. Run `/slate handoff` to try again. To continue without a handoff, run `/slate resume`, then send a message. |
| Pi refuses a hard reset because the history is short. | Slate starts no run. If a pause remains, run `/slate resume` first. Send a message to continue. |
| Slate reports `handoff reset complete`, but work does not continue. | Send a message to continue, or retry the handoff if a later notice says the reset is no longer in effect. |
| Another failure or cancellation stops a normal or hard reset. | Any existing pause stays in effect. Retry with `/slate handoff`, then use `/slate handoff --hard` if the normal command does not help. To continue without a handoff, clear any pause with `/slate resume`, then send a message. |

### Continue from a pause

Slate pauses when the model input reaches its [limit](context-budget.md).
A pause stops ordinary prompts.
The status line shows `PAUSED — waiting for handoff`.
First, wait for the orchestrator to save its records and start the handoff without a command.
If the orchestrator stops and no reset follows, run `/slate handoff`.
If the normal command does not produce a reset, run `/slate handoff --hard`.
Use `/slate resume` to continue without a handoff.
The command only ends the pause and opens no session.
You do not need to change the model or thinking level.
If Slate cannot save the end of the pause, the pause stays in effect.
Run `/slate resume` again to end it.
After the pause ends, send a message to continue.

A saved pause stays in effect when you reopen the session.
No handoff starts on its own.
Run one of these commands to choose how to continue.

After a provider failure, Slate can switch to another model.
If the pause then stops recovery, the notice names `/slate handoff` and `/slate resume`.
If recovery cannot use any permitted route, Slate asks you to choose a permitted model.

An abort of the run that accepted the brief cancels a pending normal reset.
New user input that reaches this run also cancels the reset.
During a pause, Slate refuses new prompts, but a prompt that was already waiting can still reach the run.
After cancellation, use the [result table](#read-the-result) to retry or continue without a handoff.

### Read earlier messages

Run `/resume` in Pi to open a saved session.
Use `/tree` to list earlier messages.
Change the tree filter if it hides entries you need.
Selecting an earlier point moves the active branch, which is the path through the session history that Pi uses.
Selecting a user message moves the active branch to the point before that message.
Pi puts the message text in the editor only if the editor is empty.
Choose **No summary** if Pi offers a summary and you only want to move to the selected point.

Slate restores its records from the latest saved state on the active branch.
The default tree view hides these saved states.
Press `Ctrl+A` in the tree to show these entries.
To return to the newest point of a branch, select the last entry of that branch.

After you use `/tree` to select a point, run `/reload` before doing other work.
Slate then loads the records for that point.
A point before the first saved state has no Slate records.
The displayed cost stays the same when the active branch moves.

For a saved session, use `/export` or give `/export` a path ending in `.html`.
Pi writes a Hypertext Markup Language (HTML) file with all stored messages, including messages from before the reset.
A path ending in `.jsonl` writes only the active branch in JavaScript Object Notation Lines (JSON Lines) format.
The export does not move the active branch.
The file can contain private session text.

### Print and JSON modes

In print mode and JavaScript Object Notation (JSON) mode, Pi exits when its work ends.
The normal command cannot finish the reset in either mode.
Use the hard command to finish a reset before Pi exits.
Slate then requests another run but does not wait for a model reply.

For print mode, run:

```sh
pi -p --session '<session file>' '/slate on' '/slate handoff --hard'
```

For JSON mode, run:

```sh
pi --mode json --session '<session file>' '/slate on' '/slate handoff --hard'
```

Replace `<session file>` with the path to a saved session that has enough history to compact.
Pi runs the two commands in order.
Omit `/slate on` if the session already has orchestrator mode on.

### Main recovery

Main recovery sends hidden `slate-failover` instructions with a unique `details.attemptId`.
Only the matching message start produces the continuation status, at most once.
Aborted, cancelled, replaced, or paused attempts produce no such status.
The acknowledgement does not itself prove recovery success or release recovery ownership.
The standard Pi extension interface returns no promise that tracks message delivery.
A deferred preparation failure can escape extension observation.
Remote procedure call (RPC) mode can suppress that late caller error.
Slate does not claim all-mode detection of a continuation that never starts.

## Worker extensions (`workerExtensions`)

By default worker threads load no project or discovered extensions. Slate supplies four internal worker components: step tool, reminder, nested-call lifecycle, and codemode. The lifecycle and codemode components join admitted nested tool calls before action settlement completes. Codemode is a pi tool that runs JavaScript that calls other tools. An action fails before its task unless both Slate script tools are active. If a worker extension later turns `codemode` off, Slate warns in the action result. After top-level tool results reach the reminder handler, the component tells the worker to issue independent tool calls in one turn. It sends the reminder once for each such turn. The reminder persists in the worker transcript and stays hidden from the user in the normal terminal interface. These components do not depend on project trust.

Slate sends background script results as hidden messages. Slate marks script text as data and separates it from instructions.
While a script runs, Slate can also send the worker a hidden progress message, called a heartbeat.
A heartbeat shows the names, short arguments and recent output lines of the script's running tool calls.
The script might have removed that text from its result.
Slate does not remove credentials or other private text from a heartbeat.
Slate marks the text as data and limits each heartbeat to 4,096 bytes.
The worker transcript keeps heartbeats. Slate leaves heartbeat messages out of the text that it summarizes into an episode.
When Pi compacts the worker history, its summary can still repeat their content.
Workers can call `bash` only from an owned script and only while `bash` is active.
On Linux and macOS, Slate attempts to stop processes that still descend from a cancelled shell.
Slate warns if it cannot complete the process tree search.
This stop does not confine commands or guarantee that all processes end.
On Windows, a cancelled Git Bash command can survive without a warning.
See [Action concurrency and script workers](configuration.md#action-concurrency-and-script-workers) for the concurrency limits.
The [action time limit](configuration.md#action-time-limit) cancels running scripts that have no earlier cancellation claim. Direct tools continue at the limit. Slate stops managed work at the end of five fixed minutes of spare time. Slate cannot interrupt code that blocks the Pi process until that code yields.

A script run by Slate's `codemode` tool can itself call only active tools. Another tool it calls, such as a Model Context Protocol (MCP) gateway, may forward to a deferred tool.

This key is a list of regex patterns that select extensions the **host session has already loaded** and load them into every worker too. Each pattern is matched **unanchored** (unlike `contextBudget.overrides`, which is anchored) against a load unit's recorded source spec (e.g. `npm:pi-web-search@1.3.1`), its load-unit path, or the entry path of any tool that unit contributes, so a bare package name matches:

```json
{
  "workerExtensions": ["pi-smart-fetch", "pi-web-search"]
}
```

Every worker then gets the fetch and web-search tools **on top of** `workerTools` (and on top of the per-dispatch `tools` argument of the `thread` tool — those two govern the built-in tools only). The orchestrator itself does **not** gain these tools — orchestrator mode keeps its restricted set — but its doctrine gains a rule naming each whitelisted extension and its tools, so it knows what it can delegate.

For project and discovered extensions, pi's discovery, project-trust gating, and dedup remain the only ingress. A worker cannot load a whitelisted extension that the host is not running. An extension that registers no tools cannot be whitelisted. A host started with extensions disabled offers nothing to whitelist. Slate loads its four internal components separately. Slate withholds any host extension unit that registers `codemode` or `codemode_cancel`. The `workerTools` and dispatch `tools` lists select built-in tools only. Neither list limits the two owned script tools.

**What to know before whitelisting** — it reaches past Slate's isolation, so it is an operator decision:

- **Delegation is unbounded.** No worker can use Slate's own `thread`, `threads`, `episode`, `thread_status`, or `thread_result` tools. Slate reserves both lookup names even when thread lookup is off. An allowed extension can give workers a delegation tool under another name. Slate cannot detect, limit, or measure that delegation.
- **Credential and filesystem reach.** Inside a worker the extension has the same filesystem and credential access it has in the host. Slate's read-only settings snapshot blocks pi-settings writes and nothing else.
- **Worker lifecycle.** Slate completes each selected extension's `session_start` before the worker action begins. A startup failure blocks the action. Slate emits one `session_shutdown` before it disposes the worker, including after startup or action failure and during host shutdown.
- **Abort.** A third-party extension may ignore the abort signal, so its network activity can outlive an abort or a context-budget pause. While paused, Slate refuses new user prompts. Worker dispatch and the owner's `slate_log` stay available for handoff.
- **Cost.** Provider-native tool billing can escape Slate's worker cost accounting.
- **Pathological patterns.** The patterns are regexes from your own trusted config — the same file that already steers models, prompts, and tool lists — matched with no time bound while the extension set is resolved once per session. A pattern with catastrophic backtracking can stall that resolution. Avoid such patterns. They are not a privilege boundary.

The load-time recursion guard behind this — and the risks it does and does not cover — is in [`docs/design-principles.md`](design-principles.md).

## Worker provider registrations

Every worker inherits host extension provider registrations that are absent after the worker session is constructed. This behavior is independent of `workerExtensions`. It supports provider-only extensions that register no tools. The worker's own registration wins by provider id, even when one side uses a native provider and the other uses the config form. A built-in provider is not an extension registration, so a host extension override of a built-in is inherited.

Inheritance happens after worker session construction and before route authentication or the first model request. Slate copies current registrations and reuses their provider functions. Nested config values and native provider objects can remain shared by reference. A worker uses its own pi credential resolution, but inherited provider authentication callbacks and configured keys can read or update the same credential files and third-party state that the host uses. Slate does not copy host event handlers such as `before_provider_headers`, `before_provider_request`, or `after_provider_response`. Provider extensions that depend on those handlers will not behave the same in a worker.

A worker extension can register the same provider id during construction. Its registration takes precedence. Slate does not synchronize later host changes or intercept later worker registrations. Pi can merge a later partial worker registration with inherited config. That merge can retain inherited credentials while changing the endpoint. This accepted startup-only boundary requires extension authors to replace provider configuration carefully. Compatibility with specific third-party provider extensions has not been verified.

## Project trust boundary

The orchestrator receives the routing rule in every project. Untrusted project settings contribute no model names or cautions.
Slate includes permitted cautions only after it filters characters that could change the rule structure.
The filter does not verify the meaning of the text.

A category groups models and thinking levels by capability.
When Slate assigns a worker action or recovers the main session, a usable provider in its category can receive the request content.
With a Gemini credential in Pi, this can include Google under the default pool.
See [Pool membership](model-routing.md#pool-membership) for how to limit the pool.
The compressor summarizes completed worker actions. It uses its own model list, `router.compressor.models`.
If that list contains a usable Google model, the compressor can send it content even when you exclude both Gemini models from the worker pool.
The shipped compressor list contains no Google model.

Slate excludes untrusted project Slate configuration and content selected through that configuration. Home preferences remain active, including documents and host extensions selected by those preferences. A home document path can point into a working tree, so select those paths carefully.

Home preferences do not change Pi's project-trust decision. Slate does not change how Pi loads instructions. For example, Slate does not filter the `AGENTS.md` context files that Pi loads. Worker Pi settings do not persist.

Slate restores saved records even when the project is untrusted.
