# Scope binding: the deny ledger never protects the row the same write deletes, and an over-age lease diagnostic names the age cap

## What changed

- **A terminal deny entry no longer gains its FIFO protection marker when the row it denies dies in the same ledger write (#3994 follow-up).** The terminal sink records the deny and deletes the scope-binding row in one transaction. Under ledger pressure (more than 2,048 terminal entries) the prune inside that write used to read the row, find it live a moment before the delete, and mark the entry `rowLive` — a marker that then outlived the row and kept the entry FIFO-protected until its 24-hour TTL even though nothing was left to protect. The prune is now told which generation the caller's transaction is deleting: it keeps that entry (the denial is still recorded) but never marks it and never spends a row read on it. An unmarked entry whose row is still live — a delete that failed after the write committed — is marked by the next prune before any eviction, and an unmarked entry whose row is gone follows the normal dead-row TTL/FIFO eviction. No schema change: the optional field and its semantics for older writers are unchanged.
- **A resolution diagnostic for a lease past the declaration age cap says so (#3992 follow-up).** When every candidate in a failed scope resolution is over `MAX_SCOPE_BINDING_AGE_MS`, the diagnostic reports `exceeded the declaration age cap (MAX_SCOPE_BINDING_AGE_MS)` with the over-age lease deadline. When only some candidates are over-age it says how many of the total exceeded the cap and prints that subset's deadline, rather than attributing one candidate's cause or lease to the whole result; a candidate whose lease has not lapsed (an admission-pending deny) is reported as `denied while its lease is still active` instead of `expired while idle` next to a timestamp still in the future. Callers that refuse `expired` refuse all of these wordings identically; only the advisory text changes.

## Why

- The marker exists to protect an entry whose denying row still exists. Setting it in the same transaction that removes the row inverts that purpose: the entry blocks FIFO eviction for up to 24 hours with no row behind it, and the cap's bounded-drain guarantee (each write removes up to 256 evictable entries) silently degrades for as long as such markers accumulate. The version-skew caveat in the age-ceiling fragment still applies: a process running an older plugin version can leave stale markers; this change stops new ones.
- The pre-fix diagnostic told an operator a lease had been idle-expired while its deadline was hours away, which reads as a clock or store fault. The age cap is the actual refusal reason on that path, and naming it points at the remedy (`declare_scope` again) instead of at idle-revival.

## Impact

- Deny-ledger contents under FIFO pressure: one fewer stale marker per retiring generation. Readers are unchanged — they filter on the entry's kind, not on `rowLive`.
- Diagnostic text only for the expired-refusal branches (all-over-age, mixed-set, active-lease denial, idle); the typed result (`SCOPE_BINDING_EXPIRED` with the `expired` status) is unchanged, so no caller behavior moves.
- No config, API or data change. No migration: the optional `rowLive` field keeps its meaning, and ledgers written by earlier versions remain readable.
