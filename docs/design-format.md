# Design format

## Readers

Read this when assigned to write a high-level design.
A map-only assignment does not require it.
The orchestrator never reads it.

## Purpose and form

Start with Intention and summary.
It has no separate limit.
State goals, non-goals, approach, key decisions, risks, scope and open questions.

::design-alternatives Include an alternative only for an open choice with different consequences for a goal, constraint, guarantee or risk.
Use the supplied decisions to distinguish open choices from settled choices.
State the choice and consequences in the design.
Report other relevant alternatives separately.

Explain terms at first use.
No terms section or version history.
Use the baseline map as source evidence, not design authority.

## Design reminder

Choose the fewest changes that keep all approved goals, product and implementation quality, and required gates.

::design-goal-boundary Identify each item outside the approved goals and explain why it arose.
Distinguish approved non-goals from items that need a decision.
Flag repeated regressions as possible non-goals.
Never add or remove a goal yourself.

::design-report-changes When a comparison design is supplied, report what changed and why against it.
Include every change to a goal, non-goal, guarantee, decision, risk or open question.

::design-reader Write for an agent who knows software but not the discussion or the affected part of the project.
Report any missing evidence or decision that prevents a complete design.

State what must hold and why.
Ask whether a different reasonable implementation would preserve the statement.
Keep observable behavior, binding limits, compatibility and all decision-relevant guarantees and constraints.
Put paths, lines, function names, signatures, internal literals, renames and internal calculations in task notes, not designs.

Give text, tables, diagrams and pseudocode equal value.
Choose the clearest forms.
Use component or data-flow diagrams if helpful.
Explain diagrams and pseudocode in text.
Use top-level Mermaid blocks for components, data flow, sequences, state changes, pipelines and argument structure.

::design-diagram-rules Before drawing a diagram, read and apply the [diagram rules](diagram-rules.md).

## Coherent design models

A model is a concept, abstraction, representation or rule set that describes the system.
Reuse models first.
Use one model per concept.
Each model fits all its uses.
List special cases.
If two models coexist for one concept, state their boundary, how to translate and when the older one ends.
Explain why the shared model cannot serve a use before adding a specialized model.

Design model guidance draws on Kristen Maevyn, [The Decoherence Trap](https://maevyn.codes/decoherence), [Creative Commons Attribution 4.0](https://creativecommons.org/licenses/by/4.0/).

## Detail and handoff

Aim for about 2,500 words of prose and tables, not diagrams.
Coarsen detail only.
Keep form, writing rules and guarantees.
Tell the orchestrator of inadequate code-track detail and all map omissions.
Narrow or split scope to resolve baseline omissions.
Propose conversion when unanswered baseline questions need deeper planning.
Design tracks govern direct children only.
State component contracts, invariants and funding.
Explain interaction in text and a diagram.
Give one table: child identifier, title, scope boundary, what it activates, differences open at its marker, logical prerequisites and funding share.
Each child owns its mechanisms and internal splits.
Put mechanisms in child designs.

Keep decision and review evidence in the design or authorized inputs.
Put extra detail and other alternatives in separate task notes before implementation.
Notes have no soft limit.
Link relevant notes in designs and maps only as metadata.
Implementers copy notes into the report on entry.
Follow the review contract.
Reviewers never follow note paths.
