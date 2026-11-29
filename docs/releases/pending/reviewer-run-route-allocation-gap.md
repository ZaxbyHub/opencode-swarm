# The reviewer_run completion wedge names the unbound review-route slots

## What happened

A task whose dispatch-time review route receipt allocated more Stage-B
slots than were dispatched (field: SIGNATURE_CHANGE → complexity double →
2 reviewers + 2 test engineers, one of each dispatched and settled) wedged
at completion with an opaque contradiction. The gate-CLASS view was
satisfied — one reviewer and one test engineer bound, `Missing gates: []` —
while the Stage-B completeness barrier (`ROUTE_RECEIPT_INCOMPLETE`)
honestly kept the workflow at `reviewer_run`. The completion guard reported
`Contradictions: [all required proof exists but workflow state is
reviewer_run]` twice (consumer project, task 3.15, 2026-11-29 17:22Z; the
same class wedged task 2.17 on 2026-11-27, where the fresh-dispatch
workaround filled the missing slots by accident, without the system ever
naming them), and the architect chased a phantom terminal-ingestion delay.

## What changed

When the required gate classes are all satisfied but the workflow stays at
a QA-eligible state, the completion guard now mirrors the exact Stage-B
advancement barrier (settled live route evidence, evidence bindings and
completeness required, test-engineer-exemption aware) and, when the route
is the holder, reports the allocation and the unbound slots instead of
claiming all proof exists:

- the contradiction names the required counts
  (`requires 2 reviewer(s) + 2 test engineer(s)`), the risk that routed
  them, the unbound slot identities, and the barrier's reason code;
- the next action becomes "Dispatch the remaining Stage-B route slots
  named in the contradiction, then retry completion."

When the route allocation is covered (or no receipt exists, or enforcement
is disabled), the message is unchanged — the classic contradiction stays
for every other holder of the wedge. No advancement semantics changed: the
workflow state remains honest; this closes the diagnosis gap, not the
state machine.
