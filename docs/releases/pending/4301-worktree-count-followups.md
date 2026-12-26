# The `/swarm link` suggestion stops at a filesystem boundary and refuses an oversized pointer file

## What changed

- The search for the repository above the session folder now stops at a filesystem boundary, which is `git`'s default on Linux and macOS.
- A `.git` or `commondir` pointer file larger than 4096 bytes is refused, measured by the bytes actually read, and gives no suggestion. Before, the limit used the reported file size, and some special files report size 0.

## Why

These follow-ups to the in-process worktree count (#4301) add a filesystem-boundary stop and make the size limit hold for every file.

## Migration

None. A session folder on another filesystem than the `.git` above it no longer gets the suggestion. The plugin does not read `GIT_DISCOVERY_ACROSS_FILESYSTEM`.

## Known caveats

These complete the notes of the release that added the in-process count. Those notes say that the count does not use git's stop at a filesystem boundary; with this change it does stop there.

- A session folder 40 or more levels below the repository root gets no suggestion.
- On Windows, pointer text is refused when it names a different network share (`\\server\share`). A device path (`\\?\...` or `\\.\...`) is also refused, even when it names a local drive or the same share. Mapped drives, mounts and filesystem links are followed, and can reach a share that does not answer.
- The repository's own git metadata (a `.git` pointer, `commondir`, or a link) can select such a drive, mount or share.
- The reads have no time limit. A filesystem that stops answering can block the whole plugin process, not only delay session start.
