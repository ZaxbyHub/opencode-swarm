# Windows closed DB handle release and post-commit transaction isolation (#3932)

## What

Two follow-up fixes from PR #3931 (#3889, #3900):

- **Windows closed project DB lock (EBUSY) during lane teardown:** `closeProjectDb` (`src/db/project-db.ts`) now closes SQLite connections via strict `db.close(true)` with a bounded GC-assisted retry fallback (`collectGarbageBestEffort`), and triggers one best-effort GC pass after dropping cache references on Windows so evicted `db.query` and unfinalized `db.prepare` statements do not keep `.swarm/swarm.db` locked on immediate close-then-remove teardown. Worktree removal (`src/worktree/core.ts`) and `.git`-less remnant reclamation (`src/worktree/ownership.ts`) also trigger `collectGarbageBestEffort` before retrying Windows `EBUSY`/`EPERM` lock errors.
- **Post-commit transaction errors never misreport a durable commit as rolled back:** once `COMMIT` succeeds, `withImmediateTransaction` (`src/db/durability.ts`) releases transaction ownership immediately and isolates the post-commit `PRAGMA synchronous = NORMAL` restore and the `afterOuterCommit` hook. A failure in either step no longer throws an error indistinguishable from a rollback: the committed value is returned and the failure is logged as an always-visible `CRITICAL-WARN` line. Pre-commit failures still roll back and throw the original error, and a failed `PRAGMA synchronous` restore on that rollback path is now logged the same way instead of being dropped.
