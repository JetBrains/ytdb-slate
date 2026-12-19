# Record-write recovery

Read with the common rules.

## Active attempt decisions

Read the owning log across actions and sessions.
Unclear or exhausted history pauses.
Ordinary exhaustion leaves recovery retention available.
Appends and status keep their rules.
Ordinary sequence requires checked earlier results, or stop evidence for missing results.
Stop evidence is user confirmation that the earlier session and all its commands ended, even for in-process writers.
Termination requests, tool/command returns, worker claims and missing thread results do not qualify.
Before recovery observation, copy, classification or write, log stop evidence unless the tool exception below applies.
It covers writers started before it.
Later writers follow the ordinary result rule.
Only overlapping exclusive command creations may use the creation exemption.
An occupant ends it before classification.

## Active identity and recovery decisions

Logged-edit recovery precedes first-write recovery even if its destination vanished.
Classify current bytes against every eligible identity for the same path before calling them unlogged.
Use the common eligible-identity definition and record-path selector.
Approval identifies approved design bytes and binds replacement, but proves no stored bytes, restoration or successor identity.
Verified-write, successor and adoption identities support evidence, restoration, classification and successors, not replacement.
Verified copies exclude successor use.
Recovery-only permits classification alone, never binding.
Occupied command creation matches only its interrupted attempt's checked expected hash.
Without it, pause even on later approval/task agreement.
It grants no other evidence use.
Bound payloads prove only same-attempt authorized replacement arrival, not prior state or successors.
Complete bound arrival: check/log, no overwrite/restore.
Record-only workers check bytes.
The orchestrator logs and checks the agreement.
Exit 3 proves no write.
The interrupted operation selects the writer.
Baselines and successors stay record-only.
Unknown design, map or plan bytes need checked retention and recovery-only logging before an edit decision acts.
A pre-activation logged verified-write identity counts as a result.
Other pre-activation history needs a logged user decision without waiving stop evidence.
Only disagreement between successive observations made after stop evidence was recorded pauses and voids it.
A logged/current mismatch prompting recovery does not.
Create and preserve exits 4/7 pause without retry and void it.

Tool errors give `no-write` for unchanged bytes or `unknown` for unproved results.
Checked temporary name removal leaves later result classes unchanged.
Failed removal or check is unknown.
Other create or replace errors are no-write before final link or rename, then unknown except a link refused for occupancy.

On unknown, stop affected work.
Get stop evidence before inspection or another affected write.
Log it first in an unaffected log if allowed.
If only the affected log qualifies, use the conversation and log it first after recovery.
For an unclear or failed append or hash entry, read the log end.
After a failed final check, read the whole log.
Locate the entry by saved `Earlier bytes`, `Separator bytes` and `Entry bytes` if present.
Use the common raw entry rules.
Only earlier bytes and any separator means absent.
Retry only an absent entry.
For partial text, append a correction naming the cut entry.
Never duplicate entries or change prior bytes.
If unsure, keep the bytes and report unknown to the user.

Inspect unclear or failed `status.md` writes.
Repair a replacement with a checked full write.
For unknown track log or status creation, inspect the final name after stop evidence.
Retry if absent.
Count arrival only if bytes match the `slate_log` description or saved status `content`.
For an unproved occupant, pause and tell the user.
Never overwrite a creation occupant in tool recovery.

Interrupted creation can leave `.slate-log-<basename>-<UUID>.tmp` beside the record.
UUID means universally unique identifier.
The next call for the record removes that name only in the current change folder, for the same file with exactly two names.
Removal preserves all bytes.
A stopped call's temporary file with one name is not evidence.
Only the user may delete it.
An active call can clean up its own temporary file.
A logged interrupted edit stays an edit even when the destination vanishes.
Absent destination: command-creation restoration from a verified eligible source.
Failed or unclear command creation: only common command-result retries.
Missing or different preservation copy: leave current unchanged.
Retry preservation only within its checked first attempt + one next-name retry allowance.
Unclear or failed edit: compare with its intended logged copy.
Unverifiable copy pauses replacement.
Never guess a copy.
If unchanged, retry only the edit.

All design, map and plan writers need operation and attempt entries.
Use common edit-task prerequisites.
The orchestrator decides restoration under recovery, outside the pre-edit barrier.
Adoption requires a common eligible same-record identity, never recovery-only, approval, decision or attempt identities.
Map binding needs its writer's same-attempt report, never a later report or another action.
Missing report pauses whole edit recovery for the orchestrator decision, including in-place edits.
Plan edits use common edit-task prerequisites.
Before replacement, restoration or edit retry, command-preserve present bytes in immutable versioned separate regular non-link files beside the record.
Refresh separate-file and restore-source proof immediately before repair, else pause.
Classification grants no replacement.
Read these decisions on every exception.

## Record repair task

Use only if the tool cannot write or restore the record. Follow tool rules for cut or unclear appends.
Pause affected work. Tell the user the damage, exact operation and whether it keeps a copy.
User approval in conversation authorizes dispatch. Do not wait for an unwritable log.
On unknown, get stop evidence before inspection or repair.

Name the record and exact operation in the task. Change nothing else. Change earlier bytes only as approved.
Repair only in the current change folder. Earlier fork records and legacy root logs stay read-only.
If required, first copy only readable record bytes unchanged into the current change folder. Follow no link to another file.
User approval of loss is required to change without a copy.
If the state differs from the approval, stop before any change and report.

End on a checked worker result or, if missing or unclear, only on stop evidence.
Until then, make no tool call and start no other writer for the record.
Then inspect the record and any copy before writing to the record.
The result states changes, copy path or absence, and remaining loss.
The first entry logs approval, operation, changed part, result facts and unlogged stop evidence.
If the result is missing or unclear, log that and the observed state. Claim no worker success.
If writes still fail, pause and tell the user.

Repair proves no entry. Approval confirms no earlier decision or check.
Entries in the changed part are unproved recovery material. A hash entry there gives no identity until a new hash call agrees.
Reserved line and hash guarantees exclude the changed part.

Do not transfer sessions, close the change or fork while the task runs.
State every open repair duty in the brief even if the handoff entry cannot be saved.

Slate does not enforce these rules. Task text and approval set the limits. Common rules give no fixed steps. Kept-byte and complete-version guarantees cover tool writes.

