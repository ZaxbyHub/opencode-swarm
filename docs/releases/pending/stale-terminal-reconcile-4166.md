# Stale background coder terminals with real work no longer wedge Stage A

## What

The mis-settled background completion reconciliation — the heal that
re-derives a delegation record's attribution from its launch baseline when
the workflow's last transition is a `background-coder:*`
`dispatch_no_mutation` — now also covers the **terminal-booking shape**
(`background-coder-terminal:<eventId>`): the retry accounting the completion
observer writes when a background coder round's terminal lands as
`stale`/`error`.

The record resolution keys on the terminal event id: the transition carries
the eventId of the terminal the observer processed, and the record's own
`terminalResult.eventId` is its durable identity.

## Why

When a foreground coder Task call is reclassified as a durable background
round, the settlement WAL retires immediately ("ownership transferred to
durable background completion") and the background delegation record becomes
the sole mutation owner. If that round does real, committed work but its
terminal lands as stale/error, the ingestion-side settlement (which would
classify the round's attributed files) never runs: the observer books the
retry accounting (`dispatch_no_mutation`), the record never gets a
`coderSettlement`, and no accepted-mutation requirements receipt is written.
The task then wedges at `idle` with no path to Stage A — the WAL is retired,
the recovery's settlement justification finds neither a COMMITTED-accepted
WAL nor a requirements receipt — until a human runs `/swarm recover`.

Field incident (2026-12-12, task 3.6.1): the coder round committed its
verified work, the terminal flipped stale, and the workflow sat at
`idle`/gen-0 with `background-coder-terminal:bgc1:…` as the last transition —
human-only remediation for work that was already done and green.

With this change the next green `pre_check_batch` heals the wedge in the
same gate run: the record's launch baseline is re-derived, real in-scope
changes are recorded as the accepted mutation, and Stage A passes — no
recover, no fresh coder round. A round that genuinely changed nothing still
does not reconcile (no fabricated mutations); the recover remediation stays
for that case.

## Caveats

- The heal is lazy by design: it concludes the ownership transfer at the
  next green gate run rather than in the terminal sweep, because the green
  gate is itself additional evidence that the code state is good, and the
  baseline diff (the authoritative mutation evidence) is only needed then.
- The retry accounting from the stale/error terminal is unchanged — the
  reconciled mutation lands beside it, not instead of it.
- Only `stale` and `error` terminals reconcile. Cancelled (host/user abort) and
  rejected rounds were deliberately stopped, so their partial edits are never
  credited as an accepted coder mutation; they still need `/swarm recover`.
- The stale flip is time-based and does not kill the child. A round that is
  still running can have its edits credited at the green gate — the same race
  as a manual recover or re-dispatch.
