# Changelog

Approved update notes for Slate releases appear here.

## [0.24.0]

Opus 5.6 replaces Fable 5.2 in the default routing of Slate. Update pi to 1.11.0, because pi 1.10.0 does not include Opus 5.6. To keep Fable 5.2, name `fable-5-2` and every other model you want in `router.models.include`. The orchestrator, the main Slate session that talks to you, also has new instructions for clearer explanations and questions.

https://github.com/JetBrains/ytdb-slate/releases/tag/v0.24.0

## [0.23.0]

The Slate workflow now has two maps. A baseline map describes the code before a change. An implementation map describes the delivered code. The design and both maps are now internal documents of Slate. You now manage the whole change, including the design planning, through the orchestrator. The orchestrator is the main Slate session that talks to you. It explains the design and both maps in its own words. It gives you an internal document only when you ask for it. Astra 6.3 replaces Astra 6.2 in the default routing. Update pi to 1.10.0 or later before you update Slate. Check that your model list offers `openai/gpt-6.3-astra`. To keep Astra 6.2, name `astra-6.2` in `router.models.include`.

https://github.com/JetBrains/ytdb-slate/releases/tag/v0.23.0

## [0.22.0]

You can now save a private model and thinking level for each project. Run `/slate model save` in the main session. Slate applies the saved choice when a new interactive session starts. `/slate model` shows the choice, and `/slate model clear` removes it. Use pi 1.6.0 or later.

https://github.com/JetBrains/ytdb-slate/releases/tag/v0.22.0

## [0.21.0]

The `threads` tool now lists the worker threads of the current session by default. The new `parentSession` parameter lists the threads of the newest earlier session. After a Slate handoff, `pi --continue` now opens the new session instead of the earlier session. Use pi 1.6.0 or later.

https://github.com/JetBrains/ytdb-slate/releases/tag/v0.21.0

## [0.20.0]

Slate now uses a default `contextBudget` of 400,000 tokens for every provider. Sessions with a provider other than Anthropic can run longer before a handoff to a new session. The `threads` tool now returns short pages and uses less context. Native notifications on Windows now find Windows PowerShell under a different Start menu name. Use pi 1.6.0 or later.

https://github.com/JetBrains/ytdb-slate/releases/tag/v0.20.0

## [0.19.0]

Slate now recommends Sol 6.2 for most worker tasks, Astra 6.2 for design reviews, and Fable 5.2 to diagnose repeated implementation failures. Use pi 1.5.2 or later. Check your model list before updating. Slate now sends worker output to OpenAI for summaries by default. You can keep Anthropic Sonnet 5.5 in `router.compressor.models`.

https://github.com/JetBrains/ytdb-slate/releases/tag/v0.19.0
