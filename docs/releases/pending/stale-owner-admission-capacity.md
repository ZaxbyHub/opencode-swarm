# Durably stale coder owners no longer permanently occupy admission capacity

## What happened

A coder delegation record that the liveness sweep terminalized `stale` kept
counting as an ACTIVE coder owner in admission capacity accounting — through
the preserved-settlement and worktree legs, regardless of terminality. The
reservation-side release proof did not honor the stale verdict either, so a
bound reservation for the same dead launch survived admission reconciliation
and counted as well. With a `max_concurrent_tasks = 1` profile, a single such
record denied every later coder dispatch with `PARALLEL_SLOTS_EXHAUSTED`
forever — a full work stoppage.

Field class (2026-11-29): two wedge artifacts (status `stale`, settlement
`preserved` — completed rounds whose shared-root attribution failed and were
terminalized) permanently exhausted a sequential profile's capacity while the
reservation store was empty and no task was in `coder_delegated`.

## What changed

The sweep's stale verdict is a corroborated-death proof that the maintenance
lease path already releases reservations on (`owner-swept-stale`). Both
admission accounting (`isAdmissionActiveCoderOwner`) and the proof-based
reservation release (`hasProvenReleasedReservationOwner`) now honor the same
verdict — a durably stale owner frees its admission slot in the same pass,
without waiting for a lease window. `completed` owners with preserved
settlements or worktree lanes keep their deliberate fail-closed capacity hold
(F-001); only the sweep-corroborated-dead verdict frees.
