# Fresh swarm.db treats surviving scope-binding shadows as untrusted (#4293)

## What

Scope persistence no longer re-imports surviving `binding-*.json` shadow files as live
authority when the project `swarm.db` has neither `scope-binding` rows nor a
`scope-binding-deny` ledger. In that state `ensureScopeBindingAuthorityImported` archives
the surviving shadow and claim-receipt files to `.imported` without calling
`importCoordinationOnce` or writing any live row. An unreadable deny ledger now fails
closed (`store_unreadable`) instead of being treated as an empty deny set.

## Why

The deny ledger that keeps retired scope generations dead lives in the same `swarm.db` as
the scope-binding rows. If the database is lost (including through the in-process
stale-handle eviction path), a fresh database has no rows and no ledger, and the pre-fix
cutover path imported leftover live shadows as authorized bindings. A new database cannot
distinguish a first upgrade from a lost database, so the surviving shadows must not grant
live authority.

## Migration

No schema or API change. After losing a `swarm.db`, or when upgrading from a release
before this behavior change with surviving shadow files, already-running coders must make
a fresh scope declaration and be dispatched again. The separate worktree-lane
`scope-*.json` projection continues to work unchanged, and read/write flows that have a
valid deny ledger or an exact committed-import crash-recovery fingerprint keep their
existing import behavior.

## Caveats

The untrusted-shadow archive rename is best-effort, matching existing compatibility
shadow cleanup; if an archive rename fails and a valid deny ledger and zero rows later
exist, a leftover shadow can still be considered by the valid-ledger import path. Normal
successful detection archives the shadow before returning.
