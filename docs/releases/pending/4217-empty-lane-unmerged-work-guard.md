### Fixed (#4217 follow-up to PR #4235)

v7.207.20 shipped the #4217 empty-lane change without its review fixes: an empty lane was reported merged, and its worktree force-removed, even when it still held work. These entries replace the v7.207.20 entry "An empty lane merges back as a no-op".

- **An empty lane merges back as a no-op only when it holds nothing else.**
  When a coder lane's branch has no commits beyond its merge base, merge-back
  reports success, for every merge strategy, only when the lane worktree is on
  the lane branch and it, and every other worktree with the lane branch
  checked out, holds no tracked or staged changes. Untracked files are not
  considered. A lane worktree that is gone from disk counts as empty. For
  cherry-pick, success no longer runs `git cherry-pick`. Otherwise the
  merge-back fails with an explicit `EMPTY_LANE_UNMERGED_WORK` error that names
  the lane worktree and what it holds, and the lane is preserved. Examples are
  work left staged by a rejected auto-commit, commits on a detached lane HEAD,
  or a lane directory that git does not list as a worktree. Before, an empty
  cherry-pick lane failed with "empty commit set passed", and an empty `rebase`
  lane, or an empty `merge` lane landed as a merge commit, reported success and
  its worktree was force-removed together with that work. A failed range count
  falls through to the existing path, so real errors still surface.
- **Every `EMPTY_LANE_UNMERGED_WORK` error says how to continue.** Staged or
  unstaged changes: discard them, or commit them and merge the lane branch into
  the target yourself, then retry. A detached lane HEAD or another branch
  checked out: check out the lane branch in the lane worktree after moving any
  commits made there onto it, or land those commits yourself and discard them
  in the lane, then retry. A lane directory that git does not list: inspect it,
  delete it if it holds nothing you need, then retry. A lane branch that moved
  to a commit not on the target: merge the lane branch into the target, or
  reset it to the recorded source, then retry. A git error during the check:
  fix it, then retry. When settlement recovery hits this error, its
  `CODER_SETTLEMENT_RECOVERY_UNCERTAIN` message tells you to resolve the lane
  first, because `/swarm recover` and every retry refuse again until then.
- **A lane path that cannot be resolved is compared by its spelling.** When
  the lane worktree path exists but its real path cannot be read (for example
  a permission error), it is compared with git's worktree list in normalised
  form, case-folded on Windows. A path that then matches no worktree is refused
  as an unlisted directory.
- **Recovery no longer discards an empty lane's unmerged work.** For every
  merge strategy, when the recorded lane added no commits, an ancestry answer
  counts as landed only when the lane branch still points at the recorded
  source, or has moved to a commit that is already on the target, and the
  lane worktree passes the same check as above. Otherwise
  settlement recovery and the resumed merge-back fail with the
  `EMPTY_LANE_UNMERGED_WORK` error and keep the lane. Before, a lane whose first
  merge-back failed with its work staged was later recovered as landed, and its
  worktree was force-removed together with that work. For the `merge` strategy
  this loss also happened before #4217.
- **A claimed recovery lane gets the same check.** When a same-task
  re-dispatch claims a preserved lane whose recorded source is already on the
  target (the lane added no commits), the claimed lane is landed only when it
  passes the same check, and the lane branch still points at the recorded
  source or at a commit already on the target. Otherwise the claim settles as
  failed with `EMPTY_LANE_UNMERGED_WORK`, the claim is released, and the lane
  is kept. Before, cherry-pick, rebase, and `merge` with a commit landing
  reported the claimed lane merged, and its worktree was force-removed with
  any tracked or staged changes, or commits, the recovery child had left
  there. This loss also happened before #4217. Untracked files are still not
  checked (see Known limits).
- **A historical settlement no longer reports a false orphan commit.** For a
  settlement that an earlier release self-healed to ABORTED, when the lane
  added no commits (its recorded source is already on the target) but a
  worktree at its lane path, or on its lane branch, now holds work (for
  example a later dispatch of the same task), recovery reports
  `HISTORICAL_SETTLEMENT_LANE_PATH_IN_USE` instead of
  `RECOVERABLE_ORPHAN_COMMIT`. The report says there is nothing to apply,
  keeps the backup ref, and leaves the WAL, the lane path and the lane branch
  untouched. A later recovery pass releases the backup ref once that worktree
  is clean. The report is advisory and blocks nothing.
- **A clean empty lane on the default `merge` landing settles through
  recovery.** On the default landing (changes applied unstaged, no
  `commitLanding`), the first merge-back of a clean empty lane still fails with
  "No parsable incoming paths", as before. Coder settlement recovery then
  reconciles it as landed by ancestry and removes the lane.
- Stage-B refusal advisories now strip control characters from echoed task and slot ids, matching the foreground gate.
- When a historical settlement lane path is reused by a later dispatch, the `HISTORICAL_SETTLEMENT_LANE_PATH_IN_USE` advisory now includes the actual refusal reason.

### Known limits (#4217)

The lane-loss cases and the stale recovery authority below are tracked in #4239. The failing claim of a clean empty lane on the default `merge` landing is not, because coder settlement recovery settles that lane.

Each of these behaves as it did before this release.

- When the lane has commits and its auto-commit failed, only the committed
  work is merged. Changes left staged or unstaged in the lane worktree are not
  merged, and the successful cleanup force-removes them with the worktree.
- When the lane has commits and its worktree is on a detached HEAD, commits
  made on that detached HEAD are not on the lane branch. They are not merged,
  and the successful cleanup force-removes the worktree.
- When a same-task re-dispatch claims a preserved lane that has commits, only
  the recorded commits are landed. Changes the recovery child leaves in the
  lane worktree, and commits it adds to the lane branch, are not merged. The
  successful cleanup force-removes the worktree and can delete the lane
  branch.
- When a resumed merge-back finds that the recorded source of a lane with
  commits already landed, it reconciles as landed even if the lane branch has
  moved on since the source was recorded. Commits added to the lane branch
  after that point are not merged, and the successful cleanup can remove them
  with the lane.
- The empty-lane check reads `git status --untracked-files=no`, so untracked
  files are never checked. Untracked files that a recovery child leaves in a
  claimed empty lane are removed with the lane by the successful cleanup.
- A clean empty lane claimed by a same-task re-dispatch on the default `merge`
  landing does not settle through the claim: each claim fails with "No
  parsable incoming paths", releases the claim and keeps the lane.
- A failed merge-back with recorded provenance publishes a worktree recovery
  authority for the lane. When coder settlement recovery later settles that
  lane and removes it (for example a clean empty lane on the default `merge`
  landing), nothing retires the authority: it stays `preserved`, and
  `/swarm epic start` keeps refusing with "preserved/claimed worktree recovery
  lane(s)". Only a successful merge through a recovery claim finalizes an
  authority.

### Known limits (#4229, added)

The `enforce_receipts` rollback gap and Stage-B evidence trust are tracked in #4240. These limits apply to the #4229 Stage-B reconcile released in v7.207.20.

- Reconciliation needs a recorded `pre_check` gate on the task; a residue
  without one is left to the existing refusal.
- A rotated parent session (a #4086 continuation head) reads no route receipt
  under its own session id, so its tasks are not reconciled.
- If `update_task_status(completed)` reconciles and the same call is then
  refused later (for example by scope or the plan check), the durable
  `tests_run` stays. It is accurate and idempotent, and later calls reuse it.
- With `review_routing.enforce_receipts: false` (the rollback setting), the
  `reviewer_run` reconciliation never runs. In that mode a background Stage-B
  completion on a task with an incomplete review route receipt can still stop
  at `reviewer_run`: the background path checks route completeness without
  checking that setting, while the foreground delegation gate skips the check
  when enforcement is off. This behaviour is unchanged by this release.

### Migration

None.
