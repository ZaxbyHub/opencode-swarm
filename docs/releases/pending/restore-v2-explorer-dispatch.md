# Async lane dispatch distinguishes missing async capability from a missing client

## What

An async lane dispatch aimed at a connected host that cannot run async
children surfaced the same `no_client` failure as a wholly absent client, so
the diagnostic pointed at the wrong cause. Async lane dispatch now reports
the two situations with distinct, actionable failure classes. The v2 host
surface is unchanged.

Changes:

- **New `async_unsupported` failure class.** A connected host without async
  capability now fails with the new `async_unsupported` class and a clear
  diagnostic: `dispatched: 0`, no child session is created, and the dispatch
  is not silently downgraded to a blocking lane. The existing `no_client`
  semantics for a wholly absent client are unchanged, so the two failure
  modes are now told apart for async dispatch (`dispatch_lanes_async`). Lane
  collection (`collect_lane_results`) and cancellation (`cancel_lane_batch`)
  are unchanged: collection still reports `no_client` on a connected host
  that lacks `messages`, and cancellation on a connected host without a
  `status` probe keeps its existing behaviour (a no-op when no lanes are
  active, otherwise a `probe_degraded` refusal).
