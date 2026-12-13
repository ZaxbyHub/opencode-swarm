# Opt-in: administrative task reopens can keep verified Stage-B receipts

## What

The audited force repair (`update_task_status` with `status: "in_progress"`,
`force: true`, and the CAS and audit fields) accepts a new optional argument,
`retain_stage_b_verdicts` (boolean, default `false`).

- **Default (`false` or omitted): unchanged.** The repair reopen
  (`repair_idle`) clears every workflow gate proof for the task: `pre_check`,
  `reviewer`, `test_engineer`, `critic`, `critic_sounding_board` and
  `council`. The reopened task must be reviewed and tested again before it
  can complete.
- **`retain_stage_b_verdicts: true`:** the reopen keeps the `reviewer`,
  `test_engineer` and `critic` receipts and still clears `pre_check` (the
  #2828 settlement-wedge scan treats an absent `pre_check` as the normal
  post-reopen shape), `critic_sounding_board` (the retry escalation ladder
  reads it by bare presence) and `council` (its completion barrier checks the
  workflow generation).

The flag is ignored without `force: true`. It is stored in the task's
PREPARED repair record, so a repair resumed after a crash applies exactly
what was requested; a record written before this release has no flag and
resumes as the full clear. It is part of the `transition_id` idempotency
identity: retrying the same `transition_id` with a different flag fails with
`TASK_REPAIR_IDEMPOTENCY_CONFLICT`. The `task_workflow_repaired` audit event
records it as `retainStageBVerdicts`.

## Why

Some reopens are bookkeeping on a task whose code did not change. After the
documented `tests_run` completion-gate catch-22 escape for multi-round
collection tasks (block, plan revision, audited force reopen), the full clear
forced a full Stage-B re-verification of **unchanged code**: in the field
incident (2026-12-12), a task whose reviewer had APPROVED and whose test
engineer had passed 81/81 on an untouched commit had to re-earn both
verdicts, plus a fresh sounding board, solely because the administrative
reopen had rotated the generation. With the flag, that escape costs the
settlement-backed Stage A recovery plus one fresh binding.

Retention is opt-in, not the default, because the same force repair is how a
task is reopened after a reviewer finds a post-completion defect. If the old
approvals survived that reopen, the task could complete again through
`recover_stage_a_task` and one advisory gate with no new code and no new
review.

## Caveats

- **The operator is responsible for choosing retention.** Gate receipts carry
  no code digest, and the settlement-backed recovery (`recover_stage_a_task`)
  is justified by task-wide evidence (a COMMITTED accepted coder settlement
  and green post-settlement scans). It is not bound to the reopened generation
  or to the code the receipts verified, so nothing re-checks kept receipts
  against the code. Never set the flag when reopening for a defect or for new
  work.
- For route-bound (v1) tasks, completion after a retained reopen still has to
  pass the exact v1 review route gate, which is bound to the architect session that ran Stage B. A
  different or restarted architect session is refused with the route-receipt
  error and must re-run Stage B.
- The mutation invariant is unchanged: an `accepted_mutation` after the reopen
  still clears the full gate set, so new coder work always starts gateless.
- The `tests_run` completion-gate catch-22 itself is unchanged by design;
  multi-round collection tasks still belong as sliced plan tasks.
- Council-gated plans still need a fresh `submit_council_verdicts` run after a
  reopen.
