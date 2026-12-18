# Receipt ledger: deterministic request rejections leave the `store_unavailable` channel

## What changed

Closes the deferred receipt-ledger census carried by the audit migration
deferred-finding tracker (#3767, inherited from #2945 Workstream J / J15
follow-through): the 14 post-J15 sites — plus a 15th same-class site the census
did not enumerate — that reported deterministic policy, validation and
semantic-conflict outcomes through the retry-inviting `store_unavailable`
infrastructure channel now report typed, permanent request-rejection codes.

`src/hooks/knowledge-receipt-ledger-storage.ts` defines the new
`ReceiptRequestRejectionCode` union (`receipt_conflict`,
`receipt_policy_rejected`); `ReceiptStoreErrorCode` includes it, so the codes
cross the ledger lock boundary on the existing `ReceiptUnavailable` wire.
`src/hooks/knowledge-receipt-ledger.ts` re-exports the union and switches the
sites:

- `receipt_conflict` (permanent semantic conflict with recorded authority —
  remedy: re-file with the recorded identity): conflicting immutable
  membership and conflicting receipt correlation metadata
  (`commitDisplayedMembership`, `validateAndCommitTerminalBatch`).
- `receipt_policy_rejected` (the operation is disallowed as filed — an
  identical retry fails until the input or the recorded state changes): invalid displayed membership, out-of-range
  `phase_id`, invalid terminal payload, membership on a closed lifecycle,
  repair-tool preconditions (generic reason, capture over
  `MAX_REPAIR_CAPTURE_BYTES`, quarantine at capacity, repair requested on
  readable authority), the pending re-evaluation block
  (`repairUncertaintyUnavailable` and its `queryLiveMemberships` caller;
  it clears once a `knowledge_recall` with `repair_re_evaluation` proof is
  committed, and a full quarantine clears only when an operator archives it),
  and
  the phase-closure guards (phase required, no exact lifecycle scope,
  ambiguous scope without exact session identity).

Genuine store conditions keep their existing codes unchanged — `lock_timeout`,
`store_corrupt`, and unclassified I/O failures still report
`store_unavailable` — so the permanent-rejection class and the store class
stay distinguishable by code and only the store class invites retry.

`src/hooks/phase-complete-directive-gate.ts` classifies both codes ahead of
the detail-string heuristics through an exhaustive
`REQUEST_REJECTION_ROUTING` record: `receipt_conflict` joins the #2965
`RECEIPT_CONFLICT` bucket (recovery: re-file via `knowledge_receipt`);
`receipt_policy_rejected` maps to the new `RECEIPT_POLICY_REJECTED` gate code
with recovery pointing at `repair_knowledge_receipt_ledger` (the repair
re-evaluation flow clears the pending-re-evaluation block). Only the
`RECEIPT_POLICY_REJECTED` route is reachable from the gate today: the gate
reads the ledger through `queryLiveMemberships`, which can raise
`receipt_policy_rejected` but not `receipt_conflict`, and the architect
override path reports its own errors without the classifier. The
`receipt_conflict` route is defensive. It exists because the record must
cover every code in the union, and it is pinned through the classifier seam.
The `knowledge_receipt` and `repair_knowledge_receipt_ledger` tool descriptions
document the permanence. `src/hooks/knowledge-receipt-validator.ts` adds both
codes to `ReceiptRejectReason` so the validator's commit-result cast surfaces
them as the agent-visible `reason`.

Tests: new
`tests/unit/hooks/knowledge-receipt-request-rejection.test.ts` pins every
census site class at the public ledger surface, the validator reason wire,
and the production phase-complete gate path for the pending-re-evaluation
block (fail-closed with `RECEIPT_POLICY_REJECTED` and repair-tool recovery —
not the retry-inviting store buckets). The classifier seam tests in
`tests/unit/hooks/knowledge-receipt-conflict-classifier.test.ts` extend to
the new codes. Existing pins that asserted the old misclassification were
updated (pending-re-evaluation block, `phase_id` 0, ambiguous lifecycle
scope, generic repair reason); the quarantine-capacity test now also pins the
code.

## Why

The misfiled category violated the plugin's failure-channel separation
(AGENTS.md invariant 9): agents reading `store_unavailable` legitimately treat
a failure as a transient store condition and retry, but these rejections are
deterministic — the recorded authority disagrees with the filing, or the
request failed a policy precondition — and the identical retry keeps failing.
The J15 fix (#2965) proved the pattern on the sentinel site; this delivers
the remaining census inventory the tracker gated on re-anchoring and
verification (each site was re-anchored against current main and confirmed
live before the change).

## Migration steps

No breaking changes:

- The rejection shape is unchanged (`{ ok: false, code, detail, uncertainty }`
  for ledger results; `{ rejected: true, reason, detail }` for validator
  rejections); only the `code`/`reason` value changes on these paths, from
  `store_unavailable` to `receipt_conflict` or `receipt_policy_rejected`.
- No schema, journal-format, keying, lock, or grace-policy change. The
  immutability, capacity and lifecycle rules themselves are unchanged.
- Consumers that branch on `store_unavailable`/`store_corrupt`/
  `lock_timeout` see identical behavior; the new codes are additive members
  of `ReceiptStoreErrorCode`, `ReceiptRejectReason` and
  `DirectiveGateFailureCode`.
- Retrying a request that now returns a rejection code will keep failing by
  design — follow the recovery pointer instead (re-file with the recorded
  identity, or clear the policy state via the repair tool).

## Known caveats

- The `rejectionReasonCode` observability default (unknown persisted
  free-text rejection reasons render as `store_unavailable`) and the
  pre-cutover/post-cutover omitted-`grace_days` resolution anomaly stay
  deferred as separate census observations, unchanged: neither has an
  observed production trigger (a rejected conflict appends no record), and
  fixing the open-set boundary would change the observability stream
  contract.
- The repair-on-readable-authority guard is a defensive invariant (the
  salvage path cannot be entered with clean bytes in production); its
  classification is typed and verified at the code level, but it has no
  end-to-end reproduction — it is covered by the classifier routing, not a
  ledger-level test.
- The 15th site (repair quarantine at capacity) predates the census base but
  was not enumerated in the census list; it is the same defect class and is
  fixed and pinned here so the class is closed, not just the listed sites.
