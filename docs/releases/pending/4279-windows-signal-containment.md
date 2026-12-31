# Issue tracer: a signal on Windows also stops processes outside the check's group

## What changed

`repro-check.sh run` stops the check when the runner gets a signal (HUP, INT or TERM). It did
that for one process group only. On Windows (Git Bash), a check process that made its own
group stayed alive after the runner had ended. A `set -m` job and a nested `timeout` do this.

- Each run now puts a marker variable with a unique name (`REPRO_RUN_...`) into the
  environment of the check. Every process that the check starts inherits it.
- After a signal on Windows, the runner stops the process group as before. It then stops each
  process whose environment holds the marker of that run.
- The runner does not select a process by its name, its folder or its command line. A process
  that the check did not start stays alive.
- If a marked process is still there at the end, the runner prints a message.

## Why

The leftover processes kept the folder of the check open, so it could not be removed. They
could also still write to the live checkout. Issue #4279 has the details.

## Migration

None. A check sees one more environment variable.

## Breaking changes

None.

## Known caveats

- After a signal on Windows, the runner takes some seconds longer to end, because it reads
  the running processes several times.
- A process that clears its environment (`env -i`) is not found. The same is true for a native
  Windows process whose Git Bash parent process has already ended.
- After a deadline, and on Linux and macOS, a process outside the check's group can still stay
  alive. #4349 tracks that.
