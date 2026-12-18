# ytdb-slate 0.23.0

This release adds baseline maps and implementation maps to the Slate workflow. It ships Astra 6.3 as a default logical model. It requires pi 1.10.0 or later.

## Highlights

- The workflow now has two maps. A baseline map describes the affected code before a change. An implementation map describes the delivered code. Each map names the source commit that it describes. Reviewers check the facts of a map separately from the design.
- The orchestrator now explains the design, the current behavior and the delivered behavior in its own words. The orchestrator is the main session that plans the work and talks to you. It gives you the internal design file or map file only when you ask for that file.
- The orchestrator now chooses the clearest form for each explanation. The forms are text, tables, diagrams and pseudocode. The instructions name nine Mermaid diagram types that pi can show.
- Slate ships a new command, `safe-record-write`. New changes use it to write design, map and plan records. The command creates a file only when no file exists at the path. It keeps a copy of a record before a replacement and compares the complete content.
- Worker threads now receive the writing guidance. A worker thread performs one action for the orchestrator. The guidance arrives inside a hidden tool reminder. `writing.remindTurns` sets the interval for the orchestrator and for worker threads.
- The `◆ slate orchestrator` status label now opens the folder of the open change. The label is a link only when the terminal supports hyperlinks.
- The workflow now keeps the first implementation, each review fix and each correction in separate commits. Checks cover each fix and the combined result.
- A worker thread can now write a lasting local file outside `slate-changes/`. The task must quote your request and use the path that you named. This rule gives no permission to publish the file.
- Astra 6.3 replaces Astra 6.2 in the default routing. A logical model is a model name in Slate routing. The default logical models are now `luna-6`, `sol-6.2`, `astra-6.3` and `fable-5-2`. The shipped guidance and cautions for these four models are revised.
- `slate.json` accepts a new temporary key, `workflow.asyncThreadScheduling`. The default is `false`. The key has no effect in this release.
- The README now sends defect reports and feature requests to the YouTrack project SLA. Community discussion moves from Zulip to GitHub Discussions.

## Fixes

- Slate no longer sends the **Input needed** notification after a run that only starts worker threads. The rule applies when the last assistant message calls only `thread` and the run shows no text. Slate keeps the notification when it cannot confirm both conditions.
- When recovery discards a later attempt of a worker action, Slate can keep the last completed answer of that action.

## Breaking changes

1. Slate now requires pi 1.10.0 or later. Slate shows no warning on an older version. Action: Update pi to 1.10.0 or later before you update Slate.
2. `astra-6.2` is no longer a default logical model. Slate refuses a dispatch that names `astra-6.2`. A main session on `openai/gpt-6.2-astra` has no logical model, so recovery asks for a model choice and handoff adoption pauses. A handoff transfers the work to a new session. Action: Check that your pi model list offers `openai/gpt-6.3-astra`. To keep Astra 6.2, set `router.models.include` to a list that names every model you want, including `astra-6.2`.
3. A custom model named `astra-6.3` in `router.models.add` now conflicts with the shipped model. Action: Move that entry to `router.models.replace`. If another custom model uses the route `openai/gpt-6.3-astra`, set a `router.models.include` list without the shipped `astra-6.3`.
4. The shipped routing guidance is longer. The limit for the routing policy stays at 19,400 characters. A project policy with long custom guidance can now exceed that limit, and Slate then blocks the policy. Action: If Slate reports that the policy is too long, shorten your custom guidance or cautions.

## Compatibility

The default of `writing.remindTurns` changes from `4` to `5`. Set `"writing": { "remindTurns": 4 }` in `slate.json` to keep the earlier interval.

No configuration key was removed or renamed. `workflow.asyncThreadScheduling` is the only new key.

A change that was open before the update keeps its earlier record rules. Slate moves such a change to the new record rules only after you permit it.

## SDK compatibility

Slate was tested with the pi software development kit (SDK) at version 1.10.0. Pi 1.10.0 is the minimum supported version.
