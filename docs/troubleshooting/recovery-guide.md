# Operator Recovery Runbook

This guide covers common recovery scenarios for the opencode-swarm plan durability system.

---

## 1. Missing plan.json

**What happens:** `loadPlan()` detects missing `plan.json` and automatically rebuilds from the ledger.

**Manual recovery:** If the ledger is also missing:
```bash
# Option 1: Use importCheckpoint() programmatically
import { importCheckpoint } from './src/plan/checkpoint'
await importCheckpoint()

# Option 2: Restore from .swarm/plan-export/SWARM_PLAN.json by copying it to `.swarm/plan.json`
```

---

## 2. Stale Session After Restart

**Symptom:** `[loadPlan] plan.json is stale (hash mismatch with ledger)` on startup.

**What happens:** `loadPlan()` detects hash mismatch between `plan.json` and the ledger, then rebuilds from ledger automatically.

**If it recurs:**
```bash
/swarm reset-session
```

---

## 3. Ledger Mismatch / Hash Mismatch

**Symptom:** `[loadPlan] plan.json is stale (hash mismatch with ledger)` in logs.

**Cause:** `plan.json` was written without going through the ledger (e.g., manual edit).

**Fix:** Automatic rebuild from ledger. If rebuild fails:
```bash
# Restore from .swarm/plan-export/SWARM_PLAN.json by copying it to `.swarm/plan.json`
```

---

## 4. When to Use reset-session

**Use when:**
- Session state is stale after a crash
- Agent sessions are stuck
- Hash mismatch recurs after rebuild

**Do NOT use for:**
- Ledger corruption (use rebuild/import instead)
- Missing plan files (use `importCheckpoint()` programmatically or restore from `.swarm/plan-export/SWARM_PLAN.json` instead)
- Ending or repairing an open epic (Epic Mode): reset-session leaves it untouched because an epic belongs to the plan, not the session. Use `/swarm epic status` and `/swarm epic close [--abandon]` instead (see section 12).

---

## 5. When to Rely on Rebuild/Import

**Use rebuild when:**
- `plan.json` is missing or invalid
- Ledger is intact but plan projection is corrupted

**Use import when:**
- Starting fresh in a new repo with an existing `.swarm/plan-export/SWARM_PLAN.json` checkpoint
- Ledger is also missing/corrupted and you have a checkpoint backup

---

## 6. Ledger Corruption

**Symptom:** `[ledger] Corrupted suffix quarantined` warning.

**What happens:** Bad suffix moved to `.swarm/plan-ledger.quarantine`, replay continues from last valid event.

**Action needed:** None required — replay is self-healing. Monitor quarantine file size; if it grows large, investigate the corruption source.

---

## 7. Background Subagent Task Rejected

**Symptom:** A delegation throws `SWARM_BACKGROUND_TASK_BLOCKED: OpenCode background subagents ...`.

**Why:** OpenCode added experimental background subagents — calling the `Task` tool with
`background=true` is enabled upstream by either
`OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true` or the umbrella
`OPENCODE_EXPERIMENTAL=true`.
A background `Task` returns a **running placeholder immediately** and delivers the real
result **later** via a synthetic parent message. Swarm must treat the placeholder as a
handoff rather than completion, then correlate and settle the later terminal result before
it can affect workflow state or evidence. On legacy hosts, swarm **fail-closed-blocks** by default
background delegations for any swarm role (reviewer, test_engineer, coder, explorer, etc.).
Swarm never silently rewrites `background` to `false` — the unsupported capability is
surfaced explicitly.

With `hooks.background_subagents: true`, this is no longer future work for
Stage B reviewer/test_engineer gates: swarm tracks the background dispatch and
waits for trusted terminal completion ingestion instead of treating the running
placeholder as completion.

**Action on legacy hosts:** Re-issue the delegation **without** `background` (or with
`background: false`). Foreground swarm delegations are unaffected. Non-swarm OpenCode
`Task` usage (e.g. the native `general` agent) is not blocked. The pre-dispatch block runs
in `tool.execute.before`, so OpenCode rejects the call before the background task launches;
a belt-and-suspenders check in `tool.execute.after` ensures a running placeholder never
advances workflow state even if it slips through.

### Background tracking and Stage B ingestion

OpenCode 2.3.x always launches native subagents in the background. When a valid
Swarm configuration omits `hooks.background_subagents`, tracking is enabled on
that host. An explicit `false` refuses native Swarm-role dispatch before launch.

OpenCode 2.x from 2.4 on (not 3.x) also returns subagent results asynchronously
(issue #4234), through the legacy argument mapping. When a valid Swarm
configuration omits `hooks.background_subagents`, tracking is enabled on those
hosts too, so a coder's later completion settles its round. This default is
process-wide: it also enables background maintenance, the completion observer
and admission for other `background: true` swarm roles. An explicit `false`
still wins. On OpenCode 1.x, OpenCode 2.0-2.2, 3.x and unrecognized host
versions, and when the configuration failed validation, needed value
sanitizing or its project overlay was refused, omission keeps the default
`false`.

If a host returns a running placeholder for a coder while tracking is off, no
completion can settle that coder's settlement record. Swarm keeps the record
owned, so the task stays blocked, and pushes a `CODER_DISPATCH_UNTRACKED_ASYNC`
advisory. Later `CODER_DISPATCH_IN_PROGRESS` refusals for that task then name
the fix: set `hooks.background_subagents: true` and restart OpenCode, then ask
the user to run `/swarm recover <task>`; if no coder is still running,
`/swarm recover <task> --force` releases it at once. `/swarm recover` is a
human-only command. Without `--force` it reclaims the claim only after the
stale-claim TTL (the longest coder `max_duration_minutes` plus 30 minutes, at
least 2 hours) and while no coder activity is seen, so a recent claim reports
that it is not yet reclaimable.

Setting `hooks.background_subagents: true` lifts the block: background swarm dispatches are
**allowed and tracked** as durable pending records in `.swarm/background-delegations.jsonl`,
and the observer ingests trusted `synthetic` task envelopes into that advisory ledger when
they correlate to a real dispatch. Unresolved pendings are transitioned to `stale` after
`hooks.background_pending_timeout_minutes` (default 30); the on-disk log is append-only.

For Stage B reviewer/test_engineer background delegations, the completion is no
longer advisory-only after PR2: it must correlate to a pending record, match the
parent session, pass workspace freshness checks, and record durable gate evidence
before live workflow state can advance. Legacy hosts require upstream
`OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true` or
`OPENCODE_EXPERIMENTAL=true`.

For background coder delegations, a trusted terminal completion must additionally
prove an immutable clean baseline, attribute the exact changed files, and settle any
standard isolated worktree into the project root before coder evidence or workflow state
is published. Successful ingestion advances an idle task to `coder_delegated`, preserves
later states idempotently, stores task-keyed modified files for concurrent review routing,
and queues a durable parent-architect completion advisory. Unknown attribution, workspace
identity drift, or a partial/failed worktree merge remains unconsumed and cannot satisfy
the coder gate.

If startup cannot read or validate the primary ledger, fallback artifacts, merge-status
owners, provisioning markers, or the Git ownership tags used as a last-resort guard for
an uncorrelated isolated coder, orphan recovery fails closed with an
`init-orphan-recovery` advisory and performs no destructive cleanup. Standard worktree
creation publishes a provisional marker under the same lifecycle lock held by recovery,
closing the creation-to-ledger gap. Size/count overflow has the same behavior. Recover or
inspect the reported owner data before repairing the store, removing obsolete
`swarm-preserved-owner/*` tags, and retrying startup.

### Readiness checklist before changing the default

`hooks.background_subagents` remains `false` by default on legacy hosts while OpenCode requires either
experimental environment flag. A future compatible release may change that default only
after all of the following are true:

1. A stable OpenCode release exposes `background` without
   `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS` or `OPENCODE_EXPERIMENTAL`, and official
   docs/release notes explicitly graduate the completion contract from Experimental.
2. The minimum supported OpenCode and `@opencode-ai/plugin` / `@opencode-ai/sdk` versions
   are pinned to that stable contract, with older hosts still failing closed.
3. Placeholder correlation and terminal success/error/cancel delivery are documented as
   durable and exactly once across restart/resume, or swarm explicitly bounds and tests
   any weaker upstream guarantee.
4. Coder, reviewer, and `test_engineer` tests prove exact-parent state, task-keyed files,
   evidence/receipts, stale/error/duplicate rejection, and durable mid-turn advisories.
5. Background mode composes with parallel-first scheduling and standard worktree
   isolation, including reverse-order completion and merge-conflict recovery.
6. Windows, macOS, and Linux pass TUI, Desktop/Node-sidecar, Bun, cancellation, and
   restart coverage.
7. The default flip ships with migration/release notes and retains an explicit user
   hard-off. It must not be combined speculatively with another concurrency-default flip.

---

## 8. Recovering from Async Advisory Lane Batches

Async advisory lanes launched with `dispatch_lanes_async` are tracked in
`.swarm/background-delegations.jsonl` and joined with `collect_lane_results`.
They are advisory only: their results can inform the architect, but they never
advance reviewer, test, council, or phase-completion gates.

**Lost `batch_id`:** inspect the architect transcript for the
`dispatch_lanes_async` result and reuse its `batch_id`. If the transcript is not
available, inspect `.swarm/background-delegations.jsonl` for recent records with
a matching `mode`, `laneId`, or `parentSessionId`, then run
`collect_lane_results` for the recovered batch. If the batch cannot be
identified, relaunch the advisory lanes with a new explicit `batch_id`.

**Stale batch:** `collect_lane_results` reports stale counts when lanes exceed
the async pending timeout. Treat stale lanes as missing advisory evidence, then
rerun only the affected read-only lanes under a new batch. Do not treat stale
advisory lanes as completed gate evidence.

**Cancelled batch:** lanes cancelled through the authorized surface
(`cancel_lane_batch` with `confirm: true` and a reason) are terminal with the
distinct `operator_cancelled` class. `cancel_pending` on the collector no
longer cancels anything (observation-only; it returns typed refusal guidance).
Relaunch a new batch if the advisory evidence is still needed. A cancelled
advisory batch is not a failure of any workflow gate.

**Orphaned pending delegation:** if a parent session was closed or the child
session disappeared, run `collect_lane_results` with `wait: false` to collect any
finished lanes, then cancel the remaining orphaned rows explicitly with
`cancel_lane_batch` (`confirm: true` plus a reason; a session the host
affirmatively does not know may be cancelled, live busy/retry lanes are
refused). Relaunch any required advisory lanes with a fresh `batch_id`.

**Cross-session mismatch:** `collect_lane_results` filters by the current parent
session when the tool context supplies one. If a batch was launched in a
different session, collect it from that parent session, or relaunch the advisory
lanes in the current session.

**Preview or truncated output:** `dispatch_lanes`, `dispatch_lanes_async`, and
`collect_lane_results` return bounded `output` previews. When a lane result has
`output_ref`, recover the full text with `retrieve_lane_output` before parsing
findings, candidates, JSON member responses, or verification conclusions. If a
lane result is `output_degraded`, `transcript_incomplete`, truncated without a
usable ref, stale, cancelled, or failed, treat it as missing advisory evidence and
re-dispatch a narrower lane or mark the affected coverage UNVERIFIED.

## 9. Orphaned Worktree Recovery

**Symptom:** Stale `.swarm-worktrees/<sessionId>/` directories remain after a session crashes or is terminated uncleanly. These orphaned worktrees accumulate over time and consume disk space.

**What happens:** On session start, the plugin runs an orphan recovery scan that:
1. Reads active sessions from the swarm state ledger
2. Identifies `.swarm-worktrees/<sessionId>/` directories whose sessions are no longer active
3. Removes the orphaned worktree directory and its associated git branch (`sw-lane-<sessionId>/*`)
4. Writes an advisory to `.swarm/advisories/init-orphan-recovery.json` describing what was cleaned up

The orphan recovery is registered during plugin initialization and started from the wrapper-owned post-resolution queue, so it cannot block the plugin from loading.

**Files cleaned up:**
- `.swarm-worktrees/<sessionId>/` directory
- Git branch `sw-lane-<sessionId>/*` for each lane under that session

**Advisory file:** `.swarm/advisories/init-orphan-recovery.json` contains the recovery report. The session-start hook consumes this file and pushes its contents to `pendingAdvisoryMessages`, then deletes the file after consumption. To inspect what was cleaned up after a session restart, check the advisory content before it is consumed.

**Manual cleanup:** If you need to clean up orphaned worktrees manually:
```bash
# List all worktrees
git worktree list

# Remove a specific orphaned worktree
git worktree remove .swarm-worktrees/<sessionId>/<laneId>

# Also remove the branch
git branch -D sw-lane-<sessionId>-<laneId>
```

---

## 10. Recovering from Background Stage B Gate Batches

When `hooks.background_subagents: true` is enabled, native background `Task`
dispatches to gate-bearing agents are tracked in `.swarm/background-delegations.jsonl`.
Coder, reviewer, and `test_engineer` completions are correctness-critical: they only
advance `.swarm/evidence/{taskId}.json` and `taskWorkflowStates` after the
trusted synthetic terminal envelope is correlated to the original parent
session and the workspace snapshot still matches.

**Pending coder/reviewer/test gate:** do not mark the task complete while the matching
background row is `pending` or `running`. Wait for the synthetic completion. The
task should remain before `tests_run`, so `update_task_status(... completed)`
continues to block.

**Primary-ledger write failure:** a launched dispatch whose primary append fails is
owned by an exact per-correlation artifact under
`.swarm/background-delegation-fallback/`. The completion observer promotes that
artifact atomically before terminal handling. Init orphan recovery treats both
primary and fallback owners as live, so it will not delete their standard
worktrees or branches after a process restart.

**Consumed row:** `consumed` means the terminal background completion was accepted and
applied exactly once. For coders, worktree settlement and task-keyed modified-file
attribution completed before coder state/evidence publication. For reviewer/test rows,
gate evidence, review receipts when applicable, and the live Stage B state machine were
updated. If both reviewer and `test_engineer` evidence rows exist, completion can proceed
normally.

**Stale workspace:** a Stage B row becomes `stale` when the git head, dirty-tree
hash, PR head SHA, or project directory no longer matches the dispatch snapshot.
Treat the stale result as not reviewed. Re-dispatch the affected reviewer or
`test_engineer` gate against the current workspace; do not reuse the stale gate
as evidence.

**Error row:** terminal `error` records do not advance gates. Inspect the stored
result/error text, fix the underlying problem, and re-run the missing Stage B
agent. The task is not complete until the required gate evidence is present.

**Ingestion error:** `ingestion_error` means the terminal background result was
trusted and stored, but swarm could not apply the evidence, receipt, or workflow
state update. Fix the reported local storage/problem and replay the trusted
completion event if available, or re-dispatch the missing Stage B gate. Do not
count the gate as satisfied until the row becomes `consumed`.

**Preserved coder settlement:** an isolated coder merge conflict, failed merge,
or failed recovery-identity check remains unconsumed with its worktree, branch,
operation identity, and observed-file set intact. Resolve the reported recovery
condition and replay the same trusted completion; never mark the task complete
from the child transcript alone.

**Coder settlement after a git failure:** when a git call fails or runs out of
time while the settlement reads the coder's changes, the settlement is retried at
most 5 times. In a shared root there is no retry when the data from the launch can
never attribute the files. If every attempt fails, the record becomes `stale`, the
coder slot is free, and one notice names the cause and where the work is. That
settlement merged nothing: run `/swarm recover <task>`, or review the work and
merge it by hand.

## 11. Wedged Coder Settlement (CODER_DISPATCH_IN_PROGRESS)

Foreground coder dispatches are fenced by a durable write-ahead record at
`.swarm/coder-settlements/{taskId}.json` (`DISPATCHED` → `PREPARED` →
`COMMITTED`, or `ABORTED`). When the dispatch completes normally, its
completion hook settles the record. If that completion never arrives — the
OpenCode process was killed mid-dispatch, the Task call was cancelled without
a completion hook, or (on plugin versions ≤ 7.141.1) a gate denied the
dispatch after the record was written — the record stays `DISPATCHED` and
every later dispatch for that task is refused with
`CODER_DISPATCH_IN_PROGRESS` / `CODER_SETTLEMENT_IN_PROGRESS`. On the same
host process, `update_task_status` and `/swarm close` are paused by the same
guard, so the session cannot progress on its own.

**Recovery:**

- `/swarm recover [task_id]` — settles stale records whose owning process is
  gone, and reclaims an ownership key still held by the current process once
  its record is older than the stale-claim TTL (issue #4199: the longest
  coder `max_duration_minutes` of every project and worktree lane loaded in
  the process plus 30 minutes, at least 2 hours, from the config loaded at
  plugin startup; kept while a coder session in this process has a tool
  call in flight younger than that TTL, or
  activity within the liveness quiet period, the longest coder
  `idle_timeout_minutes` of every project and worktree lane loaded in the
  process and at least 30 minutes; a coder that resumes after more than 2
  hours of complete silence is no longer recognised as a coder until its
  next agent message, so it does not keep the claim; off when that limit is
  `0`, a coder `idle_timeout_minutes` is above 120 (the process drops a
  session after 2 hours without activity), guardrails are disabled or
  `hooks.agent_activity` is off in any of them — see
  `docs/coder-settlement-recovery.md`). Human-only; the swarm's agents already
  self-heal both cases via `update_task_status`.
- `/swarm recover <task_id> --force` — additionally releases every other
  ownership key still held by the current process: one younger than the
  stale-claim TTL, one past it whose reclaim the liveness guard vetoed, and
  one whose automatic reclaim is disabled. Only use when no coder dispatch is
  genuinely still running: a still-running dispatch's late completion
  records nothing (see `docs/coder-settlement-recovery.md`), and changes it
  made after the recovery are not attributed to the task.
- `/swarm reset-session` — recovers all stale coder settlements as part of
  clearing session state.
- Settlements owned by another live OpenCode process (a different pid on the
  same `.swarm/`) are never interrupted: close that instance or run
  `/swarm recover` there.

### Coder retry accounting (issues #4233, #4202)

- Each charge of a task's coder retry budget is recorded durably in the task
  evidence (`workflow.retryProvenance`, newest 64), and each settled
  transition id is kept (`workflow.settledTransitionKeys`, newest 64). A
  replayed completion whose transition already settled is acknowledged without
  a second charge, even after a later event (for example a verifier dispatch)
  rewrote the workflow tail. A replay after more than 64 later keyed
  settlements on the same task is no longer recognized. Evidence written
  before this release has no keys and keeps its one-time materialization
  replay. A corrupt-evidence force repair resets provenance and keys, and a
  replay at the rebuilt generation may charge once, as before. A force repair
  of evidence stamped for a different plan carries the prior campaign's
  provenance, keys and ring; call and correlation ids are unique per host call,
  so they cannot match a new settlement.
- On OpenCode 1.x hosts, a foreground coder `Task` that ends in the host's own
  `<task state="error">` envelope with a classified provider/network transient (for
  example `ECONNREFUSED`) no longer consumes the content retry budget, with the
  same 3-round bound as background coders. Text inside a `<task_result>` is
  never classified. A coder in an isolated worktree lane (parallel or epic
  mode) keeps counting these rounds: a failed lane round's edits are preserved
  in its lane and not merged back, so Swarm cannot confirm the round changed
  nothing. OpenCode v2
  hosts keep counting these rounds for now.
- A coder settlement clears the task's open coder round only when it settles
  that round.
- A completion from a superseded coder round is refused: its result is never applied to the task's workflow or evidence and never charged to the retry budget. This holds while the task's evidence records the supersession. That covers the 32-entry ring per task, for rounds superseded after this release, and not across a corrupt-evidence force repair. Superseding does not undo work. After a superseded completion, review the working tree and recent commits, and follow any settlement advisory the plugin shows. That advisory can be a manual-recovery instruction (`/swarm recover`).
- A superseded completion refused under the evidence lock carries
  `TASK_WORKFLOW_ROUND_SUPERSEDED`; the earlier fast-path refusal says the
  completion "answers replaced coder dispatch". A replayed dispatch of a
  superseded round never reopens it while the round is in the 32-entry ring.
- `BACKGROUND CODER ROUND UNRECORDED`: a legacy background coder dispatch is
  tracked, but its round could not be recorded, so its completion falls back to
  the task-state admission rule. If the completion is then refused or the task
  stays held as `CODER_DISPATCH_IN_PROGRESS`, ask the user to run
  `/swarm recover <task>`.
- The coder retry-limit refusals name the latest charge recorded in
  `workflow.retryProvenance`.
- Deduplication is per transition id, not per coder round: if recovery settles
  a round and a late failed terminal for that round arrives under another
  transition id, the round can be charged twice (unchanged; tracked in #4248).

`/swarm diagnose` classifies every task's recovery facts (missing / stale / ambiguous / corrupt / live_wedge) with its owning transition and generation; shell-correct invocations per host — including the doubled-leading-slash form `"//swarm …"` Git Bash needs under MSYS path conversion — and the deterministic-repair vs external-side-effect boundary are documented in [the task recovery runbook](recovery-runbook.md) (#2665).

**Never delete or hand-edit `.swarm/coder-settlements/*.json`.** The record
carries the launch baseline that attributes the coder's changes to the task;
deleting it discards attribution and can strand review debt. `/swarm diagnose`
reports every non-terminal settlement with its owner liveness and the exact
remediation.

---

## 12. Epic Mode Recovery (preview, opt-in)

These apply only when `epic.mode.enabled: true` and an epic is open for the current plan (`/swarm epic start`). Start every diagnosis with `/swarm epic status`: it shows the epic, its waves and phases, recorded worktree merge failures, branch mismatch, and orphaned or unreadable state, and repairs a sentinel that disagrees with the lifecycle row.

**Coder refused with `EPIC_STATE_UNREADABLE`, or status reports an orphaned epic** (the plan was renamed or replaced since start): coder dispatch fails closed while the state is unreadable, and an orphaned epic no longer applies to the current plan. Run `/swarm epic close --abandon`; on unreadable state it deletes the lifecycle rows without parsing them. It never lands.

**Wave will not close (`blocked: merge-failed`):** a completed task's isolated coder worktree failed to merge back, so its work is stranded outside the epic branch. `/swarm epic status` lists each failure as blocking, undated, or stale, with the remedy. Recover the lane through `/swarm lanes`. If the work is already in the main tree, or the record belongs to an earlier plan, clear it with `/swarm epic clear-merge-failure <taskId> --confirm` (without `--confirm` it only previews). Do not remove that worktree by hand before its work has landed.

**Coder refused with `EPIC_ISOLATION_DEGRADED`:** in a git epic every coder must run in an isolated worktree, and isolation could not be provided (provisioning failed, the SDK client was unavailable, or `worktree.policy` is `"disabled"`). Fix the cause and retry, or end the epic with `/swarm epic close --abandon`.

**`epic_next_wave` blocks `epic-branch-mismatch`:** HEAD is not the epic branch. Commit or set aside the changes, then `git checkout swarm/epic/<epicKey>`.

**`epic_next_wave` blocks `landing-index-dirty` (`EPIC_LANDING_INDEX_DIRTY`):** the primary checkout has staged changes. Unstage them (`git restore --staged -- <files>`), then re-dispatch the task.

**Task refs unreachable after a rebase or amend (`predecessor-missing`):** run `/swarm epic status --repair-refs`.

**`/swarm epic close` landing conflict:** the landing is rolled back and the epic stays `closing`. Rerun `/swarm epic close` to resume, or land by hand (`git merge --squash swarm/epic/<epicKey>`, resolve, commit), then finish with `/swarm epic close --land none`.

**Unreadable project prior (`.swarm/epic-prior/learning.json`):** epics plan without learned signals until you clear it with `/swarm epic prior reset` (it previews and prints a single-use confirm token).

`/swarm reset-session` does not touch an open epic — an epic belongs to the plan, not the session. See [Epic Mode](../modes.md#epic-mode-preview).

---

For architecture details, see `docs/plan-durability.md`.
