---
component: opencode-swarm
---

## fix: agent-activity flush narrows the context.md lost-update race and no longer wipes an unreadable file (#4209)

`agent-activity`'s `doFlush` read-modify-writes the entire `.swarm/context.md` on every 20-event flush trigger. The read→write span was unguarded against concurrent writes by other tools: when a host `edit` landed between the flush's read and its write, the flush's full-body rewrite silently deleted the freshly written content (lost update). Field incident 2026-12-16 19:36Z (l48 production): a QA-gate batch completion spiked tool-event density and fired a fire-and-forget flush whose read predated the architect's 48-second anchor-block edit; the flush landed seconds later and rewrote the whole file from the pre-edit body. The next architect edit failed with `oldString not found`, and the block had to be re-applied manually.

The fix adds a compare-before-write guard to `doFlush`: a stat stamp (mtimeMs/ctimeMs/size — same shape as the swarm-artifact-cache stamp) is captured before the read and re-checked after the read and section render, before the atomic write starts. On a mismatch the flush re-reads and re-applies its section (bounded, `MAX_FLUSH_CONFLICT_RETRIES = 2`); on persistent conflict it skips the flush entirely (fail-open) — the activity table is reconstructible in-memory state, the concurrently written body is not. Existing queueing and pendingEvents accounting are unchanged.

The guard narrows the race; it does not close it. A write that lands after the final stamp — during `atomicWriteFile`'s `setImmediate` yield, its temp write, fsync, or rename — is still overwritten. The stamp also cannot see a same-size rewrite within one filesystem timestamp tick (the same accepted limit as swarm-artifact-cache). A follow-up issue tracks the residual window.

The flush also no longer wipes a context.md it cannot read. `readSwarmFileAsync` returns `null` for any non-ENOENT read error (EIO, EMFILE, exhausted EBUSY/EPERM/EACCES retries, a symlinked `.swarm` rejected by path validation), and the flush used to write only the activity section in that case, erasing the body. Now, when the file exists, is unchanged, and the read still returned `null`, the flush is skipped with a warning. A stat error other than ENOENT also skips the flush instead of counting as "unchanged". In both cases pendingEvents is kept for the next trigger. A missing file (ENOENT) and an empty file still flush normally.

Regression coverage: `tests/unit/hooks/agent-activity-lost-update-regression.test.ts` injects a concurrent host edit through the new `_internals.stat` DI seam inside the guarded window and pins the exact retry bound (six stamps, then skip). It also pins each stamp field separately, the stamp-before-read ordering, the read-failure and stat-failure skips, and the missing-file and empty-file flushes.
