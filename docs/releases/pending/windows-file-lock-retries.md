# Short Windows file locks no longer fail a write or strand a file

## What changed

- **Test history.** On Windows, a writer that asked for the test-history lock
  at the moment another writer released it could stop with `EPERM`. It now
  tries again. A real permission error is still reported with its own text,
  after about a quarter of a second. Other platforms do not change.
