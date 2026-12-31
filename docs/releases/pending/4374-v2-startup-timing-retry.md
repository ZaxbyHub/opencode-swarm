# CI: retry a slow v2 startup timing within a fixed limit

The v2 smoke check (`scripts/repro-2910-v2.mjs`) took the faster of two `setup()` times. A short slow period on a CI machine could make both slow and remove a good PR from the merge queue (issue #4374).

The check still always makes 2 tries. It makes up to 3 more only while no try is within the limit, and fails when all 5 are slow. The 400 ms limit and the 10 s hang guard are unchanged, and a hang still fails without more tries, also when `setup()` blocks the event loop. The output lists every time, also on success.

No runtime change for users of the plugin. No migration.
