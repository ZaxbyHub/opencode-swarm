# Issue tracer: a timed-out check also stops processes that left its group

## What changed

When a check of `repro-check.sh run` exceeds its deadline, the runner now also stops the processes of the check that left its process group. Examples are a `set -m` job, a nested `timeout` and a `setsid` child. Before, these processes stayed alive after the runner had returned, and they could still write to the work tree.

- **Linux and Windows (Git Bash):** the runner finds these processes by the marker variable that each run puts into the environment of its check.
- **Windows:** Git Bash does not list a program that a native Windows program started. The runner asks Windows for these programs before it stops their parents, and then stops them too.
- **macOS:** the runner cannot depend on that variable there. While the check runs, it records the descendants of the check with their start times, about once in each second. It stops a process only if its number and its start time still agree. For this it always uses its own watchdog on macOS, and not the `timeout` command.

The stop never selects a process by its name or its folder. If the runner cannot confirm the stop, it prints a message.

A check that ends with status 124 by itself is already reported as `TIMEOUT`. It gets the same stop.

## Why

A leftover process of a timed-out check could change the live checkout, or keep its folder open (#4349).

## Migration

None.

## Known limits

- Linux and Windows: a process that clears or overwrites its environment (for example with `env -i`) is not found. On Windows, a suspended process is not found.
- Windows: a native program is not found if the native program that started it has already ended, or if it starts while the runner stops its parent.
- macOS: a process is not found if its parent ended within about one second after it started the process, or if it starts while the runner stops its parent.
- After a check that ends normally, a process outside its group still stays alive (#4371).
- On Windows, a run that reaches its deadline needs some seconds longer. If Windows does not answer, each of the two requests for each timed-out leg (base and head) can take up to 40 seconds, and a signal to the runner waits for that time. On macOS, the runner starts `ps` and `awk` about once in each second of a check.

## CI

A pull request that changes the issue-tracer scripts, or a `repro-*` file in `tests/unit/scripts` or `tests/helpers`, now runs the unit tests on Linux, macOS and Windows.
