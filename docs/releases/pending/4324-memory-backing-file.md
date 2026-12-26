# Refuse memory operations when the memory database was deleted

If the memory database file (by default `.swarm/memory/memory.db`) was
deleted while a process had it open, later memory writes reported success
on Linux and macOS but were lost. Memory operations now check that the file
exists and fail with the error code `memory_db_backing_file_missing` if it
is gone. Memory stays unavailable in that process until it restarts and
creates a new database. Rows in the deleted file are not recovered. A file
deleted while an operation is running, or deleted and then recreated by
another process, is not detected.
