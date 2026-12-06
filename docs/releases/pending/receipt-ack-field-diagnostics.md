# Receipt rejection diagnostics + delegate-ack collection fixes

## What changed

Four defects from one consumer field incident (a test-engineer delegate that could not file its knowledge receipt), each proven from the delegate transcript and the durable receipt/delegations ledgers:

- **`no_relevant_on_nonempty_trace` rejection reason (new).** `knowledge_receipt` with `no_relevant_knowledge:true` against a trace that is registered with knowledge memberships returned a bare `trace_not_found`, a false diagnosis: the trace existed, and the flag cannot close a retrieval that DID surface entries. The rejection now carries its own reason plus the remedy: the session that was shown the entries files per-entry outcomes (a different session still gets `wrong_session`). A trace absent from both registries keeps the honest `trace_not_found`. The new code is also registered with the receipt-transition observability reason codes.

- **Empty-receipt guard names the schema.** The guard's message now lists the accepted top-level outcome arrays with their item shapes and flags unrecognized top-level keys (at most 5, each cut at 40 characters). The recognized-key list is derived from the tool's own argument schema, and the `ignored` hint lists the allowed `reason` values. An agent that cannot see the tool signature can correct its next attempt instead of guessing. Accepted shapes:
  - `applied [{id, how, evidence_files?}]`
  - `ignored [{id, reason: stale|superseded|unsafe|too_generic|already_satisfied|other, note?}]`
  - `n_a [{id, reason}]`
  - `contradicted [{id, proposed_action: archive|revise|quarantine, evidence}]`
  - `new_lessons [{lesson (15-280 chars), category, evidence?, applies_to_agents?, applies_to_tools?, required_actions?, forbidden_actions?, verification_checks?}]`
  - `no_relevant_knowledge: true`

- **No more premature `unacknowledged` markers at dispatch.** On async-subagent hosts the subagent/Task tool call completes at dispatch time, and its output is the host's background-dispatch confirmation, not the delegate's final transcript. The ack collector treated that confirmation as a transcript with no ack markers and emitted audit-only `unacknowledged` events seconds after dispatch. The collector now skips only when BOTH hold: (a) host-controlled structure marks the call as an async dispatch (the dispatch args carry `background: true`, or the tool result carries `state: running` / `metadata.background: true` / `metadata.status: running`), and (b) the output is anchored to the host shape: it starts with `The subagent is working in the background`, is at most 600 characters, and contains no `KNOWLEDGE_*` ack marker (matched as `KNOWLEDGE_<KIND>`, optional whitespace, then a colon). A synchronous delegate whose own final message imitates the host text, a transcript that quotes the phrase mid-text, a long transcript, or one carrying ack markers still reconciles. Each skip logs a diagnostic (visible with `OPENCODE_SWARM_DEBUG=1`).

- **Parent-session fallback for completion-side ack reconciliation.** Subagent-tool dispatches stamp `delegate_directive` memberships with the PARENT session, while lane dispatches stamp the child. The completion-side reconciliation queried only the child session, so a subagent-tool delegate's textual ACK markers were silently dropped. `collectLaneDelegateAcks` now falls back to the parent session when the child query returns zero rows, scoped strictly to the dispatch's own `trace_id`. The injector hands the trace id it minted to the dispatch's child session (in memory, keyed by Task call id and then by child correlation id), so it does not depend on the recorded prompt snapshot containing the injected block; parsing the block out of the recorded prompt is only a fallback after a restart. Sibling traces under the same parent are never reconciled, and without a recoverable `trace_id` the fallback does not run. Receipts are filed under the membership's own session.

## Why it matters

The knowledge receipt contract ("file exactly one receipt before final output") was structurally unfulfillable for a delegate that cannot see the tool schema and receives a misleading rejection reason. With these fixes the first rejection already tells the agent the correct shape, and the automatic ack-collection paths no longer contradict the delegate's own receipts.

## Migration

None. No config keys, schema versions, or stored formats change, and the delegation record schema is untouched (the dispatch trace is held in memory only, so older builds can still read every record this build writes). `no_relevant_on_nonempty_trace` is a new rejection `reason` string on the existing `knowledge_receipt` response; callers that switch on `reason` should treat it like the other shape-fix rejections (file per-entry outcomes).

## Caveats

- `no_relevant_on_nonempty_trace` is decided from the store-global trace registry, which also contains terminal and closed memberships and is not scoped to the filing session. A session that was not shown the entries can still receive it; the remedy text says per-entry outcomes are accepted only from the session that was shown them.
- The parent-session fallback fails closed when the delegation record has no trace id: records written before this change, and dispatches where no directive block was injected, get no parent-session reconciliation (the previous behavior).
- The dispatch trace id is held in two bounded in-memory maps (call id, then child correlation id; 256 entries each, FIFO). If the injector map has no trace for the call, the gate parses the full dispatch prompt at bind time. After a plugin restart the in-memory lookup misses and the recorded prompt snapshot (which may be truncated) is parsed instead; if that snapshot is absent or truncated before the `trace_id` line, the fallback fails closed and no parent-session acks are reconciled for that delegation.
- Dispatch-confirmation skipping requires a host async signal. Which of those signals a given host sets was not verified here; if a host sets none, or rephrases the confirmation, the old behavior (a premature audit-only `unacknowledged` marker) returns.
- Ack reconciliation for non-completed terminal states is unchanged (it does not run).

## Validation

- New and updated tests cover each fix with falsification runs: the multi-trace parent fallback (sibling critical entry untouched), the lifecycle wiring through `reconcileDelegationKnowledgeReceipts`, the anchored dispatch-confirmation predicate (both phrases in a real transcript still reconcile), the reason-code wiring, and the bounded unknown-key echo.
