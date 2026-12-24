# Reopen the project database when `.swarm/swarm.db` was deleted

If a long-lived process had cached a project database handle and
`.swarm/` was then deleted, every later database call failed with
`SQLITE_IOERR_VNODE` instead of reopening the database. `getProjectDb`
now checks that the backing file still exists on a cache hit and
recreates `.swarm/swarm.db` when it is gone. Read-only previews report
absence instead of reading through a stale handle.