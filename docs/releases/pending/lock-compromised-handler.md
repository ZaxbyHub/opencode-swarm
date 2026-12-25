# A lost directory lock no longer raises an uncaught error

## What changed

- Swarm refreshes the lock on a store folder while it holds it. If the refresh found that the lock was gone, or if the lock was released during a refresh, the error was thrown from a timer where nothing could catch it. In a process without its own error handler, such as the `opencode-swarm` CLI, this ended the process with exit code 1. OpenCode hosts that log such errors kept running.
- A release during a refresh is now ignored, because nothing is wrong. A lock that is really lost gives one `CRITICAL-WARN` line that names the locked path. This happens when the project folder or the lock folder is deleted or moved, or when a second process takes over a lock that looked abandoned, for example after the computer was suspended.
- After a known loss, Swarm no longer replaces the knowledge, quarantine, rejection, scan cursor and quota files, or the files that a link or unlink merges, with data that it read before the loss. The exceptions are listed under "Known caveats". The operation reports `ECOMPROMISED` or follows its existing failure path. Trims of the event and application logs are skipped; the new log line is still appended.
- A `/swarm link` or `/swarm unlink` that stops because of a lost lock can run again without adding counters twice. It now writes the knowledge file and the counter file last.
- Verdict feedback of a phase is kept for the next phase if the project lock was lost while the confidence values were being saved.

## Migration

No action required.

## Known caveats

- Swarm notices a lost lock only at the next refresh (after 2.5 seconds or more, depending on the store). A write in that window is not stopped.
- Harness, optimizer, reflection, scope and JSONL memory writes, and the trim of the retraction log, report a lost lock but do not stop. A link or unlink that has saved the knowledge file also saves the counter file.
- Quarantine, restore and unarchive can report a failure although their work is complete, if the lock is lost after the last write.
- If a confidence update has saved the project file and then loses the lock on the hive file, the hive part of that update is dropped.
