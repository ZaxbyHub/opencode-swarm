# CI: retry a slow v2 startup timing within a fixed limit

The v2 smoke check (`scripts/repro-2910-v2.mjs`) took the faster of two `setup()` times. A short slow period on a CI machine could make both slow and remove a good PR from the merge queue (issue #4374).

The check now stops at the first try within the limit and makes at most 5 tries. It fails when every try is slow. The 400 ms limit and the 10 s hang guard are unchanged, and a hang still fails at once. The output lists every time, also on success.

Known caveat: when the first try is within the limit, the check no longer calls `setup()` a second time.

No runtime change for users of the plugin. No migration.
