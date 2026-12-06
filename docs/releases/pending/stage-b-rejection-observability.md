# Stage-B rejection observability (phase 1) + CAS repair schema discoverability (3.9 Reviewer-Slot-2 field incident)

## What changed

Two discoverability defects from the 2026-12-05 consumer field incident (3.9 Reviewer-Slot-2 receipt loss), each proven from the durable delegations ledger and the session transcript:

- **The parent advisory now names the Stage-B rejection reason.** A reviewer completion carrying a valid `[REVIEWED] | task-3.9 | APPROVED |` verdict was consumed by the Stage-B ingestion as `outcome:'rejected'` (route admission refused the evidence publication — the dispatch's route receipt had not persisted across the stage-a repair window), and the parent advisory said a bare "ingestion failed" while the architect read the subagent message as success; the missing gate was discovered hours later. The advisory now carries the reason so the next turn can react with a fresh dispatch:
  - A terminal rejection is labelled `rejected: <reason>` (previously the generic `ingestion failed`); `stale` and `skipped` advisories carry the reason too. A retryable (not yet consumed) failure keeps `ingestion failed: <reason>`. The legacy-transfer advisories are unchanged.
  - The reason is sanitized (single line, control and bidirectional-control characters replaced, surrogate-safe cut) and bounded to 240 characters. The advisory lives in the record's `advisoryInbox.message`, which older builds read without issue.

- **The `update_task_status` CAS repair schema is discoverable from the first refusal.** The first settled-backward refusal now names the exact repair fields (`expected_state`, `expected_generation`, `target_state="idle"`, `reason` ≤2000, `transition_id` ≤200) instead of deferring the schema to the second `TASK_REPAIR_INVALID` error — the same schema-discoverability class the receipt fix addressed for `knowledge_receipt`.

## Two-phase rollout of the durable reason

This release is **phase 1**. The durable half — persisting the rejection reason as `ingestion.lastReason` on a consumed terminal-negative record — is deliberately **not written yet**:

- Builds older than this release validate a consumed ingestion against a strict schema that forbids `lastReason` (see `src/background/pending-delegations.ts` at the previous release, the consumed-ingestion refinement). A record carrying it would make an older build treat the whole delegation store as uncertain and fail every delegation write closed after a rollback.
- **Reader (forward-compatible).** This release's reader/refinement already accepts `lastReason` on a consumed rejected/stale/skipped row (and still refuses it on an accepted or outcome-less consumed row). A build with this release can therefore read rows the next release writes.
- **Writer (unchanged shape).** Consumed commits persist no `lastReason`, exactly as before, so this build writes nothing an older build rejects: rolling back from this release is safe. The retryable-attempt `lastReason` carry-forward is unchanged. The reason is also sanitized and surrogate-safe-bounded (256 characters) on the retryable path.
- **Replay.** A re-delivered completion after a restart echoes `lastReason` when the durable record carries one. With the phase-1 writer it does not, so the replayed advisory is unchanged until phase 2.
- **Phase 2** (follow-up, one release later): flip the write gate so consumed terminal-negative commits persist the reason. Follow-up: #4070

## Why it matters

The route-admission refusal itself is intentional fail-closed design (#3509): a completion whose dispatch routing was never proven must not publish evidence. The defect was that the refusal was *undetectable* to the parent. With the reason visible in the advisory, the same incident becomes a one-turn recovery (read the reason, fresh dispatch) instead of an evening of forensic reconstruction.

## Validation

- Store-level suite (`ingestion-terminal-rejection-reason.test.ts`): phase-1 consumed rejected/stale commits persist no reason; accepted consumptions never carry one; the retryable arm is unchanged; with the phase-2 gate flipped, the persisted reason is bounded to 256 characters, surrogate-safe, control-stripped and never inherited from an earlier retryable attempt; the reader parses a consumed rejected row carrying `lastReason` and refuses accepted/outcome-less rows carrying it.
- Observer-level suite (`completion-observer-rejection-reason-advisory.test.ts`): the live advisory carries `rejected: <reason>` and the skipped reason with nothing durable; the replay arm is unchanged without a durable reason and echoes it when present (gate flipped). Reverting the reason threading, the advisory echo, the replay echo, or the phase-1 write gate each turns a test red (mutants run).
- The `update_task_status` lock-recovery test pins the full first-refusal repair schema text.
- Line-pinned citations moved by this change are re-pinned; `retention-registry-rows`, `settle-admit-census-ratchet-2908` and `check:registry-citations` pass.
