# Isolate the host-contract Bun cache on self-hosted runners

The scheduled and manually dispatched host-contract check now uses a per-job Bun install cache. This keeps concurrent jobs on the same runner host from writing to the same live cache. GitHub-hosted pull-request jobs continue to use the default cache path. No setup changes are required.
