# User notes and user-facing registers

This document governs user feedback and its durable accounting after the user validates the design.
A **user note** is one piece of user feedback on a delivered track package.
An **observation** is a worker evidence file and never user feedback.

[delivery-packages.md](delivery-packages.md) owns the short user-facing package format.
Other workflow documents may call a track package a **track packet** and a change package a **final report**.
Those terms do not change the feedback or accounting rules in this document.

The orchestrator reads this document at every track-package boundary.
It also reads it at the first recorded user note, at a drain with a non-empty note queue, and at the first owner triage.
Reading the package-format document does not satisfy these triggers.

## Package acceptance and note timing

Use [delivery-packages.md](delivery-packages.md) for completion messages.
A single-track change sends one change package without a track name and asks only final acceptance.
The owning research log keeps full evidence and accounting.

::notes-package-references Show record and diff references only when a decision needs them.
Follow `track-workflow.md::tw-record-disclosure`.

Code-track acceptance follows [track-workflow.md](track-workflow.md) § Delivery and termination.
Design tracks follow [recursive-workflow.md](recursive-workflow.md) § Whole-subtree acceptance.


## Receiving and routing a user note

The orchestrator records and acknowledges every user note on receipt.
The note gets a stable identifier.
The acknowledgement states all three of these facts:

- the action to take.
- when the action will happen.
- its effect on other work.

Show identifiers and internal routes only when a decision needs them.

A note has exactly one initial route:

- **Current track.**
  The note applies to work still owned by the current track.
- **Tracked issue.**
  The note is deferred as standalone work in the project issue tracker.
  A project with no issue tracker records it in the owning research log.
- **Note queue.**
  The note awaits the mandatory drain before final acceptance.

A user note is blocking when the user marks it blocking.
A note that requests a change to work that already landed is blocking by default.
Every other note is non-blocking.
The acknowledgement states the reading that applies.

A blocking note stops every new track start.
It also stops the track in flight.
The in-flight track finishes only the worker action already running, then stops.
No further commit lands on the rejected foundation.

The orchestrator reports every finished track that depends on the affected track.
The user chooses whether to keep, re-run or revert each dependent track.
That choice is recorded as the disposition of the escalation.

## Note queue and drain

The note queue is created by the first note routed to it.
The orchestrator drains the queue before final acceptance.

An empty drain is a no-op.
The orchestrator records one line that the queue was empty.
It performs no deduplication, location re-check or conflict detection.

For a non-empty drain, the orchestrator performs all of these operations:

- reconcile the queued notes with their acknowledgement records.
- deduplicate the queued notes while retaining every contributing identifier.
- re-check each recorded location against the current work before applying or routing the note.
- compare every remaining pair of queued notes for conflict.
- resolve each non-conflicting note through the current track or a tracked issue, then record its disposition.
- escalate every conflict that remains undecidable.
- reconcile the result with every acknowledgement and record whether the queue is empty.

A plain location is not a content anchor.
Every report of a resolved location states any residual uncertainty about an in-place rewrite.

Two user notes conflict when their recorded locations overlap and their requested outcomes cannot both hold.
When the orchestrator cannot decide that condition, it escalates.
The user may choose one note, defer one note to a tracked issue, or ask for a rewrite of a note.

### Repeated drain cycles

Keep repeated post-drain cycles internal until escalation needs a choice.
On the second repeat, the orchestrator stops the ordinary cycle and escalates.
The user chooses one of these options:

- continue the drain cycle.
- defer the remaining notes to tracked issues.
- stop.

## Override log

The override log is created when its first event occurs.
Exactly these events enter it:

- every user waiver.
- every override that changes the disposition category.
- every user grant of an extra stuck-fix consultation.

Each event uses the register shape below.
Its statement records the proposed value, the resulting value and the reason when those values apply.
Only the user may waive a finding.
An absent override log is reported in one line at delivery and is never created as an empty register.

## Register entry shape

Every override log entry has at least these five fields:

| field | required content |
| --- | --- |
| identifier | a stable identifier unique within the change |
| date | the date of the entry |
| location | the affected file, symbol, phase, track, or the whole change |
| statement | the self-contained fact, decision or work item |
| status | its current recorded disposition |

The location field accepts a non-file value.
A phase or the whole change is a valid location.

## Mandatory escalation set

This section is the single normative home of the mandatory escalation set.
Every escalation records its event, when it was raised, the options presented, and the user's disposition.

| event | timing | available options |
| --- | --- | --- |
| A fix round lands no fix. | At the end of that round. | Redesign, waive, split. |
| Two failed ordinary rounds leave the same approved requirement incomplete, counted across the affected code track and its review-fix children. | At the end of the second such round, before any further repair. | Approve or reject the holistic solution after bounded read-only investigation. Approve wider access or higher cost before either is used. Redesign, waive, or split remain available. |
| The two-round fix cap is exhausted for another case. | At the end of round two. | Redesign, waive, split. |
| A second regression is filed on one finding. | When the gate thread reports it. | Redesign, waive, accept the regression. |
| An implementation-level finding has no recommended fix. | Before repair dispatch. | Choose a repair direction or an explicit waiver. |
| A blocker is proposed for lowering. | Before the lowering takes effect. | Confirm the lowering, keep the blocker. |
| A pre-existing defect is found. | At once, then again in every later packet until disposition. | Fix, waive, create a tracked issue. |
| The orchestrator disputes a design-flawed stuck-fix verdict. | When the verdict arrives. | Accept the amendment, override with a reason. |
| The stuck-fix budget is exhausted and another consultation is wanted. | When the second consultation is requested. | Grant another consultation, stop consulting. |
| A user note conflict is undecidable. | During the drain that finds it. | Choose one note, defer one to a tracked issue, ask for a rewrite. |
| A second repeated drain cycle occurs. | At the second repeat. | Continue, defer the rest to tracked issues, stop. |
| Finished tracks depend on a track affected by a blocking user note. | With the report of those tracks. | Keep them, re-run them, revert them. |

<!-- review-fix-split:begin -->
For the split option in this table, load [recursive-workflow.md](recursive-workflow.md) § Review-fix subtrees and repair limits before proposing a review-fix split.
Only the user chooses a review-fix split under the affected code track.
The split option discloses two ordinary rounds and one stuck-fix consultation per child.
The split escalation record stores that budget.
Each child starts at round zero.
A split never resets the per-requirement count that triggers investigation.
<!-- review-fix-split:end -->

::un-escalation-wording The orchestrator words each escalation under `track-workflow.md::tw-user-request`.
Some option names in this section are workflow terms.
Describe such an option by its meaning below and by its effect in the actual case.
A repair attempt in this list is one round of repair and review.
- Redesign: stop repairing the current approach and plan a different one, which the user approves before more code is written.
- Waive: leave the named defect unrepaired and accept its effect.
- Split: continue the repair as smaller repair tasks, each with two repair attempts and one extra analysis.
- Accept the regression: keep the repair together with the new defect that it caused.
- Holistic solution: one repair plan for the full requirement, which adds no repair attempts by itself.
- Confirm the lowering: give the defect a lower severity, so the rules for that severity apply.
- Keep the blocker: require a repair or a waiver of the defect before acceptance.
- Accept the amendment: change the approved design as the extra analysis proposes.
- Override with a reason: keep the approved design despite the extra analysis and record why.
- Grant another consultation: allow one more extra analysis of the failed repairs, which adds no repair attempt.

No silence supplies a disposition.
Each escalation stays open until the user selects an option.
Final accounting includes every escalation, grant, and recorded disposition.

## User note accounting

The orchestrator maintains acknowledgement records and note records throughout the change.
Accounting reconciles every acknowledged identifier with its route, blocking reading and final disposition.
The queue must be drained before the change terminates.

A change with no user note records one line that no note arrived.
A change with notes accounts for every note individually.
An unanswered note is never treated as accepted or resolved.

## Durable final accounting

Use [delivery-packages.md](delivery-packages.md) § Change package for final completion.
A single-track change sends no separate track package.
Package preparation does not delay or replace the feedback triggers above.

### Final accounting preparation

Before final acceptance, reconcile all owning records defined in [delivery-packages.md](delivery-packages.md) § Durable accounting.
On both delivery paths, reconcile required conclusions into the owning research log before each package.
After acceptance, record the decision and evidence references there.
Root closure waits for verification of the owning logs against all accounting sources.
The accounting covers:

- every finding and its disposition.
- every user note, acknowledgement, route, blocking reading and disposition.
- a one-line index of every ignored finding.
- every tracked issue created for deferred work.
- every override log entry.
- every escalation and its disposition.

Only the owning research log carries the ignored-finding index.
Do not copy routine minor findings, dispositions, or reasons to pull requests or delivery records.
A mandatory exception still discloses the information its decision needs.
Each entry carries the identifier, location and one-line summary.

The owning research log gives routine implementation review and user-requested-fix verification as separate verdicts.
The routine line concludes whether the full required reviewer set covered the range.
It states `NOT REQUIRED` when the track has neither a proved area nor a size-triggered Reviewer I.
It does not claim Reviewer I coverage for that track.
When a user-requested-fix range exists, another line gives its dedicated gate verdict.

The coverage register stays in the research log.
Neither its entries nor its size enter a user-facing package.
The detailed register never leaves the research log.
Its one-line coverage conclusion stays in the owning research log.
