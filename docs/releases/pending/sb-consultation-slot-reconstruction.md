# Retry sounding-board escape hatch reconstructs a missing consultation slot from durable proof

## What

The `approve_retry_sounding_board` escape hatch (issue #2703) refused with
`APPROVE_RETRY_CONSULTATION_REQUIRED` when the task had no durable
`sounding_board_consultation` escalation for the current retry epoch — but that
slot is emitted exclusively by the bounded retry-threshold error path
(`enforceCoderRetryEscalation`, retryCount >= 3). When an epoch rotated without
that trigger firing (settlement recovery, rework recovery, restart-era dispatch
attribution misses), a REAL sounding-board consultation could have run —
dispatched, APPROVED verdict returned, terminally ingested in the delegations
ledger — while no slot existed. The escape hatch then failed in exactly the
recorder-failure mode it exists to repair: it demanded the slot whose absence
IS the failure, wedging `update_task_status completed` on the affected tasks
with no recovery path short of a human-only session reset.

Field evidence (consumer lab, 2026-12-04/05): tasks 3.9 and 3.22 both wedged on
this shape — three APPROVED sounding-board verdicts for 3.9's epoch 4 (two
background subagent legs) never produced a slot, and every documented recovery
path (recover_stage_a_task, manual_override, #3389 repair, verification-only
redispatch) was exhausted before a human reset.

Fix:

- New `proveSoundingBoardConsultation(directory, taskId)`: durable proof that a
  critic_sounding_board consultation actually ran — (1) DIRECT: a terminally
  ingested (consumed/completed) `critic_sounding_board` delegation record whose
  `planTaskId` is the target task; (2) PARENT-CODER: a terminally ingested
  task-less sounding-board leg whose parent session's latest coder delegation
  binds the target task (the same durable fallback the mechanical toolAfter
  recorder uses for task-less SB dispatches). Fail-closed: an unreadable store,
  no matching record, or an uncertain binding yields null.
- `forceRecordRetrySoundingBoardApproval` now reconstructs the missing
  consultation escalation from that proof (emitting the same
  `coder_retry_circuit_breaker` core event the threshold path emits, deduped on
  the authority key) before writing the gate evidence. Without proof the
  refusal stands unchanged — the tool still cannot substitute for a
  consultation that never happened, and it still never emits
  simplification/user_escalation.

## Why

The escape hatch's documented purpose is "when the mechanical recorder failed
to persist" a legitimate APPROVED verdict. Requiring the escalation slot as a
precondition made it refuse precisely in that failure mode, converting a
recoverable recording gap into an unrecoverable completion wedge that only a
human-only `/swarm reset-session` could clear.

## Verification

- Extended `tests/unit/hooks/delegation-gate-retry-sounding-board-manual.test.ts`
  (12 tests): reconstruction from the exact field shape (task-less consumed SB
  leg + parent-coder binding), reconstruction from a directly task-bound
  consumed leg, no-fabrication refusal without any SB leg, and a pending
  (never-verdicted) SB leg not proving a consultation.
- Falsification (git-stash probe on the pre-fix tree): both reconstruction
  tests fail with APPROVE_RETRY_CONSULTATION_REQUIRED (the field wedge
  reproduced); both refusal tests stay green (refusal semantics preserved).
- Delegation-gate family battery green (retry-sb-manual, gate-workspace-scope,
  scope, background-task, epic-isolation, worktree-isolation-active-agent);
  typecheck clean; event-contract 67 kinds, registry-citations, retention, and
  biome all pass; no catalog/retention pins reference delegation-gate.ts.
