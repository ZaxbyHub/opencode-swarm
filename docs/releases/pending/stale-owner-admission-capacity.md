# Post-completion stale coder owners no longer permanently occupy admission capacity

## What happened

A coder whose child had already completed, but whose shared-root attribution
failed, is settled `preserved` and then flipped `stale` by the completion
observer, which keeps the child's trusted `completed` event on the record.
Such a record kept counting as an ACTIVE coder owner in admission capacity
accounting through the preserved-settlement and worktree legs, and the
reservation-side release proof did not treat it as finished either. With a
`max_concurrent_tasks = 1` profile, one such record denied every later coder
dispatch with `PARALLEL_SLOTS_EXHAUSTED` forever — a full work stoppage.

Field class (2026-11-29): two such records (status `stale`, settlement
`preserved`) permanently exhausted a sequential profile's capacity while the
reservation store was empty and no task was in `coder_delegated`.

## What changed

A `stale` coder record whose typed terminal event is the child's own trusted
`completed` event is finished work. Admission accounting
(`isAdmissionActiveCoderOwner`) and the proof-based reservation release
(`hasProvenReleasedReservationOwner`) now free that post-completion shape in
the same pass, including when it carries a preserved settlement or a worktree
lane.

A `stale` record produced by the liveness sweep is unchanged. The sweep's
verdict is a timeout that presumes death; it does not prove the child stopped,
so such an owner keeps its preserved-settlement and worktree capacity holds,
and its reservation is still released only on the lease-gated
`owner-swept-stale` path after the lease expires. `completed` owners keep their
fail-closed holds (F-001).

## Known residual

Freeing a post-completion `preserved` owner lets the next coder start while the
earlier coder's unattributed edits are still in the shared root. Foreground and
native-background dispatches refuse a dirty baseline
(`CODER_SETTLEMENT_CLEAN_BASELINE_REQUIRED`); v1 background coders do not run
that check, so a v1 background coder at `max_concurrent_tasks = 1` is admitted
into the dirty tree and records those files in its baseline. Its own settlement
then cannot attribute its changes either, so it also ends `preserved` and
`stale`, and the same repeats for every later v1 background coder until the
leftover edits are committed or stashed. The earlier child has finished, so
there is no concurrent writer.
