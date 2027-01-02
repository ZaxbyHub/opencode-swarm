# Critic gates need a positive verdict (#4391)

## What

- `approve_retry_sounding_board` always needs a stored `APPROVED` answer of a
  background sounding board of the current retry epoch. Before, the refusal at the
  retry threshold was enough, so the tool also recorded the gate without a
  sounding board, or after a `REJECTED` answer.
- The audit event of that tool names the answer that was the proof
  (`consultationProof`).
- A background `critic_drift_verifier` or `critic_hallucination_verifier` run
  records its task gate only when the answer has the verdict `APPROVED`.
- A background `critic_architecture_supervisor` run records its task gate only when
  the answer is one JSON object with the verdict `APPROVE` or `CONCERNS`.
  `CONCERNS` is refused when
  `architectural_supervision.allow_concerns_to_complete` is `false`, as in the
  phase gate.
- Another answer, no verdict, two different verdicts or a truncated answer of these
  three critics is stored as `rejected`, and an empty answer as `skipped`. No gate
  changes. The parent notice gives the reason and the remedy.
- An answer that quotes `</task_result>` is no longer cut at that tag. If the
  answer quotes a whole task envelope, the full text is kept but it counts as
  truncated, because its end is not certain.
- A background reviewer or test engineer answer with two different verdict lines for
  the same task is no longer read as the first one. It has no valid verdict, so the
  task goes to rework.

## Why

Each of these paths could write a gate proof for an answer that was not an approval.

## Who is affected

- Nobody needs the three verifier gates because of a setting. A task needs one only
  after a background run with the id of that task recorded it, or after
  `repair_gate_evidence` restored that requirement. The phase checks
  (`drift_check`, `hallucination_guard`, `architectural_supervision`) read the
  evidence files of the `write_*_evidence` tools and do not change.
- If you record retry approvals by hand after a foreground sounding board, run the
  sounding board again with a prompt line that contains only `TASK: <task id>`. An
  answer with the line `VERDICT: APPROVED` then records the gate itself.

## Limits

- Proofs that an older version wrote are not removed. Proofs of the three verifiers
  also stay after an accepted mutation or a repair of the task.
- A foreground run of the three verifiers writes no task gate, as before.
- `approve_retry_sounding_board` cannot use an answer that is not stored: a
  foreground run, a run while `hooks.background_subagents` is off, or a lane of
  `dispatch_lanes`. An answer that was compacted or truncated is also no proof.
- The envelope text is still limited to 20,000 characters. A critic answer above the
  limit is refused. For a reviewer or a test engineer, only the kept part is read,
  so a different verdict after the limit is not seen.
- The foreground reviewer and test engineer path still uses the first verdict when
  one answer has two different verdicts for a task.
