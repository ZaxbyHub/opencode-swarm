# Stage-B Route Admission Across Session Continuation Heads

## What changed

- **Session-scoped durable route evidence at every session-bound consumer**: each place that feeds the task-scoped requirements chain into the session-bound route check now filters the chain to the parent session whose route receipt is being enforced:
  - `resolveBackgroundStageBRoute` (background ingestion admission);
  - `isStageBRouteCompleteAtSettlement` (the settlement completeness barrier);
  - `resolveStageBBarrierRouteEvidence` (the background advancement barrier and the completion guard's route diagnosis);
  - foreground Stage-B settlement in the delegation gate;
  - the completion guard's per-session route check and the delegation-chain recovery loop in `update_task_status`.

- **Filter before collapse**: the new `sessionRouteEvidenceFromTaskGateRequirements` helper applies the session filter BEFORE the latest-wins per-identity collapse, so a later foreign-session row for an identity can no longer mask an earlier row the same identity settled under the current session.

- **Supersession fence**: session scoping also hides a LATER head's rows from an older head. Without a fence, a late verdict from a superseded head (old session still live, old route receipt still valid) would be admitted, overwrite the newer head's reviewer gate and move the durable workflow from `tests_run` back to `reviewer_run`. A session's route is now treated as superseded when another parent session that has bound route evidence on the task's chain claimed the route later. The claim time is the route record's `createdAt`, which every Stage-B dispatch re-persists. A superseded head's background verdict is rejected terminally (`ROUTE_RECEIPT_SUPERSEDED`). Its foreground verdict is dropped as `route_blocked`. Its completion request and recovery pass fail the route check. The check fails closed when the claim order cannot be established (`ROUTE_RECEIPT_SUPERSESSION_UNORDERED`).

- **Audit preserved**: the append-only requirements chain is unchanged. Foreign-session rows stay on disk as audit history for their own route. `routeEvidenceFromTaskGateRequirements` (the unfiltered, all-sessions view) is documented as audit-only. Its one remaining production use discovers which sessions bound route evidence for the completion guard's legacy no-session path; each candidate is then checked on its own session-scoped view.

## Why

Field incident (consumer project): a task whose Stage-B history spanned two architect sessions (a continuation head) had accumulated durable `stage_b_completed` route bindings under the OLD head's session id. When the new head's fresh pre-check persisted a route receipt re-declaring the same identities, every Stage-B completion of the new head assembled its admission view from the unfiltered task-scoped chain, collapsed it latest-wins to the foreign rows, and the session-bound admission failed fast with `ROUTE_RECEIPT_SESSION_MISMATCH`. Each verdict was consumed terminally; four terminal reviewer/test-engineer verdicts were lost on one task this way, and the reason only became visible through the rejection-observability release. Sounding-board receipts kept registering (not a routed role), and a sibling task escaped solely because its router errored (fail-open receipt), which made the poisoning look like flakiness. The same unfiltered view also withheld the in-memory `tests_run` advancement and task completion whenever an old-head identity was never re-settled by the new head.

## Migration steps

None required. Existing durable chains are unchanged. A multi-session task wedged by this poisoning needs a fresh Stage-B dispatch from the current head; its verdicts then settle under the current head's session id.

## Known caveats

- A continuation head no longer inherits the OLD head's settled route identities. Its route requires its own dispatches (by design: the route receipt is session-bound anti-forgery).
- Claim order uses wall-clock `createdAt` timestamps. If two live heads dispatch Stage-B work for the same task concurrently, the head that dispatched most recently owns the route, and the other head's verdicts are rejected once the owner has bound route evidence. Equal timestamps do not count as supersession.
- A late verdict from a superseded head that lands BEFORE the newer head has bound any route evidence on the chain is still admitted; the fence keys on chain rows, not on route receipts alone. The newer head is not blocked by that row while the older head's route record is readable, because the newer head's own receipt is newer. If that record is missing or unreadable, the fence falls back to the row's `recordedAt` time, which can then postdate the newer head's receipt.
- Router-error receipts (the fail-open branch) keep their existing semantics; the supersession fence applies only to sessions holding a full route receipt.
