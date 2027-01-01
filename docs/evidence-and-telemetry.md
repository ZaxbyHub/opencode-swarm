# Evidence and Telemetry

Swarm writes two kinds of observability data:

- **Evidence bundles** — structured, per-task records of what reviewers, test engineers, and quality gates found. Stored as JSON.
- **Telemetry** — a line-delimited event stream covering session lifecycle, delegations, gate outcomes, and anomalies. Stored as JSONL.

Both are local-first. No network calls. Query them with `jq`, `grep`, or the built-in `/swarm` commands.

---

## Evidence Bundles

### Location

```
.swarm/evidence/<task_id>/evidence.json
```

One bundle per task. Atomic writes via temp file + rename, so a bundle is never half-written even if the process dies mid-save.

### Schema

Each bundle is a versioned container (`src/config/evidence-schema.ts:343`):

```json
{
  "schema_version": "1.0.0",
  "task_id": "2.1",
  "entries": [ /* up to 100 evidence items */ ],
  "created_at": "2026-04-23T10:15:00.000Z",
  "updated_at": "2026-04-23T10:42:11.000Z"
}
```

### Evidence Types

Sixteen types, each with type-specific fields. Common fields: `task_id`, `type`, `timestamp`, `agent`, `verdict`, `summary`, `metadata`.

| Type | Writer | Key fields |
|------|--------|------------|
| `review` | reviewer | `risk`, `issues[].severity`, `issues[].file`, `issues[].line` |
| `test` | test_engineer | `tests_passed`, `tests_failed`, `failures[]`, `test_file` |
| `diff` | coder | `files_changed`, `additions`, `deletions`, `patch_path` |
| `approval` | reviewer | verdict, summary |
| `note` | any | free-form summary |
| `retrospective` | architect | phase metrics, lessons, error taxonomy |
| `syntax` | quality gates | parse errors per language |
| `placeholder` | quality gates | TODO/FIXME/stub findings |
| `sast` | quality gates | `findings[]`, `engine`, `baseline_used` |
| `sbom` | quality gates | CycloneDX output location |
| `build` | quality gates | `run_type` (build/typecheck/test), `exit_code`, `duration_ms` |
| `quality_budget` | quality gates | complexity, API, duplication, test ratios + violations |
| `secretscan` | quality gates | secret-like patterns found |
| `mutation-gate` | architect (`write_mutation_evidence`) | `verdict` (pass/warn/fail/skip), `killRate`, `adjustedKillRate`, `survivedMutants` |
| `drift-verification` | architect (`write_drift_evidence`), recording the drift verifier's verdict | `verdict` (approved/rejected), `requirementCoverage` |
| `hallucination-verification` | architect (`write_hallucination_evidence`), recording the hallucination verifier's verdict | `verdict` (approved/rejected), `findings` |

The three gate types are phase-scoped, not task-scoped. They are architect-only writes, stored at `.swarm/evidence/{phase}/mutation-gate.json`, `drift-verifier.json`, and `hallucination-guard.json`. The common-fields sentence above does not apply to them: `task_id` and `agent` are optional (`GateEvidenceBaseSchema` in `src/config/evidence-schema.ts`).

Full field definitions live in `src/config/evidence-schema.ts`.

### Retention

Config keys (`src/config/schema.ts` → `EvidenceConfigSchema`):

| Key | Archive default | Finalize default | Range | Purpose |
|-----|:---:|:---:|:---:|---------|
| `enabled` | `true` | `true` | — | Master switch |
| `max_age_days` | `90` | **30** | 1–365 | Age threshold for archiving |
| `max_bundles` | `1000` | **10** | 10–10000 | Count cap |
| `auto_archive` | `false` | `false` | — | Future gate (config-only) |
| `cache_max_bytes` | _unset_ | _unset_ | 512 B–50 MiB | Optional documents-cache byte cap (issue #1184) |
| `cache_max_records` | _unset_ | _unset_ | 10–100 000 | Optional documents-cache record cap (issue #1184) |

`/swarm archive` applies two-tier retention: age first, then count. The same execution report includes ordinary evidence, generic evaluation runs, and gate-audit detail, and lists only successful deletions. `/swarm finalize` applies tighter retention (30 days / 10 bundles) to keep only recent evidence. Configure via `evidence.max_age_days` and `evidence.max_bundles` in your project config. Use `--dry-run` to preview.

#### Documents cache retention (issue #1184)

The web_search / web_fetch evidence cache at `.swarm/evidence-cache/documents.jsonl`
is **append-only by default**. Records are written by `writeEvidenceDocuments`
(`src/evidence/documents.ts`) on every search/fetch capture and are never removed
unless you opt in to one or both of the cache retention caps:

| Key | Default | Range | Effect |
|-----|:---:|:---:|---|
| `evidence.cache_max_bytes` | _unset_ (append-only) | 512 B–50 MiB | Prune oldest rows until the surviving file is at or below this size |
| `evidence.cache_max_records` | _unset_ (append-only) | 10–100 000 | Prune oldest rows (by `capturedAt`) until the surviving record count is at or below this number |

When either cap is set, `/swarm archive` and `/swarm finalize` also sweep the
documents cache (in addition to evidence bundles). The `/swarm archive` report
shows a **Documents cache** section with inventory, pruned count, and byte size
before/after when it is a dry run, when bundles were archived, or when the prune
removed rows, stopped or failed. `/swarm finalize` shows only a warning when the
prune stopped or failed. The prune is:

- **Bounded in memory, not in file size:** the prune reads the file in 256 KiB
  parts and keeps only a small index entry per row (sort key, position, and
  length), then copies the surviving rows in file order. A line above 16 MiB is
  dropped as corrupt.
- **Aborted only at the index limit:** when more than 500 000 rows fit the byte
  cap, the prune aborts and leaves the file byte-identical. `/swarm archive` and
  `/swarm finalize` report this. Set `evidence.cache_max_records` to resolve it.
- **Atomic:** surviving rows are written to a temp file, fsynced, then renamed
  over the target with Windows-safe retry (`EPERM`/`EBUSY`/`ENOTEMPTY`/`EACCES`,
  5× / 10 ms backoff). On any rewrite failure the temp file is removed and the
  original is left untouched (fail-safe: no-change over partial-change), and both
  commands report the error.
- **Corrupt-row tolerant:** lines that fail `JSON.parse` are dropped from the
  rewrite and reported in the `corrupt` count. They are not relocated to a
  sidecar — the bounded-growth contract requires that corrupt rows stop counting
  toward caps.
- **Project-root contained:** all paths route through `validateSwarmPath`; no
  scan outside `.swarm/`.

> **Append-vs-rewrite race (known, accepted):** the cache is NOT locked during
> a prune. Rows that a `web_search`/`web_fetch` capture adds during the prune are
> copied directly before the rename; the next prune applies the caps to them, so
> the file can be a little above a cap until then. A row that is added between
> that copy and the rename is silently lost from the cache. A rename that contends on Windows is retried. This window is
> accepted because (a) evidence refs are content-addressed
> (`evd_<sha256[:16]>`), so a lost row's ref re-materializes on the next capture
> of the same content, and (b) the prune runs only via explicit `/swarm archive`
> / `/swarm finalize`, not on every write. Locking the write path would tax
> every `web_search` call and is deliberately avoided.

**Example** — cap the cache at 5 MiB and 5000 records:

```json
{
  "evidence": {
    "cache_max_bytes": 5242880,
    "cache_max_records": 5000
  }
}
```

---

## Telemetry

### Location

```
.swarm/telemetry.jsonl
```

Line-delimited JSON. Auto-rotated at 10 MB (`src/telemetry.ts:356`).

### Event Schema

Every line is a JSON object with a timestamp, event name, and event-specific payload:

```json
{
  "timestamp": "2026-04-23T10:42:11.234Z",
  "event": "gate_failed",
  "sessionId": "...",
  "agentName": "reviewer",
  "taskId": "2.1",
  "gate": "sast_scan",
  "reason": "critical finding in src/auth.ts:42"
}
```

### Event Types

The telemetry events are defined in `src/telemetry.ts` and grouped into the categories below:

**Core:** `session_started`, `session_ended`, `agent_activated`, `delegation_begin`, `delegation_end`, `task_state_changed`

**Gates:** `gate_passed`, `gate_failed`

**Execution:** `phase_changed`, `budget_updated`, `model_fallback`, `hard_limit_hit`, `revision_limit_hit`

**Anomalies:** `loop_detected`, `no_op_strong_warning`, `scope_violation`, `qa_skip_violation`, `turbo_mode_changed`

**Loop containment (issue #2063):** `gate_denial_loop`, `execution_stall_warning`, `execution_stall_denied`, `swarm_internals_read_denied`

`execution_stall_warning` and `execution_stall_denied` are the two rungs of the
architect execution-stall ladder and are each emitted **once per non-progress
streak**, so a `warning` with no matching `denied` means the session recovered on
its own. `swarm_internals_read_denied` records a read/glob/grep/bash call that
targeted the installed plugin package; its `target` field is relative to the
package root, never an absolute user path.

**Parallel foundation:** `evidence_lock_acquired`, `evidence_lock_contended`, `evidence_lock_stale_recovered`, `store_lock_stale_broken`, `plan_ledger_cas_retry`

**PRM:** `prm_pattern_detected`, `prm_course_correction_injected`, `prm_escalation_triggered`, `prm_hard_stop`, `prm_hard_stop_delivered`, `prm_hard_stop_terminal`

`prm_hard_stop` records that an escalation reached the maximum (emitted by the
escalation tracker); `prm_hard_stop_delivered` records that the denial actually
reached the agent. A trigger with no matching delivery means the containment
armed but never got through. `prm_hard_stop_terminal` is a third, distinct
record: the episode transitioned to the terminal handoff state (after one
further detection past the hard stop) and entered its cooldown; the bounded
episode state machine, per-ladder counting, and cooldown semantics are
specified in `docs/configuration.md` (Hard-stop episode state machine).

#### Record populations and denominators (audit-facing terms)

The counters above answer different questions because they count different
populations. A trigger row, a delivered denial, a terminal event, a host tool
error, and a completed task are not interchangeable, and none of them is a
causal task-failure rate without its bounded attempt denominator:

| Population | Record source | What it counts | Denominator required for any rate |
|---|---|---|---|
| Hard-stop trigger | `prm_hard_stop` telemetry | An escalation ladder reached its maximum for one episode | Pattern detections (`prm_pattern_detected`) for that ladder, bounded by a stated time window or episode |
| Delivered denial | `prm_hard_stop_delivered` telemetry | The denial actually reached the agent (thrown by the tool-before guardrail) | Matching triggers in the same episode window |
| Terminal event | `prm_hard_stop_terminal` telemetry | An episode transitioned to terminal handoff and cooldown | Episodes that reached a hard stop in the window |
| Host tool error | Tool-invocation failure records — the `max_consecutive_errors` circuit-breaker accounting in `src/hooks/guardrails/tool-before.ts` (documented in `docs/installation.md`); surfaces as `hard_limit_hit` telemetry at threshold (`gate_failed` is a separate event used by plan-ledger task gates, not the tool-error circuit) | Individual tool invocations that failed in the host | Total tool invocations in the window |
| Completed task | Plan-ledger task status records (emitted as `task_state_changed` telemetry) | Tasks that reached completed status | All tasks attempted in the window |

Two cautions when quoting these numbers: summing counters across populations
produces a meaningless figure, and any cache manifest or coverage capture is a
point-in-time artifact — it does not bind every historical runtime episode.

**Environment:** `environment_detected`, `auto_oversight_escalation`, `heartbeat`

### Delegation Cost Fields

Every `delegation_end` event includes token and cost fields:

| Field | Description |
|---|---|
| `tokens_input` | Input tokens attributed to the delegation, or `null` when the producer held no value (unknown — never fabricated as 0; issue #2789) |
| `tokens_output` | Output tokens attributed to the delegation, or `null` when unknown |
| `tokens_reasoning` | Reasoning tokens attributed to the delegation, or `null` when unknown |
| `tokens_cache` | Cache-read/input tokens attributed to the delegation, or `null` when unknown |
| `cost_usd` | Reported or estimated USD cost, or `null` when unavailable |
| `unknown_usage_delegations` | `/swarm costs --json` only: count of delegations whose four token axes were all unknown. Note this includes a `cost_source: 'reported'` line that carried no usage evidence — "reported" attests the cost basis, not the token axes |
| `cost_source` | `reported`, `estimated`, or `unavailable` |
| `model` | Model id used for attribution when known |
| `gate` | Delegation gate/reason when known |
| `retry_index` | Transient retry count for the invocation window when known |
| `cost_evidence` | Bounded fixed-shape provider reports and normalized estimates, including source path, currency, usage, and reason |
| `evidence_status` | `complete` only when a compatible USD amount is available; otherwise `inconclusive` |

Provider-reported cost wins only when its currency is explicitly known and compatible. If only usage is available, configure `pricing.models` to enable estimates. Conflicting or unknown-currency reports remain visible in `cost_evidence` while the legacy projection stays unavailable. Append-only `delegation_cost_correction` lines replace the effective monetary and token snapshot by monotonic version; they never add another delegation. Older telemetry lines remain readable as legacy evidence.

### Fire-and-Forget

Telemetry never blocks the caller. Emit errors are silently swallowed — a failed append won't break a phase. This is deliberate: a broken telemetry write must not fail a phase.

For in-process hooks, register a listener with `addTelemetryListener()` (`src/telemetry.ts:888`).

---

## Curator Summary

Written to `.swarm/curator-summary.json` after the curator runs each phase (`src/hooks/curator-types.ts:8`):

```json
{
  "schema_version": 1,
  "session_id": "...",
  "last_updated": "2026-04-23T10:42:11Z",
  "last_phase_covered": 3,
  "digest": "...",
  "phase_digests": [ /* per-phase rollup */ ],
  "compliance_observations": [
    { "type": "missing_reviewer", "task": "2.1" },
    { "type": "skipped_test", "task": "2.3" }
  ],
  "knowledge_recommendations": [
    { "action": "promote", "id": "lesson-abc123" },
    { "action": "archive", "id": "lesson-xyz999" }
  ]
}
```

`knowledge_recommendations` is a bounded persistence surface: semantic
duplicates collapse to their newest occurrence and at most 200 unique entries
are retained. Hive promotion observations are recorded only when promotion state
actually changes. On the first read of an older bloated summary, the curator
deduplicates and caps the array in place so affected projects recover without a
manual cleanup step.

Evidence bundles under `.swarm/evidence/` may contain multiple retrospective
entries. The knowledge curator ingests every eligible entry independently,
preserving its phase metadata and avoiding replay of unchanged earlier entries
when a later entry is appended. Idempotency claims are project-scoped, so
identical relative evidence paths in separate workspaces cannot suppress one
another. Physical project-root aliases, physical evidence-file aliases, and
filesystem-equivalent relative paths share the same claim, preventing unchanged
evidence from replaying through path spelling differences. Aliases that resolve
outside the project's physical `.swarm/evidence/` tree are rejected.

---

## Curator Findings

Written to `.swarm/evidence/{phase}/curator-findings.json` when the curator LLM emits structured `knowledge_application_findings` blocks (`src/hooks/curator.ts`):

```json
{
  "findings": [
    {
      "knowledge_id": "abc-123",
      "expected_behavior": "save_plan requires knowledge directive ack",
      "observed_behavior": "save_plan called without ack",
      "verdict": "violated",
      "evidence_refs": ["task:1.1", "event:save_plan"]
    }
  ]
}
```

Written atomically (tmp+rename) only when findings are present. Verdict values: `applied`, `ignored`, `violated`, `not_applicable`.

---

## Epic Phase Review

While an epic is open (Epic Mode, opt-in `epic.mode.enabled`), `epic_phase_review` dispatches a read-only phase reviewer and then a phase critic itself, and writes `.swarm/evidence/{phase}/epic-phase-review.json` (`src/epic/phase-readiness.ts`). It records the phase, review time, the binding (plan id, plan structure hash, phase task ids and digests, task-evidence digest), and the reviewer and critic verdicts (critic `null` when the reviewer did not approve). Verdicts are parsed from the agents' own responses, never self-reported. The `phase_complete` gate `epic_phase_readiness` requires both to be APPROVED, bound to the current plan and task evidence, and at most 24 h old. Block codes: `EPIC_PHASE_REVIEW_MISSING`, `EPIC_PHASE_REVIEW_INVALID`, `EPIC_PHASE_REVIEWER_NOT_APPROVED`, `EPIC_PHASE_CRITIC_MISSING`, `EPIC_PHASE_CRITIC_NOT_APPROVED`, `EPIC_PHASE_REVIEW_STALE`, `EPIC_PHASE_PLAN_UNREADABLE`, `EPIC_PHASE_WAVES_OPEN`. Epic Mode emits no telemetry events of its own; use `/swarm epic status` and `/swarm epic report` instead.

---

## Drift Reports

Per-phase plan-vs-reality reports at `.swarm/drift-report-phase-<N>.json` (`src/hooks/curator-types.ts:57`):

```json
{
  "schema_version": 1,
  "phase": 3,
  "timestamp": "2026-04-23T10:42:11Z",
  "alignment": "MINOR_DRIFT",
  "drift_score": 0.28,
  "first_deviation": {
    "phase": 3,
    "task": "3.2",
    "description": "Added retry logic not in original spec"
  },
  "compounding_effects": [ /* cascading deviations */ ],
  "corrections": [ /* suggested reconciliations */ ],
  "requirements_checked": 12,
  "requirements_satisfied": 10,
  "scope_additions": [ /* scope creep entries */ ],
  "injection_summary": "/* truncated, max 500 chars, injected to architect */"
}
```

Alignment values: `ALIGNED`, `MINOR_DRIFT`, `MAJOR_DRIFT`, `OFF_SPEC`.

**Drift scoring logic** (`src/hooks/curator-drift.ts`):

1. Extracts FR-### requirement IDs from `spec.md`, `plan.md`, and the curator digest
2. Computes spec coverage ratio: how many spec requirements appear in the plan and digest
3. Alignment determination:
   - `<50%` spec coverage in plan → `MAJOR_DRIFT`
   - `3+` serious compliance warnings → `MAJOR_DRIFT` (takes priority)
   - `1+` warning or `3+` compliance issues → `MINOR_DRIFT`
   - Plan covers requirements but digest doesn't reference them → `MINOR_DRIFT`
   - No spec present → falls back to compliance-count scoring

When spec requirements are present, `injection_summary` includes a coverage note like `[3/12 FRs covered]`.

---

## Querying

### Built-in Commands

```bash
/swarm evidence                    # list all tasks with evidence
/swarm evidence 2.1                # full evidence for task 2.1
/swarm evidence summary            # phase completion ratios and blockers
/swarm archive --dry-run           # preview archival
/swarm benchmark                   # in-memory perf metrics
/swarm benchmark --cumulative      # scan all evidence, compute pass rates
/swarm benchmark --ci-gate         # non-zero exit if thresholds exceeded
/swarm benchmark --ci-gate --max-cost-usd 1.50
/swarm gate-audit --gates sast,mutation --max-time-ms 120000
/swarm gate-stats --min-samples 6
/swarm benchmark --ci-gate --gate-audit-run audit-abc123
/swarm costs                       # per-agent/task/gate/retry token/cost totals
/swarm costs --json                # machine-readable cost summary
```

`benchmark --cumulative` reads every bundle and computes:

- `review_pass_rate`
- `test_pass_rate`
- Quality metrics: complexity delta, public API delta, duplication ratio, test-to-code ratio

Gate-audit artifacts are immutable, versioned evaluation evidence under
`.swarm/evidence/gate-audit/`. `/swarm archive` applies the configured age and
count retention policy to these nested bundles. Reviewer gate decisions emit a
typed `reviewer_gate_decision` telemetry event so `/swarm gate-stats` can
separate genuine review evidence from fallback, data-quality, and blocked paths.

### Direct Inspection

No DSL. Use standard tools:

```bash
# Count gate failures in the last session
grep '"event":"gate_failed"' .swarm/telemetry.jsonl | wc -l

# Find all tasks with a reviewer rejection
jq 'select(.entries[] | select(.type == "review" and .verdict == "rejected")) | .task_id' \
  .swarm/evidence/*/evidence.json

# Pull the PRM pattern timeline
jq -c 'select(.event | startswith("prm_"))' .swarm/telemetry.jsonl

# Drift score per phase
jq -r '[.phase, .alignment, .drift_score] | @tsv' .swarm/drift-report-phase-*.json
```

---

## Evidence Summary Schema

`/swarm evidence summary` writes a machine-readable artifact (`schema_version: 1.0.0`) with per-phase rollups:

```json
{
  "phaseSummaries": [
    {
      "phase": 2,
      "completionRatio": 0.8,
      "tasksWithEvidence": 4,
      "missingEvidenceByType": {
        "review": 1,
        "test": 0
      }
    }
  ],
  "overallCompletionRatio": 0.75,
  "overallBlockers": [
    { "task": "2.5", "reason": "missing reviewer approval" }
  ]
}
```

Per-task: `hasReview`, `hasTest`, `hasApproval`, `missingEvidence[]`, `isComplete`, `blockers`.

---

## Related

- [Commands Reference](commands.md) — `/swarm evidence`, `/swarm archive`, `/swarm benchmark`
- [Architecture Deep Dive](architecture.md) — how evidence flows through the pipeline
- [Configuration](configuration.md) — `evidence.*` keys

## Verification Receipts

`/swarm receipt <task|phase> <id> [--export]` (and the `receipt` tool) emit a
portable, hash-backed record of the durably recorded gate outcomes for a
task or phase: bounded gate records (id, outcome, code, responsible actor,
evidence refs — never raw command output), the snapshot hashes the gates
were evaluated against, and content-hashed artifact refs. A gate that ran
but left no durable record is absent from the receipt (nothing is
reconstructed), so the receipt attests the durable state, not an
execution trace. Task-kind gate outcomes derive from the durable entry via
the shared `src/evidence/gate-outcome.ts` derivation (#3560):
verdict-bearing records reflect the recorded verdict (`APPROVE`→`pass`,
`REJECT`→`block`, `CONCERNS`→`pass`+`code` — durable CONCERNS is the
task-level advisory form; a PRESENT verdict that is not one of those
recognized strings — including a non-string value — yields `error`, so a
malformed or future-vocabulary verdict can only degrade toward scrutiny,
never improve to pass), while
presence-only records (pre_check/reviewer/test_engineer/critic family)
attest pass-on-presence honestly by producer contract — those writers
record only on positive settlement and failure DELETES the key. The
limitation that follows: absence cannot distinguish "gate never ran" from
"gate ran and failed (record deleted)"; failure detail lives in
`workflow.lastOutcome`/`retryHistory` (capped, lossy) and is intentionally
not derived into gate rows. An empty `gates` map yields a `task_evidence`
row with `not_applicable` — or `pass`+`code:'no_mutation_settlement'` ONLY
when the canonical `isDurableNoMutationSettlement` predicate holds
(authoritative generation-0 idle/complete workflow with a bound proof); a
marker merely retained through a blocked/closed transition does not
qualify — never a fabricated pass. The evidence-summary bridge shares the
same derivation and reports the RECORDED verdict (`rejected`/`approved`/
`warn`/`fail`/`pass`, with the recorded token in the entry summary and
`durable_verdict` metadata), so a REJECT stays distinguishable from a
malformed verdict and no surface collapses a durable failure into a pass.
Receipt outcome rows attest the RECORDED verdict only — council quorum
adequacy, identity-digest validity, and workflow freshness are adjudicated
by the task-completion gate and the state-rehydration path, so a record the
platform would refuse still renders as its recorded verdict (#3561
disclosure). Every dynamic cell of the rendered receipt Markdown is
escaped (`|`, CR/LF) so durable bytes cannot forge a table row absent from
the hash-bound receipt.json (#3561 FB-003).
Receipts are stored
under `.swarm/evidence/receipts/` as JSON plus rendered Markdown;
`--export` writes a self-contained bundle (receipt + Markdown + byte-copies
of every cited artifact) under
`.swarm/plan-export/receipt-<kind>-<id>-<shorthash>/`.

`/swarm receipt --verify <bundle>` re-checks the receipt hash and every
artifact digest on any machine — including a fresh clone with no `.swarm/`
state — and exits nonzero on any mismatch with a typed failure
(`corrupt_json`, `unsupported_format_version`, `schema_mismatch`,
`receipt_hash_mismatch`, `missing_artifact`, `digest_mismatch`,
`path_escape`). Verify performs zero writes and touches nothing but the
bundle. This is internal-consistency proof (contents vs their own recorded
hashes, with persisted gate-report digests RE-DERIVED from the bundled
bytes, FB-004) that reviewers can attach to a PR — not external
attestation: a forger who recomputes every digest consistently needs an
out-of-band capture-time anchor, a documented follow-up.

Capture is best-effort: a phase's bounded gate report is durably captured at
the successful commit boundary, fail-open to phase completion (a receipt
failure never fails a phase whose gates passed). Phases completed before
this feature have no persisted report and produce a clear error — there is
no historical backfill.

Documented limitations: hash-only integrity is spoofable by a determined
local actor or a recomputing model (integrity against the model covers
lazy falsification — stale digests are detected by re-derivation — not
full recomputation); receipt JSON and verify output carry digests and
identifiers (gate id, outcome, code, actor, relative paths) but never raw
command output, while an exported bundle CONTAINS the cited evidence
artifacts bytes; absent `command`/`exit_code`/`output_digest` fields mean
no durable producer recorded them (omitted, never reconstructed); path
normalization is byte-exact forward-slashing without case-folding;
exported plan-export bundles are reaped at `/swarm close` (the retention
registry's keyspaceBound reaper for the `verification-receipts` stream).
