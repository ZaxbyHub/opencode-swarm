# Preserve concurrent context updates during activity flushes

Activity flushes recheck `context.md` immediately before each atomic rename.
A detected edit during the writer's event-loop yield or temp-file sync triggers
a bounded reread. That preserves changes outside the generated Agent Activity
section. A detected truncation skips the flush and retains pending activity.
Queued flushes remain serialized. Automatic flushes count completed tool calls
recorded by this hook and retry after another 20, independent of the shared
pending-event count. Persistent skips produce a rate-limited warning naming
the latest cause.

Metadata checks retain their filesystem timestamp-resolution limit. A same-size
edit within one timestamp tick can be indistinguishable from the previous file.
An external process can also write between the final check and rename. A file
already empty throughout every observation remains a supported empty file.
