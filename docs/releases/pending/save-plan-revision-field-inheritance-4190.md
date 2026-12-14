# save_plan revisions keep omitted size/depends/acceptance/fr_refs

## What

An ordinary `save_plan` revision no longer silently resets task fields that
the payload omits. When a revision leaves `size`, `depends`, `acceptance`,
or `fr_refs` unspecified for an existing task, the saved plan now keeps the
task's prior value — exactly what the tool's field documentation always
promised ("When omitted on a revision, the existing task keeps its size;
new tasks default to small"). Explicit values still override, an explicitly
emptied `depends: []` still clears, and brand-new plans still default to
`small` / `[]`.

## Why

The per-task preservation fallbacks in the plan builder
(`task.size ?? existingTask?.size ?? 'small'` and friends) were dead code in
ordinary revisions: the `existingPhase` lookup feeding them only ran in the
reconcile-ledger-projection recovery mode (a deliberate scoping from #3422,
whose comment anticipated exactly this consequence), while the schema
description — pinned as truthful by a tool-contract test — promised
inheritance. `status` and `files_touched` already had their own
unconditional lookups, which is why those two survived revisions and the
others did not. Field impact (consumer project, 2026-12-13): a 56→58-task
revision that omitted `size` reset all 36 non-small tasks to `small`, and
`depends`/`acceptance`/`fr_refs` were dropped silently the same way
(#4190).

The fix resolves `existingPhase` from the existing plan unconditionally
(naturally absent for a brand-new plan); the recovery-mode gate stays on
`migration_status`/`current_phase`, where it belongs, and the #3422
evidence-declaration map is untouched (it additionally covers tasks that
move between phases).

## Verification

- Regression matrix on `executeSavePlan` + `loadPlanJsonOnly`: omitted
  `size` on a revision keeps `large` (the field case) while a newly added
  task defaults to `small`; omitted `depends`/`acceptance`/`fr_refs` keep
  their prior values; an explicit `size` overrides; a brand-new plan
  defaults; an explicitly emptied `depends: []` clears.
- Falsified via git-stash of the one-line source fix: pre-fix exactly the
  two inheritance tests are red while all boundary tests stay green;
  post-fix 5/5.
- The 87-file save_plan + plan families are green in per-file isolation
  (one pre-existing, environment-dependent 5s-timeout in
  `auto-checkpoint-hardening-2582.test.ts` reproduces identically on
  pristine main and is unrelated).
