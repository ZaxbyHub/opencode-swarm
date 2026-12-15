# Pool routing split: small merge-group jobs move to GitHub-hosted runners

## What

The merge-group legs of `quality`, `security`, `package-check`, `integration`, the
`memory-recall-regression` Linux cell, and the `coverage` aggregator no longer route to the
self-hosted Linux pool; they run on `ubuntu-latest` unconditionally. The pool now serves the
`coverage-shard` matrix exclusively (plus the existing macOS legs of `unit` and
`memory-recall-regression`, unchanged). `integration`'s job ceiling rises 10 → 20 minutes to
cover the hosted cold checkout and install on top of its 8.8-minute worst observed run. The
sanctioned router shapes and the declared routed-job set are re-pinned in
`ci-self-hosted-routing.test.ts`, and the merge-group failure classifier's routing tables
(`SELF_HOSTED_ROUTED_BASE_NAMES`, hosted matrix legs) follow the new routing, so a checkout
death in a moved job is never attributed to the pool.

## Why

Twelve merge-group jobs were contending for ten pool slots, six of them ~40-minute coverage
shards, so every small job queued for a slot it did not need: measured pickup waits (last ten
groups, 2026-12-13) were 19–31 minutes mean for `quality`, `security`, `package-check`,
`integration` and `memory-recall (ubuntu)`, and 21 minutes for the ~1.5-minute `coverage`
aggregator — while GitHub-hosted pickup is 2–5 seconds. `unit` also waits on `quality`, so the
pool queue inflated the whole group's needs chain by ~10 minutes. The moved jobs are
checkout/install/test jobs with no pool-only dependency; their `if: runner.environment ==
'self-hosted'` steps (temp-dir isolation, preinstalled-bun probe, paired
`git clean -ffdx -e node_modules`) stay in place and simply go inert. Freed pool capacity goes
back to the coverage shards, which shortens stacked-group pickup for the jobs that remain.
