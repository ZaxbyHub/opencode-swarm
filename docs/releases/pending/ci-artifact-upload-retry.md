## CI retries artifact uploads after a transient failure

A transient artifact-service or DNS error could fail a CI job after all of its
tests passed. In `.github/workflows/ci.yml`, these uploads now try once more
after a 30 second wait. The second attempt is allowed to fail the job, so an
upload that keeps failing still does.

- `unit`: repository validation reports and native Bun identities
- `coverage-shard`: the shard coverage report
- `integration`: repository validation reports and native Bun identities
- `security`, `php-validation` and `smoke`: native Bun identities

These uploads may now fail without failing their job: the flake annotations of
`unit` and `coverage-shard` (as those of `integration` already could), which are
advisory, and `coverage-report`, which no job downloads.
