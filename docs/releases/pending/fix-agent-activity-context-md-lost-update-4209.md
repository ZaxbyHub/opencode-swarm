---
component: opencode-swarm
---

## fix: agent-activity flush no longer clobbers concurrent context.md edits (lost-update guard, #4209)

`agent-activity`'s `doFlush` read-modify-writes the entire `.swarm/context.md` on every 20-event flush trigger. The read→write span was unguarded against concurrent writes by other tools: when a host `edit` landed between the flush's read and its write, the flush's full-body rewrite silently deleted the freshly written content (lost update). Field incident 2026-12-16 19:36Z (l48 production): a QA-gate batch completion spiked tool-event density and fired a fire-and-forget flush whose read predated the architect's 48-second anchor-block edit; the flush landed seconds later and rewrote the whole file from the pre-edit body. The next architect edit failed with `oldString not found`, and the block had to be re-applied manually.

The fix adds a compare-before-write guard to `doFlush`: a stat stamp (mtimeMs/ctimeMs/size — same shape as the swarm-artifact-cache stamp) is captured before the read and re-checked immediately before the write; on a mismatch the flush re-reads and re-applies its section (bounded, `MAX_FLUSH_CONFLICT_RETRIES = 2`), and on persistent conflict it skips the flush entirely (fail-open) — the activity table is reconstructible in-memory state, the concurrently written body is not. Existing queueing and pendingEvents accounting are unchanged.

Regression coverage: `tests/unit/hooks/agent-activity-lost-update-regression.test.ts` injects the concurrent host edit deterministically through the new `_internals.stat` DI seam (same pattern as swarm-artifact-cache) at the flush's compare-before-write stamp — the field incident's exact interleaving — and asserts both the concurrent edit's survival and the section's application, plus the fail-open skip under persistent conflict and the no-conflict baseline. Falsification-verified: with the guard condition disabled, both conflict tests fail on exactly the lost-anchor asserts.
