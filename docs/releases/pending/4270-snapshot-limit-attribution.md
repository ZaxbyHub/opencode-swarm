# Phase snapshot limit refusals name the budget, the actual, and the input that consumed it (issue #4270)

## What changed

- `phase_complete`'s snapshot identity limits now fail with attribution instead of a bare error name. `PHASE_SNAPSHOT_BYTE_LIMIT`, `PHASE_SNAPSHOT_FILE_LIMIT` and `PHASE_SNAPSHOT_ENTRY_LIMIT` each name the budget, the actual value at the refusal, and a per-input breakdown in the form `.swarm/evidence=…/…/…; .swarm/knowledge-receipts-v2.jsonl=…/…/… (bytes/files/entries)` covering each `INPUTS` root that contributed before the refusal, including the refused file. The walk stops at the first breach, so the message marks the totals as partial and later inputs are not listed.
- A project that is over budget stays blocked; this change only says why. See #4270.
- The per-root counters are bumped at exactly the same statements as the global counters, so a breakdown always sums to the actuals named in the refusal. The error names keep their prefixes, so substring matchers keep working; the preflight wrapper already forwards the full message as the gate `detail` (1024-character bound), which is ample for the six possible inputs.
- The hash itself, the input set, the limits and the exclusion of derived `receipts/` entries are unchanged. This is attribution only: whether the append-only receipts journal belongs in the substrate at full size is a separate owner decision tracked in #4270.

## Why

A field phase close (68/68 tasks completed, all gates green) wedged permanently on `PHASE_SNAPSHOT_BYTE_LIMIT`: the project's `.swarm/knowledge-receipts-v2.jsonl` alone had grown to 27.45 MiB against the 16 MiB budget, with `.swarm/evidence` at 7.88 MiB. Because the refusal named nothing, the operator ran two plan-condensation repair rounds against the plan — which is not a snapshot input at all — with zero effect, then escalated to the user. The enriched refusals would have named the journal file as the consumer on the first attempt.

## Verification

- New unit tests pin all three refusal messages, including the multi-root breakdown and the byte-for-byte sums (tests/unit/tools/phase-complete-snapshot-identity.test.ts, describe `snapshot limit attribution (#4270)`). A preflight-report test (tests/unit/tools/phase-complete-preflight-report.test.ts) checks that the message reaches the gate `detail` untruncated. Each test fails on the unmodified source and passes with the change.
- The two pre-existing snapshot-identity tests (identity sensitivity, symlink fail-closed) pass unchanged.
- `bun run typecheck`, `bun run lint:ci`, `bun run check:invariants`, `bun run check:events`, `bun run check:registry-citations`, `bun run check:retention`, `bun run check:mock-cleanup` and `bun run check:test-file-cap` pass.

## Impact

- Operators hitting a phase-snapshot limit now see which input consumed the budget and by how much, directly in the blocked gate's `detail`. No behavior, limit value, or hash changes for substrates within budget.
