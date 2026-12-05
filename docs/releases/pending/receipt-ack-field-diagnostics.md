# Receipt rejection diagnostics + delegate-ack collection fixes (3.22-TE field incident)

## What changed

Four defects from one consumer field incident (2026-12-05, 3.22 test-engineer receipt wedge), each proven from the delegate transcript and the durable receipt/delegations ledgers:

- **`no_relevant_on_nonempty_trace` rejection reason (new).** `knowledge_receipt` with `no_relevant_knowledge:true` against a trace that has live knowledge memberships returned a bare `trace_not_found` — a false diagnosis. The trace existed; the flag simply cannot close a retrieval that DID surface entries. The field delegate took the message literally ("trace not found in store"), burned four schema-guessing attempts, and abandoned a receipt that would have been accepted with the correct item shape. The rejection now carries its own reason plus the item-shape remedy; a trace absent from both registries keeps the honest `trace_not_found`.

- **Empty-receipt guard names the schema.** The guard's message now lists the accepted top-level outcome arrays with their item shapes (`applied [{id, how, evidence_files?}]`, `ignored [{id, reason, note?}]`, `n_a [{id, reason}]`, `contradicted [{id, proposed_action, evidence}]`, `new_lessons`, `no_relevant_knowledge:true`) and flags unrecognized top-level keys. An agent that cannot see the tool's signature (Code Mode catalog lists it as "none shown"; the fallback search returns zero hits) can now correct its next attempt instead of guessing blind.

- **No more premature `unacknowledged` markers at dispatch.** On async-subagent hosts the subagent/Task tool call completes at dispatch time; its output is the host's background-dispatch confirmation, not the delegate's final transcript. The ack collector treated that confirmation as a transcript with no ack markers and emitted audit-only `unacknowledged` events seconds after dispatch — field evidence: marker at dispatch+4s, two seconds before the delegation record even existed, later contradicted by the delegate's proper receipt. The collector now skips the dispatch-confirmation shape (conservative two-marker detection; fails open to old behavior if a host rephrases).

- **Parent-session fallback for completion-side ack reconciliation.** Subagent-tool dispatches stamp `delegate_directive` memberships with the PARENT session (the dispatch-side injector runs in the parent's transform context), while lane dispatches stamp the child. The completion-side reconciliation queried only the child session, so a subagent-tool delegate's textual ACK markers were silently dropped. `collectLaneDelegateAcks` now falls back to the parent session when the child query returns zero delegate_directive rows, filing receipts under the membership session (the validator's own session contract).

## Why it matters

The knowledge receipt contract ("file exactly one receipt before final output") was structurally unfulfillable for a delegate that (a) cannot see the tool schema and (b) receives a misleading rejection reason — the honest agent discloses the failure and stops, which is exactly what happened in the field. With these fixes the first rejection already tells the agent the correct shape, and the automatic ack-collection paths no longer contradict the delegate's own receipts.

## Validation

- 14 new tests across four files (each with a falsification run: pre-fix exactly the regression tests fail, unchanged-behavior pins stay green).
- Affected families green per-file: delegate-ack-collector (+timeout, +unacknowledged, +promotion-authority), lane-knowledge-receipts, knowledge-receipt (+conflict, +validator, +empty-trace-conflict, +authorized-session-3036).
- typecheck, biome, event-contract (67 kinds), registry-citations, retention (131 rows), invariants (all 10), mock-cleanup, test-file-cap, drift-check (fresh-worktree enforcement run: 0 errors, 0 warnings).
