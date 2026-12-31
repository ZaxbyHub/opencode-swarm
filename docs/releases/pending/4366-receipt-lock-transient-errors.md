# A short Windows file error no longer fails a knowledge receipt call

## What

- On Windows, a short `EPERM` or `EBUSY` is now waited out when a call opens,
  recovers or deletes the knowledge receipt lock file. The existing 500 ms lock
  limit applies. Before, such an error on open or recovery failed the call at
  once with `store_unavailable`, and a lane's answers could go unrecorded in that
  attempt. Such an error on delete left the lock file behind.
- An error that lasts for the full limit is still reported as
  `store_unavailable` with its own text, not as `lock_timeout`.
- When a process cannot delete its own lock file, its next receipt call can now
  take the lock. Before, every later call ended in `lock_timeout` until that
  process stopped.
- When the creation of a lock file fails halfway, the file is now normally
  removed. Before, it blocked receipt calls for 30 seconds or until that process
  stopped.

## Migration

None.

## Known limits

- If a process cannot delete its lock file, receipt calls of other processes end
  in `lock_timeout` until that process makes another receipt call or stops.
- The same can happen when a process releases its lock while another process
  puts that lock back after a failed recovery.
- If a lock file is only partly written and also cannot be identified or deleted,
  the receipt calls of the project end in `lock_timeout` until the file is
  30 seconds old.
- When several calls of one process try to recover the same lock and Windows
  refuses it for the full limit, some of them report `lock_timeout` instead of
  the Windows error.
- A call can take up to 500 ms longer when Windows delays the delete of its lock
  file.
