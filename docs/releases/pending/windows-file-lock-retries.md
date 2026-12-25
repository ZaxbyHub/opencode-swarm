# Fewer lost test-history records and leftover files after short Windows file locks

## What changed

- **Test history.** On Windows, a write to the test history now tries again
  when another process holds the lock or the history file for a moment. This
  covers taking the lock (up to 5 seconds), replacing the file, and releasing
  the lock (up to 385 ms each). If the lock cannot be released, the record is
  kept and `/swarm diagnose` shows a warning. A writer that took more than
  60 seconds no longer removes the lock of the writer that replaced it, and no
  longer publishes that writer's unfinished file. Temporary history files older
  than 30 minutes are removed at the next write.
- **Lock that has just gone.** This extends the change from PR 4269, which waits
  after a permission error only when the lock folder is visible. On Windows the
  folder is often gone before the check. The writer now tries again for about a
  quarter of a second. A permission error that lasts longer still stops the
  write.
- **Close archive and receipt export.** When either one fails, it removes its
  unfinished files. On Windows this removal now waits for a short lock: up to
  385 ms for the archive file and up to 550 ms for the export folder.
- **`/swarm close`.** The cleanup of exported receipt folders now waits for
  short locks too: up to 550 ms for the whole cleanup, not for each folder.

## Why

Virus scanners and indexers open new files for a moment. On Windows this blocks
a delete or a rename. The old cleanup asked the runtime to try again, but Bun
ignores that option, so one short lock was enough to leave files behind. For
the test history, one short lock could lose a record, or block all writers for
up to a minute.

## Known caveats

- Files can still remain if a lock lasts longer than these waits. `/swarm close`
  warns about each receipt folder that it could not remove, and a later close
  tries again.
- `test_runner` does not show an error when it cannot save test history. The
  record is missing, and the test result is not affected.
