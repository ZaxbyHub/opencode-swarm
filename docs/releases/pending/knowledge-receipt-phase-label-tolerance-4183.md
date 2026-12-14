# knowledge_receipt accepts honest short-form phase labels

## What

`knowledge_receipt` no longer permanently rejects a receipt when the filer
abbreviates the plan's composed phase label. Filing `phase: "3"` or
`"Phase 3"` against a membership stamped with the full composed label
(`"Phase 3: <name> [STATUS]"`, `phase_id` 3) now commits instead of failing
`wrong_phase` forever (#4183).

- The tolerance is id-based and extends matching in the #2947 spirit — it
  never narrows: verbatim label equality still wins, an id-equal short form
  is accepted, and an id-UNEQUAL or unparsable label still rejects
  `wrong_phase`, so the cross-phase misattribution fence stays fail-closed.
- The membership side resolves its stable id from the explicit `phase_id`
  with the stored label as fallback, so label-only memberships (no explicit
  id) benefit too.

## Why

Field origin (consumer project, 2026-12-12 → 2026-12-14): every
`knowledge_receipt` filing made from the architect/orchestrator session was
rejected `wrong_phase` — across tasks and plan generations — because the
receipt tool exposes only a free-form `phase` string (there is no `phase_id`
argument and no server-side plan resolution on that path), while the exposure
side stamps memberships with the full composed plan label plus the stable id.
The per-item phase gate therefore degraded to verbatim label equality, and an
orchestrator honestly self-reporting `"3"` failed byte equality against the
composed label. Delegates never hit the trap only because the delegate-ack
collector files with the phase omitted, which skips the check entirely — an
asymmetric contract where providing more identity information got the filing
permanently rejected. The sanctioned repair op
(`repair_knowledge_receipt_ledger`, `backfill_phase_id`) is a documented no-op
on legacy labels, so there was no recovery path for these rejections.

## Verification

- Regression matrix on the ledger batch path: the exact field case (bare `"3"`
  against the live composed label + `phase_id` 3), the prefix form
  `"Phase 3"`, a membership with a label-parsed id only, the full verbatim
  label (base parity), an omitted phase (the delegate-ack path), and three
  fence cases (bare id-unequal `"4"`, prefixed id-unequal, unparsable free
  text) that all still reject `wrong_phase`.
- Falsified via git-stash of the source fix: pre-fix exactly the three
  short-form acceptance tests are red while all boundary and fence tests stay
  green; post-fix the matrix is 8/8.
