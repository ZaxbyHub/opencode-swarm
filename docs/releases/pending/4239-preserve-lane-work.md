# Preserve lane work during merge and recovery

## What

Protects standard and Lean Turbo lane worktrees when merge-back, recovery, or
post-merge cleanup encounters unexpected files or a changed Git branch. A
failed auto-commit or safety check now leaves the lane available for recovery.

## Why

Previously, cleanup could continue after an auto-commit failure or remove a
landed lane with untracked or ignored work. The recovery path could also leave
obsolete authority records after a committed settlement.

Landed cleanup now moves the complete lane `.swarm` state into a stable,
owner-bound preservation slot under the project `.swarm` directory before Git
removes the worktree. This retains plan ledgers, scope records, locks, and
unknown future state. A late writer or ambiguous preservation slot stops
cleanup and leaves the remaining checkout available for recovery.

## Behavior changes

- Cleanup of a landed lane now fails closed: non-ignored untracked files,
  credential-like files, nested repositories and live locks keep the checkout.
  Ignored dependency and cache trees are still removed.
- Lean Turbo retries pending landed cleanup before each phase. A lane with a
  remaining recovery record is not provisioned again until the operator
  recovers it and deletes the record, including a retry of the same phase. An
  unreadable record blocks every lane.
- Preserved lane state is limited to the newest 20 identity slots under
  `.swarm/landed-lane-state/`.
- A committed but unaccepted settlement counts as landed only when its merge
  can be verified; otherwise an unmerged lane tip is tagged
  `swarm-preserved-*` and its recovery authority is kept.
- When a Lean Turbo phase fails, the failure cleanup releases lane locks and
  keeps every existing lane checkout instead of force-removing it.
- Lean Turbo provisioning refuses an existing checkout or branch of the same
  lane name instead of reconciling it.

## Related fixes

- A `deps_strategy: link` dependency link is removed before a lane is
  auto-committed. Previously a `.gitignore` entry of `node_modules/` let the
  link be committed, and merging it replaced the project's `node_modules`. If a
  coder commits the link itself, merge-back now refuses and keeps the lane.
- Preservation tags no longer fail under `tag.gpgSign=true`.

## Known limits

- A process that writes into a lane while it is being removed can still race
  cleanup.
- Git-ignored files in a denied or cancelled lane are removed with the lane, as
  before.
- Cross-filesystem preservation and Windows file-time behavior are covered by
  injected failures and Windows CI, not by a two-volume run.

See `docs/coder-settlement-recovery.md` for the recovery steps.

An unsuccessful or ambiguous dry run also stops untracked-file cleanup before
Git can delete any files. See the
[coder settlement recovery guide](../../coder-settlement-recovery.md) for
cleanup refusal codes and preserved paths.
