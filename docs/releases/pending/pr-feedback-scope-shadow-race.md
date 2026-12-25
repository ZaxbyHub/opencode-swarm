# Fix: a PR-feedback scope reservation no longer fails after it was committed

## What changed

- A read of the PR workflow gate state now repairs the JSON shadow file (`.swarm/pr-workflow-gates/<session>.json`) only while it holds the session mutation lock. If another call or process holds or awaits that lock, the read returns the SQLite state and leaves the file alone.
- Before the repair, the read loads the SQLite row again. It no longer writes an older state over a newer shadow, and it no longer recreates the shadow of a deleted workflow.

## Why

Two coder `Task` calls that raced for one PR-feedback scope could both be refused. The winner committed its reservation to SQLite and then published the shadow file. At that moment the other call saw the old shadow and replaced it without the lock. The winner then stopped with `BLOCKED: PR workflow atomic destination file changed or escaped .swarm`, and the other call was correctly refused with `already consumed by another Task call`. The scope was used up, but no coder ran, and a retry needed a fresh `task_id`.

## Migration

None. SQLite was and is the authority. A shadow file that is skipped during contention is published by the lock holder or repaired by a later read.
