# Plan Durability Model

## Overview

**v6.42.0** introduced a durable plan durability model that provides crash recovery, audit logging, and corruption isolation for the swarm planning system. The core principle: the ledger is authoritative; projections are derived and can be rebuilt at any time.

## SQLite plan-ledger migration (issue #2484 / D5)

The plan ledger migration is additive to `.swarm/swarm.db`. It does not replace
or reinterpret the existing durable-state tables. The D5 schema adds three
tables: `plan_ledger_event` for the append-only event stream,
`plan_ledger_state` for the authority mode, parity record, and terminal
projection metadata, and `plan_ledger_import` for content-addressed legacy
import records. SQLite transactions commit the event and authoritative state
update together, so a visible tail always has a complete event prefix and its
matching replay result.

### Canonical bytes and text decoding

The event BLOB is not a database driver's JSON value and is not regenerated
from typed columns. It preserves the exact UTF-8 bytes emitted by the existing
ledger serializer (`JSON.stringify(event)`, without the JSONL newline). Hashes
and parity checks use those stored bytes rather than re-serializing the parsed
object. Reads use fatal UTF-8 decoding, so malformed byte sequences fail
closed. A valid UTF-8 encoding of the JavaScript replacement character U+FFFD
remains valid plan data and is not confused with byte-decoding damage.

### Legacy import, shadow release, and cutover

Migration is deliberately staged. During the first release carrying D5, the
existing `.swarm/plan-ledger.jsonl` remains the authority and SQLite is a
`file_shadow`: eligible writes are compared against the additive SQLite copy,
but a shadow failure does not make a plan write appear committed. Existing
JSONL projects are not cut over merely because the plugin was updated.

Import is idempotent and only runs when the target plan-ledger namespace is
empty. The importer validates every JSONL record strictly, writes and fsyncs a
content-addressed byte-for-byte archive before the database transaction, then
commits the complete verified history in one transaction. The active JSONL is
retained because it remains authoritative throughout the shadow release. A
crash before commit imports nothing; a crash after commit cannot duplicate
rows, and the legacy source is never deleted.

After one full release of shadow operation and successful structured parity,
a version gate may enable SQLite authority for a project. That gate is checked
per project/plan and is not an immediate migration of every legacy project;
legacy projects stay on the file authority until their import, parity, and
cutover prerequisites are satisfied. Once SQLite authority is enabled,
JSONL is a portable, human-inspectable **derived export**, regenerated from
the committed SQLite prefix in canonical sequence order. It is not an
independent write authority and must never be read back over a newer SQLite
tail.

### Independent parity and crash reconciliation

Parity is structured and independent: it compares plan identity, sequence,
event type, exact event bytes, previous/resulting plan hashes, and independently
replayed terminal projections. It does not compare two projections
produced by the same parser/serializer and therefore cannot make a shared bug
look like agreement. The six surfaces are the replayed Plan, `plan.json`,
`plan.md`, `SWARM_PLAN.json`, `SWARM_PLAN.md`, and `get_approved_plan` output.
All are projections of the same authoritative event stream and remain
rebuildable.

Recovery after a crash or rollback is prefix-only. Reconciliation first finds
the last mutually verified `(plan identity, sequence, digest, bytes)` prefix;
it may remove or replay only an uncommitted suffix after that prefix. It must
never rewrite a divergent committed prefix, choose a winner by timestamp, or
merge two different plans. A divergence at or before the verified prefix
fails closed, preserves both artifacts for diagnosis, and requires an
explicit repair/import decision. Rollback applies the same rule to the
restored checkpoint: restore the checkpoint-derived prefix, reconcile the
SQLite tail transactionally, then rebuild projections; reset archives/removes
the old plan namespace and starts a fresh plan epoch only after both
authorities are settled. Close archives the durable database/export before
cleanup, and a failed archive or reconciliation leaves recovery inputs in
place for retry.

## File Roles

| File | Purpose | Authority |
|------|---------|-----------|
| `.swarm/swarm.db` (`plan_ledger_*`) | Exact event bytes plus transactional replay/tail state | **Authoritative after cutover**; verified shadow during the carrying release |
| `.swarm/plan-ledger.jsonl` | Portable exact event stream | **Authoritative in `file_shadow`**, derived export after SQLite cutover |
| `.swarm/plan.json` | Machine-readable projection of current plan state | Derived — can be rebuilt from ledger |
| `.swarm/plan.md` | Human-readable plan view | Derived — generated from plan.json |
| `.swarm/plan-export/SWARM_PLAN.md` | Operator checkpoint artifact | Export-only — not live source of truth |
| `.swarm/plan-export/SWARM_PLAN.json` | Machine-readable checkpoint artifact | Export-only — for import/export workflows |
| `.swarm/.plan-write-marker` | Advisory write counter for PlanSyncWorker | Advisory — used to detect unauthorized writes |

> **Migration note:** As of v7.x, SWARM_PLAN files live inside `.swarm/plan-export/` instead of the project root. The `/swarm close` and `/swarm reset --confirm` commands clean up all three locations (`.swarm/plan-export/`, flat `.swarm/`, and project root) during the transition window.

### SQLite cutover soak and legacy archives

SQLite cutover is a soak transition, not an immediate replacement: while the
ledger state is `file_shadow`, every read verifies the portable JSONL prefix,
mirrors its suffix into SQLite, and records clean replay/projection parity.
Only a later read with clean parity and a changed `shadow_started_version` may
promote SQLite to authority; a stale expected version or divergent parity fails
closed. The portable JSONL remains a repairable export after promotion.

Legacy imports preserve the original JSONL in a content-addressed
`plan-ledger.legacy-archive.<sha256>.jsonl` file. These recovery inputs are
immutable and bounded by retention (the newest 16 are retained; older entries
are removed only after the normal 30-day horizon). Reconciliation and archive
staging use collision-safe temporary names and remove leftovers on failure.

## Durable task write scope (`files_touched`)

Architects author a coding task's exact project-relative write scope with the optional `files_touched` array on `save_plan`. Non-empty arrays are canonicalized with the same path normalizer used by `declare_scope` (separator normalization, dot-segment collapse, deduplication, and stable sorting). Absolute paths, traversal components, empty entries, control characters, entries over 4,096 UTF-8 bytes, and aggregate scope text over 1 MiB fail before any plan write. On revision, omission preserves that task's existing scope; an explicit `[]` clears it.

The field is lossless across the six planning surfaces:

| Surface | `files_touched` contract |
|---|---|
| `save_plan` input | Optional per task; normalized once before persistence |
| Ledger replay and snapshots | Full task data is embedded and replayed; the ledger remains authoritative |
| `.swarm/plan.json` | Machine-readable derived projection preserves the normalized array |
| `.swarm/plan.md` | Human-readable derived projection renders sorted JSON-quoted paths; never authoritative |
| Checkpoint import/export | Full JSON round-trip preserves the array; checkpoint Markdown uses the same derived renderer |
| `get_approved_plan` | Full mode returns the immutable approved task array; `summary_only` intentionally omits task details |

At coder dispatch, scope-source precedence is active `declare_scope` binding, then plan `files_touched`, then complete `FILE:` directives. Any present lower-precedence set must be a subset of the authoritative set; conflicts fail closed rather than silently widening authority.

### Ledger append concurrency

`appendLedgerEvent()` serializes its read -> validate -> commit sequence under a
project-scoped lock keyed to `.swarm/plan-ledger.jsonl`. In `file_shadow`, the
file commit happens first and the exact suffix is mirrored transactionally; a
failed mirror remains repairable on the next read. After cutover, the SQLite
event and terminal replay state commit together before the JSONL export is
refreshed. This preserves monotonic sequence assignment and keeps
`expectedSeq` / `expectedHash` stale-writer checks tied to the current authority
even when two processes or background workers try to append at the same time.

### Ledger Event Types

Each line of `.swarm/plan-ledger.jsonl` is one JSON object matching the
`LedgerEvent` interface (`src/plan/ledger.ts:74`). The reader
(`isStructurallyValidLedgerEvent`, `src/plan/ledger.ts:458`) requires a
positive-integer `seq` and string `timestamp`, `plan_id`, `event_type`,
`source`, `plan_hash_before`, `plan_hash_after`, and `schema_version`.
`task_id`, `phase_id`, `from_status`, `to_status`, and `payload` are
optional. `seq`, `timestamp`, the two hashes, and `schema_version`
(`LEDGER_SCHEMA_VERSION`, `1.1.0`) are assigned by `appendLedgerEvent`; callers
supply the rest (`LedgerEventInput`). The initial `plan_created` event is the
exception: `initLedger` builds it directly with `seq: 1` and an empty
`plan_hash_before`.

The accepted `event_type` values are `LEDGER_EVENT_TYPES`
(`src/plan/ledger.ts:52`). The lines below are illustrative: each is shown as
valid JSON, but `<sha256>`/`<plan-id>`/`<uuid>` are placeholders, embedded plan
bodies are elided as `{}`, `source` identifies the writer (`<caller>` marks event types that have no
in-tree producer today and are accepted by the reader only), and each line is an
independent example, so every line shows `"seq":1`; in a real ledger `seq` increases by
one per appended event. Line parsing (`isStructurallyValidLedgerEvent`) checks structure only and
does not verify the hash chain line by line. Hand edits are still not safe: after
cutover the JSONL is rewritten from SQLite, in `file_shadow` mode a divergent file is
recorded as parity `diverged`, and the first `loadPlan` for a workspace in a process rebuilds
`plan.json` from the ledger when the tail hash does not match it, unless the ledger
belongs to a different plan identity (treated as a migration; no rebuild) or replay
stops at a malformed line (`plan.json` is kept and marked stale instead;
`src/plan/manager.ts:889-940`). Writers guard appends with separate
optional checks in `appendLedgerEvent`: `expectedSeq` against the tail `seq`,
`expectedHash` against the current `plan.json` hash, and, for stale-projection
recovery only, `expectedLedgerHash` against the tail event's `plan_hash_after`.

```json
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"plan_created","source":"initLedger","payload":{"plan_epoch":"<uuid>","plan":{},"payload_hash":"<sha256>"},"plan_hash_before":"","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"task_added","task_id":"1.1","phase_id":1,"source":"<caller>","plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"task_removed","task_id":"1.1","phase_id":1,"from_status":"pending","source":"save_plan_tool","payload":{"reason":"...","source":"save_plan_tool"},"plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"task_updated","task_id":"1.1","phase_id":1,"source":"<caller>","plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"task_status_changed","task_id":"1.1","phase_id":1,"from_status":"in_progress","to_status":"completed","source":"savePlan","plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"task_reordered","task_id":"1.1","phase_id":1,"source":"<caller>","plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"phase_completed","phase_id":1,"source":"phase_complete","plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"snapshot","source":"takeSnapshotEvent","payload":{"plan":{},"payload_hash":"<sha256>"},"plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"plan_rebuilt","source":"rebuildPlan","payload":{"reason":"ledger_replay_recovery","phases_count":1,"tasks_count":3},"plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"plan_exported","source":"<caller>","plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"plan_reset","source":"<caller>","plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"execution_profile_set","source":"save_plan","payload":{"execution_profile":{}},"plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"execution_profile_locked","source":"save_plan","plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"task_status_changed","task_id":"1.1","phase_id":1,"from_status":"in_progress","to_status":"closed","source":"close_terminal","plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"phase_completed","phase_id":1,"source":"close_terminal","plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
{"seq":1,"timestamp":"2026-01-01T00:00:00.000Z","plan_id":"<plan-id>","event_type":"snapshot","source":"close_terminal","payload":{"plan":{},"payload_hash":"<sha256>"},"plan_hash_before":"<sha256>","plan_hash_after":"<sha256>","schema_version":"1.1.0"}
```

Replay notes (`applyEventToPlan`, `src/plan/ledger.ts:2345`): `task_status_changed`
applies `to_status` to `task_id`; `phase_completed` marks `phase_id` complete;
`task_removed` drops `task_id`; `plan_reset` clears the plan;
`execution_profile_set` / `execution_profile_locked` update the plan's
`execution_profile`; `task_added`, `task_updated`, `task_reordered`,
`plan_rebuilt`, `plan_exported`, and `snapshot` are audit-only on replay.

### phase_completed provenance (#3770)

`phase_completed` events have two producers: the normal `phase_complete`
transition (source `phase_complete`, appended by `savePlan` when the caller
passes `completedPhaseIds` — the completion's exactly-once identity is the
plan-root digest plus this event's seq) and the close-terminal path (source
`close_terminal`, unchanged). Replay treats the two identically.

### Task removal contract (v7.19.0+)

As of v7.19.0 (issue #853), `savePlan` is non-destructive by default. Any
task present in the prior plan but absent from the incoming plan must be
acknowledged explicitly via `options.acknowledged_removals.ids` with a
non-empty `reason`. Unacknowledged removals throw
`PlanTaskRemovalNotAcknowledgedError`.

- The architect-facing `save_plan` tool exposes three optional args:
  `removed_task_ids`, `removal_reason`, and `confirm_destructive_reset`.
  The tool layer rejects (`PLAN_TASK_REMOVAL_NOT_ACKNOWLEDGED`) before
  reaching the manager when an acknowledgement is missing or invalid.
- Recovery paths use `savePlanWithAutoAcknowledgedRemovals(dir, plan,
  source, reason)`, which diffs on-disk vs incoming and auto-populates
  `acknowledged_removals`. Callers: `loadPlan` migrate-from-md, ledger
  replay rebuild, approved-snapshot recovery, `importCheckpoint`,
  `phase-complete` rebuild.
- Source tags identify the caller on each `task_removed` event:
  `save_plan_tool`, `load_plan_migration_from_md`,
  `load_plan_rebuild_from_ledger`,
  `load_plan_recovery_from_approved_snapshot`, `import_checkpoint`,
  `phase_complete_rebuild_from_ledger`.

### Replay semantics

`task_added` is audit-only on replay (the corresponding task already lives
in the `plan_created`/`snapshot` payload). `task_removed` is **functional**
on replay: `applyEventToPlan` splices the task out of the active phase.
This is required for crash-window durability — the ledger event is
committed before the atomic `plan.json` rename, so a process death between
the two leaves `plan.json` stale. Rebuild-from-ledger therefore has to
honour the removal; otherwise the resurrected task silently violates the
exact durability invariant this audit chain exists to enforce. The event's
`plan_hash_after` matches the post-removal plan, so determinism is
preserved.

### Schema version

`LEDGER_SCHEMA_VERSION` was bumped from `1.0.0` → `1.1.0` with the
addition of `task_removed`. Older plugin readers throw on unknown event
types (the `applyEventToPlan` default branch). After upgrading, restart
any running OpenCode session so the new in-memory reader is loaded —
otherwise the first `task_removed` event written by the new plugin will
break ledger replay in the legacy process.

### Spec drift surfacing (v7.19.0+)

Three independent layers surface `.swarm/spec-staleness.json` proactively:

- **Layer A** (`src/hooks/system-enhancer.ts`,
  `buildSpecDriftAdvisory`): injects `[spec-drift]` system-prompt
  guidance after every `loadPlan` call inside
  `experimental.chat.system.transform`. Survives the single-system-
  message collapse. Discloses any `_midLoadRemovals` attached by recovery
  paths.
- **Layer B** (`src/hooks/guardrails/index.ts`, `enforceSpecDriftGate`):
  structurally blocks the `SPEC_DRIFT_BLOCKED_TOOLS` set (`save_plan`,
  `update_task_status`, `phase_complete`, `lean_turbo_run_phase`,
  `lean_turbo_acquire_locks`) while the staleness file exists. No cache
  — `/swarm acknowledge-spec-drift` is reflected immediately. Epic Mode's
  `epic_next_wave` and `epic_phase_review` are not in this set: under drift
  they can still close and issue waves and run the phase review, but no epic
  task can complete (`update_task_status`) and no epic phase can close
  (`phase_complete`) until the drift is resolved.
- **Layer C** (`src/services/status-service.ts`): `/swarm status` renders
  a `**Spec drift detected**` line with stored/current hashes and the
  resolution commands.

Spec reconciliation is crash-recoverable. Canonical `spec_write` (or the
separate human acknowledgement command) writes a PREPARED recovery record,
updates the ledger-backed plan hash, verifies the spec snapshot, appends one
idempotent audit event, commits the recovery record, and deletes the staleness
marker last. A retry resumes the same transition. `/swarm clarify` only enters
the dialogue mode; it does not mutate the plan hash or clear drift by itself.

## Exact-task workflow recovery

Task QA evidence carries an `exact-task-v1` workflow record with state,
generation, retry count, outcome, and transition identity. Accepted coder
mutations increment the generation and atomically invalidate prior pre-check,
reviewer, and test-engineer proof. Empty/no-mutation attempts only increment
bounded retry diagnostics. A failed or cancelled shared-root settlement that
left a safely attributed mutation still rotates the generation and enters
`rework_required`, so partial edits cannot retain stale QA proof. Durable
exact-task evidence is authoritative; session maps are bounded caches and
delegation chains cannot satisfy a completion gate.

The truthful non-success terminal is `closed` with outcome `task_closed`.
`task_closed` is reserved for `/swarm close` reconciliation and other exact
terminal ownership checks; it can settle unfinished work without fabricating
success, but it must never replace authoritative `complete`. Exact-task repair
remains the only allowed exit from an authoritative non-success terminal.

Terminal and repair crash recovery now share one bounded WAL trust boundary.
`src/workflow/workflow-wal-schema.ts` defines the accepted coder/repair/terminal
record shapes, and `src/workflow/workflow-wal-file.ts` enforces UTF-8 decoding,
serialized-size caps, exact task identity, and path-aware remediation for both
runtime recovery and the synchronous evidence-write fence. Task-terminal and
task-repair writes therefore fail closed with the same diagnostics instead of
each parser drifting independently.

Settled-task reopen is deliberately narrow. Architect-only
`update_task_status(force: true)` requires `expected_state`,
`expected_generation`, `target_state: "idle"`, a non-empty reason, and a caller
transition ID. Under plan-lock then task-evidence-lock ordering it writes a
PREPARED task-repair record before moving the ledger projection, clears only
that task's QA proof, appends one audited event, and commits. By default the
clear covers every workflow gate proof (`pre_check`, `reviewer`,
`test_engineer`, `critic`, `critic_sounding_board`, `council`). The optional
`retain_stage_b_verdicts: true` (issue #4164) is for administrative reopens of
unchanged code only: it keeps the `reviewer`, `test_engineer` and `critic`
receipts and still clears the rest. The operator who sets it asserts the code
is unchanged; nothing re-checks the kept receipts against the code. The flag
is stored in the PREPARED record (a record without it replays as the full
clear), is part of the transition ID's idempotency identity (the same
transition ID with a different flag fails `TASK_REPAIR_IDEMPOTENCY_CONFLICT`),
and is recorded in the `task_workflow_repaired` audit event. Retrying the same
transition lazily resumes that exact task; plugin initialization never scans
repair records. One `in_progress` case shares this exact transaction (issue
#3389): a task whose coder retry ladder recorded its durable `user_escalation`
rung for the current retry epoch (with `retryCount` at the threshold) is
repairable in one audited step — the same CAS fields, WAL, and audit event.
The `repair_idle` transition that closes every repair — settled reopen and
this wedge case alike — resets the retry circuit
(`retryCount`/`retryHistory`/`retryEpoch` reset, generation rotated). Every
other `in_progress` repair still fails closed with
`TASK_REPAIR_NOT_BACKWARD`; see the
[recovery runbook](troubleshooting/recovery-runbook.md).

Close-specific terminal reconciliation is similarly exact-task transactional.
New ledgers persist a `plan_epoch` in the `plan_created` root payload. When a
legacy ledger predates that field, `/swarm close` adopts exactly one
backward-readable `snapshot` with `source: "plan_epoch_adopted"` under the plan
lock. Close-target terminal WAL v2 records bind `closed` transitions to both
`planIdentityHash` and `planEpoch`, so a stale WAL from another plan instance
cannot be replayed into a reused task ID.

## Rebuild / Import / Export

### Rebuild

`loadPlan()` detects a hash mismatch between the ledger and plan.json → replays all ledger events → writes fresh projections.

```
loadPlan()
  → computeLedgerHash() vs stored hash
  → if mismatch: replayLedger() → savePlan() → write plan.json + plan.md
```

### Recovery ladder and verified-prefix reads (issue #2531)

Every `loadPlan` recovery entry — plan.json missing, undecodable, or
schema-invalid — climbs the same ladder, and richer authoritative state is
never silently replaced by a derived projection:

1. Integrity-checked ledger replay (`readLedgerEventsWithIntegrity` verified
   prefix). A replay error no longer escapes `loadPlan`; it falls to the next
   rung.
2. Critic-approved snapshot recovery (`loadLastApprovedPlan`), anchored to the
   verified prefix's plan identity, with a heal snapshot appended so the next
   process does not re-enter recovery.
3. Legacy plan.md migration — the last resort, used only when no
   ledger-approved state exists. Both markdown migration paths persist
   `migration_status: "migrated"` AND append a durable `plan_rebuilt` event
   with `source: "load_plan_migration_from_md"` so the ledger records the
   plan's provenance. The ledger stays append-only; history is retained.

Approved-snapshot reads (`loadLastApprovedPlan`,
`loadLastPlanCriticApprovedSnapshot`) are scoped to the verified prefix, so
`get_approved_plan` and the delegation gate can never serve a
`critic_approved` snapshot from behind a poison line that replay quarantines.
A snapshot inside the verified prefix is still served even when the ledger is
truncated; the gate only fails closed when no valid approval exists in the
prefix. Recovery is to review the quarantined suffix (`quarantineLedgerSuffix`
archives it non-destructively) and re-run the plan critic, which appends a
fresh `critic_approved` snapshot on the healthy tail.

Replay validates each candidate snapshot payload with `PlanSchema.safeParse`
(same as the `plan_created` bootstrap). A JSON-valid but schema-invalid
(degraded) latest snapshot is skipped and recoverable older snapshot history
is used instead; snapshots are never mutated or deleted. The legacy
plan.json bootstrap decodes fatally (`TextDecoder("utf-8", { fatal: true })`),
so invalid bytes produce an accurate bootstrap failure instead of silent
U+FFFD replacement characters; a valid literal U+FFFD in plan.json is valid
UTF-8 and remains ordinary plan data.

### Save verification (issue #2531)

`savePlan` read-back verifies the freshly persisted canonical `plan.json`
projection through the shared retry-aware reader and throws
`PlanWriteVerificationError` when the write cannot be verified — a save never
claims successful readable state falsely. `plan.md` remains an advisory
projection (#444 item 2): a write failure does not fail the save, but it is
disclosed in the resolved `PlanSaveDurability`
(`{ durability: "incomplete", degraded_surfaces: ["plan.md"], md_write_error }`)
and via the `plan_md_write_failed` telemetry event. The disclosure is wired to
agent-facing surfaces: `save_plan` and `phase_complete` append an
incomplete-durability warning to their response `warnings`.

### Import

`importCheckpoint()` reads `.swarm/plan-export/SWARM_PLAN.json` (with backward-compat fallback to flat `.swarm/` then project root, each with a deprecation warning) → validates schema → calls `savePlan()` → appends `plan_rebuilt` event to ledger.

```
importCheckpoint(.swarm/plan-export/SWARM_PLAN.json)
  → validateSchema()
  → savePlan(planData)
  → append {type:"plan_rebuilt"} to plan-ledger.jsonl
```

### Export

`writeCheckpoint()` is called on:
- `save_plan` command
- `phase_complete` command  
- `/swarm close` command

Writes `.swarm/plan-export/SWARM_PLAN.md` and `.swarm/plan-export/SWARM_PLAN.json` inside the working directory's `.swarm/plan-export/` subfolder.

## Snapshot System

Every **50 ledger events** and on `phase_complete`, a `snapshot` event is appended to the ledger itself:

```json
{"type":"snapshot","data":{"plan":{...},"payload_hash":"abc123"},"ts":"ISO8601"}
```

Snapshot events embed the full Plan payload and its `payload_hash`. During `loadPlan()`, `replayFromLedger()` scans for the latest snapshot event and uses it as the base state, then replays only events after that snapshot. This avoids replaying the entire ledger on every load.

### Plan hash definitions — one baseline hash (issue #2523)

Exactly two SHA-256 plan digests exist in `src/plan/ledger.ts`, with distinct roles and non-overlapping names:

| Function | Status fields | Role |
|----------|---------------|------|
| `computePlanStructureHash` | **Excluded** | THE approval-baseline hash. A `source: 'critic_approved'` snapshot's `payload_hash` is always this hash (enforced at the `takeSnapshotEvent` write choke point), and `get_approved_plan` compares it against a fresh derivation to compute `drift_detected`. Task/phase status is excluded because the baseline detects *plan edits*, not execution progress — a status-only change must never report drift, and any structural change always must. |
| `computePlanLedgerHash` | Included | The ledger hash-chain digest (`plan_hash_after`, plan-epoch identity, snapshot integrity, staleness detection). Pins the exact persisted state including execution progress; its byte output is persisted on-disk and must never change. Renamed from the old generic name in #2523; never use it for drift baselines. |

Plan-identity hashing (`derivePlanIdentityHash`) is a third, unrelated axis (swarm/title identity, not content). `computeCurrentPlanHash` is a reader helper returning the LEDGER digest of the current on-disk `plan.json`.

## Snapshot Retry (FR-004)

Snapshot writes (triggered every 50 ledger events and on `phase_complete`) use a bounded retry helper in both `save-plan.ts` and `manager.ts`:

- **Retries**: Up to 3 attempts with exponential backoff (10ms, 20ms, 40ms)
- **Non-fatal**: Exhausted retries log a visible `console.warn` but do not block the save operation
- **Telemetry**: Emits `snapshot_failed` event with `{ error, retries, source }` after all retries are exhausted
- **Sources**: Both `save_plan` tool and `savePlan` manager layer independently retry their own snapshot calls

## Terminal Plan State Write — `/swarm close` Managed Path

`/swarm close` now has two distinct responsibilities:

1. `src/workflow/close-terminal.ts` reconciles every target task against
   authoritative exact-task evidence under plan lock.
2. `closePlanTerminalState()` (`src/plan/manager.ts`) persists the final
   phase/projection snapshot through the managed ledger-first path.

The command always runs reconciliation, even when the caller's in-memory plan
already appears terminal.

### Write sequence

1. **PREPARED WAL recovery first** — any plan-enumerated task with a PREPARED
   terminal WAL is recovered before new close work starts; plugin
   initialization never scans these files.
2. **Plan lock + authoritative reload** — the service replays the ledger,
   reloads plan state, and settles or adopts the immutable `plan_epoch`.
3. **Per-task exact reconciliation** — each target task is terminalized under
   the established plan-lock then task-evidence-lock order. Authoritative
   `complete` is preserved and reconciled back to plan status `completed`; only
   unfinished or legacy/missing workflow state becomes truthful `closed`.
   Each committed task update is persisted through `updateTaskStatus()` /
   `savePlan()`, which appends that task's `task_status_changed` event.
4. **Managed close projection** — once exact-task evidence is settled,
   `closePlanTerminalState()` appends `phase_completed` events and the final
   `close_terminal` snapshot before atomically updating `plan.json`, `plan.md`,
   and the write marker. It does not duplicate the per-task status events
   already written by the exact reconciliation step.
5. **Archive/cleanup only after success** — negative rewards, archive, cleanup,
   teardown, alignment, and success output run only after the exact-task close
   transaction succeeds. A terminal-write failure pauses the close and leaves
   plan/evidence/WAL recovery inputs in place for retry.

### How it differs from `savePlan`

| Aspect | `savePlan` | `/swarm close` managed path |
|--------|------------|-----------------------------|
| Exact-task evidence authority | No | Yes — reconciliation runs before projection persistence |
| Truthful non-success terminal | N/A | `closed` / `task_closed` |
| Plan identity binding | N/A | v2 close WALs bind `planIdentityHash` + `planEpoch` |
| Phase/task projection source | Incoming plan with normal manager rules | Authoritative post-reconciliation plan plus caller-requested phase closures |
| Destructive follow-up after persistence failure | N/A | Forbidden — close pauses before archive/cleanup/reward |
| Snapshot | Every 50 events + phase_complete | Terminal snapshot after exact-task reconciliation |

### Crash/restart recovery

If the process crashes after a terminal WAL is written but before exact evidence
or plan projection converges, the next exact-task operation lazily resumes that
task's PREPARED record. If the crash happens after close ledger events append
but before plan file writes complete, the next `loadPlan()` call detects the
hash mismatch and rebuilds plan files from the authoritative ledger.

### Restart reconciliation and authority boundaries (issue #2668)

Restart reconciliation must keep durable workflow policy separate from
process-local execution authority. The following distinction is intentional:

| Durable across restart | Process-local and never resurrected as authority |
| --- | --- |
| `.swarm/plan-ledger.jsonl` and its replayed plan identity | The session `/swarm auto-proceed` override |
| The plan execution profile and persisted QA-gate profile for that plan identity | In-memory session context, child handles, timers, and retry/circuit state |
| Ratchet-tighter session QA-gate overrides stored in `.swarm/swarm.db` | |
| Evidence/WAL records, reservation/lease records, and their owner-visible recovery classifications | Live ownership/lease authority from a prior process; it must be re-proven after restart |
| The open epic's lifecycle row (Epic Mode; coordination namespace `turbo.epic.lifecycle` in `.swarm/swarm.db` — `.swarm/epic/epic.json` is only its sentinel projection), including the active wave's frozen scopes | |

The plan ledger remains authoritative. `plan.json` and `plan.md` are derived
projections, while ratchet-tighter session QA-gate overrides are durable policy
stored in the project database and restored on restart. The session
`/swarm auto-proceed` override remains process-local. Neither a restored QA
override nor a durable lease record grants execution authority: ownership and
live authority must be re-proven, and old child handles are never revived.

The restart sequence is deliberately ordered:

1. Snapshot coordination rehydrates the session with a generation/scope fence.
   Transient authority is reset; a late result from an older generation cannot
   clear or settle newer work.
2. After the plugin manifest is available, the post-resolution coordinator
   calls authoritative `loadPlan()` before building the rehydration cache or
   exposing a projection-dependent status. This keeps repair and replay off the
   bounded plugin-manifest path.
3. The coordinator exposes readiness (`running`, `succeeded`, `superseded`,
   `failed`, or `timed_out`) through the status/inspect surfaces. A superseded
   attempt is settled but not successful: a fresh current-generation attempt
   must perform recovery instead of reusing it. A failed or timed-out attempt
   is retried only after the previous attempt has settled; an unsettled attempt
   remains unknown rather than being guessed healthy.
4. Durable evidence, WAL settlement, and reservation records are classified
   for the owner. Recovery may release an expired reservation only with
   corroborated owner absence; expiration by itself is not proof.

#### Missing or corrupt projections

Never repair `plan.json` or `plan.md` by hand. A missing, stale, or malformed
projection is a derived-state problem:

- `loadPlan()` replays `.swarm/plan-ledger.jsonl`, compares the projection
  identity/hash, and rewrites the derived projection when the ledger is valid.
- A corrupt ledger suffix is quarantined and replay resumes from the last
  valid event. Restart-owned replay rechecks its exact hydration authority
  after the integrity-read await and immediately before publishing the unique
  quarantine side file; a superseded restart leaves no stale quarantine
  artifact. If the remaining history is not sufficient to prove the plan
  identity, the plan stays unknown and operator recovery is required.
- The persisted QA profile is read by exact plan identity. A missing or
  mismatched profile is not silently replaced by a session override.
- Inspect with `/swarm status`, `/swarm diagnose`, `get_approved_plan`, and
  `get_qa_gate_profile`; use `/swarm recover --coordination` for coordination
  readiness and `/swarm recover <task_id>` for an owner-visible recovery
  classification. See the [recovery runbook](troubleshooting/recovery-runbook.md)
  for the decision table.

Replay and accepted recovery are idempotent: repeating the same restart or
recovery observation must not mint a new identity, append a duplicate ledger
decision, revive a prior process's authority, or erase an uncertain external
effect. Unknown, ambiguous, and corrupt states remain visible until evidence
supports a bounded transition.

## Corruption Handling

If a ledger entry fails validation:

1. The bad suffix is **quarantined** to a unique
   `.swarm/plan-ledger.quarantine.<timestamp>.<content-hash>` side file
2. Replay continues from the last valid event

```
.swarm/plan-ledger.jsonl      ← continues with clean events
.swarm/plan-ledger.quarantine.* ← bad entries isolated (never replayed)
```

## Migration from v6.41.x

**No action required.**

On first `savePlan()` call in v6.42.0+, the ledger is created automatically:

- If no `.swarm/plan-ledger.jsonl` exists → initialize with `plan_created` event
- Existing `.swarm/plan.json` is used as the baseline state
- Hash is computed and stored for subsequent consistency checks

No data is lost, no manual migration steps needed.

## Council Verdict Recovery

Council verdicts (`APPROVE`, `REJECT`, `CONCERNS`) are persisted in
`.swarm/evidence/{taskId}.json` under `gates.council`. On session restart,
`applyRehydrationCache()` reconstructs `session.taskCouncilApproved` from
these entries, allowing tasks that passed the council before a crash to
retain their verdict without re-running the council gate. The task's
workflow state is derived from the highest non-council gate present — the
council verdict alone does not fast-path the task to `completed`, because
gate evidence is recorded at delegation time and does not prove Stage A
(pre-check) passed. The task advances through the normal state machine
once pre-check succeeds.

## Execution Profile

**v6.77.0** added the `execution_profile` field to the Plan schema. It is architect-controlled and plan-scoped.

### Fields

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `parallelization_enabled` | boolean | `false` | Enables parallel task dispatch for this plan |
| `max_concurrent_tasks` | integer 1–64 | `10` | Max simultaneous tasks when parallel is enabled |
| `council_parallel` | boolean | `true` | Allows council review phases to parallelise |
| `locked` | boolean | `false` | When true, profile is immutable (fail-closed enforcement) |
| `auto_proceed` | boolean | `false` | Advances across phase boundaries without another prompt |
| `commit_after_each_completed_task` | boolean | `false` | Requests a checkpoint after successful task completion and pre-commit gates |
| `planning_profile` | `balanced` \| `strict` | repository policy | Selects balanced defaults or strict planning ceremony |

### Invariants

- **Locked profile is immutable except for one safety ratchet**: `planning_profile` may move from `balanced` to `strict`; `strict` to `balanced` and every other locked-profile change are rejected. Locked legacy profiles without `planning_profile` resolve conservatively to effective `strict`.
- **Fail-closed enforcement**: the delegation gate enforces a locked profile — `parallelization_enabled: false` blocks Stage B parallel dispatch regardless of global plugin config. **Exception — Epic Mode:** while an epic is open for the plan (opt-in `epic.mode.enabled: true`, `/swarm epic start`), the epic's active wave is the dispatch authority instead of the execution profile: a coder is admitted only for a task of that wave, parallelism comes from the wave's own disjointness verdict over its frozen scopes, and the slot cap is the epic wave width (`turbo.lean.max_parallel_coders`, default 4; 1 in a non-git project), not `max_concurrent_tasks`. Every coder of a git epic runs in an isolated worktree, or is refused with `EPIC_ISOLATION_DEGRADED`. See [modes.md → Epic Mode](modes.md#epic-mode-preview).
- **Ledger authority**: profile changes are recorded as `execution_profile_set` / `execution_profile_locked` events. Replay rebuilds the profile deterministically from these events.
- **Hash coverage**: `execution_profile` is included in ledger, structure, and Markdown content hashes, so profile-only changes update the ledger chain and invalidate stale projections. An explicit `planning_profile: strict` remains distinct from an omitted legacy field (and from explicit `balanced`) in every hash and projection. Backward compatibility for a locked legacy omission is applied only by the planning-profile resolver; it never erases a real `balanced` → `strict` change from durable identity.
- **All surfaces carry the profile**: snapshot events, checkpoint export (`.swarm/plan-export/SWARM_PLAN.json`), handoff data, export data, and `get_approved_plan` output all include `execution_profile`.

### Lifecycle

```
1. Architect drafts task scopes and freezes the exact `swarm_id` plus plan title.
2. In `strict`, the architect presents the unified questionnaire and persists the selected QA profile with `set_qa_gates` against that identity before the first plan save. In `balanced`, it skips that ceremony and lets `save_plan` exact-bind the durable defaults.
   Upgraded legacy recovery: when a durable plan still points at an unbound legacy QA row, rerun `set_qa_gates` with the same exact `swarm_id`, `plan_title`, and `adopt_legacy_binding_only: true` to exact-bind the existing profile without changing gates or the lock.
3. Architect calls `save_plan` once with the same identity and the complete locked execution profile, including the resolved `planning_profile`, parallelism, auto-proceed, and checkpoint policy.
4. Ledger records `execution_profile_set` and `execution_profile_locked` events.
5. Delegation and execution protocols read the durable profile; transient `.swarm/context.md` sections are not an execution-policy authority.
6. Critic drift verifier checks for profile drift via `get_approved_plan`.
7. To change a locked profile: use `save_plan` with `reset_statuses: true` to start fresh.
```

### Round-trip surfaces

| Surface | Carries execution_profile? |
|---------|--------------------------|
| `plan.json` | ✅ Persisted in schema |
| `plan.md` | ✅ Complete human-readable projection, content-hash protected |
| Ledger replay | ✅ Via `execution_profile_set` events |
| Snapshot events | ✅ Embedded in Plan payload |
| `.swarm/plan-export/SWARM_PLAN.json` checkpoint | ✅ Via full Plan payload |
| `get_approved_plan` tool | ✅ Explicit `execution_profile` field |
| Handoff data | ✅ In `HandoffData.execution_profile` |
| Export data | ✅ In `ExportData.execution_profile` |

## Task Field: `fr_refs` (Issue #1687)

**v7.x** added an optional `fr_refs: string[]` field to `TaskSchema`, recording which spec `FR-###`/`SC-###` requirement IDs a task maps to. It exists so a delegation step can mechanically retrieve a task's originating spec requirement instead of relying on free-text prose in `description`/`acceptance`.

### Design decision: reference IDs, not a text snapshot

`fr_refs` stores requirement **IDs** only. The requirement's full text is resolved **live** against the current `.swarm/spec.md` at delegation time, not snapshotted into the task when the plan is saved. A snapshot would itself be a second, driftable copy of the spec text — exactly the class of problem `fr_refs` exists to eliminate. The existing spec-staleness machinery (`PlanSchema.specHash`/`specMtime`, `_specStale`) already detects "spec.md changed after the plan was saved," so live-resolution reuses an established pattern rather than introducing a new one.

### Schema

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `fr_refs` | `string[]` | `undefined` (optional, **not** `.default([])`) | Spec `FR-###`/`SC-###` IDs this task maps to |

**Why `.optional()` and not `.default([])`:** unlike `depends`/`files_touched` (which default to `[]`), `fr_refs` must serialize to `undefined` — omitted entirely by `JSON.stringify` — for tasks that don't set it, not an empty array. This preserves byte-for-byte hash stability for every plan persisted before this field existed (see "Hash coverage" below).

### Hash coverage — deliberately EXCLUDED

Unlike `execution_profile` (which IS included in `computePlanLedgerHash`), `fr_refs` is **deliberately excluded** from `computePlanLedgerHash`, `computePlanStructureHash` (`src/plan/ledger.ts`), and `computePlanContentHash` (`src/plan/manager.ts`). All three hash functions build an explicit, named field list and do not reference `fr_refs`; each site carries a one-line code comment recording this exclusion so a future reader doesn't "fix" the omission. This means editing a task's `fr_refs` after critic approval does not change the plan's structural hash and does not re-trip `assertPlanCriticApprovedForExecution` — an intentional consequence of treating `fr_refs` as additive metadata, not structural plan content.

### Round-trip surfaces

| Surface | Carries `fr_refs`? |
|---------|--------------------------|
| `plan.json` | ✅ Persisted in schema |
| Ledger replay / snapshot embed | ✅ Rides the existing generic whole-`Plan`-object embed — no field-by-field wiring needed |
| `checkpoint.ts` import/export | ✅ Passes through generically via `PlanSchema.parse` |
| `get_approved_plan` tool | ✅ Passes through generically (`plan: unknown` payload) |
| `computePlanLedgerHash` / `computePlanStructureHash` / `computePlanContentHash` | ❌ Deliberately excluded (see above) |
| `migrateLegacyPlan` | Not applicable — legacy markdown plans predate this field |

## Task Fields: `evidence_class` / `evidence_anchors` (Issue #3422)

**v7.x** added two optional task fields for the external-evidence completion
class: `evidence_class: 'coder_mutation' | 'external_git'` and
`evidence_anchors: Array<{ command: string; expect?: string; expect_prefix?: string }>`
(1..16 anchors; `expect` matches trimmed stdout exactly, `expect_prefix` must be
non-empty and matches a prefix). A task declaring `external_git` completes via
`/swarm attest <task_id>` — the pinned anchors run as bounded read-only git
spawns and a durable external-evidence bundle (with a cursor-free
`declarationDigest` binding the exact declaration + plan identity + workflow
generation) admits completion without any coder settlement.

### Revision semantics

On a `save_plan` revision, omitting both fields **preserves** the task's prior
declaration (an ordinary-revision lookup keyed by task id, independent of the
reconcile-only `existingPhase` path); an explicit `evidence_class:
'coder_mutation'` **clears** it (and `evidence_anchors` must then be
absent/empty). A declaration CHANGE (or removing a declared task) revokes the
task's nonterminal external proof (`external_evidence_revoked` transition)
before any ledger/projection mutation, so a stale bundle can never become
current again without a fresh attest; terminal evidence is never revoked
(audit history), and `repair_idle` reopen already forces a fresh attest.

### Hash coverage — INCLUDED (unlike `fr_refs`)

Both fields ARE included in `computePlanLedgerHash`,
`computePlanStructureHash`, and `computePlanContentHash`. They are optional
and omitted-when-unset, so every plan persisted before these fields existed
still hashes byte-identically; but unlike `fr_refs`, a declaration edit
changes all three hashes — deliberately, because the declaration gates
completion admission, so structural snapshots, startup staleness detection,
and approval drift must all observe it. (Documented trade-off: a plugin
version predating these fields computes a different hash for a plan that SETS
them; only new versions author such plans.)

### Round-trip surfaces

| Surface | Carries the declaration? |
|---------|--------------------------|
| `plan.json` | Persisted in schema |
| Ledger replay / snapshot embed | Rides the generic whole-`Plan`-object embed |
| `checkpoint.ts` import/export | Passes through via `PlanSchema.parse` |
| `get_approved_plan` tool | Passes through generically |
| All three hash functions | Included (see above) |
| `plan.md` / checkpoint markdown | Rendered compactly for declared tasks only (legacy task lines byte-unchanged) |

## Scope Materialization at Worktree Paths (FR-102)

When Lean Turbo provisions a lane worktree, or the delegation gate provisions an isolated worktree for a coder (standard worktree isolation — always the case for every coder of an open git epic in Epic Mode), the task's declared scope is materialized at:

```
<worktreePath>/.swarm/scopes/binding-{taskId}-{bindingId}-{generationId}.json
```

This enables:
- **Restart recovery**: If a lane session is interrupted, the scope file survives on disk and can be recovered when the lane resumes or when orphan recovery cleans up.
- **Gitignore inheritance**: The worktree's `.gitignore` is set to include `.swarm/` paths from the host, preventing scope files from being committed to the lane branch.
- **Cross-lane scope verification**: The scope file is readable by tooling that needs to verify task scope containment without accessing the primary session state.

Each exact generation uses the same identity-bound v2 schema as the primary workspace:
```json
{
	"version": 2,
	"bindingId": "0f5e7c0e-41dc-4e78-9a42-53794a5db601",
	"generationId": "c2fd86ce-6a8e-4e7e-9b1d-2b5be04e4ea0",
	"revision": 1,
	"lifecycleState": "live",
	"workspaceIdentity": "/project/worktree",
	"taskId": "1.1",
	"ownerSessionId": "coder-session",
	"activation": "active",
	"files": ["src/auth.ts", "src/auth.test.ts"],
	"declaredAt": 1776024000000,
	"updatedAt": 1776024000000,
	"leaseStartedAt": 1776024000000,
	"expiresAt": 1776027600000
}
```

### Active scope leases and recovery codes

Declarations and pending dispatch records have a bounded inactivity lifetime. Claiming or deriving an active child starts a fresh bounded lease instead of inheriting the declaration's remaining deadline. After a write passes every identity, scope, containment, and authority check and the tool succeeds, the runtime refreshes that exact binding generation with a revision-checked update. A stale revision, different session/task/root, failed tool call, or already expired generation cannot renew authority.

Expiry remains fail-closed. The runtime retains bounded expiry tombstones so restart recovery can identify the expired binding generation and report its `expiredAt` time. The architect must re-read the current task, call `declare_scope` with the exact workspace-relative list and `replace_existing: true`, then dispatch a new Task call. Cleanup and replacement retire only exact generations; ambiguity never selects an enumeration-order winner.

Scope and effective-authority denials use stable recovery codes:

| Code | Meaning and reachable recovery |
|------|--------------------------------|
| `SCOPE_NOT_DECLARED` | No exact active generation authorizes this session/task. The architect declares the exact task scope and dispatches a new Task call. |
| `SCOPE_BINDING_EXPIRED` | The reported generation expired at the reported time. The architect replaces the declaration, then redispatches. |
| `SCOPE_BINDING_AMBIGUOUS` | Multiple exact live generations match. The architect reconciles/replaces them; the runtime never picks one by order. |
| `SCOPE_BINDING_PERSISTENCE_FAILED` | The durable write, verification, lock, or rollback transaction failed. Do not retry the write through another mechanism; fix the reported storage failure, then have the architect replace the declaration and redispatch. |
| `SCOPE_BINDING_CAPACITY` | The bounded live-binding admission capacity is exhausted or the candidate is no longer admissible. Finish or expire terminal tasks, then have the architect declare and dispatch again. |
| `SCOPE_BINDING_ALREADY_CLAIMED` | This exact Task dispatch already belongs to another child session. Continue with that child or have the architect create a new Task dispatch; never reuse the claimed dispatch identity. |
| `SCOPE_BINDING_STORE_OVERLOADED` | The complete durable set exceeded its bounded scan/admission budget. Finish or expire terminal tasks before retrying declaration. |
| `SCOPE_BINDING_STALE` | The generation identity or revision changed, was retired, or is no longer the exact active generation. Stop using the stale child; the architect re-reads current task state, replaces the declaration, and dispatches a new Task call. |
| `SCOPE_WORKSPACE_MISMATCH` | An otherwise plausible binding belongs to another lane/root. Use the reported active root and workspace-relative paths. |
| `SCOPE_ROOT_ESCAPE` | The target escapes the active root. Retry only the reported safe relative form; never authorize the outside absolute path. |
| `SCOPE_CONFLICT` | Explicit, plan, and/or `FILE:` sources disagree. Reconcile the named sets, update stale plan data, and replace the declaration. |
| `SCOPE_VIOLATION` | The target is outside the active exact scope. Correct the target or have the architect declare the exact intended path and redispatch. |
| `AUTHORITY_INVALID_PATH` / `AUTHORITY_ROOT_ESCAPE` | Static path validation or authority containment failed. Correct the path/root; declaration cannot override this layer. |
| `AUTHORITY_UNIVERSAL_DENY` / `AUTHORITY_PROTECTED_PATH` / `AUTHORITY_VERIFIER_CONFIG` | A hard protected policy denied the target. Assign the operation to the supported owner or change the task; scope cannot override it. |
| `AUTHORITY_ROLE_READ_ONLY` / `AUTHORITY_UNKNOWN_AGENT` / `AUTHORITY_POLICY_DENY` | The acting role cannot perform the write under immutable capability or enabled role policy. Use the responsible writable role or revise policy/task intent. |


## Phase cursor (`current_phase`) — one advancing writer (#2532)

The stored phase cursor has exactly ONE durable advancing writer: the
`normalizeCurrentPhaseInPlace` normalization applied inside `savePlan`
(and `closePlanTerminalState`, which persists directly) BEFORE any plan hash,
ledger event, or snapshot is derived. The rule, implemented by
`resolveActivePhaseId` (src/config/plan-schema.ts):

- the stored `current_phase` is kept when it points at a phase that is not
  finished — this is what preserves the active phase across `save_plan`
  revisions (a mid-phase revision no longer re-pins the cursor to phase 1);
- otherwise the cursor advances to the first unfinished phase (a phase is
  finished when its status is terminal OR every task is completed/closed —
  the task-level check covers replayed projections, where
  `task_status_changed` events are applied without re-deriving the phase
  status);
- a fully finished plan keeps its last phase id.

Ledger replay applies the same normalization to its reconstructed plan, so the
replayed projection and an equivalently saved plan.json always agree; legacy
ledgers whose embedded plans carry a stuck cursor replay to the honest active
phase. Checkpoint import persists through `savePlan`, so exports/imports
round-trip the advanced cursor. Consumers that must agree on "the current
phase" (plan.md header, summary extractor, preflight, phase monitor,
delegation-gate active-phase selection, handoff summaries) all resolve through
the same helper.

Hash semantics: `current_phase` remains inside both plan hashes. A phase-boundary
advancement therefore changes the approval-baseline hash exactly like any plan
revision: bindings declared against the pre-advance plan stop matching until
re-declared. Critic approval survives a cursor-only advance: the plan-critic
gate and `get_approved_plan` use `approvedSnapshotCoversPlan`
(`src/plan/ledger.ts`), which accepts a current plan that differs from the
approved snapshot only in `current_phase` (the snapshot must hash to its own
stored hash, and re-hashing it at the current cursor must give the current
hash). Any structural edit still invalidates the approval. Ordinary
task-status churn inside a phase is hash-excluded and does not touch the
baseline.

Known upgrade behavior: workspaces whose SQLite ledger shadow already
existed before this change compare the normalized replay hash against the
last event's pre-upgrade recorded `plan_hash_after` and may report
`parityStatus: 'diverged'` once. This is diagnostic bookkeeping only
(no user-facing surface reads it); it self-heals at the first post-upgrade
plan save, which appends an event whose hash matches the normalized replay.
Workspaces that never mutate their plan again simply stay in file-shadow
mode, which is operationally equivalent.

The v8 parallel verdict resolves task scopes from the same authoritative v2
binding store `declare_scope` writes (`readDeclaredScopeFilesFromBindings`),
matched against the exact plan identity (`planId` + structure hash), with one
bounded binding-set scan per verdict. The legacy v1 `scope-<taskId>.json`
projection is not consulted on the standard path: no production code writes
it in a project root (its one writer targets lane worktrees), and a task
without exactly one live exact-plan binding fails closed to `unknown` —
serial — along with a serial-fallback advisory that names the exact reason
(undeclared task ids, or the conflicting pair and shared path).

Epic Mode's planner (`epic_next_wave`, the `/swarm epic start` sizing preview,
`/swarm coupling`) resolves declared scopes through the same readers
(`resolveEpicDeclaredScopes`, `src/epic/declared-scopes.ts`): one binding-set
scan per call, pinned to the exact plan identity, live and unexpired bindings
only. It never reads the v1 projection; a task without a live binding is passed
to the shared partition preflight as explicitly undeclared. These are
scheduling reads only, never write authority.

## Live-State Ownership and Hydration Fencing (issue #2667)

The in-memory session maps (`agentSessions`, `activeAgent`, `delegationChains`,
`primaryOwnerBySession` — keyed by sessionID — and `toolAggregates`, keyed by
tool/aggregate name, all in `src/state.ts`) are PROCESS-LOCAL: every consumer reads them through
sessionID- (or aggregate-key-) keyed accessors regardless of project. What
changed in #2667 is that hydration — restoring one project's snapshot — no
longer mutates state it does not own.

Three layers, with distinct authority:

- **Process-local** — the five live maps themselves and `pendingRehydrations`
  (bounded by their pre-existing lifecycle mechanisms: the 2-hour idle-TTL
  sweep for sessions — which since #3320 also reclaims `primaryOwnerBySession`
  rows — the 1000-entry FIFO on the owner map, and `resetSwarmState` for the
  rest), plus the per-project
  registries in `src/session/hydration-ownership.ts` (hydration authority
  records, per-project rehydration caches, per-project hydrated-aggregate key
  sets — FIFO-capped at 32 entries each, with the directory→key memo
  FIFO-capped at 64). `resetSwarmState` clears the bounded registries, but not
  the process-monotonic authority epoch: reusing an epoch after reset could
  revive a stale pre-reset token.
- **Project-local** — ownership stamps on each session:
  `owningProjectKey` (the canonical project root that created or restored the
  session; never serialized — the hydrating directory defines it, snapshot
  bytes never do), `hydrationStamp` (the per-project hydration generation), and
  its paired `hydrationAuthorityEpoch` (the process-local authority
  incarnation). The generation and epoch together identify the authority that
  created/restored the session; an older epoch is stale even when its numeric
  generation is larger after bounded-record eviction or reset. All three
  fields are process-local and never serialized. Sessions created without a
  directory are unowned and survive every hydration (fail-open toward
  preservation).
- **Authoritative** — the durable ledger and SQLite snapshot store. Hydration
  only READS them and never writes them (invariant 5); a re-hydration replaces
  the project's own snapshot-derived sessions from the durable read, nothing
  else.

Rules a hydration for project K follows (`rehydrateState`,
`src/session/snapshot-reader.ts`):

1. **Fence (authority):** each initiation (`loadSnapshot` entry,
   `startSnapshotCoordinationInitialization`, retry) captures a scope
   `{projectKey, generation, authorityEpoch}`. The per-project generation
   orders retained records; the process-monotonic epoch makes the scope
   non-reusable after FIFO eviction, reset, and reinsertion. An apply whose
   exact authority is no longer current is refused with zero mutation — a
   timed-out initializer settling late cannot publish over the state of any
   newer hydration, even when its numeric generation is reused.
2. **Stamp (recency):** an accepted apply at authority
   `{ generation: g, authorityEpoch: e }` evicts sessions with
   `owningProjectKey === K` when their epoch is not `e`, or when their paired
   `hydrationStamp <= g`. A live session created after `g` began carries the
   current epoch and stamp `g+1`, so it survives its own project's in-flight
   hydration. Comparing the epoch before the numeric stamp closes the ABA
   window where FIFO eviction or reset reintroduces K at generation 1.
3. **Scope of mutation:** another project's sessions, unowned sessions, and
   `toolAggregates` keys the project never published are untouched.
   `toolAggregates` replacement is limited to the keys K's previous hydration
   published (a shared runtime-incremented key may be replaced by K's own
   newer snapshot — replace-with-newer for own keys, never eviction of
   another project's state).
4. **Single-project replace semantics preserved:** re-hydrating K still
   replaces K's own snapshot-derived sessions and K's own aggregate keys.
   Calling `rehydrateState` WITHOUT a directory keeps the legacy
   process-global clear-all (direct-test path only; every production caller
   passes a directory).

The plan/evidence rehydration cache is per-project: `buildRehydrationCache`
writes keyed by canonical project key and `applyRehydrationCache` resolves a
session's project via its ownership stamp (or an explicit key). Whichever
project built last no longer wins the cache slot for every other project's
sessions.

Cost contract (invariant 1): the canonical project key is resolved through a
bounded raw-spelling memo in `hydration-ownership.ts` — one realpath per
distinct directory spelling per process; every later resolution on the init or
chat.message path is a pure Map hit.

## Store integrity report

`/swarm config doctor --integrity` (issue #2969, fix plan 05 v8 §2.6) appends a
**read-only** crash-consistency audit of the local `.swarm` store to the doctor
report. It is an interactive surface only — the flag is matched exactly (a
typo'd longer prefix such as `--integrityy` selects nothing) and the command
registry's no-args policy blocks agent-passed flags. Every operation under the
flag is a stat/read/readdir: **this report never mutates, repairs, quarantines,
or deletes anything** — recovery stays a separate, explicit operator action.

Categories (each bounded: at most 20 listed entries per category; walks are
entry- and depth-capped; every category fails open to 0 with a note on a
filesystem error):

| Category | Signal |
|----------|--------|
| `ledger_torn_tail` | `.swarm/plan-ledger.jsonl` last line is not newline-terminated or not valid JSON (probes only the final 64 KiB; a missing file is 0) |
| `events_torn_tail` | Same torn-tail probe for `.swarm/events.jsonl` |
| `temp_artifacts` | Files under `.swarm` whose basename matches a registered atomic-write temp grammar (`matchTempGrammar`), found by a bounded walk (max 2000 entries, depth 8) that skips the `archive/`, `quarantine/`, and `locks/` subtrees |
| `stale_locks` | `.swarm/locks` entries past the lock TTL: pid-DEAD or unparsable `.lck` owner payloads, plus legacy proper-lockfile `*.lock.lock` directories |
| `orphaned_bak` | `*.bak` files under `.swarm` with no sibling canonical file (a `.bak` beside its canonical file is the intentional full-auto backup pattern) |
| `memory_same_id_divergences` | Only when `.swarm/memory-link.json` exists: same-id rows of the versioned JSONL family members whose version/updated (recency) fields differ between the linked cohort store and the local store. Row identity, versioned membership, and the recency comparison all come from the migration engine's exported helpers, so the report cannot drift from merge semantics. Not linked → 0 with a `not linked` note |

`integrity_issues_total:` is the sum of the **actionable** category counts only.

**Report-only semantics (`stale_locks`):** a `.lck` whose owner pid is ALIVE
past the TTL is listed with a `(report-only: live owner pid — manual recovery;
never auto-removed)` note and is deliberately **not counted** toward
`integrity_issues_total`. This is the PID-reuse corner of the #2967 lock
substrate: no time window ever converts a live pid into a dead classification,
so the report can never motivate breaking a live owner. Automatic recovery of
that corner resumes when the pid exits; until then removal is a manual operator
action. Disclosed deviation per fix plan 05 v8 §1.1 (critic round 6, item 2).

## Crash-consistency fsync policy

Which durable file classes fsync before their atomic rename, and why. The
governing rule at the end of this section applies to every change of these
cells.

| File class | Durability requirement | fsync-before-rename |
|------------|------------------------|---------------------|
| Plan ledger append (`.swarm/plan-ledger.jsonl`, `file_shadow`) | A published ledger is never partially written; losing the very last rename on power loss is tolerated (the prior canonical file is intact) | **ON** — `writeFileFsyncedThenRename` (`src/plan/ledger.ts`); the containing-directory fsync is deliberately omitted (see that function's comment) |
| Events append (`.swarm/events.jsonl`) | Append-only event stream; a torn tail is *tolerated and detected* (`events_torn_tail` above) | **OFF** — plain append through the core-events seam |
| Full-Auto state (`.swarm/full-auto-state.json`) | Durable fail-closed control state; a crash mid-write must not truncate the canonical file | **ON** — `tmp → fsync → rename` (`src/full-auto/state.ts`; pre-existing) |
| Plan projections (`plan.json` / `plan.md`) | Derived from the authoritative ledger; rebuildable by replay on hash mismatch | **ON** — the canonical writer fsyncs the temp before rename (`src/utils/atomic-write.ts`), and the plan.json rebuild path fsyncs explicitly (`src/plan/manager.ts:2387`) |
| OTLP spool + state (`src/observability/otlp-exporter.ts`) | Best-effort telemetry; write failures preserve replay and are accounted per record | **OFF** — rename-retry without fsync |

**Rule — flipping any class to fsync-on requires a Windows cold-filesystem
latency measurement recorded in the flipping PR.** The repro-704 lesson
(AGENTS.md invariant 1): `fsync` on a cold Windows filesystem can be several
times more expensive than on warm POSIX CI, and every awaited write's latency
counts toward the init deadline even when it is wrapped in a timeout. An fsync
flip that passes on Linux CI does not prove Windows. The measurement (before
vs after, on a cold FS) must appear in the PR description next to the invariant
audit.

**The #2967/#2969 branch changes no fsync behavior** — this section documents
the policy as-is; the store integrity report above is a read-only audit of
exactly these file classes' crash residue.

## Plan file locking

Both `update_task_status` and `phase_complete` take a hard lock on `plan.json` before they write. When the lock is still held after the bounded acquire loop, the call returns `success: false` and the guarded plan change is not committed. Both tools load the plan before they take the lock, and that load can repair derived projections, so a blocked call is not guaranteed to leave every file untouched. The lock implementation is in `src/parallel/file-locks.ts`. [architecture.md](architecture.md#file-locking-for-concurrent-write-safety) describes the same mechanism from the control-model side.

### Mechanism

- A lock is an exclusive-create (`wx`) `<sha256>.lck` file under the locks directory. It holds an owner payload with the owner pid, a nonce, the agent name, and the task ID.
- An acquire makes up to 5 attempts with a short backoff of 10 ms to 80 ms between attempts.
- An acquire breaks only a lock whose owner pid is provably dead. A lock whose owner process is still alive is never removed because of its age. All agents run inside the same plugin process, so they share one pid.
- Release is identity-fenced: a lock is unlinked only by its owner.
- The payload records the agent name and task ID, but a contended acquire returns only `{ acquired: false }` without the holder. The error message therefore cannot name the holder and always reads "another agent (task: unknown)".

### Protected files

| File | Tool | Lock key |
|------|------|----------|
| `.swarm/plan.json` | `update_task_status` | `plan.json` |
| `.swarm/plan.json` | `phase_complete` | `plan.json` |

### `update_task_status`

When two calls contend for `plan.json`, one acquires the lock first, writes, and releases it. The other call normally retries internally (up to 5 attempts with a 10 ms to 80 ms backoff); if a legacy lock is held, it fails at once without retrying. If the holder releases within that window, the second call acquires the lock and also succeeds, one after the other. If the lock is still held after the last attempt, the call returns `success: false` with retry guidance in `recovery_guidance`:

```json
{
  "success": false,
  "message": "Task status write blocked: plan.json is locked by another agent (task: unknown)",
  "errors": ["Concurrent plan write detected — retry after the current write completes"],
  "recovery_guidance": "Wait a moment and retry update_task_status. A lock held by a running process never expires; a lock whose owner process has exited is normally broken automatically (up to 5 minutes after a recent break attempt), and an empty, unreadable or malformed lock file is broken automatically once it is more than 5 minutes old."
}
```

The caller should retry after a short delay.

### `phase_complete`

`phase_complete` acquires the `plan.json` lock before it commits the phase transition (`src/tools/phase-complete.ts`). When another writer holds the lock:

1. No phase transition or completion event is committed.
2. The call returns `success: false` with `reason: "PHASE_COMMIT_LOCKED"` and `recovery: { kind: "retry", action: "phase_complete" }`.
3. A filesystem error while acquiring the lock returns `reason: "PHASE_COMMIT_LOCK_ERROR"` instead.

The `events.jsonl` completion event is appended after the phase transition commits and the `plan.json` lock is released. The append takes its own event-store lock and fails with `CORE_EVENT_STORE_LOCKED` on contention. A failed append does not undo the phase transition; it is reported as a warning in the `phase_complete` result.

### Recovery

- If a lock-holding process crashes, a later acquire breaks the lock once the owner pid is provably dead.
- A lock file that is empty, unreadable, or malformed (for example, left by a crash before the owner was written) is broken on a later acquire once it is more than 5 minutes old.
- A lock whose owner pid is alive is never expired by age, so a hung but still running holder keeps the lock until it releases it or the process exits.
- Beyond the internal 5-attempt acquire loop, Swarm does not retry on contention. The architect receives the error and decides when to retry.

## Quick Reference

| Operation | Command / Trigger |
|-----------|-------------------|
| Save plan | Automatic on plan changes |
| Export checkpoint | `/swarm close`, `save_plan`, `phase_complete` |
| Import checkpoint | `importCheckpoint()` function |
| Rebuild from ledger | Automatic on hash mismatch |
| View ledger | `cat .swarm/plan-ledger.jsonl` |
| Store integrity report (read-only audit) | `/swarm config doctor --integrity` |
| Set execution profile | `save_plan` with `execution_profile` field |
| Lock execution profile | `save_plan` with `execution_profile.locked: true` |
| View worktree lanes | `/swarm lanes [--json]` |
| Inspect / repair an open epic (Epic Mode) | `/swarm epic status [--repair-refs]` |
| Recover orphaned worktrees | Automatic on session start (see [Recovery Runbook](troubleshooting/recovery-guide.md)) |

## See also

- [Restart reconciliation — durable policy vs ephemeral authority](restart-reconciliation.md)
  (issue #2668): the restart-boundary field classification, owner-named
  reconciliation for interrupted executions, and the restart/inspect runbook.
