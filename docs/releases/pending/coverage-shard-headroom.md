# Coverage shards get a 60-minute ceiling

## What happened

On 2026-11-29, in seven of the nine code-PR merge-group builds between 02:00Z and 13:48Z, at least one `coverage-shard` job ran to its 45-minute ceiling and was cancelled ("exceeded the maximum execution time of 45m0s"). That failed the `coverage` aggregator and evicted the pull request from the merge queue. Every shard measured 29–45 minutes in each build, against the ~24 minutes the ceiling was sized for: each test file runs in its own process under coverage, about three seconds a file on the self-hosted Linux pool, and the shard inventory has grown since the ceiling was set.

## What changed

- `coverage-shard`'s `timeout-minutes` goes from 45 to 60 in `ci.yml`. The longest shard that has completed took 44.7 minutes. The merge queue's status-check timeout is 180 minutes, so the worst case of a 60-minute shard plus the 10-minute aggregator stays inside it. The pin in `ci-coverage-sharding.test.ts`, the comment in `run-coverage-gate.sh` and the workflow hash in `docs/ci/required-check-evidence.json` follow.
- `docs/ci/merge-queue-policy.md` gains a second "Coverage shard job ceiling" decision record. It supersedes the earlier reopening gate ("the fix is fewer concurrent VM slots per host, not a higher ceiling"), carries the evidence table, and sets two rules: the fix's own merge-group build is the canary, since a merge-group run executes the workflow as merged, and its shard durations are recorded; a shard killed at 60 minutes is classified before any requeue and is not answered by a higher ceiling on the same record.

## Not changed

The shard count, the per-file isolation, the coverage threshold and the `unit` job's 40-minute ceiling. Two things seen in the same runs are separate items: a test that failed on its own time budget under pool load (`swarm-write-cache-invalidation-scan.test.ts`, 31 s against a 30 s budget, in run 46264963890) and a dependency-cache miss in that run (84 s).
