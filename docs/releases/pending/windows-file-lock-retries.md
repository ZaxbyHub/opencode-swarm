# Fewer lost test-history records and leftover files after short Windows file locks

## What changed

- **Test history.** On Windows, a write to the test history now tries again
  when another process holds the lock or the history file for a moment. This
  covers taking the lock (up to 5 seconds), reading the old history, replacing
  the file, and releasing the lock (up to 385 ms each). If the lock cannot be
  released, the record is kept and `/swarm diagnose` shows a warning.
- **Saved test history is not replaced by mistake.** A write treated the history
  as empty when its check for the file said "no". That check also says "no" when
  it fails for another reason. The write could then replace the whole history
  with only the new record. The write now reads the file directly and starts a
  new history only when the file is really missing.
- **Slow test-history writers.** Another writer can replace the lock of a writer
  that holds it for more than 60 seconds. The slow writer now normally leaves
  the new lock alone, and it no longer publishes the unfinished file of the
  other writer. `/swarm diagnose` then warns that a record may be missing.
- **New lock during the release.** If the lock changes while its release waits,
  the writer leaves it in place, because it is normally the lock of another
  writer. `/swarm diagnose` shows a warning.
- **Old temporary history files.** Temporary history files older than 30 minutes
  are removed at the next write.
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
- **Worktree folder removal.** On Windows it already waited for some locks. It
  now also tries again after `EFAULT`, which Bun reports when another process
  has the folder open and does not share reading. The waits are still 550 ms at
  most.
- **Pull request tests (contributors).** The shared code for this folder removal
  moved to `src/utils/windows-lock-retry.ts`. A pull request that changes only
  that file still runs the unit tests on Windows and macOS too.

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
- A test-history lock that cannot be released can still block history writes
  until it is 60 seconds old.
- Two older limits of the test-history lock remain. A writer that holds the lock
  for more than 60 seconds can still overwrite newer history. Two writers that
  find the same stale lock can both enter. In both cases a record can be lost.
- On a network share, a lock folder that is still being deleted can make a
  history write fail at once. That record is lost.
- Some waits also apply on Linux and macOS: replacing the history file, removing
  its temporary file, and removing the unfinished archive file. A permission or
  busy error that does not go away is then reported after up to 385 ms for each
  step.
- Bun also reports `EFAULT` for a folder name that is not valid. On Windows that
  error now also appears only after the waits.
- `test_runner` does not show an error when it cannot save test history. The
  record is missing, and the test result is not affected.
