# Fix: a shadow-file error no longer refuses a PR workflow change that is already saved

## What changed

SQLite holds the PR workflow gate state. The JSON file `.swarm/pr-workflow-gates/<session>.json` is only a shadow copy of it.

- When the shadow file cannot be written after the SQLite commit, the change now succeeds. The error is written to the log, and a later read repairs the file. Errors with the same code from the same system call in the same step are logged at most once per minute for each session.
- A read repairs the shadow file only while it holds the session lock, and it never waits for that lock. An error during the repair is logged and does not refuse the read.
- The restore of a checkout now also asks SQLite whether another session has an active PR workflow. Before, it looked only at the shadow files, so it could change the checkout under a workflow whose file was missing. A workflow that did not change for 30 days and has no file does not block the restore.
- Clearing a workflow now removes the shadow file before the SQLite row. A concurrent read, or a shadow file that cannot be deleted, no longer brings a cleared workflow back when its SQLite row is valid. If the file cannot be deleted, the clear fails, the workflow stays active, and you can try again. This assumes that every process on the project runs this version: an older process that is still running can restore the file.
- A corrupt SQLite row is still deleted before the shadow file, because that file is then the only recovery source. The clear now looks again after it has deleted the file, and removes a row that a read restored in between. One small gap stays: a read that opened the file before it was deleted, and saves it to SQLite only after that second look, can still restore the workflow. Clear it again in that case.
- When a lock file cannot be filled in after it was created, it is removed at once. Before, it could block all changes of that session for 30 seconds. It still stays if the system cannot read which file it is.
- A lock file that reports `EPERM` or `EBUSY`, which Windows does while another process deletes it, now counts as busy. A change tries again within its normal limit and then reports the error itself. A read skips the repair.
- A lock file that cannot be deleted when a change or a read ends is tried again, and the next change of the same process removes it. Before, it could block all changes of that session until the process ended.
- When a session ends, a legacy state file that was imported but not archived yet now keeps its `.imported` copy.

## Why

Two coder `Task` calls that raced for one PR-feedback scope could both be refused. The first call saved its reservation in SQLite and then wrote the shadow file. The second call read the state at that moment and replaced the shadow file without the lock. The first call then stopped with `BLOCKED: PR workflow atomic destination file changed or escaped .swarm`, although its reservation was saved. The scope was used up, no coder ran, and a retry needed a fresh `task_id`. A file error in the same step, such as a repeated `EPERM` on Windows, had the same result.

This race is reproduced in a test. It fits the CI failures of the scope race test, where both calls were refused, but the old CI logs do not prove that it caused all of them.

## Migration

None.
