# Knowledge System

Swarm tracks two kinds of knowledge:

- **Swarm knowledge** — project-specific lessons learned during a session. Lives in `.swarm/knowledge.jsonl`.
- **Hive knowledge** — evergreen lessons that have been confirmed across projects. Lives in your user data directory.

When an architect receives a new message, entries from both stores are merged and deduplicated before injection.

> **v2 actionable directives.** Knowledge entries can carry optional fields
> (`triggers`, `required_actions`, `forbidden_actions`, `applies_to_tools`,
> `applies_to_agents`, `directive_priority`, `generated_skill_path`). The
> Architect receives these as a structured `<swarm_knowledge_directives>`
> block and must acknowledge each applicable directive (`KNOWLEDGE_APPLIED`)
> or explicitly close it as not-applicable, skipped, or violated
> (`KNOWLEDGE_N_A reason=...` / `KNOWLEDGE_IGNORED reason=...` /
> `KNOWLEDGE_VIOLATED reason=...`). See [Actionable directives](#actionable-directives-v2) and
> [Knowledge application contract](#knowledge-application-contract-v2) below.

---

## Storage Locations

### Swarm (per-project)

```
.swarm/knowledge.jsonl            # active entries
.swarm/knowledge-rejected.jsonl   # entries that failed validation
.swarm/knowledge-receipts-v2.jsonl          # authoritative receipt journal
.swarm/knowledge-receipts-v2.snapshot.json  # rebuildable live-state checkpoint
.swarm/knowledge-receipts-v2-archive.jsonl  # receipt history, file 1
.swarm/knowledge-receipts-v2-archive.2.jsonl  # receipt history, next files (2, 3, ...)
```

The V2 receipt files are always anchored to this canonical project root. They
never follow a knowledge link and never move to the hive or a cohort store.

Phase close validates the receipt journal and archive within their own store
budgets. It binds their logical state to the phase evidence and checks it under
the receipt lock before recording phase completion. An equivalent compaction
keeps the phase evidence identity stable. If another writer holds the receipt
lock, wait for it to finish and retry phase close.

New compaction checkpoints record the archive prefix they depend on. Restore
the journal and archive together from a verified backup if that prefix is
missing or damaged. Checkpoints written by older versions lack a record of
that prefix. Keep a matching pre-upgrade backup of both files for downgrade.

### Hive (cross-project)

Resolved platform-specifically:

| Platform | Path |
|----------|------|
| Linux | `$XDG_DATA_HOME/opencode-swarm/shared-learnings.jsonl` (default `~/.local/share/opencode-swarm/`) |
| macOS | `~/Library/Application Support/opencode-swarm/shared-learnings.jsonl` |
| Windows | `%LOCALAPPDATA%\opencode-swarm\Data\shared-learnings.jsonl` |

Rejected hive lessons: `shared-learnings-rejected.jsonl` next to the main file.

### Link tier (shared across worktrees)

An opt-in knowledge store shared between worktrees of the same project (or
between similar projects that share a link name). Lives beside the hive store:

```
<dataDir>/links/<linkId>/
  knowledge.jsonl
  knowledge-rejected.jsonl
  knowledge-retractions.jsonl
  ...
```

Each linked worktree keeps a pointer at `.swarm/link.json`:

```json
{ "version": 1, "linkId": "<id>", "createdAt": "<ISO-8601>", "source": "manual" }
```

#### Commands

| Command | Purpose |
|---------|---------|
| `/swarm link [name\|status]` | Link this worktree. Default name is the project hash (all worktrees of one repo share a store). Supply a name to tie similar projects together. |
| `/swarm link status` | Show current link state. |
| `/swarm unlink [--no-copy]` | Unlink. By default, copies shared lessons back to the local swarm store first; `--no-copy` skips that copy. |

#### Auto-detection

At session start, if multiple worktrees for the same project are detected, the
Architect emits a one-time, non-blocking suggestion to link. The suggestion is
suppressed after the first display per session.

#### Shared vs per-worktree files

When linked, the following files are **redirected** to the shared store:

- `knowledge.jsonl`
- `knowledge-rejected.jsonl`
- `knowledge-retractions.jsonl`
- Counter baseline
- Quarantine
- Unactionable queue
- Application log

The following remain **per-worktree** (not redirected):

- `.knowledge-shown.json`
- V2 receipt journal, snapshot, archive, and receipt lock
- Plan (`.swarm/plan.json`, `.swarm/plan.md`)
- Evidence (`.swarm/evidence/`)

#### Caveats

- **2-second cache TTL.** Cross-process writes by another linked worktree may
  not be visible for up to 2 seconds. If you just wrote a lesson and another
  worktree queries immediately, it may see the prior state.
- **Manual cleanup.** `<dataDir>/links/` accumulates one directory per linkId.
  After all peers unlink, the shared store is **not** auto-deleted. Prune
  abandoned stores manually:
  ```
  rm -rf <dataDir>/links/<old-link-id>/
  ```
- **Outcome-history reset.** When a worktree first links, outcome-history
  counters in the shared store re-accrue from zero. This is a documented
  "self-healing ranking effect" — prior per-worktree counters do not carry
  over, so the shared store's confidence signal starts fresh.
- **Close-stage behavior.** `/swarm close` skips archiving shared
  knowledge-family artifacts when linked, because peers may still be active.
- **Orphaned local file diagnostic.** When linked, `.swarm/knowledge.jsonl` is
  ignored unless it is the link-store symlink. If a regular local
  `.swarm/knowledge.jsonl` remains beside `.swarm/link.json`, the link resolver
  emits a debug warning and reports the shared-store path as authoritative.

---

## Entry Schema

Every entry is a JSON line with these fields (see `src/hooks/knowledge-types.ts`):

```json
{
  "id": "lesson-abc123",
  "tier": "swarm",
  "lesson": "Prefer stream.Readable.from(generator) over async iterators for backpressure.",
  "category": "architecture",
  "tags": ["node", "streams"],
  "scope": "global",
  "confidence": 0.9,
  "status": "established",
  "confirmed_by": ["..."],
  "retrieval_outcomes": [],
  "phases_alive": 0,
  "max_phases": 10
}
```

Swarm entries add `project_name` and a `PhaseConfirmationRecord[]`. Hive entries add `source_project` and `encounter_score`.

---

## Lifecycle

### Creation

Entries can be created four ways:

1. **Agents write via `knowledge_add` tool** — normal flow during a phase.
2. **Manual: `/swarm promote "<lesson>" --force --reason "<why>"`** — write directly to hive. Direct text without a qualifying independent receipt is refused by the default-on application-evidence gate unless the audited `--force --reason` override is given.
3. **Curator recommends** — LLM-driven promotions from the curator agent.
4. **Migration: `/swarm knowledge migrate`** — one-time import from legacy `.swarm/context.md`.

### Reinforcement

Near-duplicate lessons are not discarded when they match an active swarm entry.
The curator and `knowledge_add` reinforce the existing entry by appending one
`confirmed_by` record for the current phase when that phase is not already
present. Same-phase repeats are idempotent no-ops. A real new phase
confirmation refreshes `updated_at`, resets `phases_alive` to `0`, and
recomputes confidence from the distinct phase-confirmation count.

Retrieval is also a confirmation signal (#1768): when the architect auto-
injection path or a delegate injection surfaces an entry during a phase, that
entry accrues a `confirmed_by` record for the phase (same dedup and confidence
recompute as reinforcement). This lets multi-phase confirmation accumulate from
normal loop activity, not only from near-duplicate re-adds. History is capped at
`MAX_CONFIRMED_BY` (50) records per entry.

### Promotion (swarm → hive)

Three routes in `checkHivePromotions()`:

| Route | Trigger |
|-------|---------|
| Explicit | `hive_eligible=true` AND ≥3 distinct phases confirmed |
| Fast-track | Authorized manual fast-track: requires `hive_fast_track_authorized`; a tag alone does not authorize it |
| Age-based | Entry age ≥ `auto_promote_days` (default 90) |

Every route also faces the application-evidence and policy gates (`knowledge.promotion_min_terminal_applications`, default 1 — at least one independent terminal receipt; set 0 to opt out).

Manual: `/swarm promote --from-swarm <id>` (promotes when the swarm entry has a qualifying independent receipt; otherwise it needs `--force --reason`).

### Quarantine / Restore

Quarantined entries are hidden from queries but preserved:

```bash
/swarm knowledge quarantine lesson-abc123 "false positive"
/swarm knowledge restore lesson-abc123
```

`/swarm knowledge restore <id>` also restores **archived** entries: an
`archived`-status entry is restored to its pre-archive lifecycle status (e.g.
`established` or `promoted`), recording the prior status at archive time. This
is useful for recovering an erroneously archived entry without losing its
confirmations or standing.

Quarantined, archived, and `quarantined_unactionable` entries are inactive for
query injection, hive promotion, and hive encounter-score reinforcement. New
near-duplicate evidence reinforces only active entries; inactive duplicates stay
archived/quarantined and a fresh candidate can be created instead.

### Expiration (N-phase TTL decay)

At every successful phase completion, `sweepAgedEntries()` runs:

1. Increments `phases_alive` on all active entries.
2. Archives entries whose `phases_alive > max_phases`.
3. TTLs: `default_max_phases` (10) for most, `todo_max_phases` (3) for `todo`-category entries.
4. **Promoted entries are TTL-exempt** — they live until explicitly quarantined.

TODO entries are *removed*, not archived, after their TTL.

---

## Query and Injection

Knowledge is injected into the architect's prompt at phase start via `createKnowledgeInjectorHook()`. The reader merges swarm + hive with near-duplicate removal (Jaccard bigram similarity).

**Injection budget** adapts to available context:

| Context headroom | Regime |
|------------------|--------|
| >60% | Full budget — up to `max_inject_count` entries, `inject_char_budget` chars |
| 20–60% | Half — half the entries, half the chars |
| 5–20% | Quarter — minimal injection |
| <5% | Skipped |

Defaults:

- `max_inject_count`: 5 entries
- `inject_char_budget`: 2000 chars total
- `max_lesson_display_chars`: 120 chars per lesson (truncation only; stored text unchanged)
- `dedup_threshold`: 0.6

---

## Configuration

All keys live under `knowledge.*` in your config (see `KnowledgeConfigSchema` in `src/config/schema.ts`, ~line 1651). Related blocks `learning.realtime_admission`, `learning.prm_persistence`, and `learning.dedup_sweep` are a separate top-level `learning.*` config (`LearningConfigSchema`), not part of this table.

| Key | Type | Default | Purpose |
|-----|------|:---:|---------|
| `enabled` | bool | `true` | Master switch |
| `swarm_max_entries` | int | 100 | FIFO cap per project |
| `hive_max_entries` | int | 200 | FIFO cap cross-project |
| `auto_promote_days` | int | 90 | Age threshold for auto-promotion |
| `max_inject_count` | int | 5 | Max entries per injection |
| `inject_char_budget` | int | 2000 | Total injection block size |
| `max_lesson_display_chars` | int | 120 | Per-lesson truncation |
| `dedup_threshold` | float | 0.6 | Near-duplicate detection |
| `scope_filter` | array | `["global"]` | Scope tags to include |
| `hive_enabled` | bool | `true` | Read/write hive knowledge |
| `validation_enabled` | bool | `true` | Run 3-layer validator |
| `evergreen_confidence` | float | 0.9 | Confidence threshold for evergreen |
| `evergreen_utility` | float | 0.8 | Utility score for evergreen |
| `low_utility_threshold` | float | 0.3 | Flag for removal at or below |
| `min_retrievals_for_utility` | int | 3 | Retrievals before utility scoring |
| `receipt_close_grace_days` | int | 7 | Days to retain resolved receipt membership after its phase closes (`0`-`3650`) |
| `default_max_phases` | int | 10 | General TTL |
| `todo_max_phases` | int | 3 | TODO-category TTL |
| `same_project_weight` | float | 1.0 | Encounter score (source project) |
| `cross_project_weight` | float | 0.5 | Encounter score (other projects) |
| `enrichment.max_calls_per_day` | int | 30 | Dedicated daily quota for curator/close-time/unactionable-hardening LLM enrichment of plain prose into actionable directives |
| `enrichment.quota_window` | `"utc"`/`"local"` | `"utc"` | Calendar window for the enrichment quota |
| `enrichment.batch_size` | int | unset | Optional enrichment batch size (1-100) |
| `delegate_max_inject_count` | int | 8 | Max knowledge directives injected into a delegated subagent's prompt (0-50) |
| `context_budget_threshold` | int | unset | Minimum headroom, in characters, required for knowledge injection; injection is skipped below it. Unset uses 300 |
| `rejected_max_entries` | int | 20 | Max rejected lessons kept in the rejected log (1-1000) |
| `schema_version` | int | 1 | Schema version of the knowledge store format |
| `directive_min_confidence` | float | 0.75 | Confidence above which a tool/agent match strongly boosts ranking |
| `min_encounter_score` | float | 0.1 | Encounter-score floor |
| `initial_encounter_score` | float | 1.0 | Initial encounter score for newly promoted hive entries |
| `encounter_increment` | float | 0.1 | Score increment per encounter |
| `max_encounter_score` | float | 10.0 | Encounter-score cap |
| `sweep_enabled` | bool | `true` | Age-based sweep of stale entries |
| `confidence_floor_action` | `"none"`/`"demote"`/`"quarantine"` | `"demote"` | Action for an entry at the confidence floor with a net-negative outcome signal |
| `confidence_floor_min_outcomes` | int | 3 | Minimum outcome evidence before acting on a floor entry |
| `confidence_floor_signal_threshold` | float | 0 | Outcome-signal threshold below which a floor entry is acted on (-1 to 1) |
| `contradiction_threshold_action` | `"tag_only"`/`"quarantine"` | `"quarantine"` | Action when the contradicted count crosses the threshold in the window |
| `contradiction_quarantine_threshold` | int | 3 | `contradicted` events within the window required to fire the action |
| `contradiction_quarantine_window_days` | int | 30 | Window in days for counting `contradicted` events |
| `promoted_demotion_min_negative_phases` | int | 3 | Consecutive net-negative phase evaluations before a `promoted` entry is demoted to `established` |
| `promoted_demotion_signal_threshold` | float | -0.3 (`OUTCOME_BLOCK_THRESHOLD`) | Outcome-signal level at or below which a promoted entry's negative-phase counter increments |
| `promotion_min_terminal_applications` | number | 1 | Independent validated terminal-application receipts required for the `validated_terminal_applications` promotion gate; `0` opts out |
| `promotion_min_distinct_cohorts` | int | 0 | Distinct canonical cohort ids required among those receipts |
| `promotion_require_actionable` | bool | `true` | Require an actionable directive before promotion; prose-only lessons stay in the swarm tier |
| `realtime_learning_nudge.enabled` | bool | `true` | Architect-only in-session nudge to capture durable lessons |
| `realtime_learning_nudge.first_after_tool_calls` | int | 10 | First session tool-call count at which to nudge (1-1000) |
| `realtime_learning_nudge.repeat_after_tool_calls` | int | 25 | Additional tool calls before repeating the nudge (1-1000) |
| `retrieval.mmr_lambda` | float | 0.5 | MMR trade-off: 1 = pure relevance, 0 = pure diversity |
| `retrieval.cold_start_bonus` | float | 0.08 | Exploration bonus for brand-new, never-applied entries (0-0.5) |
| `retrieval.cold_start_max_age_phases` | int | 3 | Max age in phases for the cold-start bonus |
| `retrieval.synonym_min_cooccurrence` | int | 3 | Tag co-occurrence count at which a pair is treated as synonyms |
| `retrieval.synonym_map_max_pairs` | int | 500 | Cap on retained synonym pairs (LRU-evicted) |

---

## Migration

`/swarm knowledge migrate` imports from legacy `.swarm/context.md` into `.swarm/knowledge.jsonl`. Idempotent — a sentinel file `.swarm/.knowledge-migrated` prevents re-runs.

Receipt migration is separate and automatic. The first receipt-ledger operation
performs a lazy, lock-protected cutover; plugin initialization does no migration
I/O. Only complete, still-live retrievals from this project's local legacy event
file are imported. Missing, evicted, linked, malformed, or partial legacy state
is recorded as typed `legacy_unverifiable` uncertainty and is never reconstructed
from counters or inferred from cohort data. V2 is read first throughout cutover,
and legacy access is restricted to the explicit imported pre-cutover trace set
until that set drains to zero.

Legacy sections imported (each bullet's category is inferred from its text into a current
`KnowledgeCategory` — see `inferCategoryFromText` in `src/hooks/knowledge-migrator.ts`):

- `lessons-learned`
- `patterns`
- `sme-cache`
- `decisions`

Entries that fail schema validation are dropped. Near-duplicates are collapsed via the dedup threshold.

---

## Validation

Three layers enforce quality. An entry must pass all three or it lands in `-rejected.jsonl`:

1. **Structural** — length 15–280 chars, valid category, scope, confidence in [0,1].
2. **Content safety** — rejects dangerous commands (`rm -rf`, `mkfs`, `chmod 777`, `eval`, etc.) even in lesson text.
3. **Semantic** — flags vague lessons (no technical reference + no action verb) and contradictions with existing entries.

---

## Quality Signals

### Evergreen

Entries with `confidence ≥ 0.9` AND `utility_score ≥ 0.8` are marked evergreen. They survive curation sweeps without review.

### Low-utility

Calculated after `min_retrievals_for_utility` retrievals (default 3). Entries at or below `low_utility_threshold` (default 0.3) with `shown_count ≥ 5` are flagged for removal. (Pre-v2 entries used `applied_count` as the dominant signal; the v1→v2 normalizer copies the legacy field into `shown_count` on read so historical entries continue to trip this audit correctly. New code must read `shown_count` for "saw it" and `applied_explicit_count` for "applied it".)

### Encounter score (hive-only)

Hive entries track an `encounter_score` weighted by project:

- Same project encounter: × `same_project_weight` (default 1.0)
- Cross-project encounter: × `cross_project_weight` (default 0.5)

This prevents one noisy project from dominating hive promotions.

---

## Commands

| Command | Purpose |
|---------|---------|
| `/swarm knowledge` | List active entries |
| `/swarm knowledge migrate` | Import legacy `.swarm/context.md` |
| `/swarm knowledge quarantine <id> [reason]` | Hide entry from queries |
| `/swarm knowledge restore <id>` | Restore a quarantined or archived entry |
| `/swarm promote <text>` | Write new hive entry (needs `--force --reason` without an independent receipt) |
| `/swarm promote --from-swarm <id>` | Promote existing swarm entry |
| `/swarm curate` | Run curator review, apply gated recommendations when session context exists, and review hive promotion candidates |

See [Commands Reference](commands.md) for full flag details.

---

## Related

- [Architecture Deep Dive](architecture.md) — knowledge in the control loop
- [Evidence and Telemetry](evidence-and-telemetry.md) — how retrieval outcomes feed utility scoring
- [Configuration Reference](configuration.md) — full `knowledge.*` schema

---

## Actionable directives (v2)

A v2 entry can carry optional metadata that turns a passive lesson into an
actionable directive. All fields are optional and v1 entries continue to read
without migration.

| Field | Type | Purpose |
|-------|------|---------|
| `triggers` | `string[]` | Phrases that surface the directive when the current task / tool / agent context matches. |
| `required_actions` | `string[]` | What the architect / subagent MUST do when the trigger fires. |
| `forbidden_actions` | `string[]` | What the directive forbids. |
| `applies_to_agents` | `string[]` | Agent role names (snake_case) the directive applies to. |
| `applies_to_tools` | `string[]` | Tool names the directive applies to. |
| `verification_checks` | `string[]` | Reviewer / test_engineer / runtime checks. |
| `directive_priority` | `"low"\|"medium"\|"high"\|"critical"` | Ranking + enforcement weight. |
| `source_refs` | `string[]` | Pointers (file:line, plan section). Sanitized; no path traversal. |
| `source_knowledge_ids` | `string[]` | UUIDs of source entries (for derived/clustered entries). |
| `generated_skill_slug` | `string` | Slug of compiled SKILL.md. |
| `generated_skill_path` | `string` | Repo-local path to compiled SKILL.md. Must live under `.opencode/skills/generated/` or `.swarm/skills/proposals/`. |
| `last_applied_at` | ISO 8601 | Updated by `recordAcknowledgment("applied")`. |
| `last_acknowledged_at` | ISO 8601 | Updated by any explicit ack. |

Retrieval-outcome counters now distinguish:

- `shown_count` — included in an injection block.
- `acknowledged_count` — any explicit ack received.
- `applied_explicit_count` — explicit `KNOWLEDGE_APPLIED`.
- `ignored_count` — explicit `KNOWLEDGE_IGNORED` (relevant but deliberately not followed).
- `n_a_count` — explicit `KNOWLEDGE_N_A` (not applicable; neutral, event-log
  only — intentionally stripped before per-entry `retrieval_outcomes`, so it
  is never persisted on entries and never reaches the outcome signal).
- `violated_count` — explicit `KNOWLEDGE_VIOLATED` (or runtime-inferred).
- `succeeded_after_shown_count` — phase succeeded after this entry was shown.
- `failed_after_shown_count` — phase failed after this entry was shown.

**Frozen legacy fields** (kept on disk for backward compatibility, never
auto-incremented in v2):

- `applied_count` — pre-v2 it was bumped on every "shown" event. The v1→v2
  normalizer copies the historical value into `shown_count` on read.
- `succeeded_after_count` / `failed_after_count` — replaced by
  `succeeded_after_shown_count` / `failed_after_shown_count`.

If you have analytics or downstream tooling that reads `applied_count`,
migrate it to `shown_count` (for "shown") or `applied_explicit_count` (for
"actually applied"). The frozen fields still exist on disk; they will not
change after this release.

---

## Action-aware retrieval

The injector now uses
`searchKnowledge({ directory, config, context: ctx, mode: 'auto_injection', agent: 'architect' })`
where `ctx` carries the current phase, task id, tool/action name, target agent,
file paths, recent reviewer/test failures, declared scope, and a `mode` value
(`phase_start`, `delegation`, `tool_before`, `phase_complete`, `manual_recall`,
`curator`). The unified `searchKnowledge` service supersedes the earlier
`readContextualKnowledge` helper and is also used by `knowledge_recall`.

Ranking rules:

- A `directive_priority: "critical"` entry whose trigger / tool / agent matches
  the context is **forced into the top-N within budget**.
- An entry whose `confidence >= directive_min_confidence` and whose
  `applies_to_tools` / `applies_to_agents` matches the current action gets a
  strong rank boost.
- Entries with an active `generated_skill_path` are preferred over raw lesson
  repetition.
- Archived entries are excluded (also enforced by `knowledge_recall`).

`knowledge_recall` returns each result with a `score_breakdown` object so
agents and diagnostics can see how the final score was composed. The breakdown
includes text, metadata, directive, confidence, generated-skill, outcome,
cold-start, synonym, trigger-recall, status, and final-score components.

Cache key: phase + tool + action + targetAgent + taskId + filePaths hash +
SHA-1(ctx.lastUserMessage)[:16]. The phase-only cache from v1 has been
retired. The user-message hash invalidates the cache between user turns
and within a turn (e.g., after message compaction).

---

## Knowledge application contract (v2)

The Architect now receives a structured directive block. Its receipt metadata
also carries the originating retrieval trace so acknowledgments join the exact
`(trace_id, entry_id)` pair rather than an entry ID from another display:

```
<swarm_knowledge_directives>
- id: <uuid>
  confidence: 0.94
  priority: critical
  trigger: coder delegation modifying source files
  required: call declare_scope before coder delegation
  forbidden: bash/eval/heredoc file writes
  skill: file:.opencode/skills/generated/scope-discipline/SKILL.md
  verification: reviewer must reject scope bypass
</swarm_knowledge_directives>
```

The Architect prompt requires inspecting this block before:

1. Producing or saving a plan (`save_plan`).
2. Updating a task status (`update_task_status`).
3. Delegating to coder, reviewer, test_engineer, sme, docs, or designer.
4. Calling `phase_complete`.
5. Escalating or invoking `skill_improve`.

For each applicable directive, the Architect emits the exact colon-separated token pair
carried by the block above (the `(trace_id, entry_id)` pair, not a bare entry id):

- `KNOWLEDGE_APPLIED:<trace_id>:<entry_id>` — directive observed in the next compliant action.
- `KNOWLEDGE_N_A:<trace_id>:<entry_id> reason=<short>` — does not apply this turn (neutral).
- `KNOWLEDGE_IGNORED:<trace_id>:<entry_id> reason=<short>` — judged relevant but deliberately not followed (counts against the directive).
- `KNOWLEDGE_CONTRADICTED:<trace_id>:<entry_id> reason=<short>` — current authority or repository evidence disproves it.
- `KNOWLEDGE_VIOLATED:<trace_id>:<entry_id> reason=<short>` — runtime evidence shows it was breached.

Chat-text markers (KNOWLEDGE_APPLIED/N_A/IGNORED/CONTRADICTED/VIOLATED) are the sole mechanism that
satisfies the knowledge-application enforcement gate. The `knowledge_receipt` tool
(which replaced the former `knowledge_ack`) records knowledge-usage receipts for
audit — including applied/ignored/n_a/contradicted outcomes and new-lesson persistence
— but does NOT satisfy the enforcement gate.

### Outcome and source semantics (issue #2032)

Every producer and consumer of knowledge terminals shares one typed contract
(`ReceiptOutcome` + `ReceiptSourceCode`, declared once in
`src/hooks/knowledge-receipt-ledger.ts`):

| Outcome | Meaning | Outcome signal | Gate obligation |
| --- | --- | --- | --- |
| `applied` | the directive was followed | positive | clears |
| `ignored` | judged relevant but deliberately not followed | negative | clears only with a reason |
| `n_a` | not applicable to the current action | neutral | clears only with a reason |
| `contradicted` | current authority or evidence disproves it | negative | blocks phase until remediated |
| `violated` | runtime evidence shows a breach | negative | blocks phase until remediated |

`n_a` clears ONLY the acknowledgement/applicability obligation. It never
proves application, never produces promotion evidence, and never satisfies
high-risk acceptance on its own; delegate self-report remains non-independent,
with reviewer adjudication and deterministic test/evidence as the independent
verification roles. `unacknowledged` (silent non-critical exposure) and
`no_relevant` (empty-trace tombstone) are audit-only event types, never
terminal outcomes.

`source` records WHO produced a terminal as a provenance class, distinct from
the `agent` identity field: `delegate` (the exposed agent's own self-report —
stamped on every delegate terminal in both the V2 ledger and the diagnostic
event log), `reviewer` (independent verdict), `architect` /
`architect_marker`, `test_engineer`, `phase_override`,
`application_gate_staleness_release` / `application_gate_denial_limit_release`
(nonterminal, audited gate releases), `manual`, `migration`, and `unknown`. Legacy records
with an absent or ambiguous source stay `unknown` — never coerced to
`delegate`, `ignored`, or zero. The `knowledge_receipt_transition`
observability payload carries `receiptSemantics` (currently `2`) versioning
this meaning contract.

One documented asymmetry is preserved by design: the V2 ledger and the
diagnostic event log store `n_a` verbatim, while the legacy
`knowledge-application.jsonl` audit log has no `n_a` result value and
down-converts it to `acknowledged` (knowledge-application.ts). Historical
records are never rewritten.

### Receipt authority and diagnostic log

Correctness-critical receipt state is committed to the canonical project's V2
journal before a directive is displayed or a terminal is accepted:

```
.swarm/knowledge-receipts-v2.jsonl
```

Only the exact final displayed set becomes retrieval membership; candidates
removed by ranking, filtering, or caps create no obligation. If optional
injection membership cannot be committed, the block is not displayed. Terminal
validation and commit are one cross-process-locked transition, so duplicate,
late, and reordered outcomes are idempotent or explicitly rejected. Best-effort
legacy, counter, promotion, and observability writes occur only after the
correctness lock is released.

Each membership record carries an optional numeric `phase_id` alongside its
display label (#2947). The label is mutable by design — the plan cursor may
advance between injection and phase completion (#2532) and phase statuses are
re-derived on every save — so every phase-keyed read (the phase-complete
critical-directive gate, close/intent stamping, and terminal-batch phase
checks) matches `phase_id` first, then falls back to the id parsed from a
legacy record's immutable stored label, then to verbatim label equality. New
memberships persist the id explicitly when the committing path knows it;
older records are backfilled by `/swarm doctor --fix` (check
`knowledge-receipt-phase-id`) or by `repair_knowledge_receipt_ledger` with
`operation: 'backfill_phase_id'` — a journaled, idempotent migration that
never rewrites a stored label.

#### Receipt retention

Every receipt is kept. No receipt is dropped or summarized, so disk use grows
with the number of receipts. History moves from the journal to the archive
files. One archive file holds at most 10,000 rows or 16 MiB. When it is full,
the next file starts. A full file is never changed, renamed, or deleted.

The journal must stay readable, so rows leave it by these rules. Grace is
`knowledge.receipt_close_grace_days`.

| Row | Leaves the journal |
|---|---|
| Critical, with a phase that the row's own session did not close | Never. It can still block a gate. The next row is the one exception. |
| Critical, in a lane child session whose parent closed the phase | After grace |
| Critical architect directive, not closed | Never. It can still block a gate. |
| Phase closed for the row | After grace |
| Not critical, phase closed by another session after the row was written (for example, a lane row of a child session) | After grace |
| No phase, any other row | After grace, at least 7 days |
| Not critical, phase never closed | After grace, at least 30 days |

A lane child never closes a phase itself. Its parent does that for it, and only
when the parent is proven: the record of a critical row names the direct parent
of the session. The plugin takes it from the host events, then from the
delegation record, then from the host (one second at most). The row stays in the
journal when no parent is recorded, when two different parents are recorded, or
when the child has gates of its own. A parent that is recorded later does not
release an open critical row that was written without one; that counts as two
different parents. The same holds when a parent is known and the child later gives a
directive to a delegate of its own, as an architect does. A child has gates of its
own when it was shown architect directives, also by the recall that ended a repair,
or started to close a phase itself, also when only an archive file still shows that.
A row of an older version with an unknown kind counts too. Rows of a grandchild stay
until its own direct parent closes the phase. A row that the child gets after the
close stays until the parent closes the phase again.

A parent is kept while the child has a critical row that can block a gate. While
the child has only other rows in the journal, its parent is normally kept too (the
newest 500 at most). After that the parent is forgotten, and a different parent
that is recorded later does not count as a second one. A contradiction is never
forgotten, except when a repair drops its record. The journal holds 1,000 parents.
A new child above that replaces the oldest child without such a critical row. If
there is none, no parent is recorded for the new child, and its critical rows stay.

The close of the parent and the closes of its children are one write. If not all
child closes fit at the 32 MiB limit, the parent's own close is still recorded and
`phase_complete` warns with the number of closes that are missing. Run the repair
and then `phase_complete` for the same phase again. `/swarm close` warns too, but
it has removed the plan, so `phase_complete` cannot run for it again. The repair
then makes room but does not move those rows. They stay until the same session
closes that phase number again, in a later plan.

Reviewer lists contain the directives of all sessions in a phase. After parent A
closes the phase, the critical rows of its children are closed, so they also leave
the lists that reviewers of other architects get for that phase.

While a session holds an open critical architect directive, the
architect directives of its newest phase and task stay too, critical or not. The
application gate needs them to select the current scope.

Size pressure starts when the journal is larger than 3 MiB. The oldest rows
that cannot block a gate then move until the journal is under 1.5 MiB. Rows
younger than 24 hours stay, except when the architect runs the repair. The
2,000-record threshold only starts a checkpoint rewrite; it is not a retention
limit.

An answer can arrive after its row was archived. The ledger finds the row in the
archive files, validates it as usual, and brings it back to the journal with the
answer. New receipts are refused at 28 MiB, which keeps 4 MiB free for answers
and phase closes. Everything is refused at the 32 MiB read limit.

Rows that can still block a gate can fill the journal to 28 MiB on their own.
Repair cannot move those. The refusal and the repair result then name the next
step: the session and the phase to close. In that session, answer the open
critical directives of that phase and of the current plan phase, run
`phase_complete` for the phase, and then run the repair.
If a repair of that session, in any phase, still waits for its re-evaluation, the
first step is the `knowledge_recall` that ends it. Of all new receipts, only those of
that recall may use the space between 28 MiB and 32 MiB, once for each repair.

That recall is also accepted for a phase that the session already closed, in whole
or for some tasks. Its receipts belong to the whole phase and name no task, so do
not give `task_id` in the answer. The critical directives among them need an answer
before `phase_complete` can succeed for that phase again, unless an earlier receipt
of the same directive in this phase already has an answer that the gate accepts. The
phase stays closed for all other new receipts. When the whole phase was closed
before, a later close does not move the critical receipts of that recall: they stay
in the journal, also after the answer. These are at most 20 small receipts for each
repair, and each repair needs new damage to the journal. The texts about a full
journal name no step for these receipts.

The block that a repair sets holds for the phase number and the session. It stays
when the plan gives the phase a new status or name, until the recall ends it. If a
new plan gives the phase another number, the block stays on the old number.

The phase that you give to the repair is the number, or a label that starts with
`Phase` and the number, for example `2` or `Phase 2: Billing`. The repair refuses any
other text and changes no receipt file. The recall accepts each label with that
number. An older block without a number matches only its own label. Give the repair
exactly that label to get its `repair_id`. This works for labels of up to 256
characters, and only when the journal is readable, because a repair of a corrupt
journal needs the phase number.

`/swarm close` does not check directives, with or without a repair.

An answer alone frees no space. `phase_complete` succeeds only for a phase of the
current plan without unfinished tasks. If the phase is not in the current plan, no
supported step exists until a plan has this phase again. If no phase close can free
enough space, the text says that no supported step exists. In both cases, another
repair does not help. A refused receipt does not always show which session must close
the phase. Its text then tells the architect to run the repair once for an exact
answer.

Each process reads the archive files once, before it takes the receipt lock, and
keeps an index of them in memory. The first receipt call takes longer as the
history grows. A test with 195,000 archived rows needed about 16 seconds and
220 MB. Later calls in that process took about 0.2 seconds.

Never delete or edit an archive file. If one is missing or damaged, every receipt
write fails and repair cannot rebuild it. Repair names the file and changes no
receipt file. Restore a copy that holds every row committed so far, then run the
repair again. The newest archive file still grows, so an older copy of it matches only
if it holds every committed row. Only a full file never changes. If no record of the
journal is readable either, restore the journal and all archive files together from
one backup.

Do not downgrade the plugin after this version has written to a project. Older
versions can report the receipt store as corrupt. Do not keep an older version
open on the same project.

#### Receipt-ledger recovery

Receipt reads never repair authority as a side effect. An unterminated final
line, interior corruption, hash mismatch, unsupported schema, permission error,
or unavailable store fails receipt gates closed with a typed recovery action.
The architect may then call `repair_knowledge_receipt_ledger` for the phase (by
its label or number) and the exact session with a substantive reason. Repair of readable authority
rebuilds the derived snapshot. If the journal is larger than 3 MiB, also above
the 32 MiB read limit, repair moves its history to the archive files too. It
reports `recovered_oversized` when it moved receipts. The tool replaces the
journal only after it verified that no receipt changed.

Repair of a corrupt journal, up to 128 MiB, runs in this order:

1. Validate the hash chain. Only the records before the first bad one are kept.
2. Check the archive files. If one is missing or damaged, stop and change
   nothing.
3. Copy the exact bytes of the journal to
   `.swarm/knowledge-receipts-v2-quarantine.<sha256>.jsonl`, and add the file
   name, size, and hash to the index `knowledge-receipts-v2-quarantine.json`.
4. Replace the journal with the valid records.

If the process stops between two steps, run the repair again. It uses the same
copy, and the same `repair_id` when you give the same phase label.

Receipts on or after the damaged line, also those of other sessions, are then only
in the copy. The repair blocks the phase close of its own phase and session, and of
each other phase and session that needs it:

- An open critical directive of the phase was in the dropped lines. An answer that was
  dropped counts too: a dropped violation blocks. When the receipts of one directive
  have different phase numbers, each close that could see an open one counts.
- An older repair block was in the dropped lines. It keeps its `repair_id`.

A dropped critical receipt with the answer `violated` or `contradicted` and no later
`applied` also stays in the new journal, with the time of its answer. So an older
`applied` of the same directive does not close the phase after the recall. As before the
damage, it needs a later `applied` or an authorized override, also in the session that
ran the repair. `salvage_note` gives the number of these receipts. Receipts of lane
children with a known parent and receipts without a phase number do not stay. Lines
from an old copy of the journal replace no newer answer and no archived receipt.

The repair uses only dropped lines with a valid hash and payload of their own, also the
first bad line when only its place in the chain is wrong. Answered and closed directives
set no block, and lane children with a known parent get none. **What a line held that is
unreadable or has no valid hash of its own is not known. An open critical directive that
was only there no longer blocks a phase close.** `salvage_note` says so.

Open critical directives without a phase number, for example with the label `cleanup`,
get no block either, because no phase close waits for them. But no gate asks for these
dropped receipts any more, also not the knowledge application gate. `salvage_note` and
`unblocked_scopes` name up to 20 of their sessions and labels, and
`unblocked_scopes_total` counts all of them. Delegate receipts with no phase at all are
not listed, because no gate reads them.

`dropped_scopes` lists up to 20 of the other blocked sessions and phases, and
`dropped_scopes_total` counts all of them. In each of these sessions, the architect runs
the repair tool for the phase and then the `knowledge_recall` that it names. The phase
can close after that when its critical directives are answered.

In the default `warn` mode of the knowledge application gate no tool is refused, so a
session normally first learns of the block when it calls `phase_complete`. In `enforce`
mode the gate refuses the high-risk tools of that session in every phase until the
recall. Both refusals name the session, the phase and these two steps. The gate never
refuses the repair tool or `knowledge_recall` because of a block. The command
`/swarm reset-session` releases nothing for a blocked session and names the same steps.
An ended session needs no action, because its block stops no other session.

A blocked session still gets its directives, and answers to receipts that exist are still
recorded: with `knowledge_receipt`, as a marker of the architect, or in the text of a
delegate. Reviewers still get the directives of all sessions.

One repair can set up to 5,000 such blocks. If it needs more, it refuses, changes no
receipt file, and names the first 20 phases. All receipt gates then stay shut until an
operator restores a backup of all receipt files. Every receipt that was recorded after
that backup is then lost. Without a backup, no supported step opens the gates.

The new journal and its blocks are one atomic write. If the process is killed after
that write, the blocks stay, but nobody gets the warning or the list.

**Release the block of an ended session.** A session that cannot continue can make no
recall. From another session, the architect runs `repair_knowledge_receipt_ledger` with
`operation: release_ended_session`, the phase, the `session_id` of the ended session,
and a substantive `reason`. Nobody checks the dropped directives of that phase and
session after that, also not if the session is opened again. Only a violation that the
repair kept in the journal still stops the phase close of that session. The release ends
each block of the phase and session, so it refuses a `task_id`. The rules are:

- The session counts as ended after 7 days without activity. The tool uses the time
  that OpenCode gives for the session and the newest receipts of the session, also those
  in the archive files. An archive file that cannot be read refuses the release.
- If OpenCode does not know the session, the 7 days start at the block, at a newer
  receipt, or at a later repair of a corrupt journal, because that repair can drop the
  newest receipts. The session can be open in another OpenCode installation.
- If OpenCode gives no clear answer in 1 second, the release is refused.
- The journal keeps the newest 200 releases in `repair_releases`, with at most 500
  characters of the reason, the releasing session, and what showed the end of the
  session. A later repair also keeps the releases that it can read in dropped lines. But
  if it keeps the record of a block and drops the record of its release, the block comes
  back and needs a new release. The result of that repair does not list it.

The cost of this repair grows with the size of the journal. The process does no
other work for part of that time, and the receipt lock is held until the end.
Other processes get `lock_timeout` after 0.5 seconds, and their delegates get no
directives meanwhile. One Windows 11 computer with journal records of about 700
bytes measured:

| Corrupt journal | Time | Longest block of the event loop | Peak process memory |
|---|---|---|---|
| 17.5 MiB | 5.5 s | 1.6 s | 0.6 GB |
| 64 MiB | 19 s | 5.2 s | 1.4 GB |
| 127 MiB | 41 s | 11 s | 2.5 GB |

If the first record is bad, no record can be kept. The repair then works only
when no archive file exists. With archive files it refuses, because an empty
journal would not match them. Restore the journal from a backup in that case, and
also when it is larger than 128 MiB.

A second repair of the now readable journal sets no new block. It returns the
`repair_id` of the block of your phase, and `other_blocks` lists the other blocks of
your session. Each of them needs its own recall.

The repaired phase/session remains explicitly uncertain and blocked until the
architect performs a comprehensive `knowledge_recall` for the affected scope
and supplies the exact `repair_id`, the phase (same label or same phase number),
the task if the repair named one, and `scope_complete: true` in
`repair_re_evaluation`. Ordinary recall, automatic
injection, partial searches, wrong repair IDs, and unrelated empty retrievals
remain untagged and cannot clear the uncertainty.

Do not hand-edit or truncate the authoritative journal or its quarantine.
Free disk space or correct permissions when writes fail, then retry the typed
recovery action. The quarantine holds eight different journals. When it is full,
move the index and its `knowledge-receipts-v2-quarantine.<sha256>.jsonl` files
together to another folder, then run the repair again. The repair tool never
discards an older copy to make room. The snapshot is explicitly rebuildable and is never a substitute for
the journal or archive.

Operational knowledge observations continue to be appended to:

```
.swarm/knowledge-events.jsonl
```

This FIFO is diagnostics only. Churn or eviction in it cannot change receipt
validation, application/phase gates, promotion evidence, escalation, or
curation decisions. Linked stores may still redirect this diagnostic stream,
but can never redirect or satisfy project-local V2 receipt authority.

Issue #2032 normalized outcome and source meanings into one typed contract
(see [Outcome and source semantics](#outcome-and-source-semantics-issue-2032)
above). V2 preserves the producer's typed value and records `unknown` when
the producer has no stronger source; it never reinterprets or coerces legacy
semantics — historical records keep the meanings they were written with.

### Enforcement modes

```jsonc
"knowledge_application": {
  "enabled": true,
  "mode": "warn",            // 'warn' (default) advises; 'enforce' blocks
  "min_confidence": 0.85,
  "critical_requires_ack": true,
  "require_skill_refs": true,
  "high_risk_tools": ["save_plan", "update_task_status", "phase_complete", "task", "Task"],
  "max_gate_denials": 5,       // enforce-mode escape hatch: auto-clear after this many denials
  "gate_staleness_ms": 600000  // enforce-mode escape hatch: auto-clear after this many ms unacked (10 min)
}
```

In `enforce` mode the gate (`knowledgeApplicationGateBefore` in
`src/hooks/knowledge-application-gate.ts`) blocks high-risk actions when a
critical directive was shown but received no terminal acknowledgment
(`KNOWLEDGE_APPLIED`, `KNOWLEDGE_N_A`, `KNOWLEDGE_IGNORED`, or
`KNOWLEDGE_VIOLATED`) — bounded by
two escape hatches so the gate cannot deadlock a session forever:

- **`max_gate_denials`** (default `5`) — after this many consecutive denials
  against the same unacknowledged critical-directive set (keyed by the
  stable entry-id set, so re-injecting the same directive under a fresh
  trace does not reset the count — #2398), the gate
  records a nonterminal gate release for the pending directives and lets the
  action through without claiming they were applied.
- **`gate_staleness_ms`** (default `600000`, 10 minutes) — a critical
  directive shown longer ago than this receives the same nonterminal release,
  regardless of denial count. A release does not reset the denial budget: a
  fresh re-display of the same entry continues the accumulated count (#2398).

Both auto-clears write an audit event to `.swarm/events.jsonl`
(`knowledge_application_gate_denial_limit_clear` or
`knowledge_application_gate_staleness_clear`) before the action proceeds — the
bypass is never silent (the `/swarm reset-session` escape writes
`knowledge_application_gate_session_reset_clear` the same way). These are
safety nets against a broken acknowledgment
pipeline (e.g. an ack marker that failed to parse), not a routine escape path:
enforcement still applies for the first `max_gate_denials` attempts or the
full `gate_staleness_ms` window. A release is not a terminal outcome, does not
count as application or promotion evidence, and does not erase the original
directive membership.

**`high_risk_tools`** — optionally override the set of tools that trigger the
acknowledgment gate. When absent, defaults to `["save_plan",
"update_task_status", "phase_complete", "task", "Task"]`. Narrow the list to
reduce noise; expand it to cover additional tools that should require knowledge
directive acknowledgment before executing.

---

## Generated skills (knowledge-to-skill compiler)

Mature, repeated, high-confidence knowledge can be compiled into a SKILL.md
that subagents load via the existing `SKILLS:` delegation field.

### Tools

| Tool | Purpose |
|------|---------|
| `skill_generate` | Compile candidates into draft (`.swarm/skills/proposals/<slug>.md`) or active (`.opencode/skills/generated/<slug>/SKILL.md`) skills. |
| `skill_list` | List drafts and active generated skills. |
| `skill_apply` | Activate a draft into `.opencode/skills/generated/<slug>/SKILL.md`. |
| `skill_inspect` | Print a skill body with source knowledge IDs. |
| `skill_regenerate` | Rebuild an active generated skill from current source knowledge. |

### Layout

```
.swarm/skills/proposals/<slug>.md           # drafts (curator + skill_improver)
.swarm/skills/evals/<slug>/*.json           # optional validation fixtures
.swarm/skills/rejected-edits.jsonl          # FIFO buffer for rejected candidates
.opencode/skills/generated/<slug>/SKILL.md  # active generated skills
```

Generated files include the marker

```
<!-- generated by opencode-swarm skill-generator. ... -->
```

`skill_apply` will refuse to overwrite an active SKILL.md that lacks this
marker (i.e. one a human authored or modified) unless `force=true` is passed.

Generated frontmatter includes `triggers:` when source knowledge provided
trigger phrases. The propagation scorer treats those phrases as bounded literal
hints, so a task such as "fix the biome lint config" can surface a skill whose
frontmatter includes `triggers: ["biome", "lint config"]`.

### High-priority directive maturity path

Entries with `directive_priority: critical` or `directive_priority: high` are eligible
for a fast-track maturity path (added in issue #1477):

- Minimum **1 distinct phase confirmation** (not the standard 2), AND
- Confidence ≥ **0.60** (`HIGH_PRIORITY_SKILL_MIN_CONFIDENCE`, vs. the standard 0.70 floor)

Without this path, a `critical` entry that was only auto-generated (1 phase, 0.6 confidence)
would fail the standard gate on both dimensions simultaneously — the 0.7 confidence floor
AND the 2-phase confirmation requirement — making it impossible to mature regardless of
how valuable the directive is.

Net-negative outcome signal (`computeOutcomeSignal < 0`) still blocks even high-priority
entries. The standard gate for `medium`/`low` entries is unchanged.

### Validation fixtures

Optional eval fixtures under `.swarm/skills/evals/<slug>/*.json` gate generated
skill changes when callers pass `evaluate=true`. Each fixture can be a single
case, an array, or `{ "cases": [...] }`; cases support
`required_phrases` and `forbidden_phrases`.

When no eval set exists, the gate fails open and reports `unevaluated`. When an
incumbent active skill exists, the candidate must strictly improve the incumbent
before `skill_apply`, active `skill_generate`, `skill_regenerate`, or automatic
skill revision writes anything. Rejected candidates are recorded in the bounded
`.swarm/skills/rejected-edits.jsonl` buffer.

### Curator integration

When `curator.skill_generation_enabled` is true (default), the curator's
phase analysis can emit `skill_candidates` and `knowledge_application_findings`
JSON blocks that are parsed strictly. Malformed JSON is skipped without writes
and reported through debug-gated curator diagnostics.
High-confidence candidates (>= `curator.min_skill_confidence`) trigger
`skill_generate` in **draft** mode; activation always requires a human or
architect to call `skill_apply`.

When a caller supplies explicit `source_knowledge_ids`, the IDs are treated as
one requested thematic cluster and compiled into one skill. The semantic
similarity clusterer is only used for automatic candidate discovery when no
explicit source IDs are supplied.

### Real-time learning nudge

The system enhancer injects an architect-only `[SWARM LEARNING NUDGE]` during
longer sessions. The nudge is cadence-gated by total session tool calls and
asks the architect to decide whether the current work revealed a durable,
actionable lesson that should be captured immediately with `knowledge_add` or
left for curator phase/postmortem review.

This is intentionally not automatic skill mutation. It mirrors the safe part of
Hermes-style in-session learning - review while context is fresh - but keeps
opencode-swarm's existing boundaries:

- `knowledge_add` remains the write path for active knowledge and still runs
  validation, deduplication, reinforcement, and quarantine rules.
- The curator remains the review engine for evidence-level learning. Phase and
  postmortem curator passes can emit `knowledge_application_findings`,
  `skill_candidates`, draft skills, skill revisions, and stale-skill signals.
- `skill_improve` remains quota-bounded and proposal/draft gated; generated
  skills are never auto-activated.
- Transient environment failures, stale negative tool claims, and one-off
  repo accidents should not be captured unless they have a reusable trigger.

Configure the cadence under `knowledge.realtime_learning_nudge`:

```jsonc
"knowledge": {
  "realtime_learning_nudge": {
    "enabled": true,
    "first_after_tool_calls": 10,
    "repeat_after_tool_calls": 25
  }
}
```

### Maturity gate

An entry passes the maturity gate according to the following decision logic:

1. **Negative outcome signal** — Entries with `computeOutcomeSignal < 0` are rejected regardless of confirmations or confidence.
2. **Strong outcome bypass** — entries with a strong outcome record (`applied_explicit_count >= 3` or `succeeded_after_shown_count >= 3`) and a strictly positive outcome signal (`computeOutcomeSignal > 0`) bypass all remaining gates and are accepted regardless of confidence or confirmation count. Negative signals are still rejected by step 1 regardless of outcome record strength.
3. **Legacy AND gates** — for entries that reach this step, confidence must be >= `min_skill_confidence` (unless a strong outcome record is present, which bypasses the confidence floor), and either distinct phases >= `min_skill_confirmations` or a strong outcome record is present. When no strong outcome record is present, both conditions must hold independently; neither alone is sufficient.

**Configuration keys** (under `curator` config):
- `min_skill_confidence`: Confidence floor for candidates (default `0.70`). Configurable via config schema.
- `min_skill_confirmations`: Minimum distinct phases required for non-strong entries (default `2`). Configurable via config schema.

**Singleton promotion** — After the maturity gate above, 1-entry clusters are evaluated for promotion by `isSkillSingletonEligible` during clustering. A singleton passes this post-maturity check if it is a high/critical priority directive **or** has a strong outcome record (`applied/succeeded >= 3`). This allows well-evidenced singletons to become skills even when they haven't accumulated multiple confirmations yet.

See [Generated Skills](skills.md) for the generated-skill lifecycle and file
layout.

---

## Skill improver agent (issue #629)

The `skill_improver` agent runs rare, high-capability reviews of accumulated
knowledge / skills / spec / architect prompt under a hard daily quota.

When invoked the `skill_improve` tool dispatches the registered
`skill_improver` agent on an ephemeral OpenCode session (same pattern as
the curator LLM delegate). The agent's prompt requires it to emit a markdown
proposal with sections: Inventory snapshot, Repeated ignored or violated
directives, Concrete recommendations, Optional cluster suggestions, Risks.

```jsonc
"skill_improver": {
  "enabled": false,
  "max_calls_per_day": 10,
  "trigger": "manual",
  "consolidation_interval_hours": 24,
  "consolidation_max_calls_per_run": 1,
  "targets": ["skills", "spec", "architect_prompt", "knowledge"],
  "write_mode": "proposal",       // 'proposal' (no source mutation) | 'draft_skills'
  "require_user_approval": true,
  "quota_window": "utc",          // 'utc' (default) | 'local'
  "allow_deterministic_fallback": true
}
```

Set the **agent model** under `agents.skill_improver.model` (or
`swarms.<id>.agents.skill_improver.model` for multi-swarm). The legacy
top-level `skill_improver.model` field is **deprecated** and no longer drives
the agent — use the standard `agents.<name>.model` precedence instead. (See
the Configuration precedence section for details.)

### Output source tagging

Every proposal carries a YAML frontmatter line `source: llm` or
`source: deterministic_fallback` so reviewers can immediately tell which path
produced it:

| `source` | When | Quality |
|----------|------|---------|
| `llm` | The OpenCode client was wired AND the configured `skill_improver` agent responded | Real LLM analysis |
| `deterministic_fallback` | No client wired AND `allow_deterministic_fallback: true` (default for one minor — will flip to false in the next release) | Inventory-only summary; ⚠ NOT an LLM analysis |

Set `allow_deterministic_fallback: false` to refuse with `no_llm_client` when
no delegate is available.

### Quota policy

Skill-improver proposal quota state lives at `.swarm/skill-improver-quota.json`:

```json
{
  "date": "2026-05-08",
  "calls_used": 3,
  "max_calls": 10,
  "last_run_at": "2026-05-08T15:42:11Z",
  "window": "utc"
}
```

- Quota reservation runs under a `proper-lockfile` so parallel
  `skill_improve` invocations cannot lost-update each other.
- Knowledge enrichment uses a separate `.swarm/knowledge-enrichment-quota.json`
  file, governed by `knowledge.enrichment.*`, so curator/close-time/hardening
  LLM attempts do not consume the skill-improver proposal budget.
- **No-client + fallback-disabled** → refuse pre-flight; quota untouched.
- **Inventory failure (pre-network)** → release the reservation.
- **LLM call started** → slot stays consumed even on failure (anti-flake
  policy: a flaky model must not be allowed to burn unbounded retries
  within a window).

### How this closes #629

- The improver is a separately-registered agent (`skill_improver`)
  dispatched via the same ephemeral-session-per-call pattern as curator —
  see `src/hooks/skill-improver-llm-factory.ts`.
- Its model is independently configurable under `agents.skill_improver`,
  typically a more expensive OpenRouter model than the Architect's.
- Architect's prompt tells it to suggest `skill_improve` only after repeated
  failures, many ignored directives, or stale skills, and to ask the user
  before invoking when `require_user_approval` is true.
- Daily-quota enforcement caps cost — typically `max_calls_per_day: 10`.
- Default `write_mode: "proposal"` means the agent produces
  `.swarm/skill-improver/proposals/<timestamp>.md` only. With
  `write_mode: "draft_skills"` it additionally drafts SKILL.md proposals via
  the `skill_generate` pipeline (still draft mode — never auto-activated).

- Set `trigger: "scheduled"` to allow opportunistic consolidation on startup
  and phase completion. The scheduler is cadence-gated by
  `consolidation_interval_hours`, reserves at most
  `consolidation_max_calls_per_run` calls per run, validates drafted skills
  against matching eval fixtures, and never auto-activates proposals. Use
  `/swarm consolidate` for an explicit manual pass.

> **CI verification limitation.** The real-LLM dispatch path requires an
> OpenCode runtime to wire `swarmState.opencodeClient`. Unit and integration
> tests inject a mocked delegate and assert the dispatch shape. End-to-end
> verification with a live model requires a manual smoke run.

---

## Spec writer agent

`spec_writer` is an independently-modelled agent for authoring `.swarm/spec.md`.
It can run on a higher-capability model than Architect.

```jsonc
"spec_writer": {
  "enabled": true,
  "allow_spec_write": true       // gate for the safe spec_write tool
}
```

Set the agent model under `agents.spec_writer.model` (or
`swarms.<id>.agents.spec_writer.model`). The legacy top-level
`spec_writer.model` field is **deprecated** and no longer drives the agent.

The agent has read-only access to the codebase plus the safe `spec_write` tool
which atomically writes `.swarm/spec.md` (256 KiB cap, must contain a top-level
`# Heading`). It cannot edit source files.

The Architect prompt routes substantial spec authoring or revision to
`spec_writer` while keeping itself on a cheaper model.

---

## Configuration precedence

The model used by an agent is resolved in this order (highest priority first):

1. `agents.<name>.model` (root-level agent override) and
   `swarms.<id>.agents.<name>.model` (per-swarm override).
2. `DEFAULT_MODELS.<name>` (built-in default in `src/config/constants.ts`).

For new v2 agents:

| Agent | Where to set model | Where it WAS / now-deprecated |
|-------|-------------------|-------------------------------|
| `skill_improver` | `agents.skill_improver.model` | top-level `skill_improver.model` (deprecated, no effect) |
| `spec_writer` | `agents.spec_writer.model` | top-level `spec_writer.model` (deprecated, no effect) |

The deprecated top-level `model` fields remain in the schema only so that
config-doctor can warn when they are present without an `agents.<name>.model`
counterpart. They will be removed in a future major release.

## Hive-store quarantine (human-only maintenance, issue #2033)

The machine-global hive store (`shared-learnings.jsonl` under the platform data dir —
`%LOCALAPPDATA%\opencode-swarm\Data` on Windows, XDG data roots on macOS/Linux) can be
polluted by leaked test fixtures or bad promotions. `/swarm knowledge hive-quarantine` is
the sanctioned operator remediation. It is **human-only** in depth: agents are refused at
`swarm_command` classification, the chat-fallback policy blocks agent-typed usage, the
shell guardrail blocks direct/quoted/path-qualified/shell-variable-indirected CLI
invocations from agent shells, and the CLI entry refuses human-only commands from
non-interactive shells. The confirmation token is HMAC-bound to a per-install secret.
No `--yes`/`--force` flag exists; the layers are defense-in-depth plus honest audit —
not a tamper-proof boundary against the machine's own user.

### Flow

1. **Preview** — `/swarm knowledge hive-quarantine preview <id>[,<id>…]` prints each
   exact candidate with status, confidence, source project, lineage actor, per-line
   sha256, the whole-store fingerprint (entry count + file sha256), the plugin version,
   and a short-lived confirmation **token** bound to all of them (15-minute TTL).
2. **Commit** — `/swarm knowledge hive-quarantine commit --token <token> [--reason …]`
   writes and hash-verifies a complete backup plus `manifest.json` BEFORE any mutation
   (outside the hive lock), then runs ONE fast `transactHiveStore` transaction that
   re-verifies the live store against that backup under lock — any concurrent append,
   curation, per-entry change, version bump, or duplicate-id ambiguity aborts with no
   mutation and cleans up the orphaned backup. EXACTLY the selected entries move to the
   `shared-learnings-quarantined.jsonl` sidecar (mirroring the swarm-tier
   `knowledge-quarantined.jsonl` convention), audit records land in
   `shared-knowledge-events.jsonl`, and counts/hashes are verified afterwards — a
   verification failure attempts an automatic restore whose outcome is reported
   honestly (a failed restore is never claimed as success).
3. **Rollback** — `/swarm knowledge hive-quarantine rollback --token <token12> |
   --latest` restores the EXACT original line bytes from the manifest's backup,
   idempotently: ids already present with identical bytes are skipped; an id present with
   different content (re-promoted after quarantine) aborts with a collision report and
   no mutation.
4. **Status** — `/swarm knowledge hive-quarantine status` lists backups (read-only).

### Invariants

- **Exact-ID selection only.** No text, substring, "test-looking phrase", cohort, age, or
  blacklist matching exists in the module; there is no bulk operation. A store that
  legitimately contains test-like text keeps it unless its exact id is selected.
- **Recoverable by construction.** Backups live beside the store under
  `<dataDir>/quarantine-backups/<timestamp>-<token12>-<random8>/` (machine-global, discoverable
  from any project — deliberately NOT under a project's `.swarm/`). Quarantined entries
  are removed from recall and query by construction (the sidecar is not a retrieval
  source; `isActiveStatus` semantics are untouched).
- **Audit trail.** Every phase emits a metadata-only `knowledge_maintenance` telemetry
  event (bounded phase/abort codes, counts, hash/token prefixes — never lesson text or
  paths) plus `quarantined`/`rollback` records in `shared-knowledge-events.jsonl`.
- **Byte-fidelity scope.** Restored ids come back byte-exact and hash-verified. Two
  standing-transaction behaviors apply to everything EXCEPT the selected ids: unselected
  entries may be re-serialized by the store's normalize-on-write pipeline, and unparseable
  (corrupt) lines are DROPPED by BOTH a commit rewrite and a rollback rewrite (both rebuild
  from parsed entries) — they survive only in the hash-verified backup copy, from which
  they can be recovered manually.

### Test isolation boundary (also issue #2033)

Tests must never touch the real platform stores. The suite installs a fail-closed
production-store tripwire (`tests/preload/prod-store-tripwire.ts`, loaded via
`bunfig.toml [test] preload`) that captures the real hive/link paths at process start and
throws on content reads and all mutation attempts against them (node:fs guards plus a
`Bun.write` wrap; metadata reads — `readdir`/`stat`/`existsSync` — and `mkdir` are
intentionally unguarded). The preload registers a global `afterEach` that re-arms the
  guards after any `mock.restore()` and a global `afterAll` that verifies the real stores
  are unchanged after every suite. To
isolate, redirect `LOCALAPPDATA` **and** `XDG_DATA_HOME` **and** `HOME` to a temp dir
(`createIsolatedTestEnv()` or explicit env redirection) — a POSIX-only redirect is a
no-op on Windows, where the resolvers read `LOCALAPPDATA` first.
