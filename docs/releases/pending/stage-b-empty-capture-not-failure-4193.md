# Empty Stage B result captures no longer book gate failures

## What

A Stage-B gate delegation (reviewer or test engineer) whose terminal result
body is **empty** is no longer booked as a gate failure. The completion now
returns the same retryable shape as a TESTED SKIPPED verdict (issue #2756):
the record is consumed, the observer publishes a capture-loss advisory, no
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

Field impact (consumer project, 2026-12-15): a reviewer corroboration
session ran a 12h34m chain test, ended with VERDICT APPROVED (RISK LOW,
REUSE VERIFIED — 2/2 chain tests passed including boundary-64 fail-closed),
but the delegation terminal's captured text was empty. The completion was
booked as `background-gate-failed`, which deleted the sibling test
engineer's PASS 7/7 receipt (booked the previous evening), collapsed the
task to `rework_required`, and forced a full recovery round (fresh
pre_check_batch + recover_rework_task + re-dispatches) on double-verified
green substance (#4193).

An empty captured body is never a content verdict: either the session's
real verdict was lost by the result capture on a long-running session (the
field case) or the session produced no output at all — both infrastructure
shapes, not code-content rejections.

## Verification

- Regression matrix on `ingestBackgroundStageBCompletion`: reviewer empty
  capture (the field shape, with a sibling TE proof booked — the receipt
  must survive) and test engineer empty capture both return the skip shape
  with no transition; non-empty unparseable text keeps the strict
  `stage_b_failed` rejection.
- Falsified via git-stash of the source fix: pre-fix exactly the two
  empty-capture tests are red while the strict-rejection boundary stays
  green; post-fix 3/3.
- The 68-file stage-b + completion-observer families are green in per-file
  isolation (two one-off flakes in `stage-b-coder-attribution` /
  `stage-b-directory-scope-owner` reproduced 0-for-3 on re-runs and neither
  file exercises an empty-text ingest — load artifacts, not regressions).
