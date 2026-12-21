# Preserve lane work during merge and recovery

## What

Protects standard and Lean Turbo lane worktrees when merge-back, recovery, or
post-merge cleanup encounters unexpected files or a changed Git branch. A
failed auto-commit or safety check now leaves the lane available for recovery.

## Why

Previously, cleanup could continue after an auto-commit failure or remove a
landed lane with untracked or ignored work. The recovery path could also leave
obsolete authority records after a committed settlement.
