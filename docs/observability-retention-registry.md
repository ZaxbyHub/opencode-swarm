# Retention and Read-Amplification Registry

Issue: #2036. This is PR 08 of 23 in the observability sequence (#2029–#2051),
the documentation/policy gate that ratifies the complete retention and
read-amplification matrix for every durable stream under `.swarm/` and the
platform-data roots. It blocks PRs 09–23 until every row below carries an
owner-approved final disposition.

**The canonical, field-complete record is machine-readable** (registry data schema version: `RETENTION_REGISTRY_SCHEMA_VERSION`, currently 1, exported alongside the rows)**:**
`scripts/retention-registry.data.ts` (`RETENTION_REGISTRY`). Every row there
carries ALL issue-required columns — path grammar, canonical root, writer
symbols, reader symbols, schema/version, state class, privacy class,
byte/age/count limits with global-vs-per-trigger/per-key scope, read byte
bound with sync/async behavior, lock/concurrency model, crash behavior,
close/archive/reset policy, legacy compatibility, health signal, owner, and
final disposition. The CI gate `bun run check:retention`
(`scripts/check-retention-registry.ts`) enforces: every durable-writing
module under `src/` is registered (or on the explicit plumbing exemption
list), every disposition is one of the three allowed kinds with a resolvable
citation, and every row id appears in this document as a backtick-wrapped
slug. This document renders the matrix per category and records the evidence.
**Provenance and canonicity:** the tables below are a hand-maintained
rendering of the data module — no committed generator exists; when a row
changes, update the matching table cell by hand. The mechanically enforced
doc↔data contract is row-id presence, NOT table-cell equality; the data
module is canonical wherever the two disagree.

Companion documents: `docs/observability-event-contract.md` (the 17-store
producer/consumer matrix at correlation granularity, PR 01) and
`docs/engineering-invariants.md` (the #2036 invariant entry). Sequence
context: parents #1823/#2025; amendment issue #2309 (residual unowned
streams).

---

## Method (how this registry was built)

Base tree `main` @ `79fbf3ae` (PRs 01–07, #2029–#2035, merged); citations
were verified against the source tree during the gate's localization passes
(8 parallel subsystem lanes + a gap lane + main-thread conflict resolution)
and re-verified through independent review — including every "no reader"
claim, one of which was corrected during review. The writer universe was enumerated mechanically (Appendix A)
and cross-checked against PR 07's `WRITER_CLASSIFICATION`
(`src/utils/atomic-write.ts:358-450`). Dispositions were validated against the
open issues' own "independently verified cause" sections — the sequence issues
(#2037–#2042, #2046) confirm the same root causes independently.

## Legends

- **State class** — `authoritative` (the record IS the domain fact),
  `operational` (telemetry/diagnostic signal), `derived-rebuildable`
  (projection of authoritative state or rebuildable cache),
  `governed-content` (knowledge/evidence artifacts under retention governance).
- **Privacy class** — `metadata` (structured/discriminator-only records: ids,
  counters, event kinds, timing — no free-text payload), `content` (streams
  whose primary payload is free text: lessons, reports, skills, messages,
  agent work product), `mixed` (both). The line is the payload, not the file
  type: an insight candidate awaiting promotion carries the same lesson bytes
  the knowledge store does, so the feeder queue is `content` exactly like its
  destination (issue #2036 scenario 5 forbids reclassifying content as
  metadata to sample it freely).
- **Limit scope** — `global` (one ceiling for the whole store),
  `per-trigger` (bounded only per invocation), `per-key` (per task/skill/file
  etc. — **must also declare `writeLimits.keyspaceBound`**, see the keyspace
  rule below), `session-scoped` (bounded by the close/finalize lifecycle),
  `none` (verified unbounded → always a fix-in-issue row).
- **Keyspace bound** (`writeLimits.keyspaceBound`) — for `per-key` rows, what
  makes the *set of keys* finite, with a `path:line` citation. Optional on the
  TypeScript type because it is meaningless for the other scopes; **required by
  the gate** for every `per-key` row whose disposition is not `fix-in-issue`.
- **Direct-file exemption** (`directFileExemption`, issue #2483 ratchet rung 1)
  — for rows with state class `authoritative` whose path grammar is a
  direct-file store (does not route through `swarm.db`): a reviewed reason
  restating the row's own durability justification, plus the issue under which
  it was reviewed. **Required by the gate** for every authoritative
  direct-file row; new authoritative stores belong in `swarm.db` unless a
  reviewed reason exempts them. Rendered in the Disposition column below as
  "direct-file exemption (#NNNN)".
- **Disposition** (issue #2036 rule — no owner waiver):
  - **fix in #NNNN** — a linked implementation issue in the sequence, or the
    sequence-amendment issue #2309 opened under #2036's amendment clause;
  - **retain by design** — cites the authoritative durability/lifecycle
    requirement plus the bounded reader/close proof;
  - **not a defect** — cites the source proof (bounded queue, batch-scoped
    artifact, or hard byte bound).
  - `defer` / `TBD` / `unknown` / "future issue" are not completed rows; the
    check rejects them.

## The three-way rule for full-file readers (acceptance criterion)

Every current full-file reader in the registry satisfies exactly one of:
(1) a **hard source-proven byte bound** — e.g. telemetry rotation caps both
generations at ≤20 MiB; `skill-usage` is now a hard global byte/age/count
bound (`SKILL_USAGE_LIMITS`, issue #2038) backed by the authoritative
`skill-usage-pending` sidecar, not a FIFO cap; changelog/knowledge lists are
FIFO-capped;
(2) a **linked fix PR** — #2039 (events), #2040 (shell-audit), #2037
(context-telemetry), #2041 (PRM), #2042 (subscriptions);
(3) an **authoritative lifecycle rationale** — plan-ledger replay, receipts-v2
queries, evaluation-store integrity reads, memory-store loads (all
cap-bounded or authoritative-by-contract).
No correctness state is classified as sampleable operational telemetry, and no
content-bearing stream is reclassified as metadata (privacy classes are
recorded per row in the data module).

## The keyspace rule for `per-key` limits (issue #2038 recurrence guardrail)

**The defect class.** A retention policy scoped *per key* was mistaken for a
global bound. A per-key cap bounds each key's history but **not the store**:
steady-state size is `O(distinct-keys × per-key-cap)`, which is a ceiling only
when the *keyspace* is finite. In issue #2038 the keyspace was `skillPath` —
one key per distinct skill name, with no limit on how many exist — so a
500-entry-per-skill prune produced growth with no ceiling. The row passed CI
because the gate constrained only `scope: 'none'` and said nothing whatsoever
about `per-key`.

**The rule.** A row with `writeLimits.scope === 'per-key'` whose disposition is
**not** `fix-in-issue` MUST declare `writeLimits.keyspaceBound`. The value names
what makes the keyspace finite and cites `path:line` evidence. A keyspace is
finite iff **either**

1. the key domain is a **closed set** — a TypeScript enum/union, or an index
   bounded by a max-concurrency constant; **or**
2. something **deletes keys** and that deleter's trigger is **global**, not
   per-key.

A per-key cap is never an answer to this field — it is the thing the field
exists to qualify. `fix-in-issue` rows are exempt: they already declare the
stream a defect under a named owning issue, so there is nothing to whitewash.

**The gate rejects two failures**, both in `collectKeyspaceBoundErrors`
(`scripts/check-retention-registry.ts`), and both name #2038 in the message:

- the field is **missing or empty** on a non-`fix-in-issue` `per-key` row; or
- the field is present but **declares the keyspace not finite** (matching
  `unbounded`, `no … ceiling`, `nothing deletes/reaps/removes/prunes`) while the
  disposition still claims the stream is fine. Admitting the defect in prose is
  not a way to keep a `not-a-defect` disposition — such a row must become
  `fix-in-issue`. The `skill-changelogs` row is the reference example of that
  admission carried honestly, under #2309.

`keyspaceBound` is also swept for the no-owner-waiver strings (`TBD`, `defer`,
`unknown`, "future issue") and its cited paths are rot-checked like every other
citation.

**Why a CI check and not a stronger rung.** The obligation is a *conjunction*
across sibling fields — `writeLimits.scope === 'per-key'` **and**
`disposition.kind !== 'fix-in-issue'` — and `disposition` is a sibling of
`writeLimits`, not a member of it, so no discriminated union on `scope` can
express it; narrowing `scope` alone would force the field onto the
`fix-in-issue` rows the rule deliberately exempts. A type can also require
presence but check neither non-emptiness nor whether the prose answers the
question (`keyspaceBound: ''` typechecks). A lint rule is the wrong tool: this
is a cross-field semantic property of one project data file, keyed on values
rather than code shape. And there is no runtime rung — the registry lives under
`scripts/` and is deliberately never loaded by the plugin (AGENTS.md invariants
1 and 2). A CI check over the data artifact is the strongest available rung, and
it is the same rung the sibling `scope: 'none'` rule already occupies.

**Applying the rule to the existing registry found two live instances of the
#2038 class**, both previously carrying a `not-a-defect` disposition whose only
proof was a per-key cap. Both were filed `fix-in-issue` under #2309 and kept
their `keyspaceBound` fields as the source evidence; **issue #2483 closed both
gaps** and both rows are back to `not-a-defect` with compliant keyspace bounds:

- `test-history` (`.swarm/cache/test-history.jsonl`) — the #2038 evidence: a
  per-key FIFO of 20 over a `(testFile, testName)` key that re-emitted the
  newest 20 of *every* key, evicting no key ever. #2483 closed it with the
  GLOBAL caps `MAX_TEST_HISTORY_ENTRIES` 5000 + `MAX_TEST_HISTORY_KEYS` 1000
  enforced in the read-prune-write pass on every append
  (`src/test-impact/history-store.ts`).
- `pr-feedback-event-queues` (`.swarm/pr-feedback-events/{session-stem}.json`
  plus its `.meta.json` sidecar)
  — the #2038 evidence: one file per session id with the 200-session FIFO
  evicting only from an in-process `Map`. #2483 closed it with the retention
  sweep's `pr-feedback-events` family (30 d age-prune,
  `src/retention/sweep.ts`).

They had been filed under #2309 because it owned this exact shape for
`skill-changelogs`; #2483 also closed that verify item with the global entry
ceiling `MAX_SKILL_CHANGELOG_GLOBAL_ENTRIES` (10000, enforced on every append).
**The recurrence hatch is closed too**: the checker's `RESOLVED_SCOPE_ISSUES`
rung (issue #2483) rejects any new `fix-in-issue` disposition naming #2309,
#2045, #2046, #2047, #2048, or #2483 — pointing at a resolved umbrella no
longer passes.

## The close-lifecycle rule for `.swarm/` artifacts (issue #1534 recurrence guardrail)

**The defect class.** A durable `.swarm/` artifact whose *creation* is wired but
whose `/swarm close` *lifecycle* is not. Issue #1534 added `repo-memory.sqlite`
(a WAL-mode SQLite index) and three wirings were each nearly omitted:

- **(a)** the artifact is absent from `ARCHIVE_ARTIFACTS` /
  `ACTIVE_STATE_TO_CLEAN`, so `/swarm close` orphans it;
- **(b)** a SQLite artifact is archived by raw file copy instead of
  `archiveSqliteSnapshot` (VACUUM INTO) — not a transactionally consistent
  snapshot of a WAL-mode DB, so committed rows still in the `-wal` sidecar are
  lost and an in-flight writer can be captured mid-transaction;
- **(c)** the cached DB handle is not closed before `fs.unlink`, which fails
  with `EBUSY` **on Windows only** — invisible on a Linux CI host.

Before this rule the registry already forced every durable writer to have a
row, and each row declared a prose `closePolicy` — but nothing verified that a
row claiming "archived"/"cleaned" actually appeared in the close-stage arrays.

**The rule.** Every `project-swarm` row whose `pathGrammar` names a literal flat
`.swarm/<file>` MUST declare `closeArrayMembership` for that file, one of
`archive+clean` / `archive-only` / `clean-only` / `neither`. The value states
**array membership only** — deliberately, because that is what is mechanically
checkable; the prose `closePolicy` remains the place for narrative such as
"context.md is archived and separately rewritten to a stub". Conversely, every
artifact the close stages wire into either array must be declared by **exactly one**
row, or appear in the frozen `CLOSE_ARTIFACTS_WITHOUT_REGISTRY_ROW` allowlist
(which may only shrink).

**The gate**, `collectCloseLifecycleCoherenceErrors`
(`scripts/check-retention-registry.ts`), parses the real arrays and dispatch
sites out of `src/commands/close/{constants,archive-stage,clean-stage}.ts` via `scripts/close-lifecycle-facts.ts` and
rejects:

- a declaration that disagrees with the close stages (sub-defect **a**);
- an archived `.db`/`.sqlite`/`.sqlite3` artifact outside the
  `archiveSqliteSnapshot` dispatch condition (sub-defect **b**);
- a cleaned SQLite artifact with no `closeXxx(...)` handle-close guard before
  the unlink in `runCleanStage` (sub-defect **c**);
- a close-stage artifact no row declares, or that two rows declare;
- a `project-swarm` row whose `pathGrammar` does not start with `.swarm/`
  (which would silently exempt it), unless listed in
  `PROJECT_SWARM_ROWS_WITH_INDIRECT_ROOT`;
- a declared flat `.swarm/` SQLite artifact whose membership is anything other
  than `archive+clean`, unless listed in the frozen (today empty)
  `SQLITE_ARTIFACTS_EXEMPT_FROM_ARCHIVE_CLEAN` map with a reason. Without this
  last rule an author could reintroduce sub-defect **(a)** verbatim by
  declaring a new `.swarm/*.sqlite` as `neither`: the declaration would match
  the close stages, and the VACUUM-INTO and handle-close rules would never fire because
  they key on real array membership. A WAL-mode database orphaned across
  `/swarm close` must be an explicit, reviewed exception — never a quiet
  `neither`.

**Fail-closed, never vacuous.** Every fact is parsed from source, so parser rot
would otherwise yield a silently green run. Unparsed array entries and
unresolvable identifiers become errors rather than dropped artifacts, and the
gate additionally requires both arrays to be non-empty and `swarm.db` to appear
in *both* SQLite sets — facts true independently of any artifact a given change
adds. `tests/unit/scripts/check-retention-close-lifecycle.test.ts` drives the
collectors with synthetic close-stage source for each sub-defect.

**Why the CI-check rung.** `tsconfig.json` is a single config with
`include: ["src/**/*"]` and no CI step runs `tsc` over `scripts/`, so a required
field on `RetentionRow` would be enforced by zero gates. Even with a `scripts/`
tsconfig a type could require the field's *presence* but never that its value
*matches* the close stages, which is the whole invariant — the type rung is a
complement, not a substitute. Biome's configured scope is `src/**` and
`tests/**`, and the property is cross-artifact semantics keyed on data values
rather than code shape. And the registry is build-time
documentation-as-data under `scripts/`, deliberately never loaded by the plugin
(AGENTS.md invariants 1 and 2), so there is no runtime in which to assert it.

---

## Close/reset/archive reconciliation (acceptance criterion)

`/swarm close` (finalize) semantics are recorded per row. The reconciled sets
(read from `src/commands/close/constants.ts` on the gate tree): `ARCHIVE_ARTIFACTS`
(:16-95 — including `repo-graph.fingerprint.json` :42 and
`epic-state.json`/`turbo-state.json` :441-442, #2483 additions),
`ACTIVE_STATE_TO_CLEAN` (:150-195 — fingerprint :166, epic-state/turbo-state
:189-190), `ACTIVE_STATE_DIRS_TO_CLEAN` (:253-269 — coder-settlements,
council, evidence, session, scopes, spec-archive, task-repairs, task-terminals,
plus the #2483 additions `runs`/`epic` :267-268), dynamic artifacts
(post-mortem-*.md; drift-report-phase-*.json; config-backup-*; plan-ledger
siblings; SWARM_PLAN checkpoints), deliberate exclusions (locks/;
knowledge.jsonl archived-not-cleaned; swarm.db -wal/-shm removed post-unlink by
`removeSqliteSidecarsAfterClose`, #2483 reversing #1692). Nothing in this
registry is simultaneously "deleted" and "needed for recovery": every
destructive path has a preservation mechanism — close archives before cleaning
(archive-first guard), reset-session backs up to `.swarm/reset-backups/`
(retention 5), ledger truncation archives the original before replacement,
residue and receipt tails are quarantined with rollback, and the retention
sweep (`src/retention/sweep.ts`, #2483) owns the 30 d keyspace families listed
per row.

---

## The registry

### Category 1 — Core telemetry and event streams (7 rows)

| Row id | Path grammar | State class | Write limit (scope) | Read bound | Close policy | Disposition → owner |
|---|---|---|---|---|---|---|
| `telemetry-jsonl` | .swarm/telemetry.jsonl (+ single rotated .1) | operational | ROTATION_CHECK_INTERVAL=50 emits; rotate at 10 MiB (rotateTelemetryIfNeeded maxBytes, src… (global) | full-file: ≤ 2×10 MiB — both readers full-read but the rotation i… | archived+cleaned — flush (`src/commands/close/archive-stage.ts:155-166`), ARCHIVE_ARTI… | retain by design — #2051 (legacy-path retirement/migration owner); this gate (ratification) |
| `events-jsonl` | .swarm/events.jsonl | operational | CORE_EVENT_LIMITS: ACTIVE_MAX_BYTES=2 MiB / ACTIVE_MAX_ENTRIES=20k / AGE_MAX_MS=7d on the retained window (authority set exempt — indexed); compact pass 512 KiB; checkInterval 25 (global) | manifest+retained-window (tail-bounded): READ_MAX_BYTES=3 MiB, manifest-stripped, coverage disclosed; lifetime counts from the manifest header | finalized validated cut (finalizeCoreEventsForClose) then archived+cleaned together with events-authority-index.json | retain by design — #2039 (shipped PR) |
| `events-authority-index` | .swarm/events-authority-index.json | authoritative | AUTHORITY_INDEX_MAX_ENTRIES=20k FIFO (~2 MiB worst case); eviction counted + disclosed via core_events_health (global) | indexed: whole-file JSON read of the capped index; misses fall back to the bounded retained-window scan | archived+cleaned together with events.jsonl (same boundary as the WAL dirs it dedupes for) | retain by design — #2039 (shipped PR); direct-file exemption (#2039) |
| `context-telemetry` | .swarm/context-telemetry.jsonl | operational | ACTIVE_MAX_BYTES=256KiB / ACTIVE_MAX_ENTRIES=10k / AGE_MAX_MS=30d on the retained raw window; lifetime folded aggregate in the manifest header (global) | manifest+retained-window: bounded — READ_MAX_BYTES=280KiB, independent of total history | archived as a validated cut — finalizeContextTelemetry before copy, ARCHIVE_ARTIFACTS (`src/commands/close/archive-stage.ts:155-184`); NOT cleaned (persists; compaction is retention) | retain by design — #2037 (shipped PR) |
| `skill-usage` | .swarm/skill-usage.jsonl | derived-rebuildable | HARD GLOBAL: SKILL_USAGE_LIMITS maxEntries=5,000/maxBytes=1.5MiB/maxAgeMs=90d, floorPerSkill=20 (global) | mixed full-file + tail: full readers bounded at readMaxBytes=1,677,722 B (truncatedRead reported); tail 64 KiB | untouched — persists across sessions | retain by design — #2038 (implemented) |
| `skill-usage-pending` | .swarm/skill-usage-pending.json | authoritative | queueMaxRecords=5,000/queueMaxBytes=512KiB/maxAgeMs=90d/maxAttempts=5 (global) | indexed: single JSON doc bounded at readMaxBytes=1,677,722 B; oversized reads quarantined | untouched — persists across sessions | retain by design — #2038 (implemented); direct-file exemption (#2038) |
| `observability-cohorts` | .swarm/observability/cohorts/<epoch-ms>-<12-hex>.json | derived-rebuildable | FIFO 20 files (COHORT_MANIFEST_RETENTION, src/services/task-cohort.ts:209); one bounded JSON per snapshot (global) | indexed: single-file reads by exact content-addressed name (sync) | untouched — provenance evidence outlives the session; FIFO is the only removal path | retain by design — #2676 (frozen cohort manifests; report renders from the in-memory snapshot) |

### Category 2 — Background delegation, PR monitor/feedback, lane sidecars (22 rows)

| Row id | Path grammar | State class | Write limit (scope) | Read bound | Close policy | Disposition → owner |
|---|---|---|---|---|---|---|
| `background-delegations-ledger` | .swarm/background-delegations.jsonl (+ .checkpoint.json + .manifest.j… | authoritative | compaction high-water 1 MiB / low 256 KiB (:162-163); MAX_RECOVERY_LEDGER_BYTES 4 MiB, 64 MiB for a marked projection of the rows; MAX_…; no checkpoint while the kept records do not fit in one (#4204); new delegations are refused at 4,096 rows, updates of recorded ones are not (global) | indexed (checkpoint+tail) with full-fold fallback: legacy/tail reads hard-bounded at 4 MiB (MAX_RECOVERY_… | archived-only — ARCHIVE_ARTIFACTS (`src/commands/close/constants.ts:70-78`); … | not a defect — #2034 (merged); direct-file exemption (#2034) |
| `background-delegations-health` | .swarm/background-delegations-health.json | derived-rebuildable | bounded by described data (checkpoint/ledger bounds above) (global) | indexed: single small JSON artifact | archived-only — ARCHIVE_ARTIFACTS (`src/commands/close/constants.ts:75-78`), not … | not a defect — #2034 (merged) |
| `learning-health-artifact` | .swarm/learning-health.json | derived-rebuildable | ≤64 scopes/alarm × 8 alarms compact counters + ≤100-transition ring; no fact lists persisted (global) | indexed: single small JSON artifact (async) | not archived or cleaned — operational health artifact; deletion loses visibility only | not a defect — #2044 |
| `background-delegations-fallback` | .swarm/background-delegation-fallback/*.json + .swarm/background-code… | authoritative | MAX_LIVE_BACKGROUND_FALLBACKS 256 (:131); per-file 1 MiB (:153); reservations ≤256 entries … (global) | directory-scan: ≤256 files × 1 MiB | untouched (cross-session recovery state) | not a defect — #2034 (merged); direct-file exemption (#2034) |
| `background-pending-completions` | .swarm/pending-completions/*.json | operational | MAX_PENDING_COMPLETIONS 64 entries (at capacity the capture reaps corrupt files and entries parked >24 h away from the capture instant, then refuses; attempt-exhausted entries are never reaped for being exhausted, but at capacity those parked more than 24 h away, in either direction, are reaped like any other); text ≤131 072 chars schema bound (~20 000-char body after v2 truncation); reason ≤256; attempts saturate at 5; no-row TTL 15 min; capture lock wait ≤2 s; a live entry exempts its row from the stale sweep for ≤24 h (global) | directory-scan: ≤256 files read per scan (normally ≤64) | bounded, not self-emptying — removed when applied / applied-elsewhere (real terminal, even after a post-claim stale flip) / superseded (synthetic stale terminal, or no terminal result) / no-row-expired / corrupt-discarded / stale-reaped (store full only: parked >24 h away, absolute distance, #4199); retained (exhausted audited once at 5 attempts) while the row store is unreadable or application keeps failing against a live row, and an exhausted or >24 h entry stops shielding its row from the stale sweep; reconcile removals and refused captures audited as `pending_completion` core events (the observer's live-claim cleanup is not audited) | not a defect — #4094; capacity max-age reap #4199 |
| `pr-monitor-subscriptions` | .swarm/pr-monitor/subscriptions.checkpoint.json (+ bounded subscriptions.audit.jsonl; legacy subscriptions.jsonl absorbed→archived→TTL-deleted) | operational | live cap: explicit maxSubscriptions (config default 20/max 100) + store net 20 (PR_SUBSCRIPTION_LIMITS); terminals 60→30 + 30 d age; audit 500/128 KiB→250/64 KiB with ≤128 KiB tail reads; checkpoint pressure-guard 256 KiB + HARD read guards (512-record / 1 MiB ceiling → quarantine+recovery); legacy source ≤64 MiB, migration ≤8 MiB/mutation (over-limit refused before mutation + reported) (per-project-store) | indexed: bounded checkpoint read (live-set sized); legacy tail fold only while pending/changed | untouched (compaction + archive TTL own reaping) | retain by design — #2042 (bounded checkpoint store shipped) |
| `pr-feedback-event-queues` | .swarm/pr-feedback-events/{session-stem}.json (+ .meta.json, .lock) | operational | MAX_PR_FEEDBACK_MONITOR_EVENTS 20 per queue (:14); MAX_QUEUE_BYTES 512 KiB per file (:15); retention sweep pr-feedback-events 30 d (per-key; keyspace finite by the 30 d sweep reaper) | indexed: ≤512 KiB hard read bound | untouched — the 30 d sweep owns the queue-file reap | not a defect — #2483 |
| `pr-feedback-commit-message-files` | `<os.tmpdir()>/swarm-pr-feedback-commit-msg/{sanitized-sessionID}-{sha256(message)[:16]}.txt` | operational | ≤8192 chars per message (whitespace-only/NUL refused); one file per (sanitized session, message digest); pruneStaleMessageFiles 24 h TTL walk on every authoring call (per-key; keyspace finite by the 24 h TTL reaper) | write-only: never read back by the plugin; handed off by path to `git commit -F` | untouched — OS temp directory, outside close scope; the 24 h TTL prune owns the reap | not a defect — #3315 |
| `lane-results-outputs` | .swarm/lane-results/{batchDigest}/{laneDigest}/{outputDigest}.json + … | governed-content | MAX_LANE_OUTPUT_STORED_BYTES 10 MiB PER-FILE (lane-output-store.ts:15, degraded beyond); retention sweep lane-results 30 d + keep-newest-100 (per-key; keyspace finite by the age+count reaper) | indexed: per-artifact 10 MiB write ceiling; candidates full-par… | untouched by close — the sweep owns the 30 d / newest-100 batch reap | not a defect — #2483 |
| `lane-delivery-cache` | .swarm/lane-delivery-cache.json | operational | MAX_DELIVERED_LANE_OUTPUT_KEYS 1024 (:35); MAX_TRACKED_SESSIONS 16 (:36); MAX_TRACKED_DIR… (global) | indexed: single bounded JSON | untouched | not a defect — this-gate |
| `lane-receipt-recovery-cursor` | .swarm/lane-receipt-recovery-cursor.json | operational | single fixed-shape `{updatedAt, correlationId}` object rewritten per advancing recovery pass; no accumulation (global) | indexed: single bounded JSON (validated read, fail-open to null) | untouched — loss/staleness degrades to ledger-idempotent replay rework only | not a defect — #2045 |
| `stage-b-dispatch-bindings` | .swarm/stage-b-dispatch-bindings/<sha256(sessionID).slice(0,24)>/<callID>.json | operational | per-session-dir file cap 128 enforced at every write; 128-session-dir LRU ceiling enforced on overflow; empty session dirs GC’d on prune (in-flight .tmp guarded); 24h TTL prune also collects crashed .tmp; both path components validated single segments (global) | indexed: single bounded JSON ≤64KB, identity+TTL+shape-validated fail-closed read | untouched by close — fencing tokens outlive the session they fence; reset clears the tree, reset-session the session subtree | retain-by-design — #2829 |
| `live-lane-owners` | .swarm/live-lane-owners.json | operational | MAX_LIVE_LANE_OWNERS=256 entries + 128 KiB serialized, drop-oldest on both axes (global) | indexed: single bounded JSON read per call plus GC-on-read (lane path gone or 24h claim window passed => reaped) | untouched by close — live lanes must survive; records cleared by removeWorktree or GC | not a defect — #2527 |
| `pending-purge` | .swarm/pending-purge.json | operational | single fixed-shape record, 15-minute TTL, single slot — no accumulation axis (global) | indexed: single small JSON read per validation; expired reads as absent | untouched — a pending confirmation dying with the session is the safe direction | not a defect — #2527 |
| `dead-lane-reclaims` | .swarm/dead-lane-reclaims.json | operational | 512 entries / 256 KiB serialized, drop-oldest on both axes (:36-37,:116-128) (global) | full-file: single ≤256 KiB JSON, read once per record and once per startup reclaim pass | untouched — a pending record must survive close so the next start's init-orphan-recovery reclaims the stranded lane | not a defect — #2599 |
| `workspace-snapshot-digest` | .swarm/workspace-snapshot.digest | derived-rebuildable | single 65-byte advisory marker (one sha256 hex line), atomically overwritten per capture; write skipped entirely when the digest is unchanged (global) | line-bounded: single 65-byte marker read once per capture | untouched — close sweep lands in a sibling fix of the same issue | not a defect — #2472 |
| `pr-review-reentry-authorizations` | .swarm/pr-review/reentry-authorizations/{session-stem}.json (+ .lock) | operational | ≤8 unconsumed / ≤32 persisted per session, pruned on write; 10-min TTL; file ≤64 KiB; 30 d sweep on the shadow files (per-key; keyspace finite by the 30 d reaper, authority stays in swarm.db) | indexed: single session file, 64 KiB hard read bound | untouched by close — the 30 d sweep owns the shadow-file reap | not a defect — #2483 |
| `pr-review-run-artifacts` | .swarm/pr-review/{run_id}/{findings.jsonl, feedback-handoff.json, trigger-eval.json, run-reservation.json, coverage-disclosure.json, submission-payload.json, post-abort-export.json, replay-identity.json, replay-identity.handoff.claim} + .swarm/pr-review/replay-identity.salt (project-scoped, #3844) + .swarm/pr-review/route-receipts/{encoded-session}--{encoded-task}.json or `sha256_<pair-hex>.json` when the complete basename would exceed 255 bytes (each identity is UTF-8/base64url encoded with `-` mapped to `~`; components over 180 characters use deterministic `sha256_<hex>`, and the pair fallback hashes the identity tuple) | governed-content | per-run: findings ≤1000 records/call + 10 MiB read guard; route receipts ≤64 KiB/file; coverage-disclosure.json ≤4 KiB; post-abort-export.json ≤ findings cap + 24 MiB margin with a typed artifact-too-large refusal; the project-scoped replay-identity.salt and the per-run replay-identity.{handoff}.claim are 65 bytes each and the replay-identity.json sidecar is a JSON map of 64-hex fingerprints; run directories and each route-receipt file age-prune independently at 30 d | line-bounded: 10 MiB findings read guard; run-reservation.json ≤16 KiB; trigger-eval.json ≤2 MiB; coverage-disclosure.json ≤4 KiB; route receipts 64 KiB hard read bound; the replay-identity salt and handoff claim are 65-byte fixed-size files and the replay-identity.json sidecar is a JSON map of 64-hex fingerprints, read with a plain unbounded readFileSync (writer-capped) | untouched by close — the 30 d sweep owns the run and route-receipt reap | not a defect — #2483 |
| `pr-review-workflow-gate-state` | .swarm/pr-workflow-gates/{session-stem}.json (+ .lock, .imported, .sqlite-projection) + .swarm/swarm.db coordination_state[pr-workflow.state:<session-stem>, state] (SQLite authority; JSON projection; session stem is sanitized slug+digest of sessionID) | authoritative | one bounded coordination_state row and one atomic JSON projection per workflow session; projection sidecars are bounded one-for-one (per-key; keyspace finite by the 30 d reaper) | indexed: one bounded coordination row plus one bounded session projection | Activation takes checkout-mutation then session-state locks; terminal clear takes the session-state lock only. JSON projections/sidecars are untouched by close — the 30 d sweep owns their lifecycle; the SQLite authority follows the swarm.db project-db archive+clean lifecycle; terminal gate deletion removes authority/projection while bounded pr_workflow_* core events remain separate audit history | not a defect — #2510 (historical implementation: #2385) |
| `status-artifacts` | .swarm/automation-status.json + .swarm/evidence-summary.json | operational | single rewritten snapshot (filename ≤255 chars :66) (global) | indexed: single small JSON | untouched | not a defect — this-gate |
| `dashboard-status` | .swarm/dashboard-status.json | operational | single rewritten 4-field snapshot (status/port/url/startedAt; capability token never persisted) (global) | indexed: single small JSON | rewritten to status=stopped on listener close; never deleted | not a defect — #2509 |
| `locks-dir` | .swarm/locks/{sha256}.lck owner-payload locks + .meta sidecars (+ legacy {sha256|.base64}.lock sentinels) | operational | LOCK_TIMEOUT_MS 5 min stale expiry; cleanupExpiredLocks sweep (:837-922) + fenced dead-owner break (feedback PRR-002/006) (global) | directory-scan: live locks only (expired filtered) | untouched — deliberately excluded from close (`src/commands/close/constants.ts:253-268` omits `locks`) | not a defect — #2035 (merged) |

### Category 3 — Evidence trajectories, PRM, insight, observability sink, postmortems, consensus, epic/turbo, #2486 training vault (18 rows)

| Row id | Path grammar | State class | Write limit (scope) | Read bound | Close policy | Disposition → owner |
|---|---|---|---|---|---|---|
| `task-evidence-trajectory` | .swarm/evidence/{taskId}/trajectory.jsonl | derived-rebuildable | max_lines (now prm-coupled, default 1000) PER-FILE enforced at write time; truncation keeps newest floor(max_lines/2) (:114-… (per-key) | full-file: ≤max_lines lines per file by write-side truncation | cleaned — evidence/ dir archived+cleaned (ACTIVE_STATE… | not a defect — this-gate |
| `prm-session-trajectories` | .swarm/trajectories/{sessionId}.jsonl (+ .meta.json checkpoint; transient .lock/*.tmp) | derived-rebuildable | ONE knob prm.max_trajectory_lines (default 1000) governs cache AND disk compaction (newest floor(maxLines/2)); sovereign byte ceiling max(64 KiB… (per-key) | tail-bounded-window: readMaxBytes 1 MiB (steps 64 KiB), coverage disclosed; never whole-file | untouched (bounded at write; age 7 d + count 200/dir sweep reaps) | retain by design — #2041 (shipped PR) |
| `prm-replays` | .swarm/replays/{sessionId}-{timestamp}.jsonl | operational | per-artifact 1 MiB byte cap at write (REPLAY_LIMITS; skip + one-time warn at cap); shared age 7 d + count 200/dir sweep (per-key) | write-only: n/a | untouched (age/count sweep only) | retain by design — #2041 (shipped PR) |
| `insight-candidates` | swarm.db table insight_candidate (#2480; legacy .swarm/insight-candidates.jsonl cold-archived .jsonl.imported) | operational | INSIGHT_PENDING_CAP 500 GLOBAL FIFO on pending rows + 7-day consumed-row DELETE retention (insight-candidate-store.ts) (global) | indexed: pending partial index, batch ≤20/trigger | untouched (bounded queue inside swarm.db; DB itself archived+cleaned by `project-db`) | not a defect — this-gate |
| `observability-events-sqlite` | swarm.db tables observability_event/sink_health/import (#2482): canonical-envelope query authority — listener sink via group-commit writer, 50k DELETE retention, deterministic legacy import (telemetry.jsonl never renamed), /swarm report reader | operational | MAX_OBSERVABILITY_EVENT_ROWS 50000 GLOBAL DELETE-oldest inside the append batch + 16 KiB per-payload cap (observability-event-store.ts) (global) | indexed: idx_obs_event_* filters; report queries LIMIT 5000, quarantined excluded | untouched (bounded tables inside swarm.db; DB itself archived+cleaned by `project-db`) | not a defect — this-gate |
| `postmortems` | .swarm/post-mortem-{planId}.md | governed-content | one bounded-input report per plan (inputs capped :38-43); idempotent dedup (per-key) | full-file: single report per plan | archived+cleaned — dynamic artifacts (`src/commands/close/archive-stage.ts:360-450`, `src/commands/close/clean-stage.ts:158-177`) | not a defect — this-gate |
| `knowledge-promotion-evidence` | .swarm/knowledge-promotion-evidence.jsonl | derived-rebuildable | MAX_PROMOTION_EVIDENCE_ENTRIES 2000 GLOBAL FIFO (:41,92-105) (global) | indexed: authoritative reader queries the receipt ledger (bound… | untouched (derived, bounded) | not a defect — this-gate |
| `epic-turbo-state` | .swarm/epic-state.json + .swarm/epic/{calibration.json,divergence.jso… (Epic v1 leftovers, no writer) | operational | no Epic v1 calibration/divergence writer since Epic v2 C6 + 30 d sweep + close wiring (global) | mixed full-file + tail: read once by the learning migration (calibration ≤4 MiB, divergence tail 16 MiB / ≤10 000 records) | archived+cleaned — epic-state.json + turbo-state.json in both arrays (`src/commands/close/constants.ts:50-54,187-190`); runs/ + epic/ dirs cleaned (`src/commands/close/constants.ts:253-268`); recovery/ owned by the 30 d sweep | not a defect — #2483 |
| `epic-lifecycle` | .swarm/epic/epic.json (sentinel) + .swarm/epic/reports/… + .swarm/epic/shaping.json (plan-shaping counter) + swarm.db `turbo.epic.lifecycle` row | operational | one lifecycle row per project + one sentinel + one report per closed epic + one shaping counter (global) | indexed: sentinel existsSync first; ≤8-row namespace read only when the sentinel exists | finalized as abandoned-by-swarm-close before the archive stage; .swarm/epic/ archived+cleaned | not a defect — this-gate |
| `epic-prior-reports` | .swarm/epic-prior/reports/<epicKey>-<stamp>.json (epic-report-v2; read by /swarm epic report) | operational | newest 50 kept on write + 365 d / 50-entry sweep (global) | indexed: one directory listing + one file (≤ 4 MiB) per /swarm epic report | untouched — survives /swarm close by design | not a defect — this-gate |
| `epic-learning` | .swarm/epic-prior/learning.json (project prior) + .swarm/epic/posterior.json (open epic) | operational | ≤2000 file statistics + ≤2000 co-write edges per state on every write and load; decay ×0.7 per epic close, 0.5^(days/60) on read; mergedEpics ≤50 (global) | indexed: one small JSON per level, ≤4 MiB read cap | prior untouched — survives /swarm close by design; posterior in .swarm/epic/ archived+cleaned after the finalization merged it | not a defect — this-gate |
| `lean-turbo-evidence` | .swarm/evidence/{phase}/lean-turbo/{laneId}.json + lean-turbo-phase.j… | governed-content | per-phase/per-lane artifacts; evidence/ dir archived+cleaned at close (session-scoped) | indexed: session-scoped evidence dir | cleaned — evidence/ dir lifecycle | not a defect — this-gate |
| `evidence-gate-artifacts` | .swarm/evidence/{phase}/{drift-verifier,hallucination-guard,mutation-… | governed-content | per-phase overwrite or bounded per-run artifacts; whole tree archived+cleaned at close (session-scoped) | indexed: single small JSON per gate | cleaned — evidence/ dir lifecycle | not a defect — this-gate |
| `drift-reports` | swarm.db table phase_report kind=curator_drift (#2480; legacy .swarm/drift-report-phase-{N}.json cold-archived .json.imported) | governed-content | one row per phase, PK(kind,phase) last-write-wins (session-scoped) | indexed: ordered per-phase rows via PK | rows archived+cleaned with swarm.db (`project-db` row); legacy files still archived+cleaned by the close dynamic regex | not a defect — this-gate |
| `doc-drift-signals` | swarm.db table phase_report kind=design_doc_drift (#2480; legacy .swarm/doc-drift-phase-{N}.json cold-archived .json.imported) | operational | one row per phase, PK(kind,phase); legacy .imported cold archives swept at 30 d (global) | indexed: per-phase rows via PK | untouched — accumulates in swarm.db | not a defect — #2483 |
| `training-vault` | .swarm/training/v1/ consent + vault + tombstones (governed content) | content | consent-clamped: 1 GiB / 250k records / 30 days ceilings; stop-not-evict; disk floor max(2 GiB, 10%) (global) | indexed: consent-gated; corrupt items quarantined | withdrawal empties records, tombstone durable, exports revoked | **implemented #2486** — #2486 |
| `training-exports` | .swarm/training/v1/exports/<id>/ deterministic bundles + manifests | content | max 20 exports / 1 GiB total / 30 days; identical re-export idempotent (global) | indexed: deterministic byte-identical bundles | REVOKED.json revocation manifests on withdrawal | **implemented #2486** — #2486 |
| `otlp-export-spool` | .swarm/otlp-export/ (spool.jsonl + state.json; opt-in, absent unless enabled) | operational | spoolMaxBytes (default 1 MiB) drop-oldest + spoolMaxAgeMs (default 24h) age sweep with terminal drop reasons; MAX_SPOOL_LINES_PER_FLUSH 2048; MAX_FLUSH_ITERATIONS 100 (global) | line-bounded: flush reads at most 2048 lines + health stat, sync | untouched — opt-in export state survives close | retain by design — #2485 |

### Category 4 — Guardrail audit, attestations, scope evidence (10 rows)

| Row id | Path grammar | State class | Write limit (scope) | Read bound | Close policy | Disposition → owner |
|---|---|---|---|---|---|---|
| `shell-audit` | .swarm/session/shell-audit.jsonl (+ transient .lock) | operational | SHELL_AUDIT_LIMITS: activeMaxBytes 1 MiB sovereign / securityMaxEntries 4,000 (typed, never age-folded) / allowedMaxEntries 2,000 + 72 h / compact 256 KiB/pass / maxLineBytes 64 KiB (global) | manifest+retained-window (tail-bounded): READ_MAX_BYTES=256 KiB, manifest-stripped, coverage disclosed; render capped at 200 entries | finalized validated cut (finalizeShellAuditForClose) before the session/ dir archive copy, then archived+cleaned; lock released by finalize | retain by design — #2040 (shipped PR) |
| `attestations` | .swarm/evidence/attestations.jsonl (+ attestation_rejected events in … | governed-content | one line per attestation decision; evidence/ dir archived+cleaned at close (session-scoped) | write-only: n/a | cleaned — evidence/ dir lifecycle | not a defect — this-gate |
| `scopes-family` | .swarm/scopes/{scope-{taskId}.json, binding-*.json, *.generation-lock… | authoritative | MAX_FILES_PER_SCOPE 10k (:87); MAX_SCOPE_BYTES 2 MiB (:89); MAX_BINDING_FILES_TO_SCAN 10k… (global) | directory-scan: ≤10k files scanned, ≤2 MiB per scope read | cleaned-only — clearAllScopes rmSync, NOT archived ("s… | not a defect — this-gate; direct-file exemption (#2036) |
| `task-workflow-evidence` | .swarm/evidence/{taskId}.json | authoritative | retryHistory ≤3 (schema :295); per-task file; evidence/ archived+cleaned at close (per-key) | full-file: single per-task JSON | cleaned — evidence/ dir lifecycle | not a defect — this-gate; direct-file exemption (#2036) |
| `evaluation-store` | .swarm/evolution/** (gate-audit/{runId}/, runs/, decisions/, task-set… | governed-content | immutable write-once (no rewrite, divergent rewrite throws); consensus retention config-d… (global) | directory-scan: enumeration caps (1000/2000); per-artifact full reads | untouched — evolution/ is in no close clean list (held… | retain by design — this-gate |
| `harness-evolution-store` | .swarm/evolution/harness/{current.json,candidates/{candidateId}/**,versions/{versionId}.json,ledger/{active-generation.json,generation-*/NNNNNN.jsonl}} | authoritative | max_versions 100; max_inactive_candidates 32 plus newest handoff; 8 MiB candidate cap; 256 KiB ledger segments compacted at max_replay_records (global) | indexed + line-bounded: single artifacts; replay default 10,000; explicit history/audit bounds | untouched — durable activation and rollback substrate | retain by design — #1825; direct-file exemption (#1825) |
| `harness-opt-store` | .swarm/evolution/harness-opt/{state.json,tasksets/{taskSetHash}/**,rounds/{roundId}/record.json,pilots/{recordId}/record.json} | authoritative | harness_opt.max_rounds bounds governed rounds (default 5); task-set inputs content-addressed and immutable (global) | directory listing + single-file reads: history bounded to last 20 rounds; replay reads one record | untouched — governed-round lineage and pilot evidence substrate | retain by design — #2503 |
| `task-gate-evidence` | .swarm/evidence/task-gate-requirements/{taskId}.jsonl (+ repaired tas… | authoritative | MAX_TASK_GATE_REQUIREMENTS_BYTES 256 KiB per task file (:13, hard-fails OVERSIZED); repai… (per-key) | line-bounded: reads reject files over 256 KiB (typed error) | cleaned — evidence/ dir archived+cleaned at close | not a defect — this-gate; direct-file exemption (#2036) |
| `sast-baseline` | .swarm/evidence/{phase}/sast-baseline.json | governed-content | MAX_BASELINE_FINDINGS 2000 (:37); MAX_BASELINE_BYTES 2 MiB (:40) with truncation :413-433 (per-key) | full-file: ≤2 MiB by write-side cap | cleaned — evidence/ dir lifecycle | not a defect — this-gate |
| `review-receipts` | .swarm/review-receipts/{YYYY-MM-DD}-{id}.json + index.json | governed-content | one small file per review receipt; retention sweep review-receipts 30 d + keep-newest-1000; index read capped MAX_RECEIPTS_READ 1000 (global) | indexed: manifest lookup + per-file reads; index read ≤1000 newest | untouched by close — the 30 d / newest-1000 sweep owns the reap | not a defect — #2483 |


### Category 5 — Plan durability, evidence bundles, council (16 rows)

| Row id | Path grammar | State class | Write limit (scope) | Read bound | Close policy | Disposition → owner |
|---|---|---|---|---|---|---|
| `plan-ledger` | .swarm/swarm.db plan_ledger_* + portable plan-ledger.jsonl and recovery archives | authoritative | exact append-only history; no sampling or truncation (global); content-addressed legacy archives retain newest 16 and age-prune older than 30 d | JSONL full-file in file-shadow; ordered SQLite rows after cutover | database and portable export archived, then terminal state removed, also the rows in a `swarm.db` that close keeps for the delegations, if they did not change after the archive (#4204); legacy archives remain for retention (close does not delete them) | retain by design — this-gate; dual-store lifecycle and direct-file shadow/export reviewed in #2484 |
| `plan-projections` | .swarm/plan.json + .swarm/plan.md | derived-rebuildable | single rewritten files derived from the ledger (rebuildable by replay) (global) | full-file: single plan document | archived+cleaned (plan.json/plan.md in both close list… | not a defect — this-gate |
| `plan-checkpoints-exports` | .swarm/plan-export/SWARM_PLAN.{json,md} (+ legacy .swarm/SWARM_PLAN.*… | governed-content | bounded export set; checkpoints.json FIFO 20 default (checkpoint.max_retention) (global) | full-file: single checkpoint document / ≤20-entry log | archived + removed from all three locations (`src/commands/close/clean-stage.ts:450-477`) | not a defect — this-gate |
| `evidence-bundles` | .swarm/evidence/{taskId}/evidence.json | governed-content | ≤100 entries + ≤500 KiB per bundle; retention 30 d / 10 bundles; evidence/ close-scoped (per-key) | full-file: ≤500 KiB per bundle by write-side enforcement | cleaned — evidence/ dir lifecycle (after retention arc… | not a defect — this-gate |
| `verification-receipts` | .swarm/evidence/receipts/** + .swarm/plan-export/receipt-*/** | governed-content | newest-8 per unit/phase, ≤256 KiB receipt, ≤512 refs, ≤64 gates, staged atomic export (per-key; keyspace bounded by the close evidence-tree lifecycle + the close-only plan-export receipt-bundle sweep) | full-file: ≤1 MiB verify read, ≤16 MiB re-hash | cleaned — evidence/ tree + plan-export sweep (both at /swarm close; archive does not touch plan-export) | retain by design — #2968 |
| `phase-participation` | .swarm/evidence/phase-participation.json (+ phase-participation-quara… | authoritative | MAX_PHASE_PARTICIPATION_BYTES 256 KiB (:36); PENDING ≤128; RECEIPTS ≤128 (:37-38); quaran… (global) | full-file: ≤256 KiB by write-side trim | cleaned — evidence/ dir lifecycle | not a defect — this-gate; direct-file exemption (#2036) |
| `council-round-state-attempts` | .swarm/council/round-state/{token}.json + .swarm/council/attempts/{to… | authoritative | MAX_ROUND 10 (:18); audit-tail read ≤256 KiB; council/ dir archived+cleaned at close (per-key; keyspace finite by close + finite token domain) | line-bounded: ≤256 KiB audit tail | cleaned — council/ dir lifecycle | retain by design — #2046/#2483; direct-file exemption (#2046) |
| `council-criteria` | .swarm/council/{safeId(taskId)}.json | governed-content | one criteria file per task; council/ dir close-scoped (per-key) | indexed: single JSON per task | cleaned — council/ dir lifecycle | not a defect — this-gate |
| `council-evidence-files` | .swarm/evidence/{phase}/phase-council.json + .swarm/evidence/final-co… | governed-content | per-phase/per-final single artifacts; evidence/ close-scoped (session-scoped) | indexed: single JSON | cleaned — evidence/ dir lifecycle | not a defect — this-gate |
| `record-receipt-artifacts` | .swarm/{implementation-review,issue-publication,reproduction,recurren… | governed-content | single rewritten receipt files; bounded fields (global) | indexed: single small JSONs | untouched (cross-run receipts by design — issue-tracer… | not a defect — this-gate |
| `pr-feedback-loop-state` | .swarm/pr-feedback-loop-state.json (+ .lock) + pr-feedback-evidence/{seq}-{uuid}.json + pr-feedback-loop-cleanups/ | operational | one rewritten state (200-correlation FIFO) + one evidence JSON per oversight dispatch (evidence age-pruned 30 d, pr-feedback-evidence family) + one receipt per cancellation (per-trigger) | full-file: Zod-validated state read | state retained — cross-run idempotency basis (digests/budgets); evidence 30 d age-pruned; close: neither | not a defect — this-gate; direct-file exemption (#2502) |
| `speckit-checkoff-ledger` | .swarm/speckit-checkoff-ledger.json | derived-rebuildable | single rewritten JSON, one entry per projected feature (MAX_SPEC_FILES 100) (none) | full-file: 512 KiB bounded read (speckit-checkoff.ts readBounded) | retained — derived state, rebuilt on next /swarm sdd project; close: neither | not a defect — this-gate; direct-file exemption (#2501) |
| `spec-drift-artifacts` | .swarm/spec.md + .swarm/spec-staleness.json + .swarm/spec-snapshot.md… | authoritative | single-session drift state; spec-archive/ + spec.md + staleness + snapshot all in close c… (session-scoped) | full-file: bounded spec reads (effective-spec.ts:15-17) | archived+cleaned — unconditional removal so next sessi… | not a defect — this-gate; direct-file exemption (#2036) |
| `workflow-wal-dirs` | .swarm/coder-settlements/{taskId}.json + .swarm/task-repairs/{taskId}… | authoritative | per-task WAL files; all four dirs in ACTIVE_STATE_DIRS_TO_CLEAN (session-scoped) | indexed: single JSON per task | cleaned — all four dirs archived+cleaned | not a defect — this-gate; direct-file exemption (#2036) |
| `summaries` | .swarm/summaries/{S*}.json | governed-content | summaries.retention_days (default 7) enforced by the retention sweep via cleanupSummaries; listing capped MAX_SUMMARIES_LISTED 500 (global) | indexed: per-file reads; listing newest-first capped 500 | untouched — the sweep owns the retention_days horizon | not a defect — #2483 |
| `architecture-summaries` | .swarm/evidence/{taskId}.json agent-summary notes + phase architecture/supervisor sidecars | governed-content | per-task/per-phase artifacts (session-scoped) | indexed: bounded evidence inventory or single-file reads | archived+cleaned with evidence/ | not a defect — #893 |

### Category 6 — Knowledge family (12 rows)

| Row id | Path grammar | State class | Write limit (scope) | Read bound | Close policy | Disposition → owner |
|---|---|---|---|---|---|---|
| `knowledge-store` | .swarm/knowledge.jsonl (+ linked/hive store roots via link.json) | governed-content | caller-configured maxEntries (swarm_max_entries default 100) enforced by enforceKnowledge… (global) | full-file: bounded transitively by the configured entry cap | archived-only — ARCHIVE_ARTIFACTS (`src/commands/close/constants.ts:16-95`, directory handling `src/commands/close/archive-stage.ts:421-451`) | not a defect — this-gate |
| `knowledge-events` | .swarm/knowledge-events.jsonl + .swarm/knowledge-counter-baseline.jso… | operational | MAX_EVENT_LOG_ENTRIES 5000 GLOBAL FIFO; evicted rows folded into knowledge-counter-baseli… (global) | full-file: ≤5000 lines by FIFO + baseline folding | untouched (bounded diagnostic stream) | not a defect — this-gate |
| `knowledge-application-legacy` | .swarm/knowledge-application.jsonl + .swarm/.knowledge-shown.json | derived-rebuildable | MAX_LEGACY_APPLICATION_LOG_ENTRIES 5000 FIFO (:40,143-145) (global) | full-file: ≤5000 lines by FIFO | untouched (bounded compatibility stream) | not a defect — #2051 (retirement owner) |
| `knowledge-receipts-v2` | .swarm/knowledge-receipts-v2.jsonl (+ .snapshot.json + -archive.jsonl + -archive.N.jsonl for N ≥ 2 + -quarantine.json + -quarantine.<sha256>.jsonl + .lock + .lock-recovery.db + .lock.<uuid>.recovering) | authoritative | journal: 32 MiB hard limit, compaction above 2000 records or 3 MiB; archive: 10000 records / 16 MiB for each file; the number of archive files has no cap (owner decision #4328: keep every receipt); quarantine: 8 captures of ≤128 MiB, index 10 MiB; `.recovering` files: a receipt call deletes at most 16, only with a usable recovery right (#4388) (global) | indexed: journal ≤32 MiB (repair ≤128 MiB); each archive file ≤10000 records / 16 MiB | close may copy for forensics but NEVER deletes live or archived receipts | retain-by-design — #4328 (owner decision), #2031 (merged); direct-file exemption (#2031); membership phase_id field + phase_id_backfilled record kind (#2947, no capacity change) |
| `mcp-write-receipts` | .swarm/mcp-write-receipts.jsonl + .swarm/mcp-write-receipts-archive.jsonl | authoritative | active MAX_RECEIPT_RECORDS 500 / 512 KiB + terminal archive MAX_RECEIPT_ARCHIVE_RECORDS 10000 / 16 MiB / 16 KiB line cap (global); terminal records archive automatically and unresolved records remain active | line-bounded: active ≤512 KiB/500 records; archive ≤16 MiB/10000 records | untouched (MCP audit history retained; active/archive capacity fails closed) | not a defect — #2500; direct-file exemption (#2500) |
| `knowledge-aux-lists` | .swarm/knowledge-{rejected,quarantined,unactionable,rewrites}.jsonl | governed-content | rejected FIFO 20 (default); quarantined FIFO 100; unactionable FIFO 200 (deduped); rewrit… (global) | full-file: ≤ cap per list (20/100/200/2000) | knowledge-rejected.jsonl archived+cleaned (ACTIVE_STAT… | not a defect — this-gate |
| `knowledge-retractions` | .swarm/knowledge-retractions.jsonl | governed-content | MAX_RETRACTION_RECORDS 500 FIFO on every append (appendCappedJsonl) (global) | tail: ≤500 newest records at the same cap | untouched | not a defect — #2483 |
| `hive-stores` | <hive-data-dir>/shared-learnings.jsonl (+ -rejected.jsonl, -events.js… | governed-content | store cap via HiveMutationOutcome.maxEntries under the same transaction; events FIFO 5000… (global) | full-file: store capped by configured maxEntries; events ≤5000; r… | untouched (cross-project hive) | retain by design — #2033 (merged) |
| `review-route-receipt-key` | <hive-data-dir>/review-route-receipts.key | operational | one fixed-size 64-byte ASCII key, exclusive first-use creation with 0o600 (global) | full-file: regular-file check plus exact 64 lowercase hex parse | untouched (cross-project authentication material) | retain by design — #2491 |
| `synonym-map` | .swarm/synonym-map.json | derived-rebuildable | DEFAULT_MAX_PAIRS 500 LRU (:40); MAX_TOKEN_LENGTH 64 (:38) (global) | indexed: read ceiling ≈ maxPairs×512 B | untouched | not a defect — this-gate |
| `recommendation-ledger` | <knowledgeStore>/learning/recommendation-ledger.jsonl | operational | MAX_RECOMMENDATION_LEDGER_ENTRIES 500 FIFO; MAX_ENTRY_BYTES 4096; ceiling ≈2 MiB (:131,14… (global) | full-file: ≤500 entries × 4 KiB | untouched (bounded) | not a defect — this-gate |
| `link-pointers` | .swarm/link.json + .swarm/memory-link.json | authoritative | single pointer files (global) | indexed: single JSON | untouched (cross-session link state) | not a defect — this-gate; direct-file exemption (#2036) |

### Category 7 — SQLite, memory stores, caches, repo graph (15 rows)

| Row id | Path grammar | State class | Write limit (scope) | Read bound | Close policy | Disposition → owner |
|---|---|---|---|---|---|---|
| `project-db` | .swarm/swarm.db (+ transient -wal/-shm sidecars) | authoritative | indexed config/profile plus #2481 coordination event/state/lease/import rows; payload ≤1 MiB, identifiers ≤512 chars; events retain ≤2048/stream and prune non-head history toward a 100k global target without deleting a stream waterline; idempotency fences retain ≤8192/stream and ≤400k globally; domain stores apply session/terminal/tombstone retention (session/global) | indexed: PK/namespace/status/event-stream/lease-expiry lookups, query LIMIT ≤5000 | archived+cleaned — closeProjectDb releases Windows locks before cleanup; a file kept for the delegations keeps no plan or session rows that the archive also has, unless another session changed the plan after the archive: then all of them stay (#4204) | not a defect — #2030, #2480, #2481 |
| `repo-memory-index` | .swarm/repo-memory.sqlite (+ transient -wal/-shm sidecars) | derived-rebuildable | full replace per save, not append-only; bounded by repo_graph.max_files (default 10,000) (global) | indexed: primary-key / indexed-column lookups over a bounded neighbourhood closure | archived+cleaned — closeRepoMemory releases Windows loc… | not a defect — #1534 |
| `global-db` | <platformConfigDir>/global-rules.db | governed-content | user-authored global rules content (bounded by user input, not traffic) (global) | indexed: SQL queries | untouched (cross-project user content) | retain by design — this-gate |
| `memory-sqlite` | .swarm/memory/memory.db (+ cohort roots) | authoritative | no auto-eviction (explicit delete/compactMaintenance); reflection-service asserts total s… (global) | indexed: SQL LIMIT queries; 16 MiB store assertion | untouched (cross-session memory; close does not archiv… | not a defect — this-gate; direct-file exemption (#2036) |
| `memory-jsonl-provider` | .swarm/memory/{memories,proposals,audit,reward-events,outcome-events}… | derived-rebuildable | outcome events ≤1000 per memory (:252-260,322-330); memory entries capped by configured m… (global) | full-file: in-memory store bounded by configured cap | untouched (legacy store; migrated forward) | not a defect — this-gate |
| `consolidation-log` | .swarm/memory/consolidation-log.jsonl | operational | MAX_CONSOLIDATION_LOG_ENTRIES 500 FIFO on every append (global) | tail: ≤500 newest records at the same cap | untouched | not a defect — #2483 |
| `memory-run-logs` | .swarm/runs/{runId}/memory.jsonl + .swarm/memory/unitid-probe.jsonl | operational | MAX_RUN_LOG_ENTRIES 2000 FIFO per run file; MAX_UNITID_PROBE_ENTRIES 2000; runs/ dir close-cleaned + 30 d sweep (global) | full-file: per-run reads bounded transitively by the 2000-entry cap | runs/ dir archived+cleaned + 30 d sweep | not a defect — #2483 |
| `reflections` | .swarm/reflections/lessons.{json,md} | derived-rebuildable | MAX_REFLECTION_ENTRIES 2000 (:39); artifacts ≤256 KiB (:40); graph read ≤16 MiB (:42) (global) | indexed: ≤256 KiB read bound | untouched | not a defect — this-gate |
| `run-memory` | .swarm/run-memory.jsonl | operational | no per-file cap; bounded by session — archived+cleaned at close (ACTIVE_STATE_TO_CLEAN cl… (session-scoped) | full-file: session-scoped (close-cleaned) | archived+cleaned | not a defect — this-gate |
| `documents-cache` | .swarm/evidence-cache/documents.jsonl | derived-rebuildable | config cache_max_bytes (512 B–50 MiB) / cache_max_records (10–100k); no-op when unset (do… (per-trigger) | line-bounded: 256 KiB reads, rows ≤16 MiB; index ≤500k rows after a trim (abort above) | pruned via close retention forwarding | not a defect — this-gate |
| `repo-graph` | .swarm/repo-graph.json | derived-rebuildable | rebuildable from source (buildImpactMap/graph builder); archived+cleaned at close (ACTIVE… (session-scoped) | full-file: cached + validated; reflection reader hard-bounded 16 … | archived+cleaned | retain by design — this-gate |
| `repo-graph-fingerprint` | .swarm/repo-graph.fingerprint.json | derived-rebuildable | bounded read (24 MiB); archived+cleaned at close with its sibling repo-graph.json (#2483) (session-scoped) | indexed: ≤24 MiB / ≤100,256 entries | archived+cleaned with repo-graph.json (`src/commands/close/constants.ts:40-42,164-166`) | not a defect — #2483 |
| `test-history` | .swarm/cache/test-history.jsonl | operational | MAX_HISTORY_PER_TEST 20 FIFO per key PLUS GLOBAL MAX_TEST_HISTORY_ENTRIES 5000 + MAX_TEST_HISTORY_KEYS 1000 on every append (per-key; keyspace finite by the global key cap) | full-file: bounded transitively by the global 5000-entry cap | untouched (cache/) | not a defect — #2483 |
| `impact-map` | .swarm/cache/impact-map.json | derived-rebuildable | rebuildable via buildImpactMap (:449-455); size bounded by repository file population (session-scoped) | full-file: rebuildable cache; stale entries rejected by mtime che… | untouched (cache/) | not a defect — this-gate |
| `instruction-pairing-report` | .swarm/memory/instruction-pairing-report.json | derived-rebuildable | single file overwritten whole per command invocation — bounded by the paired task corpus (per-trigger) | write-only: n/a (operator-facing output; re-generated on demand) | untouched (disposable derived output) | not a defect — this-gate |

### Category 8 — Close/reset, worktree, doctor, session, warnings/automation, skills (31 rows)

| Row id | Path grammar | State class | Write limit (scope) | Read bound | Close policy | Disposition → owner |
|---|---|---|---|---|---|---|
| `swarm-communication-debug-log` | .swarm/swarm_communication_debug.md | governed-content | prune-only rewrites (file only shrinks); reads hard-fail above MAX_LOG_BYTES 1000000 (global) | full-file: single markdown file, 1 MB read cap | untouched — the consumer Swarm-Communication-Debug policy owns the file | retain by design — #3939 |
| `close-archive-bundles` | .swarm/archive/swarm-{timestamp}-{suffix}/ | governed-content | one bundle per finalize; each bundle bounded by the per-session caps of its contents; NO … (per-trigger) | directory-scan: filename-only scans; contents never re-read | IS the close archive | retain by design — #2030 (merged) |
| `reset-backups` | .swarm/reset-backups/{kind}-{timestamp}/ | governed-content | RESET_BACKUP_RETENTION 5 GLOBAL (:20, prune :125) (global) | write-only: n/a | untouched | not a defect — this-gate |
| `worktree-status-owners` | Bounded merge-status, provisioning-owner/lifecycle, and recovery-authority/journal/credential stores under `.swarm/` | authoritative | hard global byte, entry, and file-count caps declared in the owning modules | directory-scan/indexed: bounded strict recovery scans | untouched (cross-session recovery state) | not a defect — this-gate; direct-file exemption (#2036) |
| `landed-lane-state` | .swarm/landed-lane-state/{sha256}/{manifest.json, state, state-2..state-20} | governed-content | newest 20 slots, never the one just written; ≤20 state directories per slot (global) | directory-scan: one listing per preservation | untouched — preserved lane state survives close | retain by design — #4239 |
| `landed-cleanup-siblings` | <worktree base>/{sessionId}/.swarm-landed-{stage,cleanup,files}-{uuid}/ | governed-content | ≤20 retained per session directory, then cleanup refuses; orphan recovery skips them (session-scoped) | directory-scan: one listing per landed cleanup | untouched | retain by design — #4239 |
| `worktree-lane-profiles` | <worktree>/.swarm/lanes/{laneIndex}.env | operational | one bounded env file per lane per worktree; removed at lane teardown (:274) (per-key) | write-only: n/a | worktree-scoped — removed with the worktree | not a defect — this-gate |
| `config-doctor-artifacts` | .swarm/config-doctor.json + .swarm/config-backup-{timestamp}.json | operational | single rewritten artifact + timestamped backups deleted by close (`src/commands/close/clean-stage.ts:196-224`) (global) | indexed: single JSON | doctor artifact untouched; config backups cleaned at c… | not a defect — this-gate |
| `session-state-snapshot` | .swarm/session/{state.json, budget-state.json, session-start.jsonl, s… | authoritative | single snapshot per session; session/ dir archived+cleaned at close; session-start.jsonl … (session-scoped) | full-file: session-scoped files | cleaned — session/ dir lifecycle | not a defect — this-gate; direct-file exemption (#2036) |
| `full-auto-state` | .swarm/full-auto-state.json (+ .bak, .lock) | authoritative | single rewritten state; denialHistory capped 100; bounded by run lifecycle (global) | indexed: single JSON | untouched (cross-session automation state) | not a defect — #2575; direct-file exemption (#2575) |
| `restart-reconciliation` | .swarm/session/restart-reconciliation.json (#2668) | authoritative | ≤50 entries FIFO, deduped by (sessionId, taskId); whole-list atomic rewrite per append (global) | full-file: single bounded JSON list | cleaned — session/ dir lifecycle (reset-session deletes session/ contents) | not a defect — #2668; direct-file exemption (#2668) |
| `write-approval-ledger` | .swarm/authority/write-approvals.jsonl | authoritative | single atomically rewritten ledger capped at 512 issued/consumed entries (global) | full-file: at most the write-side 512-entry cap | untouched; expiry, one-shot consumption, and tail compaction bound retained authority | not a defect — #1824; direct-file exemption (#1824) |
| `version-check-cache` | <XDG_CACHE_HOME>/opencode-swarm/version-check.json | operational | single rewritten cache; 24 h interval; HTTP response ≤256 KiB (:35) (global) | indexed: single JSON | outside project .swarm — unaffected | not a defect — this-gate |
| `unacknowledged-criticals` | .swarm/unacknowledged-criticals.jsonl | governed-content | MAX_UNACKNOWLEDGED_CRITICALS 500 FIFO on every append (global) | write-only: n/a | untouched | not a defect — #2483 |
| `curation-proposals` | <knowledgeStore>/curation-proposals.jsonl (default .swarm/) | operational | MAX_CURATION_PROPOSALS 200 FIFO on every append (global) | tail: ≤200 newest records (readTailJsonl diagnostics reader) | untouched | not a defect — #2483 |
| `context-snapshot` | .swarm/context-snapshot.md | operational | MAX_CONTEXT_SNAPSHOT_BYTES 64 KiB whole-record-floor compaction on every append (global) | write-only: n/a | untouched | not a defect — #2483 |
| `capsules` | .swarm/capsules/{task_id}.json | governed-content | one file per task; retention sweep capsules 30 d; listing capped MAX_CAPSULES_LISTED 500 (global) | indexed: per-task reads; listing newest-first capped 500 | untouched by close — the 30 d sweep owns the reap | not a defect — #2483 |
| `context-map` | .swarm/context-map.json | derived-rebuildable | single rewritten map derived from repository structure (rebuildable) (global) | full-file: single derived map proportional to working set | untouched | not a defect — this-gate |
| `curator-summary` | .swarm/curator-summary.json | operational | single rewritten summary; embedded recommendations deduped/capped (global) | indexed: single JSON | untouched | not a defect — this-gate |
| `close-session-outputs` | .swarm/{close-summary.md, context.md, session-reflection.md, handoff.… | governed-content | single rewritten session documents (close-summary/handoff atomic; context.md sectioned) (session-scoped) | full-file: single documents | archived+cleaned (close-summary.md deliberately writte… | not a defect — this-gate |
| `command-reports` | .swarm/simulate-report.{json,md} + .swarm/handoff-continuation.json | governed-content | single rewritten report files (global) | indexed: single files | untouched (operator artifacts / continuation pointers) | not a defect — this-gate |
| `project-init-configs` | .opencode/opencode-swarm.json + .swarm/config.example.json (+ CLI-man… | governed-content | wx-once init artifacts + operator-edited config (global) | indexed: single config files | unaffected (outside close scope by design) | not a defect — this-gate |
| `bundled-skills` | .swarm/bundled-skills/{slug}/SKILL.md | governed-content | fixed slug set from BUNDLED_PROJECT_SKILLS (:6-50) — no growth dimension (global) | indexed: fixed set of small files | untouched (plugin-owned runtime root) | not a defect — this-gate |
| `skills-proposals` | .swarm/skills/proposals/{slug}.md + .swarm/skills/evals/{slug}/auto-s… | governed-content | evals bounded (MAX_EVAL_FILES 50 / 64 KiB / 100 cases, skill-evaluator.ts:26-31); pending proposals 14 d sweep (per-key; keyspace finite by the 14 d reaper) | directory-scan: eval loads capped; proposal listing bounded by the 14 d sweep horizon | untouched by close — the 14 d sweep owns pending-review expiry | not a defect — #2483 |
| `skill-changelogs` | .swarm/skill-changelogs/{slug}.jsonl | governed-content | MAX_SKILL_CHANGELOG_ENTRIES_PER_SKILL 200 FIFO per skill PLUS GLOBAL MAX_SKILL_CHANGELOG_GLOBAL_ENTRIES 10000 on every append (per-key; keyspace finite by the global entry ceiling) | full-file: ≤200 lines per skill file | untouched | not a defect — #2483 |
| `skills-rejected-edits` | .swarm/skills/rejected-edits.jsonl | operational | MAX_REJECTED_EDIT_RECORDS 200 FIFO (:31-32) (global) | full-file: ≤200 records | untouched | not a defect — this-gate |
| `skill-improver-proposals` | .swarm/skill-improver/proposals/{timestamp}.md + .swarm/skill-improve… | governed-content | quota + consolidation: single bounded state files (daily quota caps write rate); proposals 30 d sweep (global) | directory-scan: proposal listing bounded by the 30 d sweep horizon; states single files | untouched by close — the 30 d sweep owns proposal expiry | not a defect — #2483 |
| `skill-optimizer-evolution` | .swarm/evolution/skills/{slug}/{candidateId}/{lifecycle.jsonl, state.… | authoritative | hash-chained append-only ledgers (never rewritten); terminal candidates pruned by the sweep at 30 d with a 90 d age-only backstop; _eval-input 7 d; quarantine 30 d (global) | full-file: per-candidate ledger replay (candidate population bounded by the terminal-candidate sweep) | untouched by close — the terminal-candidate sweep owns the keyspace | retain by design — #2483; direct-file exemption (#2483) |
| `outside-swarm-tool-outputs` | .mutation_patch_{id}.diff (workdir) + extract_code_blocks outputs (us… | governed-content | batch-scoped or user-directed outputs outside swarm state; apply-patch temps always clean… (per-trigger) | write-only: n/a | outside .swarm — out of swarm retention scope by defin… | not a defect — this-gate |
| `residue-quarantine` | .swarm/quarantine/{batch}/ (+ per-batch manifest with sha256/original… | governed-content | bounded by verified stale-residue discovery (old, unlocked, untracked, exact-grammar matc… (per-trigger) | indexed: manifest-driven reads | untouched — recoverable quarantine is preserved across… | retain by design — #2035 (merged) |
| `retention-control-plane` | .swarm/retention.log + .swarm/retention.d/{owner}.json | operational | one metadata line per pruned directory; log compacted to the newest lines within RETENTION_LOG_MAX_BYTES 256 KiB; each manifest capped at 64 KiB (global) | tail (byte-bounded): compaction reads only the newest 256 KiB; manifests read whole, 64 KiB each | untouched by close — the log records sweep reclamation, manifests are owner-authored policy | not a defect — #2483 follow-up |

### Category 9 — Planned streams (PRs 19-23) (3 rows)

| Row id | Path grammar | State class | Write limit (scope) | Read bound | Close policy | Disposition → owner |
|---|---|---|---|---|---|---|
| `planned-observability-sink` | swarm.db table observability_event (#2482 — the planned .swarm/observability/v1/ segment surface was superseded by the merged SQLite sink, owned by `observability-events-sqlite`) | operational | superseded by #2482: MAX_OBSERVABILITY_EVENT_ROWS 50000 global DELETE-oldest + 16 KiB per-payload cap (global) | indexed: deterministic SELECTs with report LIMIT 5000 | superseded by #2482: rows live in swarm.db (project-db row lifecycle) | not a defect — superseded by #2482 |
| `planned-rebuildable-index` | swarm.db table observability_event idx_obs_event_* indexes (#2482 — the planned separate derived index was superseded by in-table indexes + /swarm report, owned by `observability-events-sqlite`) | derived-rebuildable | superseded by #2482: indexed columns on a 50000-row-retention table (global) | indexed: indexed-column lookups with report LIMIT 5000 | superseded by #2482: never authoritative (project-db row lifecycle) | not a defect — superseded by #2482 |
| `planned-legacy-retirement` | issue #2487 compatibility program metadata and parity harness | derived-rebuildable | no runtime state; version-controlled metadata plus bounded parity fixtures (global) | indexed: bounded SQLite/file-shadow parity queries | not applicable — source rows retain their own lifecycle | not a defect — this-gate |

---

## Appendix A — committed enumeration evidence

Commands run from the repo root on `main` @ `79fbf3ae` (deterministic;
re-runnable):

```bash
# Durable-write API call sites in src/ (excluding tests)
rg -n "writeFileSync|appendFileSync|appendFile\(|createWriteStream" src --type ts \
  -g '!**/__tests__/**' -g '!*.test.ts'
# Result: 190 matches across 103 files

# fs/promises-style writers (critic-required probe — closes the bare-writeFile hole)
rg -n "\.writeFile\(|[^A-Za-z]writeFile\(" src --type ts -g '!*.test.ts' \
  | grep -v "atomicWriteFile\|writeFileSync\|writeFileAtomic\|writeFileFsynced"
# Result: 20 sites — all registered rows (see the data module writerModules)

# SQLite schema/open sites
rg -n "CREATE TABLE" src --type ts -g '!**/__tests__/**' -g '!*.test.ts'
# Result: 18 sites — db/global-db.ts (3), db/project-db.ts (5),
# memory/sqlite-provider.ts (9), memory/memory-family-migration.ts (1)

# The gate's own enumeration (single source of truth going forward)
bun run scripts/check-retention-registry.ts
# Result: "Retention registry check passed: 99 rows … every enumerated writer
# module is registered or exempt."
# (Enumeration-time count. The registry has since grown — issue #2309/#2483
# ratification rows among them; the live row count is what the gate reports
# today, 109 as of the #2483 close — and Appendix A is retained verbatim as
# the committed evidence of the ORIGINAL enumeration only.)
```

The enumerator's pattern set (write APIs + atomic-write helper calls + SQLite
open/acquire seams +, since issue #2480, the swarm.db **store-op seam** —
every durable store mutation is a named, enumerated function) and the complete
writer-module-to-row mapping live in `scripts/retention-registry.data.ts`
(`writerModules` per row plus the plumbing entries in `EXEMPT_WRITER_MODULES`).
**DB-mediated boundary (#2480 redesign):** raw `Database`-handle references
outside `src/db/**` are confined to `RAW_DB_HANDLE_MODULES` (each member owned
by a registry row), and `src/db` foundation writers are reverse-staleness
checked (a registered foundation module that stops calling any enumerated seam
fails the gate). Honest boundary: this is an enumerated-seam ratchet, not a
type-system guarantee — a `db.run(INSERT…)` on a handle smuggled past the
confinement list would still be invisible; the confinement list is the
enforced surface, and growing it requires a reviewed registry change.
Further, deliberately documented seams: (a)
**helper indirection** — a handful of modules write only through shared
transaction helpers (`transactKnowledge`/`transactFile` and friends) and are
registered by OWNERSHIP in `writerModules` rather than by a literal write-call
match in their own source; (b) **copy/rename materialization** — a durable
stream can be materialized by `copyFileSync`/`renameSync` without any write-API
call (the known instance, `src/commands/skill-opt.ts:231` copying eval inputs
under `.swarm/evolution/skills/_eval-input/`, is registered on the
skill-optimizer-evolution row). `copyFileSync` is deliberately NOT a ratchet
pattern because read-side snapshot copies (e.g. cost-accounting's telemetry
temp copy) would be false positives; (c) **raw Bun-native write APIs** —
`Bun.write(`, `Bun.file(...).writer(`, and fd-level `fs.writeSync` are not
matched (zero instances in `src/` today; AGENTS.md already bars direct
`Bun.*` calls outside `src/utils/bun-compat.ts`, and the wrapper's `bunWrite`
IS matched); and (d) **comment/string-literal false positives** — the
line-comment stripper only removes lines that START with `//`, so write APIs
mentioned inside block comments, string literals, or trailing comments still
match. That direction is fail-closed (a non-writer gets flagged and must be
registered or exempted with a reason) — the safe failure mode for a coverage
gate. Finally, citation existence checks are case-sensitive exactly like the
Linux CI that enforces the gate; a case-mismatched citation could pass a
case-insensitive local filesystem and fail only in CI. Line citations in the
data module were verified against
the gate tree and are ungated "verified as of" pointers (the same caveat the
PR 01 matrix carries); the mechanical guarantees are the coverage ratchet and
the disposition rules.

## Appendix B — issue link index (all disposition owners)

Verified resolvable on 2026-08-22 via `gh issue view`:

- Sequence (merged; cited as retain/not-defect proof or context): #2029,
  #2030, #2031, #2032, #2033, #2034, #2035.
- Sequence (open; fix-in-issue owners): #2037, #2038, #2039, #2040, #2041,
  #2042, #2045, #2046, #2047, #2048, #2049, #2050, #2051.
- Amendment issue (CLOSED by #2483): #2309 — residual unowned durable streams
  (knowledge-retractions, unacknowledged-criticals, curation-proposals,
  consolidation-log, runs/, context-snapshot.md, epic/calibration +
  divergence + state maps, skill-improver proposals, evolution/skills
  lifecycle ledgers, capsules, summaries, repo-graph fingerprint orphan,
  pr-review run artifacts, review receipts, doc-drift signals; verify items:
  skill-changelog global ceiling, skills proposals accumulation). #2483
  installed the writer caps, retention sweep, and close wiring that bound
  every one of these streams and re-dispositioned all of their rows; the
  issue #2038 keyspace reclassifications (`test-history`,
  `pr-feedback-event-queues`) are likewise closed. The checker's
  `RESOLVED_SCOPE_ISSUES` rung (#2483) rejects any new `fix-in-issue`
  disposition naming #2309, #2045, #2046, #2047, #2048, or #2483.
- Open follow-ups that inherited the planned-stream rows: #2485 (OTLP
  export, from #2049), #2486 (training vault, from #2050), #2487 (legacy
  retirement, from #2051 — the recorded migration owner for telemetry.jsonl
  and knowledge-application.jsonl).
- Parents: #1823, #2025. This gate: #2036.

## Appendix C — full-resolution contract checklist

- Fresh-main inventory (main @ `79fbf3ae`, PRs 01-07 merged): yes — Appendix A.
- Unique release fragment:
  `docs/releases/pending/2036-retention-read-amplification-registry.md`.
- No missing/ambiguous/deferred row: enforced by `check:retention`
  (disposition kinds, forbidden strings, citation resolution).
- No cleanup authorization based on size alone: the retain-by-design rows
  that resist deletion (archive bundles, evolution store, hive quarantine)
  cite durability requirements, not size; no row authorizes new deletion.
- No unowned legacy reader: every row's legacy compatibility is recorded in
  the data module; retirement ownership for the two legacy streams is #2051.
- Independent reviewer + final critic approval: recorded in the PR.
