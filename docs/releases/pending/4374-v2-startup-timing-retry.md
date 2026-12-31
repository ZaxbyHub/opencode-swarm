# CI: retry a slow v2 startup timing within a fixed limit

The v2 smoke check (`scripts/repro-2910-v2.mjs`) took the faster of two `setup()` times. A short slow period on a CI machine could make both slow and remove a good PR from the merge queue (issue #4374).

The check still always makes 2 tries. It makes a third only when neither is within the limit, and fails when all 3 are slow. The output lists every time, also on success.

The 400 ms limit value is unchanged. A large slowdown still fails, but a moderate one can pass more often than with 2 tries, because the third try runs warm.

The 10 s rule is stricter than before: a `setup()` that blocks for more than 10 s now fails also when another try is fast. A hang fails without more tries.

No runtime change for users of the plugin. No migration.
