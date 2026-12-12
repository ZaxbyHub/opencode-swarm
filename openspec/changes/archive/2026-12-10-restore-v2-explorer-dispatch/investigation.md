## Hypothesis

Async launch and blocking dispatch have different capability and completion contracts. An absent async method can explain the first failure without explaining the timeout.

## Evidence

The [async entry point](../../../../src/tools/dispatch-lanes.ts#L1403-L1409) returns `no_client` both for a missing session object and for one without `promptAsync`. The [v2 shim](../../../../src/host/v2/session-client.ts#L821-L844) supplies blocking `prompt` but not `promptAsync`; the module contains no `promptAsync` implementation. The [blocking dispatch](../../../../src/tools/dispatch-lanes.ts#L5870-L5890) has a separate prompt deadline. The history in [the report](report.md) distinguishes the two failures.

## Root Cause

The async capability mismatch is source-confirmed and deliberate: the v2 shim cannot satisfy the async tool’s method contract, and the [host inventory](../../../../docs/host/v2-hook-inventory.md#L81-L101) documents that refusal. The root cause of the blocking timeout is **not established**. This change proposes better capability diagnostics and a verified recovery path; it does not presume async support must be added. Although [`resetSwarmState`](../../../../src/state.ts#L1207-L1217) clears the stored client, the blocking call created a shim session and there is no evidence that this reset function explains the incident. Reproduce on an isolated host and localise the stalled stage before proposing a timeout fix.

## Blast Radius

Behaviour impact: **yes** — `Explorer dispatch reports and uses host capabilities accurately`. Cover async launch versus collection; blocking create, prompt, wait, cancellation and teardown; fresh and reset sessions; v1 parity and genuinely missing/unsupported clients. Preserve read-only lane permissions, session identity, bounded waits and existing provenance rules. Do not substitute blocking launch where callers require an async receipt.

## Implementation investigation record (2026-12-08, OpenCode 2 v2.4.6 on the scratch host for this run; the incident report records 2.4.5 for its own checkout)

Live evidence for plan task 2.1 (blocking-timeout localisation), recorded during the implementation phase.

### Setup

Isolated scratch project with an isolated `HOME`, a deterministic read-only explorer, and three full lane runs. Run 1 starts from a fresh `.swarm/`; runs 2 and 4 run on warm state. A live `/swarm reset` was not possible in the scratch environment (human-only command; `mv .swarm` guard-blocked), so the fresh/warm dimension is covered by run 1 versus runs 2+4.

### Stage profile (litellm-local)

Healthy profile: create 11 ms -> prompt-accepted 40 ms -> wait 41.6 s (host run in flight) -> context read 2 ms.

### Incident lane model (<gpu-host>/vllm/qwen3.8-27b)

Recorded at prompt entry: wait 91.5 s — still completed.

### Result

No 300000 ms timeout observed in any of the three full runs; no plugin defect in the blocking path identified.

### Leading hypothesis (environmental, not plugin)

The <gpu-host> LiteLLM proxy `GET /v1/models` returned 502 with the vLLM backend <internal-ip:port> connection refused (one replica dead) while chat completions succeed (slowly). A hung replica at incident time would stall exactly the wait stage until the dispatcher's 300 s deadline.

### Cancellation probe (SIGINT mid-lane-wait)

Stage trail ends at wait begin (no resolution); the host logged "shutdown did not finish within 10s; exiting. Still pending: ... serve --stdio" -> force-exit (1) and one orphaned server process (killed, recorded). Host-teardown observation, not a plugin deadline issue.

### Read-only lane permissions

Empirically intact: the scratch repo tree is clean after the child runs.

### Disposition

**UNRESOLVED by design** — no fix, no deadline changes, no 2.1 commit (plan conditional satisfied); no plugin code changed by task 2.1.

### Instrumentation note

Stage markers were file-based (`SWARM_LANE_STAGE_LOG`) because standalone-mode plugin console output is discarded; instrumentation was temporary and fully reverted (0 remnants verified by reviewer).

### Environment limitation

The faithful-config run needed the parent on a local model because agent model pins did not propagate to v2 host agent registration in the scratch environment (recorded; no tracking issue exists; recorded here only, not chased in this lane).
