# Fix: The Merge-Queue Watch Template Now Reports an Evicted PR

## What

The merge-queue poll loop in the `swarm-pr-feedback` skill
(`references/intake-surfaces.md`) now selects `number` in its GraphQL query.
A unit test checks that the query selects every `pullRequest` field the loop
reads.

## Why

The loop reads `pullRequest.number` to confirm that the response holds the
pull request, but the query did not ask for that field. The read was empty on
every poll, so the loop treated every answer as "state unknown" and could never
reach exit 2 (entry gone). When a PR left the merge queue, the loop ran until its
poll budget ended, about 2.5 hours, and never named the eviction.

## Migration / breaking changes

None. The exit codes do not change.

## Known caveats

A watcher script copied from the old template keeps the defect. Copy the
template again.

Start the loop only after the PR is in the merge queue. An open PR that was
never enqueued also has no entry, so the loop exits 2 for it. The template now
says this.
