# Issue tracer: a killed check is a timeout, not a red result

## What changed

`repro-check.sh` runs each acceptance check under `timeout`. When the check ignores the
stop signal at its deadline, `timeout` sends KILL. GNU coreutils 9.1 and later then return
137, not 124. The runner read 137 as the check's own failure.

- A base leg that never finished counted as a valid red result if its partial output
  matched `--expect`. With a passing head leg the verdict was `PASS`, and a `--base-only`
  run was accepted.
- The runner now records status 137 at or after the deadline as a timeout: `exit=124
  result=TIMEOUT`, verdict `FAIL`. As for every timeout, the log of that leg then holds only
  the "capture incomplete" marker, not the partial output.
- A check that is killed before its deadline keeps its own status, 137.

The route without `timeout`, used on macOS and Windows hosts that lack it, already gave the
right result.

## Why

A checkpoint must show that the check fails because of the defect. A check that hangs shows
nothing. Issue #4184 reported processes that stay alive after a timeout. An earlier change
(#4245) already stops the processes in the check's own process group. This change repairs
the wrong result that remained.

## Migration

None. If an existing trace has a check with `exit=137`, run it again. It can now be a timeout.

## Breaking changes

None. A check that kills itself with KILL at or after its deadline is now a timeout.

## Known caveats

- A process that a check starts in its own process group, or in its own session, can stay
  alive after the timeout. A nested `timeout` command does this. This change does not alter
  that; #4349 tracks it.
- The runner measures the time in whole seconds, from just before the check starts. A check
  that is killed in about the last second before its deadline can therefore be recorded as a
  timeout. It is refused, never accepted.
