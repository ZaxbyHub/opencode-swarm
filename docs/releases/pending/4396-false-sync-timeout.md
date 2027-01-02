# Synchronous child processes get their full time limit on Bun for Windows (#4396)

## What

- Bun 1.3.13 and 1.3.14 on Windows gave a synchronous child process less time than its limit: it
  subtracted the time since the previous synchronous child process. After a pause
  longer than the limit, the call ended within milliseconds.
- Before such a call, the plugin now starts `cmd.exe /d /c exit 0` with a limit of
  1 ms. This resets the clock of Bun, so the call gets its full limit.
- This covers reads and commands that change something. The fix runs nothing a second time.

## Why

The workspace snapshot got no Git head, so a correct background answer could become
`stale` on an unchanged tree.

## Who is affected

Users on Windows with Bun. No action is needed. No time limit changed. Each covered
call takes about 4 ms longer.

## Limits

- The defect and the fix were checked on Bun 1.3.13 and 1.3.14 for Windows only. The time limit
  on Linux and macOS is not verified, and nothing changes there.
- Under Node nothing changes.
- If `cmd.exe` cannot be started, the call runs as before.
