# CI: Raise the Unit Test Matrix From Six Shards to Ten

## What

The `unit` job in `.github/workflows/ci.yml` now splits the gated test files
into 10 shards instead of 6 on every OS (`shard: [1..10]`, `num_shards=10`).
The `unit-passed` completeness check expects 10 shards (30 cells in a merge
group, 10 on an ordinary pull request). The job's 50-minute ceiling does not
change. `coverage-shard` stays at 6 shards, so coverage shard N no longer
holds the same files as `unit (ubuntu-latest, N)`. The decision record is
"Unit shard count — six to ten (2026-12-21)" in
`docs/ci/merge-queue-policy.md`; it supersedes the Stage A "retain six"
decision and says openly that the queue branch of that decision's reopening
gate is not met. `TESTING.md` and the `writing-tests` skill now state 10
shards. The recorded `.github/workflows/ci.yml` hash in
`docs/ci/required-check-evidence.json` is refreshed to match.

## Why

Windows unit cells reached the 50-minute ceiling with every reported test
passing. Over 16 qualifying merge-group runs (2026-12-19 to 2026-12-21) the
Windows job P95 was 49.8 minutes and five cells were cancelled at the ceiling,
which evicted merge-queue entries. Ten shards project a Windows job P95 of
about 30.6 minutes; eight would project 37.8 minutes, outside the policy's
"about a third in hand" sizing rule.

## Migration / breaking changes

None for users. Contributors see ten `unit (<os>, N)` checks for each OS that
runs instead of six (Ubuntu only on an ordinary pull request; all three OSes
in a merge group or when platform paths change). Required checks are unchanged: `unit (ubuntu-latest, 1)` through
`unit (ubuntu-latest, 4)` and the `unit-passed` aggregate.

## Caveats

Each OS gains four cells per merge-group entry, mostly fixed setup overhead.
Hosted macOS cells per build window rise from 9 to 21 with the Mac pool on,
which can add queue time. The Windows container workflow keeps its own
six-way partition.
