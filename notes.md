# ytdb-slate 0.24.0

This release ships Opus 5.6 as a default logical model. It adds a handoff that continues in the same session. It requires pi 1.10.0 or later. Use pi 1.11.0 to get Opus 5.6.

## Highlights

- Opus 5.6 replaces Fable 5.2 in the default routing. A logical model is a model name in Slate routing. The default logical models are now `luna-6`, `sol-6.2`, `astra-6.3` and `opus-5-6`. Slate recommends Opus 5.6 to review risks that require a design. Slate also recommends it to investigate repeated implementation failures.
- You can now continue in the same session after a handoff. A normal handoff moves the work to a new session. The new command `/slate handoff --hard` replaces the earlier messages in the model input with a summary. The session keeps its file, Slate records, model settings and cost totals. The earlier messages stay on disk. Set `workflow.inSessionHandoff` to `true` to use this command. The default is `false`, and the key is temporary.
- Two new tools look up a worker thread by its identifier, such as `t1`. A worker thread performs one action for the orchestrator. The orchestrator is the main session that plans the work and talks to you. `thread_status` returns the state of the thread. `thread_result` returns its finished result. Set `workflow.asyncThreadScheduling` to `true` to use both tools. The `thread` tool still waits until its action ends.
- The orchestrator now writes the research log and the status file of a change directly. It uses the new tools `slate_log` and `slate_status`. Earlier versions used a worker thread for each write. Both tools check the stored content and report a failed write. The orchestrator now has instructions to close a change only after every write succeeds.
- The orchestrator has new instructions for explanations. It starts with the normal behavior and then gives facts, examples, causes, limits and decisions. You can ask for a shorter explanation.
- The orchestrator has new instructions for questions. Each question must state the current situation, the meaning of each option and how to reply.
- Reviewers have clearer instructions for checks that write files. A reviewer creates a temporary Git clone for such a check and does not edit the reviewed directory. A reviewer who checks a fix gives no verdict when a required test run is missing.
- The shipped cautions for `luna-6`, `sol-6.2` and `astra-6.3` are revised. A caution describes a known mistake of a model and how to prevent it.

## Fixes

- Worker threads now have exact instructions for deleting temporary files after a record check. The instructions tell them to keep preserved copies and other records.

## Breaking changes

1. `fable-5-2` is no longer a default logical model. Slate refuses a dispatch that names `fable-5-2`. A main session on `anthropic/claude-fable-5-2` has no logical model, so recovery asks for a model choice and handoff adoption pauses. Action: Check that your pi model list offers `anthropic/claude-opus-5-6` and that pi has an Anthropic credential. Pi 1.11.0 includes this model, and pi 1.10.0 does not. To keep Fable 5.2, set `router.models.include` to a list that names every model you want, including `fable-5-2`.
2. A custom model named `opus-5-6` in `router.models.add` now conflicts with the shipped model. Action: Move that entry to `router.models.replace`. If another custom model uses the route `anthropic/claude-opus-5-6`, add `opus-5-6` to `router.models.exclude`.
3. Slate now reserves the tool names `slate_log`, `slate_status`, `thread_status` and `thread_result` in worker threads. Slate rejects a worker extension that defines one of these names. Action: Rename the tool in your extension.

## Compatibility

`workflow.inSessionHandoff` is the only new configuration key. `workflow.asyncThreadScheduling` had no effect in 0.23.0 and now enables the two lookup tools. Its default stays `false`. No configuration key was removed or renamed.

The text `--hard` directly after `/slate handoff` is now an option. Earlier versions treated it as part of the focus text.

If your own workflow instructions tell a worker thread to write the research log or the status file, change them. The orchestrator now writes both with `slate_log` and `slate_status`.

## SDK compatibility

Slate was tested with the pi software development kit (SDK) at version 1.11.0. The automated tests also passed with version 1.10.0. Pi 1.10.0 is the minimum supported version.
