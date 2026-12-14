# knowledge_receipt accepts honest short-form phase labels

## What

`knowledge_receipt` no longer permanently rejects a per-entry item receipt
when the filer abbreviates the plan's composed phase label. Filing
`phase: "3"` or `"Phase 3"` against a membership stamped with the full
composed label (`"Phase 3: <name> [STATUS]"`, `phase_id` 3) now commits
instead of failing `wrong_phase` (#4183).

- Matching is by phase id. A verbatim label still matches, and any label whose
  id equals the membership's id is accepted: a short form, or a composed label
  whose name or status has changed since the membership was stamped. A label
  with a different id or no parsable id still rejects `wrong_phase`, so a
  receipt cannot be attributed to a phase with a different id.
- The membership's id comes from its explicit `phase_id`, or is parsed from
  its stored label when there is none.
- The short form is accepted only when the caller passes no `phase_id`.
  Callers that pass an explicit `phase_id` (internal only; the receipt tool
  has no such argument) keep the existing matching rules unchanged.

## Caveats

- `no_relevant_knowledge` receipts filed without a trace id (the `none`
  sentinel) are unchanged. A re-filing is compared exactly against the phase
  recorded by the first filing, so re-filing `"3"` after `"Phase 3: <name>"`
  still rejects `wrong_phase`. File the same phase string both times.

## Why

The receipt tool takes only a free-form `phase` string, while memberships are
stamped with the full composed label plus the phase id. The per-item check
fell back to exact label equality, so an orchestrator filing `"3"` was
rejected every time. Acknowledgements filed by the delegate-ack collector were
unaffected because they omit the phase, which skips the check.

## Migration

None.
