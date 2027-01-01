# Issue tracer: a timed-out check leaves no process behind

## What changed

When a check of `repro-check.sh run` exceeds its deadline, the runner now also stops the processes of the check that left its process group. Examples are a `set -m` job, a nested `timeout` and a `setsid` child. Before, these processes stayed alive after the runner had returned, and they could still write to the work tree.

- **Linux and Windows (Git Bash):** the runner finds these processes by the marker variable that each run puts into the environment of its check.
- **macOS:** another process cannot read that variable there. Directly before the stop, the runner lists the descendants of the check with their start times. It stops a process only if its number and its start time still agree. On macOS the runner now always uses its own watchdog and not the `timeout` command, because it must make this list while the check is alive.

The stop never selects a process by its name or its folder.

## Why

A leftover process of a timed-out check could change the live checkout, or keep its folder open (#4349).

## Migration

None.

## Known limits

- Linux and Windows: a process that clears its environment (for example with `env -i`) is not found.
- macOS: a process whose parent had already ended before the deadline is not found.
- Windows: a program that a stopped native program started can stay alive (#4371).
- After a check that ends normally, a process outside its group still stays alive (#4371).
- On Windows, a run that reaches its deadline needs some seconds longer.

## CI

A pull request that changes the issue-tracer scripts or their `repro-*` tests now runs the unit tests on Linux, macOS and Windows.
