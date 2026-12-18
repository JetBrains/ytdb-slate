# Record-write recovery

Read with the common rules.

## Active attempt decisions

Read the owning log across actions and sessions.
Unclear or exhausted history pauses.
Ordinary exhaustion leaves recovery retention available.
Appends and status keep their rules.
Ordinary sequence requires checked earlier results, or stop evidence for missing results.
Stop evidence is logged user confirmation that the earlier session and all its commands ended, including for an in-process writer, for example after a restart.
Termination requests, tool/command returns, worker claims and missing thread results do not qualify.
No recovery observation, copy, classification or write precedes stop evidence.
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
Occupied creation matches only its interrupted attempt's checked expected hash.
Without it, pause even on later approval/task agreement.
It grants no other evidence use.
Bound payloads prove only same-attempt authorized replacement arrival, not prior state or successors.
Complete bound arrival: check/log, no overwrite/restore.
Record-only workers check bytes.
The orchestrator logs and checks the agreement.
Exit 3 proves no write.
The interrupted operation selects the writer.
Baselines and successors stay record-only.
Unknown bytes need checked retention and recovery-only logging before an edit decision acts.
A pre-activation logged verified-write identity counts as a result.
Other pre-activation history needs a logged user decision without waiving stop evidence.
Only disagreement between successive observations made after stop evidence was recorded pauses and voids it.
A logged/current mismatch prompting recovery does not.
Create and preserve exits 4/7 pause without retry and void it.

A tool error reports `no-write` when no record bytes changed, else `unknown` when Slate cannot prove the result.
Verified removal of a temporary name does not change a later result class.
Failure of removal or its check is unknown.
Before linking or renaming to the final name, other creation or replacement failures are no-write.
At or after that call they are unknown, except exclusive linking refused for an occupant.

On unknown, stop affected work.
Obtain user stop confirmation before inspection or another affected write.
Log it first in an unaffected log if allowed.
Otherwise use the user's answer in the conversation and log it as the first entry after recovery.
For an unclear append, inspect the log end.
Inspect the whole record after a failed final check.
A separator alone means the entry is absent.
Retry only an absent entry.
For partial text, append a correction naming the cut entry.
Never duplicate an entry or change prior bytes.
If classification fails, leave the bytes unchanged and report unknown to the user.

Inspect a failed or unclear `status.md` result.
If repair is needed, use a checked whole replacement.
A failed creation never permits overwriting an occupant.

Interrupted creation can leave `.slate-log-<basename>-<UUID>.tmp` beside the final file.
UUID means universally unique identifier.
The next call for that record removes the temporary name only if it has this form, is in the current change folder, names the same file and the file has exactly two names.
Removal preserves every byte.
A stopped call's file with one name is not evidence.
Only the user may delete it.
An active call can clean up its own temporary file.
A logged interrupted edit stays an edit even when the destination vanishes.
Absent destination: command-creation restoration from a verified eligible source.
Failed or unclear creation: only common command-result retries.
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

