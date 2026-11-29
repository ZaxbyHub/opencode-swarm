# The unit job gets a 50-minute ceiling

## What happened

On 2026-11-29 a Windows unit cell of one merge-group build ran past the `unit` job's 40-minute ceiling and was cancelled ("exceeded the maximum execution time of 40m0s"). That failed `unit-passed` and removed the pull request from the merge queue. In the same build the other five Windows unit cells took 30.8 to 36.7 minutes; the workflow's comment had recorded about three minutes of headroom since October.

## What changed

- `unit`'s `timeout-minutes` goes from 40 to 50 in `ci.yml`. The longest cell that completed in that build took 36.7 minutes. The release workflow's wait for a dispatched `ci.yml` moves with it (480 to 600 polls of five seconds), the release job that performs those waits goes from 80 to 90 minutes to cover the larger sum, the timeout ratchet test pins the two numbers together, a new test pins the number itself, and the workflow hash in `docs/ci/required-check-evidence.json` follows.
- `docs/ci/merge-queue-policy.md` gains a "Unit job ceiling — first raise" decision record with the evidence, the sizing, a canary rule and a rollback.

## Not changed

The unit shard count and the test inventory. Why that cell was the slowest was not traced. A cell killed at 50 minutes is classified before any requeue and is not answered by a higher number on the same record.
