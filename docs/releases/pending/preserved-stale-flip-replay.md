# A lost stale flip no longer strands admission capacity forever

## What happened

On the shared-root failure path, `settleCoder` writes the `preserved`
settlement first and flips the delegation record to `stale` second.
`appendDelegationTransition` swallows its errors and returns `null`, so a
lock timeout or a process crash between the two writes strands a
`completed` + `preserved` record: `completed` is not sweepable, and a
preserved settlement deliberately holds its admission slot (the fail-closed
preserved-settlement hold from PR #3979), so
nothing ever frees the slot. At `max_concurrent_tasks = 1` every later coder
dispatch of the parent is denied with `PARALLEL_SLOTS_EXHAUSTED` — the same
work stoppage PR #3979 fixed for the `stale` + `preserved` shape, residual
variant (found by the #3979 closeout critic as issue #3980).

## What changed

The settlement-preserved replay arm of `settleCoder` now completes the lost
transition: when the completion event is replayed and the claimed record is
still `completed` with a `preserved` settlement whose outcome is a FAILED
shared-root attribution, the arm retries the stale flip (the same
INTENTIONAL-EVENTLESS post-claim terminal→terminal flip the failure path
performs; the record keeps the typed terminal event from the claim that
opened the settlement). Once flipped, the #3979 admission predicate no
longer counts the owner and the slot frees.

Preserved settlements whose outcome is NOT a failed shared-root attribution
keep the deliberate fail-closed admission hold — the retry is gated
on `status === 'completed'` and the failed shared-root outcome, so an
already-flipped record replays as before and other preserved shapes are
untouched.
