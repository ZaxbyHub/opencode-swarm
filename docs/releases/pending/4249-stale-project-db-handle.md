# Reopen the project database when `.swarm/swarm.db` was deleted

If a long-lived process had cached a project database handle and
`.swarm/swarm.db` was then deleted, later database calls used the stale
handle and failed instead of reopening the database. `getProjectDb`
now checks that the backing file still exists on a cache hit and
recreates `.swarm/swarm.db` when it is gone; the recreated database
starts empty and is migrated from scratch. Read-only previews report
absence instead of reading through a stale handle. Note: a file that
is deleted and then recreated by another process is not detected by
the existence check, and group-commit writers keep their own cached
handles, so those paths are not covered by this change.