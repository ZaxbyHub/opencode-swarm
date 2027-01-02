# Critic gates need a positive verdict (#4391)

## What

- `approve_retry_sounding_board` always needs proof: the newest stored background
  sounding board answer of the task must be a complete `APPROVED` of the current
  retry epoch. Before, the refusal at the retry threshold was enough, so the tool
  also recorded the gate without a sounding board, or after a `REJECTED` answer.
- An `APPROVED` answer whose gate write failed, because the generation changed while
  the board ran, is such a proof. After a `repair_idle` an old approval is not.
- The refusals at the retry threshold name the prompt line that the sounding board
  needs: `TASK: <task id>` alone on a line.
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
  answer quotes a task envelope (its opening tag and a result tag, or both closing
  tags with text after them), the text up to the last closing tag is kept but it
  counts as truncated, because its end is not certain. If the host cut the answer
  after such a quote, the text after the quote is lost: run the task again. An answer without a closing tag is
  kept and counts as truncated; before, it was stored as empty. For a completed
  `docs` task such an answer now counts as participation in the phase.
- A background reviewer or test engineer answer with two different verdict lines for
  the same task is no longer read as the first one. It has no valid verdict, so the
  task goes to rework. `PASS` and `SKIPPED` together count as `SKIPPED`.
- A truncated background reviewer or test engineer answer without a visible `FAIL`,
  `REJECTED` or `CONCERNS` line for the task is stored as `skipped`: no gate, no
  rework, no retry charge, and the other gate proofs stay. The notice asks for a
  shorter answer. Before, a pass in the kept part passed the gate, and a pass after
  the limit sent the task to rework.

## Why

Each of these paths could write a gate proof for an answer that was not an approval.

## Who is affected

- Nobody needs the three verifier gates because of a setting. A task needs one only
  after a background run with the id of that task recorded it, or after
  `repair_gate_evidence` restored that requirement. The phase checks
  (`drift_check`, `hallucination_guard`, `architectural_supervision`) read the
  evidence files of the `write_*_evidence` tools and do not change.
- If you record retry approvals by hand after a foreground sounding board, run the
  sounding board again in a new session, with a prompt line that contains only
  `TASK: <task id>`. An answer with the line `VERDICT: APPROVED` then records the
  gate itself.

## Limits

- Proofs that an older version wrote are not removed. Proofs of the three verifiers
  also stay after an accepted mutation or a repair of the task.
- A foreground run of the three verifiers writes no task gate, as before.
- A retry approval counts for the whole retry epoch, also after a code change, unless
  a newer stored board answered differently.
- A second background run of the same board session is not stored, so its answer is
  not seen, also when it is `REJECTED`. Start each new board in a new session.
- An approval whose gate write failed is proof only until the stale sweep closes its
  record (`background_pending_timeout_minutes`, default 30). An answer is `stale` and
  no proof when the reviewed files changed while the board ran. Then run the board
  again.
- `approve_retry_sounding_board` does not see a foreground answer, because it is not
  stored. This is also true for a newer `REJECTED`. A foreground approval that did
  not record its gate needs a new run with the `TASK:` line.
- A board lane of `dispatch_lanes` has no task binding, so its answer is ignored.
  An answer that was compacted or truncated is also no proof.
- The envelope text is still limited to 20,000 characters. A critic answer above the
  limit is refused.
- A contradicting line that the strict format does not match, for example
  `- [TESTED] | 1.1 | FAIL |`, is still not seen.
- The foreground reviewer and test engineer path still uses the first verdict when
  one answer has two different verdicts for a task.
