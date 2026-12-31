---
issue: 4331
---

# Background coder settlement survives a git timeout or failure

## What changed

- When a background coder finishes, the plugin reads the workspace with git. If a git call runs out of time (3 s) or fails, the plugin now tries again. Before, one such call ended the settlement for good.
- The retry uses the existing closeout replay: at most 5 replays, at least 60 s apart. A timer starts each replay, so a quiet session also recovers. The git calls no longer block the host.
- If every attempt fails, the plugin frees the coder slot, keeps the work where it is, and sends one notice. The notice names the git command that timed out, or says that git failed and what was not possible because of it. It also names the recovery steps and, for a worktree lane, the lane path and branch. Nothing is merged.
- The reason "shared-root HEAD changed before coder completion" is now used only when HEAD really changed. An unknown or unreadable HEAD has its own reason.
- An attribution that is really unproven is still never merged. In a shared root, a git failure is final at once when the data from the launch can never attribute the files: no declared scope, or a workspace that was dirty or could not be read at launch.
- If `/swarm recover` records the work while a retry is pending, the next replay closes the settlement and says so. It does not report the work as lost.
- If a newer launch of the same task already uses the lane, the retry merges nothing, leaves the lane alone, and closes the older settlement with a notice.

## Why

On a busy machine, `git status` can need more than 3 s. One such call stored a final `preserved` settlement. The finished work did not merge, the coder slot stayed occupied until an operator acted, and in a shared root the notice blamed a HEAD change that did not happen. This is part C of #4331.

## Migration steps

None. Settlements that an older version already stored as `preserved`, or left open after it used all 5 replays, do not change. Recover them with `/swarm recover <task>`.

## Breaking changes

None.

## Known caveats

- A permanent git failure is now reported after the last retry, about five minutes later than before.
- After a release, the same session can still refuse a new dispatch of the same task while its lane exists. The notice says so.
- `/swarm recover <task>` needs `--force` while the same process still owns the settlement. After a restart, a tool call that names the task can recover and merge the lane by itself.
- In a shared root, a retry can run some minutes after the coder finished. Edits that were made to the declared files in that time are attributed to the coder.
- A git timeout in the merge step itself is not covered by this change.
