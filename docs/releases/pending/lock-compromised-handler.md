# A lost directory lock no longer raises an uncaught error

## What changed

- Swarm refreshes the lock on a store folder while it holds it. If the refresh found that the lock was gone, or if the lock was released during a refresh, the error was thrown from a timer where nothing could catch it. In a process without its own error handler, such as the `opencode-swarm` CLI, this ended the process with exit code 1. OpenCode hosts that log such errors kept running.
- A release during a refresh is now ignored, because nothing is wrong. A lock that is really lost gives one `CRITICAL-WARN` line that names the locked path. This happens when the project folder or the lock folder is deleted or moved, or when a second process takes over a lock that looked abandoned, for example after the computer was suspended.
- After a known loss, Swarm no longer replaces a knowledge, memory or quota file with data that it read before the loss. The operation reports `ECOMPROMISED` or follows its existing failure path. Log trims are skipped; the new log line is still appended.

## Migration

No action required.

## Known caveats

- Swarm notices a lost lock only at the next refresh (after 2.5 seconds or more, depending on the store). A write in that window is not stopped.
- Harness, optimizer, reflection, scope and JSONL memory writes report a lost lock but do not stop.
- If a confidence update has saved the project file and then loses the lock on the hive file, the hive part of that update is dropped.
