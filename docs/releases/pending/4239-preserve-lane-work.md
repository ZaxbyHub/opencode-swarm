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

Landed cleanup refuses non-ignored files and ignored files outside recognized
generated directories. An unsuccessful or ambiguous dry run also stops
untracked-file cleanup before Git can delete any files. See the
[coder settlement recovery guide](../../coder-settlement-recovery.md) for
cleanup refusal codes and preserved paths.
