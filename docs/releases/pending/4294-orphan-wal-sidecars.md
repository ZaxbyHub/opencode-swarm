# Remove orphan SQLite sidecars before reopening a missing project database

If `.swarm/swarm.db` was deleted while `swarm.db-wal` or `swarm.db-shm`
survived, reopening the project database could let SQLite pair the stale
sidecars with a freshly created main file and replay old pages into it.
`getProjectDb` now removes orphan `swarm.db-wal` and `swarm.db-shm`
sidecars before opening when the main database file is missing. Sidecars
are left untouched while `swarm.db` exists, and cleanup is best-effort: a
missing sidecar or a locked sidecar on Windows does not block the open.
