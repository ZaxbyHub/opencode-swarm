# A lost directory lock no longer raises an uncaught error

## What changed

- Swarm refreshes the lock on a store folder while it holds it. If the refresh found that the lock was gone, or if the lock was released during a refresh, the error was thrown from a timer where nothing could catch it. In a process without its own error handler, such as the `opencode-swarm` CLI, this ended the process with exit code 1. OpenCode hosts that log such errors kept running.
- A release during a refresh is now ignored, because nothing is wrong. A lock that is really lost gives one `CRITICAL-WARN` line that names the locked path. This happens when the project folder or the lock folder is deleted or moved, or when a second process takes over a lock that looked abandoned, for example after the computer was suspended.
- After a known loss, Swarm no longer replaces the knowledge, quarantine, rejection, scan cursor, quota and JSONL memory files, or the files that a link or unlink merges, with data that it read before the loss. The exceptions are listed under "Known caveats". The operation reports `ECOMPROMISED` or follows its existing failure path. Trims of the event and application logs are skipped, with one exception below; the new log line is still appended.
- After a known loss, Swarm no longer adds a record to the harness ledger and no longer compacts it. A late record could make the ledger unreadable (`harness ledger sequence gap`) if another process had written to it.
- `/swarm knowledge quarantine` and `/swarm knowledge restore` now say that the lock was lost and how to check the result. Before, they said to check the entry ID, also when the work was complete.
- A `/swarm link` or `/swarm unlink` that stops because of a lost lock can run again without adding counters twice. It now writes the knowledge file and the counter file last.
- After a known loss, Swarm no longer adds a memory outcome to the JSONL memory files. A second row with the same event ID but different content made every later read of these files fail. If a file already has such a row, the error now names the event ID and the file. Delete the later row to repair it.
- A `/swarm link` or `/swarm unlink` that has saved the knowledge file adds its counters to the counts that are in the counter file at that moment, so counts that a new owner of the lock saved before that moment are kept.
- Two memory links or unlinks no longer share one staged copy of `memory.db`. Before, one of them could add no rows and report no error.
- Verdict feedback of a phase is kept for the next phase if the project lock was lost while the confidence values were being saved.

## Migration

No action required.

## Known caveats

- Swarm notices a lost lock only at the next refresh (after 2.5 seconds or more, depending on the store). A write in that window is not stopped.
- Optimizer, reflection and scope writes, appends to the JSONL memory files, and the trim of the retraction log report a lost lock but do not stop. Before such an append, Swarm removes an incomplete last line from the file; after a loss this can also remove a line that another process has just added. In the memory and proposal files the last row of an ID counts: such a late append hides a newer row that another process wrote for the same ID, and the next compaction deletes a hidden memory row.
- Counts that another process saves while a link or unlink writes the counter file can still be lost after a lost lock. If that process merged the same source, the counts of this source are added twice.
- A memory link or unlink does not stop while it merges `memory.db`. If the destination has no `memory.db`, the whole database is moved into place. If a second link or unlink to the same destination runs after the lock is lost, one of them can fail with "the staged copy of the source database is gone". Run it again; the source database is not changed.
- The trim of the project event log first saves the counts of the oldest events and then removes these events. If the lock is lost between the two steps, the trim still finishes, because a stop there would count these events twice. Events that another process added after Swarm read the log are then missing from the log.
- A harness activation or rollback that stops because of a lost lock has used its approval, and the error says so. Approve it again before you run it again.
- Quarantine, restore and unarchive can report a failure although their work is complete, if the lock is lost after the last write.
- If a confidence update has saved the project file and then loses the lock on the hive file, the hive part of that update is dropped.
