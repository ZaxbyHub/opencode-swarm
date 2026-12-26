# CI reports every failure and no longer loses a missing matrix cell

## What happened

- A failed `git diff` in `detect-paths` was read as "no platform path touched", so a pull request could run on Ubuntu only without a reason.
- `unit-passed` took the expected operating systems from the artifacts it found. A run that lost all its macOS and Windows artifacts was checked as an Ubuntu-only run, and a run without any report could pass.
- `quality` stopped at its first failing check, so a pull request with three problems needed three pushes to see them.
- The evidence of a retry-pass was lost: the three cells of a unit shard used one annotation name, the integration job wrote its retry-passes to the log only, and the coverage gate kept the last attempt only.
- A Windows unit cell that hung until the job limit did not say which test file it was in.

## What changed

- `detect-paths` asks for the full matrix when the diff or the search fails. A file moved out of a platform path, and a platform path with a name that git quotes, now also select it.
- The `unit` job relays the `detect-paths` and release values as job outputs, and `unit-passed` reads those. An empty value expects the full matrix. Only a release run may have no reports.
- Every `quality` check runs unless the job is cancelled or the install failed. The job still fails when any check fails.
- Unit annotation files and artifacts carry the operating system. The integration job uploads `flake-annotations-integration`, so a failed merge group can now also suggest an integration test for quarantine. `coverage-output.txt` keeps the last 64 KiB of every failed attempt.
- A flake report with more than 20 signatures posts 20 and says how many it left out. Before, it posted none. Signatures never or least recently reported come first, then retry-passes before hard failures, so a replay or a later run reaches the ones left out. This holds within the unchanged input size limits (64 KiB of suggestions, 512 KiB of annotations); a larger delivery still posts nothing. Repeated annotation lines are now removed before that limit applies.
- The ungrouped flake report (no pinned tracking issue, or missing run metadata) names `quarantined-integration-tests.txt` for integration tests.
- A failed upload of the integration annotations does not fail the `integration` job.
- The unit loop prints each file name before each attempt.

## Not changed

No time limit, retry count, threshold, runner or required check changes. Quarantine suggestions and issue comments still come from failed merge groups only. The cause of the Windows hang is not fixed here.
