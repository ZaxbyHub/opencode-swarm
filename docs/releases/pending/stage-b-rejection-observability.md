# Stage-B rejection observability + CAS repair schema discoverability (3.9 Reviewer-Slot-2 field incident)

## What changed

Two discoverability defects from the 2026-12-05 consumer field incident (3.9 Reviewer-Slot-2 receipt loss), each proven from the durable delegations ledger and the session transcript:

- **Terminal-drop rejection reasons are now persisted and surfaced.** A reviewer completion carrying a valid `[REVIEWED] | task-3.9 | APPROVED |` verdict was consumed by the Stage-B ingestion as `outcome:'rejected'` (route admission refused the evidence publication — the dispatch's route receipt had not persisted across the stage-a repair window). The durable record carried only the outcome with no reason, and the parent advisory said a bare "ingestion failed" while the architect read the subagent message as success — the missing gate was discovered hours later. Terminal-negative consumed commits (`rejected`/`stale`/`skipped`) now persist the bounded failure reason atomically with the consumed flip, and the parent advisory names it so the next turn can react with a fresh dispatch.

- **The `update_task_status` CAS repair schema is discoverable from the first refusal.** The first settled-backward refusal now names the exact repair fields (`expected_state`, `expected_generation`, `target_state="idle"`, `reason` ≤2000, `transition_id` ≤200) instead of deferring the schema to the second `TASK_REPAIR_INVALID` error — the same schema-discoverability class the receipt fix addressed for `knowledge_receipt`.

## Why it matters

The route-admission refusal itself is intentional fail-closed design (#3509): a completion whose dispatch routing was never proven must not publish evidence. The defect was that the refusal was *undetectable* — the store said `rejected` with no cause and the parent saw a generic failure banner next to a verdict message that read as success. With the reason durable and visible, the same incident becomes a one-turn recovery (read the reason → fresh dispatch) instead of an evening of forensic reconstruction.

## Validation

- New regression suite (4 tests): rejected/stale consumed commits persist the bounded reason; accepted consumptions still never carry one (schema parity); the retryable arm is unchanged. Falsified pre-fix: exactly the two persistence tests fail.
- The complete completion-observer family (38 files) plus the sibling ingestion-last-reason family run green per-file; the update-task-status lock-recovery test updated to the new (intentionally widened) refusal text.
- typecheck, biome, event-contract (67 kinds), retention registry (131 rows), registry citations (re-pinned to shifted lines, 70/70), invariants (all 10), mock-cleanup.
