# Diagram rules

This document covers diagrams in user interactions, designs and maps.

<!-- slate-rule: diagram-title:begin deps: -->
Title diagrams in a frontmatter `title:` line.
<!-- slate-rule: diagram-title:end -->

<!-- slate-rule: diagram-arrows:begin deps: -->
Explain arrows.
<!-- slate-rule: diagram-arrows:end -->

<!-- slate-rule: diagram-types:begin deps: -->
Allow only flowchart (prefer TD), sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, pie, mindmap, timeline and gitGraph.
<!-- slate-rule: diagram-types:end -->

<!-- slate-rule: diagram-size:begin deps: -->
Use under 40 nodes and labels under 28 characters.
<!-- slate-rule: diagram-size:end -->

<!-- slate-rule: diagram-style:begin deps: diagram-types -->
Allow `classDef` only in flowchart, stateDiagram-v2 and classDiagram, and forbid `style` and `linkStyle`.
<!-- slate-rule: diagram-style:end -->
