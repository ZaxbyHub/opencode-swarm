# Knowledge usage records are finished before the plugin closes

## What changed

- When the host closes the plugin, the plugin now waits up to 2 seconds for the knowledge injections that are still running and for their records: which lessons were shown, the phase confirmation of those lessons, and the reason when an injection was skipped. Before, the plugin did not wait, so these records could be lost, or written after the plugin had closed and create `.swarm/` again in a project folder that was just removed. Chat turns and Task dispatches do not wait for these records, and the same project can be opened again while the plugin waits. The wait covers every plugin instance of the same project.
- Records can still be lost, or create `.swarm/` again, in these cases: an injection or a record that is not finished after 2 seconds; an injection that starts after the wait has finished, for example because an earlier step of the chat turn was still running; and a host that stops without closing the plugin.
