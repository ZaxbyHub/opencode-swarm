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

Fix:

- New `proveSoundingBoardConsultation(directory, taskId, retryEpoch)` reads the
  delegations ledger through the decision reader (an uncertain ledger throws
  `APPROVE_RETRY_LEDGER_UNCERTAIN` instead of reading as "no consultation")
  and accepts a critic_sounding_board leg only when it is bound to the current
  retry epoch (persisted `workflowGeneration` >= `retryEpoch - 1`) AND
  either (1) DIRECT: consumed with durable ingestion outcome `accepted`
  (and APPROVED terminal verdict when text is recorded) with `planTaskId` equal
  to the task, or (2) PARENT-CODER: a task-less leg (settled `completed`, or
  consumed with outcome `accepted`) with a recorded APPROVED terminal verdict
  (text is mandatory for task-less legs)
  whose parent session's latest coder leg AS OF SB dispatch binds the task.
- `forceRecordRetrySoundingBoardApproval` reconstructs the missing
  `sounding_board_consultation` slot from that proof, emitting the slot only
  AFTER the generation-fenced gate write succeeds. Without proof the refusal
  stands; the tool still never emits simplification/user_escalation.

## Caveats

- Epoch binding is by launch generation, not timestamp: a leg dispatched in the
  same generation as the epoch's opening failure but before it still
  qualifies (the epoch opens at generation `retryEpoch - 1`). A leg without a
  persisted `workflowGeneration` can never be bound and is refused.
- The task-less (parent-coder) path relies on the recorded terminal text; if
  the verdict text was not persisted it does not qualify and the sounding board
  must be re-dispatched.
- The reconstructed slot carries no provenance marker on the core event; the
  warn log and the `sounding_board_manual_approval` event are the trail.
- This repairs the manual escape hatch only. It does not emit the slot at
  sounding-board ingestion, so it does not prevent the wedge.

## Why

The escape hatch's documented purpose is "when the mechanical recorder failed
to persist" a legitimate APPROVED verdict. Requiring the escalation slot as a
precondition made it refuse precisely in that failure mode, converting a
recoverable recording gap into an unrecoverable completion wedge that only a
human-only `/swarm reset-session` could clear.
