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
- Dependency cycles: a revision whose new `depends` edge closes a cycle through
  an inherited `depends` is rejected (for example 1.2 keeps `[1.1]` while the
  revision sets 1.1 to `[1.2]`); pass `depends` explicitly on both tasks to
  reverse an edge. Cycles made entirely of edges already in the stored plan
  are accepted, and a new cycle made only of explicit `depends` is not
  checked, unless it shares a task with a stored cycle that runs through an
  inherited `depends`; then the combined walk is reported and passing
  `depends` explicitly on the inheriting task resolves it.
- Forward phases: a revision whose omitted `depends` would inherit an edge
  to an uncompleted task in a phase that runs after the dependent's is
  rejected, since the dependent would not become eligible while its own phase
  runs. A phase runs later if it comes after the dependent's phase in either
  order the plan is executed in: array order (epic wave selection), or
  active-phase cursor order (the current phase first, then the remaining
  phases in array order). A completed or closed target is treated as
  satisfied, as the delegation gate does (epic wave selection additionally
  requires the work to be committed and reports a closed dependency), and a
  completed or closed dependent is never scheduled again; both are accepted.
  Pass `depends` explicitly (`[]` to clear) or keep the tasks in compatible
  phases. Edges the stored plan already has as forward are accepted unchanged
  when neither task changes phase and the edge already ran later in each
  order it runs later in now, unless `reset_statuses: true` reopens an end
  that was completed or closed. Because a reset restarts the cursor, it can
  make an edge newly forward in cursor order; such an edge is checked.
  Explicit `depends` are never checked.
- A confirmed identity change (`confirm_identity_change: true` with a different
  swarm/title) starts fresh: omitted `size`, `depends`, `acceptance`,
  `fr_refs`, `blocked_reason` and `evidence_path` default as for a brand-new
  plan and are not inherited from the replaced plan.
- Requirement-coverage caveat: the coverage check counts only `fr_refs` and
  `acceptance` passed in the current call, so re-pass them for FR-mapped tasks
  when a spec is active.
- `reconcile_ledger_projection` keeps inherited fields verbatim: no `depends`
  filtering, and unchanged `evidence_path` / `blocked_reason` carry over.
- A task that moves to another phase keeps its prior `size`, `depends`,
  `acceptance` and `fr_refs` (the lookup falls back to the plan-wide prior task
  by id).
- `blocked_reason` and `evidence_path` carry over only within the same phase
  (a task moved to another phase does not carry them).
- `blocked_reason` carries over only while the task's status stays `blocked`;
  after `reset_statuses: true` it is dropped.
- `evidence_path` carries over on ordinary revisions and is dropped under
  `reset_statuses: true`.
- `reset_statuses: true` still inherits `size`, `depends`, `acceptance` and
  `fr_refs` for reused ids; only `status`, `blocked_reason` and
  `evidence_path` reset. Because every task returns to pending, the phase
  cursor restarts at the first phase instead of keeping the prior one.
- Phase `type` and `required_agents` are unchanged: they are still not
  inherited on ordinary revisions (they are preserved only by the
  reconcile-ledger-projection recovery path), so a reused phase id never
  inherits QA-gate settings.
