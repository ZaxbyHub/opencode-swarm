# Telemetry: per-project stream routing fixes cross-project event misfiling

## What

A single plugin process (opencode serve --service) hosts sessions for multiple
project roots. The telemetry writer held exactly ONE live stream per process:
every `initTelemetry(root)` re-home captured the stream for the newest root,
and every `emit()` — from ANY project — appended to that last-homed project's
`.swarm/telemetry.jsonl`.

Field evidence (2026-12-03, consumer lab): a serve hosting the consumer
project and the plugin repo wrote 4199 consumer-origin events (evidence locks,
heartbeats, delegation and budget telemetry) into the PLUGIN repo's telemetry
file, while the consumer's own file went silent from the re-home moment on.
Every telemetry-based field diagnosis for the silenced project returned false
negatives ("no session_started / agent_activated for this session" was, in
part, an artifact of the events being written to the other project's file).

Fix:

- One bounded stream per project root (`MAX_TELEMETRY_PROJECT_STREAMS = 8`,
  FIFO eviction that never evicts the default entry) instead of a
  process-wide singleton. A re-home parks the previous stream instead of
  ending it; re-initializing a parked root revives its entry without opening a
  duplicate descriptor.
- Emit-time routing, in resolution order:
  1. `data.directory` (evidence locks and every directory-aware emitter carry
     it) — routed via the memoized `canonicalRootKey`, so the hot path pays no
     fresh filesystem resolution;
  2. `data.sessionId` via a bounded session→root registry
     (`MAX_TELEMETRY_SESSION_ROOTS = 512`, FIFO with re-note refresh),
     populated at the `ensureAgentSession` choke point every v1/v2 seeding
     path funnels through;
  3. the default (last-initialized) entry — single-project processes keep
     their previous behavior byte-for-byte.
- Unresolvable events keep today's fail-open drop semantics. Rotation is
  per-entry (each project's file rotates at its own 10 MiB ceiling); the
  default entry keeps the observable `rotateTelemetryIfNeeded` wiring
  (regression guard for #1273) and `flushAndDrainTelemetry` keeps the default
  entry's handle in lockstep with the module variables.

## Why

Silent cross-project misfiling corrupts every downstream consumer of
telemetry: health dashboards, the learning-health registry inputs, forensics,
and the "dark in production" audits. A silenced project looks like a plugin
that stopped emitting — as observed in the field, where three serve
generations appeared to have stopped all telemetry while they were actually
writing it into a sibling project's file.

## Verification

- New regression suite `tests/unit/telemetry/multi-project-stream-routing.test.ts`
  (8 tests): directory routing after re-home (the exact field defect), session
  routing, default fallback, parked-stream liveness + revive, bounded map with
  FIFO eviction, `ensureAgentSession` choke-point wiring, default-entry
  rotation handle swap, and reset hygiene.
- Falsification proof (git-stash probe on the pre-fix tree): an event carrying
  `directory=A` written after a re-home to B lands in B's file (0 lines in A,
  1 in B) — the misfiling defect; the same probe passes on the fix tree.
- Existing telemetry suites stay green: `src/telemetry.test.ts` (14/14,
  including the #1273 rotation-wiring spies), adversarial, close-rotation,
  init-rehome, emit-line-parity, delegation telemetry pairing/restart
  recovery, state suites.
- `check-event-contract` 67 kinds PASS (producer/consumer citations repointed
  to the shifted telemetry.ts lines), `check:registry-citations` PASS,
  `check:retention` 131 rows PASS, `check:invariants` PASS, typecheck clean,
  biome clean, bundle-portability + plugin-shape 13/13.
