# Issue tracer: a signal on Windows also stops processes outside the check's group

## What changed

`repro-check.sh run` stops the check when the runner gets a signal (HUP, INT or TERM). It did
that for one process group only. On Windows (Git Bash), a check process that made its own
group stayed alive after the runner had ended. A `set -m` job and a nested `timeout` do this.

- Each run now puts a marker variable with a unique name (`REPRO_RUN_...`) into the
  environment of the check. The processes that the check starts inherit it.
- After a signal on Windows, the runner stops the process group as before. It then stops each
  process that Git Bash can see and whose environment holds the marker of that run.
- The runner does not select a process by its name, its folder or its command line. This new
  step sends KILL only, and to one process at a time, so a process that the check did not start
  stays alive.
- Git Bash `grep` can crash while it reads one process. The runner then scans the other
  processes in smaller groups, so that one process cannot hide the rest.
- If the scans still find marked processes at the end, or cannot finish, the runner prints a
  message.

## Why

The leftover processes kept the folder of the check open, so it could not be removed. They
could also still write to the live checkout. Issue #4279 covers the signal. Issue #4349
describes how a process leaves the group.

## Migration

None. A check sees one more environment variable.

## Breaking changes

None.

## Known caveats

- After a signal on Windows, the runner takes some seconds longer to end, because it reads
  the running processes several times. We measured about 4 to 6 seconds for this step on a
  quiet host, and up to 24 seconds under heavy CPU load. When one process made every scan
  crash, it took about 10 seconds on a quiet host. These are not upper limits. A caller that
  sends TERM and then KILL must leave enough time for it. If not, the runner can end before it
  removes its disposable worktree and its temporary folder.
- Some processes are not found, and no message tells you: a process that clears its environment
  (`env -i`), a suspended process, a chain of short-lived processes in which each one starts the
  next and ends before a scan can read it, and a native Windows process that another native
  program started when that program has already ended (for example with `Start-Process`) or ends
  in this step.
- If Windows refuses to start new processes at that moment, for example at a process limit, the
  runner can end before the stop is complete and without the message.
- The stop of the process group did not change. It sends TERM first, and Git Bash passes TERM on
  to every process that Windows lists as a child of a native process in the group. Windows
  reuses process numbers, so in rare cases that can be an unrelated process.
- A process outside the check's group can still stay alive after a normal end, and after a
  signal on Linux and macOS. #4371 tracks these cases and the TERM of the group stop. The
  deadline has its own release note (#4349).
