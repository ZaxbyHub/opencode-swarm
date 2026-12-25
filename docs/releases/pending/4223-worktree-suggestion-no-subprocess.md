# Session start no longer runs git to suggest `/swarm link`

## What changed

When a session starts, the plugin checks whether the repository has more than one git worktree, so that it can suggest `/swarm link`. It now counts the worktrees from the repository's git metadata on disk. Before, it started `git worktree list` in the project folder and did not wait for it to finish.

## Why

On Windows, a folder cannot be deleted while a running process uses it as its working directory. The background `git` process held the project folder for a short time after session start. A delete at that moment failed with `EBUSY`. With `git` slowed by 100 ms, this reproduced some of the failed test cleanups seen in the Windows container CI lane (#4223).

## Migration

None. The suggestion text and the once-per-session rule are unchanged.

## Known caveats

- The count no longer uses the `GIT_DIR` environment variable or git's `safe.directory` rule, and it no longer needs git to be installed.
- A session started directly inside a bare repository folder no longer gets the suggestion. Its linked worktrees still do.
- These points affect only the suggestion text and whether it appears.
- Other causes of `EBUSY` in the Windows container lane remain tracked in #4223.
