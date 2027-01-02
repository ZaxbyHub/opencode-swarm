# A false timeout on Bun for Windows no longer fails a read (#4396)

## What

- Bun 1.3.14 on Windows can report a timeout of a synchronous child process after a
  few milliseconds. This happens when the previous synchronous child process is older
  than the time limit of the call.
- A command that only reads now runs once more when it reports a timeout before half
  of its limit has passed. The second call gets the rest of the limit.
- This covers the Git reads of the workspace snapshot, the Git, `gh` and `glab`
  version checks, and other reads such as `diff`, `git blame` and the Windows sandbox
  checks.

## Why

The workspace snapshot got no Git head, so a correct background answer could become
`stale` on an unchanged tree.

## Who is affected

Users on Windows with Bun. No action is needed. No time limit changed.

## Limits

- A command that changes something is not tried again by this fix. Bun creates the
  child process and then kills it, so it is not proven that the command did not run.
  This includes the state-changing Git commands of Epic Mode, which can still fail
  with a false timeout.
- Git and `gh` paths that already retried a timeout are not changed.
- The Linux and macOS sandbox checks are not changed. The defect was seen only on
  Windows.
