# Knowledge usage records are finished before the plugin closes

## What changed

- When the host closes the plugin, the plugin now waits up to 2 seconds for the knowledge records of the last injection: which lessons were shown, the phase confirmation of those lessons, and the reason when an injection was skipped. Before, the plugin did not wait, so these records could be lost, or written after the plugin had closed and create `.swarm/` again in a project folder that was just removed. A record that is still being written after 2 seconds can still be lost or create `.swarm/` again. Chat turns and Task dispatches do not wait for these records, and the same project can be opened again while the plugin waits. A host that stops without closing the plugin can still lose them.
