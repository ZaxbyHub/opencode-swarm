# Task recovery runbook

A compact operator runbook for restart policy reconciliation and task recovery
(issues #2668 and #2665): one shell-correct invocation per supported shell, the
meaning of each owner-visible status category, and the boundary between
deterministic repair and an external side effect that needs human
reconciliation.

## Shell-correct invocations

Recovery runs through the host command path (the OpenCode TUI/GUI command line). When driving OpenCode headless, the shell you launch from changes how the `/swarm …` message argument must be written:

| Surface | Invocation | Why |
|---|---|---|
| Host command path (TUI/GUI) | `/swarm recover <task_id>` | Typed verbatim into the host — no shell rewrites it. |
| PowerShell (headless) | `opencode run --dir <project-dir> '/swarm recover <task_id>'` | Single quotes keep the `/swarm …` message argument literal in PowerShell parsing. |
| Git Bash / MSYS (headless) | `opencode run --dir <project-dir> "//swarm recover <task_id>"` | The leading slash is **doubled**: MSYS path conversion rewrites a single leading-slash argument to a path under the Git install root (`C:/Program Files/Git/swarm recover …`) before OpenCode ever sees it. |
| Shell-neutral CLI | `bunx opencode-swarm run recover <task_id> [--force]` | Identical in every shell; `--force` is an operator assertion that no dispatch is genuinely in flight. The CLI is its own process: it holds no in-process claims and never reclaims a running OpenCode's claim (that WAL reports as owned by a live process). A stale in-process claim is reclaimed without `--force` by `/swarm recover` or any other recovery inside the OpenCode process that dispatched it (see `docs/coder-settlement-recovery.md`, issue #4199). |

For coordination readiness, use the same forms with `recover --coordination`
(for example, `bunx opencode-swarm run recover --coordination`). This retries a
failed or timed-out post-resolution coordination attempt; it must not be used
while the previous attempt is still unsettled.

Known MSYS argument friction: do **not** set `MSYS_NO_PATHCONV=1` for the whole invocation. It silences the `/swarm` rewrite but also stops converting `--dir /c/...` style arguments, so every project-path resolution breaks. Doubling only the message argument's leading slash is the shell-correct form. There is deliberately no runtime shell detection — the forms above are documented, not sniffed.

`/swarm diagnose` follows the same rules (`'/swarm diagnose'` in PowerShell, `"//swarm diagnose"` in Git Bash, `bunx opencode-swarm run diagnose` on the CLI).

## Restart, inspect, recover

Use this order after a crash, host restart, or a report that policy and
execution state disagree:

1. Restart or reopen the host and allow snapshot coordination to report a
   readiness state. A `running` or otherwise unsettled attempt is still
   unknown; do not start a second coordination retry.
2. Inspect `/swarm status` for coordination and background-work state, then
   run `/swarm diagnose` for read-only task classifications. Use
   `get_approved_plan` to inspect the plan replay and
   `get_qa_gate_profile` to inspect the persisted QA profile for the exact plan
   identity. The latter deliberately excludes session-only QA overrides.
3. If the projection is missing, stale, or malformed, do not edit
   `.swarm/plan.json` or `.swarm/plan.md`. `loadPlan()` replays
   `.swarm/plan-ledger.jsonl`, quarantines an invalid ledger suffix, and
   regenerates valid derived projections. If replay cannot prove identity,
   leave the plan unknown and escalate for manual reconciliation.
4. If coordination is `superseded`, `failed`, or `timed_out` and the prior
   attempt has settled, run `/swarm recover --coordination` and inspect status
   again. A superseded attempt deliberately remains non-successful so its stale
   recovery cannot suppress a current-generation retry. Each superseded
   attempt also emits one counts-only `plan_recovery_superseded`
   telemetry event (payload: within-process cumulative `count` plus a
   `trigger` of `plan_recovery` or `coordination_fence`; issue #2794) — count
   occurrences in `.swarm/telemetry.jsonl` (fold in the rotated
   `.swarm/telemetry.jsonl.1` generation, or query the `observability_event` SQLite
   store) to distinguish a one-off supersession from repeated restart
   flapping. Count EVENT OCCURRENCES, not the payload `count` value: the
   payload count is one process-wide scalar shared across every coordination
   root, it can gap when telemetry is disabled, and it restarts at 1 per
   process. An empty trail means no supersession was observed.
5. For a task classified as `stale`, `live_wedge`, or `settlement_wedge`, run
   `/swarm recover <task_id>`. This consumes only the receipt-backed local
   repair and is idempotent. For `ambiguous`, `corrupt`, or any uncertain
   external effect, stop and reconcile with the owning process, provider, or
   worktree before asserting success.

Restart restores durable plan and QA policy, not execution authority. Session
overrides, active ownership, live lease authority, child handles, timers, and
retry/circuit state from the prior process are not evidence that a new process
may execute. Durable lease records and expiry tombstones remain recovery
evidence, not permission to reuse the lease.
An expired lease is not proof of owner absence; maintenance releases it only
when the owner-absence evidence is sufficient. A late result from an older
workflow generation is rejected without clearing newer work.

### Owner-visible restart states

| State | Meaning | Operator action |
|---|---|---|
| `stale` | The recorded owner is gone and local repair is deterministic. | Run `/swarm recover <task_id>`; re-check status. |
| `ambiguous` | A live foreign or current-process owner may still be executing, so the external effect is uncertain. | Do not force a foreign owner; inspect that process/provider. |
| `corrupt` | A receipt or projection cannot be trusted. | Preserve the evidence, replay from the ledger where possible, and reconcile manually if identity remains unproven. |
| `live_wedge` | Settlement succeeded but the Stage A receipt is missing despite green proof. | Run task recovery; it records the justified repair and never reruns the coder. |
| `settlement_wedge` | The workflow label drifted to idle/blocked while a COMMITTED accepted settlement plus green proof still justify Stage A (#2828). | Run `/swarm recover <task_id>` (or the architect-only `recover_stage_a_task` tool); same receipt-backed repair, never re-runs the coder. |
| expired lease | The lease deadline passed, but expiry alone does not establish owner absence. | Wait for corroboration; do not treat the lease as freely reusable. |
| old-generation late result | A result belongs to a prior restart generation. | Reject it; preserve the newer generation's state. |
| `running` / `superseded` / `timed_out` coordination | Readiness is not yet authoritative, the attempt lost its generation, or the bounded attempt timed out. | Do not overlap retries; use `--coordination` only after the prior attempt settles. Repeated `superseded` across restarts shows as accumulating `plan_recovery_superseded` events in `.swarm/telemetry.jsonl` (#2794). |

The distinction between `ambiguous`, `corrupt`, and `stale` is intentional:
unknown facts remain visible rather than being converted into a successful
terminal state. See [plan durability](../plan-durability.md) for the ledger and
projection contract.

## Status categories

`/swarm diagnose` reports each task's recovery facts under the **Coder Settlements** row using these categories (with the task, its owning transition id, and its workflow generation):

- **missing** — no durable receipt exists for the task (no settlement WAL, no evidence workflow). Nothing to repair; dispatch the task normally and re-check.
- **stale** — a settlement WAL names an owning transition whose process is gone. Deterministic repair via `/swarm recover <task_id>` is allowed and idempotent. When the WAL's generation fence no longer matches the workflow generation, the stale receipt cannot be consumed by a normal settle — recovery is the only deterministic path.
- **ambiguous** — the dispatch may genuinely be in flight: owned by a live foreign process (another OpenCode instance) or registered in this process within the stale-claim TTL (an older in-process claim is classified **stale** instead and reclaimed without `--force` once no coder session in this process has a tool call in flight younger than the longest stale-claim TTL registered in this process, or activity within the liveness quiet period (the longest coder `idle_timeout_minutes` of every project and worktree lane loaded in the process, at least 30 minutes); until then it stays **ambiguous**; see `docs/coder-settlement-recovery.md`). The external effect stays uncertain; close that instance (or run recovery there), never force a foreign owner from here. `--force` releases only *this* process's ownership and is an operator assertion, not a status claim.
- **corrupt** — the durable receipt is unparseable. Recovery refuses corrupt facts instead of rewriting them: inspect `.swarm/coder-settlements/<task_id>.json` and reconcile manually. Do not delete or hand-edit the file.
- **live_wedge** — the task settled but its Stage A receipt is missing while green post-settlement pre-check proof exists. `/swarm recover <task_id>` deterministically writes the missing `stage_a_passed` transition — it never re-runs the coder and never edits evidence files. Without green proof it reports `skipped_not_green` and asks for `pre_check_batch` first.
- **settlement_wedge** — the workflow label drifted to `idle` (a force-repair's `repair_idle` cleared the gate proofs) or `blocked` while a COMMITTED accepted coder settlement and green post-settlement pre-check proof still justify Stage A (issue #2828). `/swarm recover <task_id>` deterministically writes the settlement-backed `stage_a_passed` (a `settlementRecovery` marker plus a `stage_a_repair` audit event distinguish it from a mechanical pass); the agent-side audited escape hatch is the architect-only `recover_stage_a_task` tool. `--force` does not apply to this class — it only releases in-process settlement-WAL ownership. Background-dispatched coder tasks never write a settlement WAL, so this wedge is unreachable for them by construction; without the receipts the refusal stands (repair never fabricates Stage A justification).
- **Background coder terminal (`background-coder-terminal:<eventId>`)** — a background coder round whose terminal landed `stale` or `error` after real in-scope work now self-heals on the next green `pre_check_batch`: the record's launch baseline is re-derived and the accepted mutation plus `stage_a_passed` are recorded in the same gate run (#4166). Cancelled or rejected rounds, and rounds whose tree is unchanged under the declared scope, do not reconcile and still need `/swarm recover <task_id>`. The repair is also refused while another run of the same task may own later edits: a run of any role that was dispatched at the same time or later, is still open, or ended later. A late notice of an older, finished run does not refuse it (#4379). This refusal does not expire, also when the other run only read files. First wait until the other run has ended, and check that the edits belong to this task: the recovery commands do not check who made them. For a round that settled as completed (`background-coder:`), run `pre_check_batch`, then the user runs `/swarm recover <task_id>` or the architect runs `recover_stage_a_task`. For a `stale` or `error` round, dispatch a coder round that makes a real in-scope change, then run `pre_check_batch`.
- **healthy** — terminal receipts agree with the workflow state; reported as a count, nothing to do.

## Retry-escalation user-decision wedge

A task whose coder retry circuit exhausted its critic-guided simplified retry refuses every further coder dispatch with `TASK_RETRY_USER_ESCALATION_REQUIRED` (the ladder's `sounding_board_consultation` → `simplification` → `user_escalation` rungs are durable per `(task, retryEpoch)` in `.swarm/events.jsonl`). This is not a settlement disorder: when a settlement WAL exists for the task, `/swarm diagnose` reports that settlement as terminal; a wedge that accumulated through `dispatch_no_mutation` alone has no settlement WAL to report. None of the settlement classes above apply.

- **Recovery (issue #3389):** the architect runs the audited force repair — `update_task_status` with `status: "in_progress"`, `force: true`, `expected_state` set to the task's current workflow state (commonly `rework_required`), `expected_generation` to the current generation, `target_state: "idle"`, a `reason`, and a `transition_id`. The task's **plan status must already be `in_progress`** — that is the state the ladder leaves behind; a wedged task still `pending` in the plan takes one ordinary (non-force) `in_progress` status update first. The repair is admitted exactly when a durable `user_escalation` exists for the task's current retry epoch (and `retryCount` sits at the threshold); `repair_idle` then reopens the task and clears the whole retry circuit (`retryCount`/`retryHistory`/`retryEpoch` reset, generation rotated), so the next coder dispatch starts a fresh epoch. Every other `in_progress` repair is still refused with `TASK_REPAIR_NOT_BACKWARD` (fail-closed). Every force repair clears all the task's workflow gate proofs unless the call sets `retain_stage_b_verdicts: true` (issue #4164), which keeps the `reviewer`, `test_engineer` and `critic` receipts. Set it only for an administrative reopen of unchanged code; never when reopening for a defect or new work, because nothing re-checks the kept receipts against the code.
- **APPROVED sounding board without a gate (2026-12-05 field wedge, #4172, #4391):** `approve_retry_sounding_board` records the gate from a stored background answer. Use it when the board answered APPROVED but the gate is missing: the generation changed while the board ran (the record is `ingestion_error` with `TASK_WORKFLOW_GENERATION_MISMATCH`), or a later code change cleared the gate. The newest stored answer of a background run of the task decides. Its answer must be complete, read as APPROVED and belong to the CURRENT retry epoch (persisted `workflowGeneration` >= epoch start). A run without a task id belongs to the newest background coder round that the same parent started before it; a `dispatch_lanes` run is ignored. When that coder round has no task id, or two newest coder rounds with the same start time have different tasks, such a run belongs to no task and is ignored: run the board again with the `TASK:` line. A newest answer that is rejected, stale, truncated or compacted refuses with `APPROVE_RETRY_CONSULTATION_REQUIRED`, also when an older answer was APPROVED, and so do two newest runs with the same start time. A running, failed, cancelled or empty run is ignored. An uncertain ledger fails as `APPROVE_RETRY_LEDGER_UNCERTAIN` (run `/swarm doctor`). A missing `sounding_board_consultation` slot is added after the gate evidence write. The slot itself is no proof, because the refusal at the retry threshold writes it before a sounding board has run. The audit event names the answer that was the proof (`consultationProof`). Limits: an approval counts for the whole retry epoch, also after a code change, unless a newer stored board answered differently. A second background run of the same board session is not stored (the parent gets a `BACKGROUND DELEGATION CORRELATION CONFLICT` notice), so its answer is not seen, also when it is REJECTED: start each new board in a new session. An `ingestion_error` record is proof only until the stale sweep closes it, after `background_pending_timeout_minutes` (default 30) without an update of the record. An answer is `stale` at once when the reviewed files changed while the board ran. In both cases run the board again. A foreground answer is not stored, so the tool does not see it, also when it is a newer REJECTED. For a foreground approval that did not record its gate, run the sounding board again in a new session, with a prompt line that contains only `TASK: <task id>`; the answer `VERDICT: APPROVED` then records the gate itself.
- **A cut reviewer or test engineer answer (#4391):** a background answer above 20,000 characters keeps only its head, and an answer that quotes the opening tag of a task envelope with a result tag, or that has text after both closing tags, has no certain end. When no FAIL, REJECTED or CONCERNS line for the task is visible in the kept part, the answer is stored as `skipped`: no gate, no retry charge, and the other gate proofs stay. Run the gate again with a shorter answer that quotes no task envelope. A negative row that the gate recognizes still means rework.
- **A background critic answer that is not proof (#4379, #4391):** a background `critic`, `critic_sounding_board`, `critic_drift_verifier` or `critic_hallucination_verifier` run records its gate only when the answer is read as APPROVED; the safe form is the line `VERDICT: APPROVED`. A `critic_architecture_supervisor` run records it only when the answer is one JSON object with the verdict `APPROVE`, or `CONCERNS` while `architectural_supervision.allow_concerns_to_complete` is not `false`. NEEDS_REVISION, REJECTED, an answer without a verdict, and a truncated answer are stored as `rejected`; an empty answer is stored as `skipped`. The parent notice names the role, and the verdict or why none was read. Required gates, the proofs of other roles, the task state and the retry count do not change. UNNECESSARY, REPHRASE and RESOLVE are not approvals, also when the `[SOUNDING_BOARD]` notice shows UNNECESSARY as APPROVED. An answer to `critic` MODE: ANALYZE has no such verdict. An answer that quotes the opening tag of a task envelope with a result tag, or that has text after both closing tags, also counts as truncated, because its end is not certain. A quoted opening tag alone is no problem. Remedy, if the task waits for this gate: a new run that returns the verdict in the form that the notice names. `approve_retry_sounding_board` is no remedy: it refuses when the newest stored answer is not APPROVED.
- **When the neighboring tools do not help:** `approve_retry_sounding_board` only helps before the `simplification` rung. `recover_rework_task` exits the wedge only for the no-code-change case — it writes `stage_a_passed`, moving the task onto the Stage A→Stage B path where no coder dispatch (and therefore no escalation check) runs; the retry counters survive, so if Stage B then requires a code change the ladder still refuses the new coder dispatch and the audited repair above is the exit. `/swarm reset-session` intentionally preserves durable retry gates.
- **Superseded workaround:** before #3389 an undocumented exit was a two-step round trip — set the plan status to `blocked`, then force-repair from `blocked`. It still works but is no longer needed; prefer the one-step audited repair above.

## Never-dispatched wedge (git-external deliverables, issue #3422)

A task whose deliverable is git-external (commit/push, gh ops) and that never
received a coder dispatch has no settlement WAL, no exact-task workflow
evidence, and no `coder_settlement` events. `/swarm recover <task_id>` reports
this shape explicitly (`No coder dispatch or settlement evidence was found for
task <id>`) instead of a bare dead end, and none of the settlement classes
above apply — recovery is not the remedy because there is nothing to recover.
(The neighboring `missing` diagnose category covers the same no-receipt shape;
this section is its operator guidance.)

Three exits, in order of preference:

1. **`/swarm attest <task_id>`** — if the task declares `evidence_class:
   external_git` with pinned `evidence_anchors` (or you can re-plan it to),
   attest runs the pinned read-only git anchors and records the durable
   external-evidence bundle that admits completion. A task whose PLAN status
   was left `blocked` as a wedge record first reopens via the audited
   `blocked → in_progress` transition, then attests, then completes.
2. **manual close** — flip the task status in the TUI and record the wedge plus
   the close reason in your execution trace.
3. **Re-plan as a thin coder dispatch** — the coder executes the pinned-scope
   git commands, a settlement exists, and the normal completion gate applies.

Related: `save_plan` warns at plan time when a commit/push-shaped task has an
empty scope and no external declaration, so this wedge is visible before it
forms.

## Deterministic repair vs external side effects

Deterministic repair — dead-owner settlement recovery and the wedged Stage A repair — only rewrites local durable state the receipts already justify. It never resolves an external side effect. These stay uncertain even when local state is repaired and need a human to reconcile against the other process or provider:

- a **live foreign dispatch** (another OpenCode instance owns the WAL — this host never interrupts it);
- an **unattributable worktree** (`CODER_SETTLEMENT_RECOVERY_UNCERTAIN` — workspace changes could not be attributed to the declared scope);
- a **late completion after `--force` or a stale-ttl reclaim** — the released dispatch may still complete, but it records nothing: it reports `CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT`, `CODER_SETTLEMENT_WAL_REPLACED` or `CODER_SETTLEMENT_ATTRIBUTION_UNCERTAIN` (with a `CODER_SETTLEMENT_ALREADY_SETTLED` advisory), or silently replays the recovered settlement. Changes it made after the recovery are not attributed to the task, a worktree lane's checkout may already be removed, and whether the coder's external effect applied is a fact only the operator can confirm.

Repair receipts are linked to their predecessors: a successful settlement recovery emits a `recovered` event carrying `previousTransitionId`/`previousState`/`expectedGeneration` (the wedged dispatch it superseded), and a Stage A repair emits a `repaired` event carrying `predecessorTransitionId` (the transition that wedged the task) — both land in `.swarm/events.jsonl`.

Related: the general recovery guide (`docs/troubleshooting/recovery-guide.md`) covers `/swarm reset-session`, worktree reclamation, and Epic Mode recovery (`/swarm epic status`, `/swarm epic close --abandon`, `/swarm epic clear-merge-failure`); command reference lives in `docs/commands.md`.
