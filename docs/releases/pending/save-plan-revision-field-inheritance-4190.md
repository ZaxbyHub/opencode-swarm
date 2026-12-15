# save_plan revisions keep omitted size/depends/acceptance/fr_refs

## What

An ordinary `save_plan` revision no longer silently resets task fields that
the payload omits. When a revision leaves `size`, `depends`, `acceptance`,
or `fr_refs` unspecified for an existing task, the saved plan keeps the
task's prior value. Previously only the `size` description promised this; the
`depends`, `acceptance` and `fr_refs` descriptions now document it too, along
with how to clear each field:

| Field | Omit on revision | Clear explicitly |
| --- | --- | --- |
| `size` | keeps prior size (new tasks default to `small`) | n/a (pass a different size) |
| `depends` | keeps prior dependencies | `depends: []` |
| `acceptance` | keeps prior criteria | `acceptance: ""` |
| `fr_refs` | keeps prior mapping | `fr_refs: []` |

Explicit values always override. Brand-new plans still default to `small` /
`[]`.

## Why

The per-task preservation fallbacks in the plan builder were dead code in
ordinary revisions: the existing-phase lookup feeding them only ran in the
reconcile-ledger-projection recovery mode. Field impact (consumer project,
2026-12-13): a 56 to 58-task revision that omitted `size` reset all 36
non-small tasks to `small`, and `depends`/`acceptance`/`fr_refs` were dropped
the same way (#4190).

## Behaviour notes

- An inherited `depends` list is filtered to task ids present in the new plan,
  so removing a predecessor via `removed_task_ids` does not leave a dangling
  dependency. An explicit `depends` is kept verbatim.
- A task that moves to another phase keeps its prior `size`, `depends`,
  `acceptance` and `fr_refs` (the lookup falls back to the plan-wide prior task
  by id).
- `blocked_reason` carries over only while the task's status stays `blocked`;
  after `reset_statuses: true` it is dropped.
- `evidence_path` carries over on ordinary revisions and is dropped under
  `reset_statuses: true`.
- Phase `type` and `required_agents` are unchanged: they are still not
  inherited on ordinary revisions (they are preserved only by the
  reconcile-ledger-projection recovery path), so a reused phase id never
  inherits QA-gate settings.
