# Stage-B rejection observability + CAS repair schema discoverability (3.9 Reviewer-Slot-2 field incident)

## What changed

Two discoverability defects from the 2026-12-05 consumer field incident (3.9 Reviewer-Slot-2 receipt loss), each proven from the durable delegations ledger and the session transcript:

- **Terminal-drop rejection reasons are now persisted and surfaced.** A reviewer completion carrying a valid `[REVIEWED] | task-3.9 | APPROVED |` verdict was consumed by the Stage-B ingestion as `outcome:'rejected'` (route admission refused the evidence publication — the dispatch's route receipt had not persisted across the stage-a repair window). The durable record carried only the outcome with no reason, and the parent advisory said a bare "ingestion failed" while the architect read the subagent message as success — the missing gate was discovered hours later. Terminal-negative consumed commits (`rejected`/`stale`/`skipped`) now persist the bounded failure reason atomically with the consumed flip, and the parent advisory names it so the next turn can react with a fresh dispatch. Details:
  - The advisory for a terminal rejection is labelled `rejected: <reason>` (previously the generic `ingestion failed`); `stale` and `skipped` advisories carry the reason too. A retryable (not yet consumed) failure keeps the `ingestion failed: <reason>` label. The replay arm (a re-delivered completion after a restart) echoes the durable reason as well.
  - The reason is sanitized (single line, control and bidirectional-control characters replaced, surrogate-safe cut) before it is persisted and before it is echoed; the persisted form is bounded to 256 characters and the advisory echo to 240.
  - A terminal-negative commit persists only the reason its own apply produced; it never inherits a stale reason from an earlier retryable attempt, so the durable record cannot disagree with the advisory. Retryable commits keep the existing carry-forward.
  - The legacy-transfer advisories (`legacy coder settlement ...`) are unchanged and do not carry a reason.

- **The `update_task_status` CAS repair schema is discoverable from the first refusal.** The first settled-backward refusal now names the exact repair fields (`expected_state`, `expected_generation`, `target_state="idle"`, `reason` ≤2000, `transition_id` ≤200) instead of deferring the schema to the second `TASK_REPAIR_INVALID` error — the same schema-discoverability class the receipt fix addressed for `knowledge_receipt`.

## Rollback caveat

The `lastReason` field on a consumed ingestion rides the existing strict record schema without a `schemaVersion` bump (same precedent as the earlier `outcome` and retryable-`lastReason` fields; see `docs/releases/v7.205.15.md`). A build older than this release refuses a consumed ingestion that carries `lastReason`, so after a rollback (or in a mixed-version deployment sharing one `.swarm/` store) a record written by this release with a terminal-negative consumed commit makes the older build treat the whole delegation store as uncertain: delegation writes fail closed ("authority is uncertain") for every correlation id, not only the affected one.

Recovery: return to this release (its reader accepts the shape), or on the older build remove the `lastReason` key from the affected consumed `ingestion` payloads (the `background.pending-delegation` rows in `.swarm/swarm.db` and any legacy checkpoint/ledger that embeds them) before resuming delegation. This has not been exercised end to end against an older build; roll back only if staying on this release is not an option. Accepted ingestions never carry the field and are unaffected.

## Why it matters

The route-admission refusal itself is intentional fail-closed design (#3509): a completion whose dispatch routing was never proven must not publish evidence. The defect was that the refusal was *undetectable* — the store said `rejected` with no cause and the parent saw a generic failure banner next to a verdict message that read as success. With the reason durable and visible, the same incident becomes a one-turn recovery (read the reason → fresh dispatch) instead of an evening of forensic reconstruction.

## Validation

- Store-level suite (`ingestion-terminal-rejection-reason.test.ts`): rejected/stale consumed commits persist the bounded reason; accepted consumptions never carry one; the retryable arm is unchanged; the 256-character bound, surrogate-safe cut, control-character stripping, no-inheritance, and the schema refinement (consumed rows allow `lastReason` only with a terminal-negative outcome) are each pinned.
- Observer-level suite (`completion-observer-rejection-reason-advisory.test.ts`): the live parent advisory carries `rejected: <reason>` and the skipped reason, and the replay arm echoes the durable reason. Reverting the reason threading into the consumed commit, removing the advisory's reason echo, or removing the replay echo each turns the suite red (mutants run).
- The `update_task_status` lock-recovery test pins the full first-refusal repair schema text.
- Line-pinned citations moved by this change are re-pinned (retention registry rows, settle/admit census, observability contract doc, two source comments); `retention-registry-rows`, `settle-admit-census-ratchet-2908` and `check:registry-citations` pass.
