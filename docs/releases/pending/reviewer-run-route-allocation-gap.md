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
a QA-eligible state, the completion guard now evaluates the review route
over the same evidence the Stage-B advancement barrier reads: settled live
route bindings merged with the durable task-gate bindings (pending
reservations never count), with evidence bindings and completeness
required and the durable test-engineer exemption applied. The barrier and
the completion guard share one helper for this evidence, so they cannot
disagree about which slots are bound. When the route is the holder:

- if route slots are still unbound, the contradiction names the required
  counts (`requires 2 reviewer(s) + 2 test engineer(s)`, or
  `no test engineer (durably exempt)`), the risk that routed them, the
  unbound slot identities and the barrier's reason code, and the next
  action becomes "Dispatch the remaining Stage-B route slots named in the
  contradiction, then retry completion.";
- if every slot is bound but the route check still refuses (a role,
  binding or receipt mismatch), the contradiction says so with the reason
  code and the next action says that dispatching more slots will not
  clear it;
- if the route receipt exists but cannot be read or authenticated, the
  contradiction names the receipt error instead of claiming all proof
  exists.

When the route allocation is covered, no receipt exists, or enforcement is
disabled, the message is unchanged: the classic contradiction stays for
every other holder of the wedge. No advancement semantics changed.

Limitation: the barrier also refuses a dispatch whose route was marked
invalid for that specific call. That marker is keyed by the dispatch's
call id, which the completion guard does not have, so such a stall reads
as uncovered slots in this message, or as the classic contradiction when
every slot is already bound.
