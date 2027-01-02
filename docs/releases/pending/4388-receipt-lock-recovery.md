# Only one process recovers the receipt lock of a crashed process (#4388)

## What

- When a process crashes while it holds the knowledge receipt lock, only one
  other process at a time can now remove that lock. Before, two processes could
  do it together. The slower one could then move the new lock of a live process,
  and two processes could write to the receipt files at the same time.
- A process checks the lock again after it gets the right to remove it. If the
  lock changed, the process leaves it in place.
- If a process has to put a lock back, it never replaces a newer lock.
- A process that needs more than 15 seconds to create its lock file no longer
  uses that lock. The receipt call ends in `lock_timeout`.
- A process that crashes during this work does not block later receipt calls.
  The lock file that it can leave behind is deleted by a later receipt call when
  it is 30 seconds old and its owner has stopped.

## Migration

None. The first process that finds an unused lock creates the new file
`.swarm/knowledge-receipts-v2.lock-recovery.db`. A process whose own lock file
could not be completed, or took too long, creates it too, and so does the cleanup
of files that a crash left behind. The file is empty and stays there. Do not
delete it while a session runs. Without a SQLite driver it is never created, so
it is normal that it is missing.

## Known limits

- Older versions do not use the new file. While a session with an older version
  runs in the same project, the old problem can still occur. Restart all
  sessions after the update.
- If no SQLite driver is available, if the new file cannot be used, or if the
  drive does not support file locks, the recovery works as before, without the
  new protection. Files that a crash during a recovery left behind then stay.
- While a process is suspended during a recovery, no other process can remove an
  unused lock file. Receipt calls end in `lock_timeout` as long as such a file is
  in place: the lock of the crashed process until it was moved aside, and after
  that any new lock file whose owner crashed or could not complete or delete it.
  This ends when the suspended process continues or stops.
- The protection is for processes on one computer.
