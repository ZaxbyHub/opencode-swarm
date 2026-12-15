# save_plan revisions preserve omitted task fields, scoped against over-inheritance

## What

On an ordinary plan revision, an omitted task field now preserves the
existing task's value instead of silently resetting it: `size` (no longer
forced back to `small`), `depends`, `acceptance` and `fr_refs`. An explicit
value still overrides; `[]` / `""` still clears. The schema descriptions for
all four fields now state the inheritance and the explicit-clear shape.

The inheritance is scoped so it cannot over-inherit:

- Phase `type` and `required_agents` stay reconcile-path-only; an ordinary
  revision drops them again (the previous behavior). A reused phase id must
  not inherit gating attributes that no save_plan argument can clear — a
  stale `non-code` type or a `required_agents` list without `reviewer` would
  silently skip the reviewer gate and drift verification.
- `blocked_reason` carries only when the task's resolved status is
  `blocked`; a stale reason on a pending task is dropped instead of being
  reported as a high-severity blocker by the evidence summary.
- `reset_statuses: true` drops the status-coupled `evidence_path` too — a
  destructive reset means a fresh start.
- An inherited `depends` list is filtered against the task ids present in
  the new plan (plan-wide, so cross-phase dependencies survive). A
  dependency on a removed task no longer dangles forever with the task
  permanently delegation-ineligible.

The reconcile-ledger-projection path is unchanged and lossless: the ledger
projection is re-saved verbatim.

## Why

The per-task preservation fallbacks (`task.size ?? existingTask?.size ??
'small'` and friends) were dead code in ordinary revisions — the
existing-phase lookup feeding them only ran in the recovery mode, while the
schema contract promised inheritance on revisions ("the existing task keeps
its size"). Field impact (2026-12-13): a 56→58-task revision reset all 36
non-small tasks to `small`; depends/acceptance/fr_refs dropped the same way.
