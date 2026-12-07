# Stage-B Terminal-Ingestion Reason — Phase 2 (Durable Persistence)

## What changed

- **The terminal-negative rejection reason is now durable.** Flips the two-phase rollout gate (`_internals.persistTerminalIngestionReason`) to `true`: a consumed terminal-negative ingestion commit (rejected/stale/skipped) persists its bounded reason as `ingestion.lastReason` on the same atomic write as the consumed flip. Phase 1 shipped the forward-compatible reader in v7.206.2; phase 2 (this change, the documented follow-up #4070) activates the writer after that one-release window.

- **What was still missing without it:** the parent advisory already named the reason (phase 1), but the durable ledger carried a bare `outcome:"rejected"` — replay lost the reason, and store-only diagnosis (no transcript available) was impossible. Field incident (2026-12-07, production layer built from post-v7.206.2 main): a reviewer completion whose final text carried `VERDICT: APPROVED` but no `[REVIEWED] | task-… |` structured line was correctly consumed as a rejection, and the store showed an unexplained `rejected` — the architect had to reconstruct the cause from the transcript by guesswork instead of reading one field.

- **Gate stays as the test seam:** the gate-off (phase-1 rollback) write path remains pinned by tests that set it explicitly, so the rollback shape stays provable.

## Why

Phase 1 deliberately deferred the writer so a rollback could never strand older builds on rows their strict schema refuses (`lastReason` on a consumed row was invalid before the phase-1 reader). With the reader released in v7.206.2, the one-release safety window the two-phase plan prescribed has elapsed, and the field incident shows the remaining gap is the durable half.

## Migration steps

None required. Rows written by this build may carry `lastReason` on consumed terminal-negative records; any build with the v7.206.2 reader (or later) parses them.

## Known caveats

- **Rollback boundary moves:** rolling a project back to a build older than v7.206.2 is no longer write-safe (such a build refuses a consumed row carrying `lastReason` and fails delegation writes closed). Roll back no further than the v7.206.2 reader.
- The reason is bounded to 256 characters, single-line, control and bidi characters replaced with `?`, surrogate-safe, never inherited from an earlier retryable attempt, and never written on an accepted or outcome-less consumed commit (schema refinement unchanged).
- **Older builds' lenient reads can omit these records:** builds older than v7.206.2 also skip up to `MAX_COORDINATION_SCHEMA_SKIP_ROWS` (8) schema-drifted coordination rows per namespace on their lenient read path (the ordinary status/advisory read), instead of reporting uncertainty. On a rolled-back build, status and advisory views may therefore omit delegation records written by this build, while write and destructive-cleanup paths stay strict and fail closed.
- **No runtime kill switch:** the gate is a code constant (`_internals.persistTerminalIngestionReason`), not a setting or environment variable; reverting phase-2 behavior requires a code change and release.
