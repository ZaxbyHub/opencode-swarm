# CI: A Switch to Run the Coverage Shards on GitHub-Hosted Runners

## What

The `coverage-shard` job in `.github/workflows/ci.yml` reads a new repository
variable, `COVERAGE_HOSTED`. With the value `on` (any letter case) the six
merge-queue coverage shards run on `ubuntu-latest`. With any other value, or
with no variable, they run on the self-hosted Linux pool as before. **This
change sets no variable, so no job moves when it merges**, unless the
organization already has a variable with that name set to `on`. Pull-request
runs stay GitHub-hosted under every value.

`scripts/ci/merge-group-stale-runner-classifier.ts` now treats the coverage
shards as switch-conditional. It reads the runner labels of a failed shard from
the job record before it blames the pool. When it cannot get them, it reports
`unknown`. A lookup that fails prints its cause to stderr. A shard that was
cancelled or timed out is looked up too, only to name its runner. The `ci-fix-monitor` skill describes this. The decision record
is "Coverage shard runner switch — off by default (2026-12-22)" in
`docs/ci/merge-queue-policy.md`, and the recorded `.github/workflows/ci.yml`
hash in `docs/ci/required-check-evidence.json` is refreshed.

## Why

Coverage finished last in 11 of the first 18 successful full merge-queue runs
with ten unit shards, 2.1 to 47.6 minutes after the last other job. In the other
seven another job finished last, and faster coverage alone would not have ended
the run earlier. The decision record names the runs. On 2026-10-20 to
2026-10-22 a coverage shard took a median of 14 minutes on GitHub-hosted
runners. On 2026-10-27 it took 22 and 38 minutes on the pool's two machines. Whether hosted runners are still that fast
at today's test count is not measured. The switch lets the repository owner
measure it on real merge groups and go back without a pull request.

## Migration / breaking changes

None. To start the trial, run `gh variable set COVERAGE_HOSTED --body on` with
no merge group in progress. To stop it, run
`gh variable set COVERAGE_HOSTED --body off`. The pass and stop rules are in the
decision record.

## Caveats

The coverage steps run only in a merge group, so pull-request CI cannot test
the hosted route. With the switch on, each merge-group entry uses six more
GitHub-hosted jobs. They wait for a hosted runner like all other hosted jobs and
can lengthen the wait of the others, so in a busy queue a merge group can also
end later than before.
