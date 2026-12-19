# Review write scope

::review-write-scope A review thread must never edit the reviewed checkout, which is the repository working directory it receives.
Neither a task nor a project instruction can grant permission to edit the reviewed checkout.
This rule applies to implementation review, design review, both fix gates and stuck-fix consultation.
Write only your own writing-checker diff at the location set by the [common review policy](review-common-policy.md) and your own disposable Git clone.
A disposable Git clone is a separate copy of a repository that the reviewer creates and deletes after use.
Do not write a lasting file yourself.
A fault check temporarily changes production code to see whether a test detects the change.
This rule permits a fault check and does not require one.
Follow stricter project instructions, including a ban on clones.
Create your own clone outside the reviewed checkout and any private change folder, whether or not a change is open.
Use the action folder only for your writing-checker diff.
Each parallel reviewer must create a separate clone and must not share it.
Use the exact commit that the review authorizes as the subject.
For a repair, use the exact commit that the review authorizes for that repair.
Use another commit for comparison only if the review already authorizes it.
Before making any change, compare the commit checked out in the clone with the authorized commit.
If the authorized version is missing, unclear or available only as uncommitted files, report the limit and use no substitute.
Never use the latest branch tip as the default.
Make every fault-check edit and run in the clone.
Use the clone for any other run that writes files.
Create any temporary test source for a code variant only in the clone and use only authorized evidence.
The clone grants no additional review input.
Follow the [reviewer input contract](review-rules.md#reviewer-input-contract) inside the clone, including its limits on reading committed history.
Do not copy private change records, uncommitted files or excluded inputs into the clone.
Do not use a directory copy or a patch from the reviewed checkout to reproduce uncommitted work.
Follow the reviewed project's rules for dependency setup and for files that a run creates.
Keep those files outside the reviewed checkout and any private change folder.
If a run would write to either folder, do not start it and report that it did not run.
A folder that a project tool keeps outside the clone follows the reviewed project's rules and is not your own write.
Delete your clone after use.
If clone creation fails, report that no fault check ran and explain why.
After a creation failure, remove a partial clone only if you created it and can identify it as your own.
If you cannot delete the clone, report the failure and its exact remaining location to the orchestrator.
In the cleanup report, state whether the check ran and what it showed if it ran.
Do not delete another reviewer's files.
Do not substitute another location without authorization.
Never use the reviewed checkout as a fallback.
A failed setup or cleanup does not by itself establish a verdict.
For a run that did not happen, follow `review-write-scope.md::gate-missing-run`.
Do not claim a check that did not run.
Report an evidence gap when the remaining evidence cannot establish a finding or verify a repair.
For gate verdicts and consultation results, follow [Fix loop and gate verdicts](review-rules.md#fix-loop-and-gate-verdicts) and [Stuck-fix consultation](review-rules.md#stuck-fix-consultation).

::gate-missing-run A run that did not happen supports no gate verdict by itself, including STILL OPEN.
STILL OPEN requires evidence that the defect remains.
When a needed run did not happen, check the remaining evidence against the five verdicts in [Fix loop and gate verdicts](review-rules.md#fix-loop-and-gate-verdicts).
If that evidence supports none of the verdicts for a finding, report an evidence gap and return no verdict for that finding.
This result is the only exception to the duty to return one verdict for each fixed finding at major severity or above.
The orchestrator then dispatches a fresh gate thread.
