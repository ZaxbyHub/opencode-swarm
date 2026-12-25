# Session start no longer runs git to suggest `/swarm link`

## What changed

When a session starts, the plugin checks whether the repository has more than one git worktree, so that it can suggest `/swarm link`. It now counts the worktrees from the repository's git metadata on disk. Before, it started `git worktree list` in the project folder and did not wait for it to finish.

## Why

On Windows, a folder cannot be deleted while a running process uses it as its working directory. The background `git` process held the project folder for a short time after session start. A delete at that moment failed with `EBUSY`. With `git` slowed by 100 ms, this reproduced some of the failed test cleanups seen in the Windows container CI lane (#4223).

## Migration

None. The suggestion text and the once-per-session rule are unchanged.

## Known caveats

- The count no longer uses the `GIT_DIR` and `GIT_CEILING_DIRECTORIES` environment variables, git's `safe.directory` rule, or git's stop at a filesystem boundary, and it no longer needs git to be installed.
- A session started directly inside a bare repository folder no longer gets the suggestion. Its linked worktrees still do.
- On Windows, a worktree whose main repository is on a different network share (`\\server\share`) no longer gets the suggestion. That includes a worktree on a local drive, and the same share under another server name. Reading a share that does not answer blocked session start for about 20 seconds in a test.
- These points affect only the suggestion text and whether it appears.
- The metadata reads have no time limit. A mapped network drive or a network mount that stops answering can still delay session start.
- Other causes of `EBUSY` in the Windows container lane remain tracked in #4223.
