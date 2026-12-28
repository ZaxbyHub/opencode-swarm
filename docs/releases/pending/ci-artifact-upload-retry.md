## CI retries artifact uploads after a transient failure

A transient artifact-service or DNS error could fail a CI job after all of its
tests passed. In `.github/workflows/ci.yml`, the uploads of the `unit` and
`coverage-shard` jobs now try once more after a 30 second wait. The second
attempt is allowed to fail the job, so an upload that keeps failing still does.

The `coverage-report` upload of the `coverage` job may now fail without failing
the job, because no job downloads that artifact.

The upload steps of the `integration`, `security`, `php-validation` and `smoke`
jobs are unchanged.
