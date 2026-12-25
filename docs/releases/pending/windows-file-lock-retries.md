# Short Windows file locks no longer fail a write or strand a file

## What changed

- **Test history.** On Windows, a writer that asked for the test-history lock
  at the moment another writer released it could stop with `EPERM`. It now
  tries again. A real permission error is still reported with its own text,
  after about a quarter of a second. Other platforms do not change.
- **Close archive and receipt export.** When either one fails, it removes its
  unfinished files. On Windows, a virus scanner or indexer that held one of
  those files for a moment made the removal fail, and the files stayed. The
  removal now waits: up to 385 ms for the archive file and up to 550 ms for the
  export folder. The original error is still the one reported.
- **`/swarm close`.** The cleanup of exported receipt folders had the same
  problem. It now waits up to 550 ms for each locked folder before it reports
  a warning.
