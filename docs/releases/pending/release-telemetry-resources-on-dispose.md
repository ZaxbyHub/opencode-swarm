## Release telemetry resources on plugin dispose

A disposed plugin instance now releases its `.swarm/telemetry.jsonl` stream,
OTLP exporter registration, SQLite observability sink binding and heartbeat
tracking. Long-running `opencode serve` processes no longer accumulate open
telemetry descriptors across location reloads.

Ownership is per plugin instance: a resource shared with a live instance stays
open, and the exporter or sink returns to a surviving registration. A failed
initialization releases what it had acquired. Events emitted late for a released
project are dropped instead of being written into another project's file, and a
dispose or re-registration during an export flush no longer re-sends accepted
spans or ships one project's spool to another project's collector.

OTLP export remains one process-wide slot: while any instance has it enabled,
events from every project loaded in that process are exported to that
instance's collector. A project with
`observability.export.enabled: false` no longer stops another live instance's
exporter; set `SWARM_OTLP_EXPORT_DISABLE=1` to force export off.
