# Preserve concurrent context updates during activity flushes

Activity flushes recheck `context.md` immediately before each atomic rename.
Edits made during the writer's event-loop yield or temp-file sync are preserved
through bounded rereading. A detected truncation skips the flush and retains
pending activity. Queued flushes remain serialized, and automatic retries wait
for another batch of tool events. Persistent skips produce a rate-limited
warning naming the cause.

Metadata checks retain their filesystem timestamp-resolution limit. A same-size
edit within one timestamp tick can be indistinguishable from the previous file.
An external process can also write between the final check and rename. A file
already empty throughout every observation remains a supported empty file.
