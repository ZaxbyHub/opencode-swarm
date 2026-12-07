# Stage-B Route Admission Across Session Continuation Heads

## What changed

- **Session-scoped durable route evidence**: both Stage-B durable-evidence assembly sites — `resolveBackgroundStageBRoute` (background ingestion admission) and `isStageBRouteCompleteAtSettlement` (the completeness barrier) — now filter the task-scoped requirements chain down to the current parent session's rows before evaluating the route.

- **Filter before collapse**: the new `sessionRouteEvidenceFromTaskGateRequirements` helper applies the session filter BEFORE the latest-wins per-identity collapse, so a later foreign-session row for an identity can no longer mask an earlier row the same identity settled under the current session.

- **Audit preserved**: the append-only requirements chain is unchanged. Foreign-session rows stay on disk as audit history for their own route; they simply no longer enter another session's admission or completeness view.

## Why

Field incident (consumer project): a task whose Stage-B history spanned two architect sessions (a continuation head) had accumulated durable `stage_b_completed` route bindings under the OLD head's session id. When the new head's fresh pre-check persisted a route receipt re-declaring the same identities, every Stage-B completion of the new head assembled its admission view from the unfiltered task-scoped chain, collapsed it latest-wins to the foreign rows, and the session-bound admission failed fast with `ROUTE_RECEIPT_SESSION_MISMATCH` — terminally consuming each verdict (four terminal reviewer/test-engineer verdicts were lost on one task this way; the reason only became visible through the rejection-observability release). Sounding-board receipts kept registering (not a routed role), and a sibling task escaped solely because its router errored (fail-open receipt), which made the poisoning look like flakiness. Cross-session rows are audit history for their own route — never admission evidence for another session's route.

## Migration steps

None required. Existing tasks continue with their durable chains unchanged. Multi-session tasks that were wedged by this poisoning unwedge on their next Stage-B re-dispatch: fresh dispatches settle under the current head's session id.

## Known caveats

- A continuation head no longer inherits the OLD head's settled route identities — its route requires its own dispatches (by design: the route receipt is session-bound anti-forgery). Wedged multi-session tasks need one fresh Stage-B dispatch round after updating.
- Router-error receipts (the fail-open branch) keep their existing semantics and are unaffected.
