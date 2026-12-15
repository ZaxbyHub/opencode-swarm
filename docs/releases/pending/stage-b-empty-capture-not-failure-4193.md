# Empty Stage B result captures no longer book gate failures

## What

A Stage-B gate delegation (reviewer or test engineer) whose terminal result
body is **empty** is no longer booked as a gate failure. The completion now
returns the same retryable shape as a TESTED SKIPPED verdict (issue #2756):
the record is consumed, the parent session receives a role-specific capture-loss
advisory (it names the gate that returned the empty body and says the sibling
gate proofs are preserved, instead of the TESTED SKIPPED "tests not run" text), no
`stage_b_failed` transition fires, no gate proof is cleared, and the task
stays Stage B eligible for a re-dispatch. Non-empty text without a parseable
`[REVIEWED] | task-N | … |` / `[TESTED] | task-N | … |` line keeps the
existing strict rejection — the structured-verdict protocol obligation
stands for content that was actually captured.

## Why

`structuredStageBVerdict` parses the captured result text; an empty body
always parses to no verdict, and the booking gate treated "no verdict" as a
failure (`verdict !== 'pass'` covers the null case — the return reason even
spelled it out as "returned no valid structured verdict"). The
`stage_b_failed` transition then deletes BOTH sibling gate receipts
(`delete gates.reviewer; delete gates.test_engineer`), so one capture loss
destroyed the other gate's still-valid proof and collapsed the workflow.

In the field, a long reviewer session's approval was lost in capture; the
resulting failure deleted the test engineer's valid receipt and forced a full
recovery round (#4193).

An empty captured body is never a content verdict: either the session's
real verdict was lost by the result capture on a long-running session (the
field case) or the session produced no output at all — both infrastructure
shapes, not code-content rejections.

## Caveats

- Repeated empty captures are not counted or escalated. Each re-dispatch is an
  explicit architect action, the same as a repeated TESTED SKIPPED verdict.
- An empty capture also keeps the same gate's own earlier receipt from this
  generation. If a re-dispatched reviewer's real verdict was lost, an earlier
  APPROVED receipt for the same task still stands.
- A replayed terminal whose body was stripped is also consumed as a skip. That
  is less destructive than before, when it was booked as a failure and deleted
  the sibling gate's receipt.
