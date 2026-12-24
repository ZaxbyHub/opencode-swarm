## Fixed

- Available Skills refresh now rechecks `context.md` immediately before atomic publication and retries concurrent edits up to twice, preserving unrelated notes and activity content. If the file becomes unreadable, is deleted or truncated during refresh, or remains contended, the optional refresh is skipped and delegation continues. Regular file permissions and ownership are preserved; symlinked context targets or `.swarm` roots and ownership-preservation failures now leave the existing content untouched instead of writing through them.
