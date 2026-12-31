# A short Windows file error no longer fails a knowledge receipt call

## What

- On Windows, a short `EPERM` or `EBUSY` on the knowledge receipt lock file is
  now waited out inside the existing 500 ms lock limit. Before, the call failed
  at once with `store_unavailable`, and a lane's answers could go unrecorded in
  that attempt.
- An error that lasts for the full limit is still reported as
  `store_unavailable` with its own text, not as `lock_timeout`.
- When a process cannot delete its own lock file, its next receipt call can now
  take the lock. Before, every later call ended in `lock_timeout` until that
  process stopped.

## Migration

None.

## Known limits

- If a process cannot delete its lock file, receipt calls of other processes end
  in `lock_timeout` until that process makes another receipt call or stops.
- A call can take up to 500 ms longer when Windows delays the delete of its lock
  file.
