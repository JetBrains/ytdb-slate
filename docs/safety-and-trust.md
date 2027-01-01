# Safety and trust

The [How Slate works](../README.md#how-slate-works) section defines orchestrator mode, worker thread, and main session.

## Fresh-session entry

A handoff lets the orchestrator continue work from a brief.
The `workflow.inSessionHandoff` setting selects how the handoff works.

### Reset in the same session

With the setting on, `/slate handoff [--user-request] [focus]` sends a request to the orchestrator.
Slate asks Pi to start a run if the orchestrator is idle.
For this ordinary command, only the first word after `handoff` can be a purpose option.
Focus is text that says what to address first.
Slate keeps the pending focus in memory only, so a restart drops it.
The command refuses `--track-boundary`, `--post-check` and `--context-budget` with a notice and sends no request.
The orchestrator supplies those purposes to the `handoff` tool.

The orchestrator finishes and checks any active record write before handing off.
It saves the required handoff records and calls `handoff` with its brief.
A sent request does not mean the tool accepted a brief.
Tool acceptance does not verify a reset.
Only a verified reset transfers the work.
The brief starts the new conversation in model input.
The same session keeps its model, history and Slate records.
Background workers continue through the reset.
The first message explains how to find threads and episodes from before the reset.
By default, the `threads` tool lists threads in the current session since the latest reset.
With `workflow.asyncThreadScheduling` set to `true`, the first message also states how many threads were in progress when Slate prepared the reset.
See [Background workers](configuration.md#background-workers).
An abort or new user input that reaches the accepting run after the tool call cancels the pending reset.
If Pi refuses the reset because the history is short, Slate reports the refusal and starts no run.
See the [mandatory boundary rules](track-workflow.md#confirmation-gate) for proof and the short-history exception.

Use `/slate handoff --hard [purpose option] [focus]` to reset without a new model reply.
Put `--hard` first after `handoff`.
The hard command accepts the four purpose options listed below.

| Outcome | What to do |
| --- | --- |
| Slate sent the request, but no reset follows. | Run `/slate handoff [focus]` again. If no reset follows, run `/slate handoff --hard [focus]`. |
| A reset is in progress. | Wait for its result notice. |
| Pi refuses because the history is too short to compact. | Work can proceed at a mandatory boundary. A hard handoff cannot reset the same short history. |
| Slate reports `handoff reset complete`, but work does not continue. | Send a message to continue, or retry the handoff if a later notice says the reset is no longer in effect. |
| A reset fails or is cancelled before completion. | Retry the handoff. Any existing pause stays in effect. |

`/slate resume` ends a pause without a transfer.

### Replacement session

With the setting off, a handoff replaces the main session and restores its threads and episodes.
Slate restores the saved thinking level after it restores the model.
If the saved level is missing or invalid, Slate uses the fixed thinking level that the model routing policy sets for that model.
Slate warns if the saved level is invalid.
Use `/slate handoff [--track-boundary|--post-check|--context-budget|--user-request] [focus]`.
The leading option records the purpose separately from the focus and kickoff template.
A bare new request means `user-request`.
A retry without an option retains the pending purpose.
Use `--user-request` to replace that purpose explicitly.

The session-bound `slate-handoff-purpose` entry records one attempt.
Cancellation, idle-wait failure, or replacement failure retains it for that attempt's retry.
Successful transfer consumes it. The successor does not inherit it for another handoff.
The successor-bound `slate-handoff` entry stores the purpose and pending kickoff.
Older entries without a purpose remain readable without an invented cause.
A boundary during a context-budget pause names both causes.

The snapshot's `pauseReason` is `context-budget` or `adoption`.
Failed adoption keeps the kickoff pending and starts no model turn.
Choose a permitted model, then run `/slate resume`.
For an adoption pause, resume checks the model and accepts any thinking level.
The resume command then saves the unpaused state and delivers the kickoff.
Budget pauses and legacy pauses can resume on any model.
Failed unpause persistence keeps the pause.
The hidden `slate-kickoff-claimed` message claims delivery before the hidden `slate-kickoff` starts a turn.
Reload never replays a claimed kickoff.
A rejected fresh-session send reports failure through the successor context.
The resume command uses the ordinary extension send, which returns no delivery promise.
Its status confirms only that the pause cleared, not that a kickoff turn started.
The host reports late send failures, but RPC mode can suppress that error.
After a claimed send fails, request continuation manually instead of replaying automatically.
Project kickoff templates still require project trust.

Main recovery sends hidden `slate-failover` instructions with a unique `details.attemptId`.
Only the matching message start produces the continuation status, at most once.
Aborted, cancelled, replaced, or paused attempts produce no such status.
The acknowledgement does not itself prove recovery success or release recovery ownership.
When an extension sends a message through the standard pi 1.10.0 interface,
the call returns no promise that tracks delivery.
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

Slate excludes untrusted project Slate configuration and content selected through that configuration. Home preferences remain active, including documents and host extensions selected by those preferences. A home document path can point into a working tree, so select those paths carefully.

Home preferences do not change pi's project-trust decision. Pi's independent instruction loading stays unchanged. In particular, this feature does not filter pi's `AGENTS.md` context files. For a replacement handoff, Slate restores the handoff entry from the successor session using the same record validation as saved Slate state. The entry does not use project trust. Slate ignores old `.pi/slate/pending-handoff.json` files and leaves them untouched. Worker pi settings remain nonpersistent.

The stable `slate-handoff` custom session entry contains `sessionId`, `snapshot`, and optional `purpose`, `kickoff`, `model`, `thinkingLevel`, `logicalModel`, and `summaryVisible`. Only a session whose identifier equals `sessionId` can adopt it. A saved `slate-state` entry takes precedence. Older Slate versions do not understand `slate-handoff`. They cannot adopt a handoff that has no saved state. An older Slate version can drop scoped records from a saved state when it restores them. The files remain on disk.
