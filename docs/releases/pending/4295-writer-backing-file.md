# Keep group-commit writes when `.swarm/swarm.db` was deleted

If `.swarm/swarm.db` was deleted while a process had a cached group-commit
writer, later phase-report, insight and observability writes went to the
deleted file and were lost without an error. The writer lookup now checks
that the backing file exists. If the file is gone, the lookup reopens the
database and keeps queued operations for the next flush. Rows in the
deleted file are not recovered. A file deleted between the lookup and the
flush, or deleted and then recreated by another process, is not detected.
