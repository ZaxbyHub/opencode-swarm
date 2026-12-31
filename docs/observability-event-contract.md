# Observability Event Contract

Companion to `docs/evidence-and-telemetry.md` (evidence bundles + the legacy
telemetry stream from a user's point of view) and `docs/engineering-invariants.md`
(the invariant this PR establishes). This document is the contract definition for
`src/observability/`: the canonical event envelope, the 67-entry event catalog,
the legacy adapter, sampling/cardinality rules, the OTel mapping pin, and the
exhaustive producer/consumer matrix across all eighteen known observability
stores in the repository.

Issue: #2029. This is PR 01 of 23 in the observability sequence (#2029–#2051).

---

## 1. Purpose and scope boundaries

**What this PR defines.** A single canonical `ObservabilityEvent` envelope
(`src/observability/envelope.ts`), a discriminated catalog of every event kind
the codebase emits today (`src/observability/catalog.ts`, 67 entries), a
relationship-validation function, a legacy-payload adapter, deterministic
sampling and bounded-cardinality helpers, and a versioned OTel/OpenInference
attribute-mapping table. It wires the envelope into the one live production
event stream that already exists (`src/telemetry.ts:emit()`) as a documented,
lossy, in-memory computation, and it fixes one concrete instance of the defect
class this contract closes: `agent_conflict_detected` was emitted via a
force-cast past the type system (`src/hooks/conflict-resolution.ts:73`) and
is now a typed, catalogued kind.

**What this PR explicitly does NOT do** (the issue's Explicit Boundaries):

- **No new segment sink.** There is no new store, no new file, no new
  destination for observability data. `.swarm/telemetry.jsonl` is written with
  byte-identical content to before this change (one documented exception: payloads carrying an own accessor property — see `docs/engineering-invariants.md` issue #2029 entry). The sink is owned by **#2047**.
- **No SQLite query index.** The SQLite-backed memory stores (`memory_events`,
  `memory_recall_usage`, `memory_reward_events`) are inventoried in the matrix
  below but their query/index design is owned by **#2048**.
- **Single, opt-in OTLP network path.** The runtime consumer is the opt-in
  exporter `src/observability/otlp-exporter.ts` (**#2485**), the only module in
  `src/observability/` permitted network I/O (registered as the no-I/O
  contract's single sanctioned exception); `otel-mapping.ts` itself remains a
  pure lookup table with no OpenTelemetry SDK dependency.
- **No content capture.** No event in the current catalog is classified
  `privacyClass: 'content'`. This contract does not capture prompts, responses,
  code, documents, tool payloads, or hidden reasoning — see §5 for the
  `PrivacyClass` enum and the per-entry classification.
- **Does not replace authoritative state.** The plan ledger, scope
  declarations, evidence bundles, knowledge receipts, background-delegation
  ownership records, and council round state remain the sole authority for
  their respective domains. Telemetry is never substituted for them, and this
  PR does not normalize those stores onto the new envelope — the eleven other
  stores in the matrix below are read-only inventory here, not migration
  targets. (Explicit Boundaries; also see §6.)

---

## 2. The honesty clause

> **The envelope's non-legacy fields — `eventId`, `trace`, `lineage`,
> `provenance`, `policy`, `writerSequence`, and `relationshipViolations` — are
> currently DISCARDED. Nothing in this PR consumes them; their consumer lands in
> #2047. Issue #2029 item 5 arm (a) permits this because the export is wired to
> a live production producer and the existing output is preserved.**

**Corollary.** `validateEventRelationships` does **NOT** bite at runtime. In
production an invalid parent/link combination produces no failure signal,
because the envelope is discarded after `toLegacyTelemetryLine` runs. It bites
in unit tests (`tests/unit/observability/relationships-invalid.test.ts`) and in
the CI contract check (`scripts/check-event-contract.ts`, `bun run
check:events`). A reader of `src/observability/relationships.ts` or
`src/observability/observe.ts` must not conclude that a relationship violation
in production stops anything or is visible anywhere today — it is not.

---

## 3. The envelope reference

Defined in `src/observability/envelope.ts` as a zod schema (`z.infer`d for the
`ObservabilityEvent` type). The schema is safe-parsed by the tests
(`tests/unit/observability/envelope-roundtrip.test.ts`, every catalogued kind — the fixture
list is asserted equal to `CATALOG_KINDS`). It is **not** parsed by the
CI contract check, and **not** parsed on the `emit()` hot path; `createObservation` builds a plain
object and never calls `.parse()`, because parsing would reallocate on every
emit and would clone or reject `legacy.raw` (see §4).

| Field | Type | Meaning |
|---|---|---|
| `schemaVersion` | `number` | `OBSERVABILITY_SCHEMA_VERSION` (currently `1`). Versions the envelope shape itself — deliberately independent of the OTel mapping versions (§9). |
| `eventId` | `string` | RFC 4122 UUID v4, from `newEventId()` (`node:crypto` `randomUUID`). |
| `kind` | `string` | The wire event kind, e.g. `delegation_end`. |
| `category` | `EventCategory` | One of `lifecycle \| delegation \| gate \| plan \| evidence \| guardrail \| knowledge \| cost \| prm \| conflict \| unrecognized`. `unrecognized` is the runtime fail-open classification for an uncatalogued kind — never a drop. |
| `severity` | `EventSeverity` | Syslog-shaped ladder: `debug \| info \| notice \| warning \| error \| critical`. |
| `occurredAt` | `string` (ISO 8601) | When the described thing happened. Currently **equal to** `observedAt` for every producer, because no current producer supplies a distinct occurred time — a recorded finding, not an invented distinction. |
| `observedAt` | `string` (ISO 8601) | When the writer recorded the event. Set via `new Date().toISOString()` inside `createObservation`; this is the field `toLegacyTelemetryLine` reads for the written `timestamp`. |
| `writerSequence` | `number` | Per-process monotonic counter, incremented synchronously on every `createObservation` call (including the fallback path). Disambiguates same-timestamp ordering **within one writer process only** — never across processes or sessions, and reset by `resetObservabilityForTesting()`. |
| `trace.traceId` | `string` (32 lowercase hex) | W3C-compatible trace id, never all-zero. |
| `trace.spanId` | `string` (16 lowercase hex) | W3C-compatible span id, never all-zero. |
| `trace.parentSpanId` | `string \| undefined` | Absent when this event has no parent. **No current producer supplies a parent span, so this is never synthesized** — every catalog entry declares `requiresParent: false` (§5), and that is a truthful statement about the system today, not a placeholder. |
| `trace.links` | `SpanLink[]` | Typed non-parent relationships (`kind: resume \| lane \| cross-process \| retry \| parent-batch`), each carrying its own `traceId`/`spanId`. Empty for every event today. |
| `workflow.*` | all optional `string` | The fifteen recognized correlation IDs — see the enumeration below. |
| `lineage.projectRef` / `cohortRef` / `worktreeRef` | `string \| undefined` | Salted, truncated SHA-256 digests (`pseudonymousRef`, `src/observability/ids.ts`). Computed **once** at `initObservability` and reused for every event in the process — never per-emit. Never a path: the digest neither contains nor encodes one. But these are **pseudonyms, not anonymous values** — with the public default salt a holder of an export can CONFIRM a guessed path by re-hashing candidates, so "never reversible" would overclaim; setting `SWARM_OBSERVABILITY_LINEAGE_SALT` to a private per-install value restores guess-resistance and cross-install unlinkability. `cohortRef` and `worktreeRef` are computed **only** when a caller supplies `cohortLabel` / `worktreeId`; the sole production caller (`src/index.ts:1746-1758`) supplies neither, so both are `undefined` in every real run today and AC3 is asserted at unit level against the API rather than against a production emission path. |
| `provenance.*` | all optional `string` | `pluginVersion`, `opencodeVersion`, `runtime`, `runtimeVersion`, `os`, `arch`, `model`, `provider`, `gitSha`, `configHash`. `gitSha` and `configHash` are **deliberately `undefined`** — see §3.1. |
| `outcome.status` | `'success' \| 'failure' \| 'partial' \| 'unknown' \| undefined` | Absent means the producer said nothing about success/failure. `'unknown'` means the producer *did* report a result the adapter could not map — a different fact, kept distinct on purpose. |
| `outcome.reason` / `errorName` / `errorMessage` / `retryIndex` / `durationMs` | optional | Extracted where a legacy payload supplies them (`extractOutcome`, `src/observability/legacy.ts`). `durationMs` is never populated today — no current producer reports one, and deriving one would fabricate a measurement. |
| `policy.sampled` | `boolean` | Result of `shouldSample(traceId, sampleRate)` — deterministic, see §8. |
| `policy.sampleRate` | `number` | The rate in effect when this event was built. Default `1` (sample everything). |
| `policy.dropReason` | `string \| undefined` | How a drop is made observable, when one occurs. This PR introduces no dropping. |
| `policy.privacyClass` | `PrivacyClass` | `operational \| pseudonymous \| sensitive \| content` — see §5 for the per-entry classification and definitions. |
| `legacy.*` | see §4 | The lossy legacy projection. |
| `relationshipViolations` | `string[]` | Stable machine-readable codes from `validateEventRelationships`. Empty means every catalogued relationship rule was satisfied. See §2 for why this does not bite in production. |

### 3.1 The workflow IDs

`envelope.workflow` (`WorkflowIdsSchema`) declares exactly the fifteen IDs —
the thirteen issue #2029 item 1 names plus `callId` and `invocationId`
(issue #2676, the exact-call and invocation join axes) — **all optional**:

`rootConversationId`, `hostSessionId`, `swarmSessionId`, `taskId`, `callId`,
`invocationId`, `phaseId`, `laneId`, `batchId`, `resultId`, `councilRoundId`,
`backgroundInvocationId`, `knowledgeTraceId`, `knowledgeEntryId`, `prRunId`.

> **Extraction is payload-mirroring, not provenance-binding:**
> `extractWorkflowIds` copies a recognized key from whatever payload it
> is given, for every kind — correlation keys are trusted because they
> originate inside the process (telemetry has no external writers), not
> because extraction filters by kind. Per-kind guarantees are enforced
> by the catalog instead: an ID a kind genuinely never holds is declared
> in `forbiddenWorkflowIds` (e.g. `councilRoundId` on
> `council_attempt_unscoped`) and a forged one fails relationship
> validation; the remaining generic kinds stay permissive by design
> (PR #2466 review follow-up).
>
> **The rule, stated prominently because it is the load-bearing invariant of
> this contract:** an ID the producer does not genuinely hold stays
> `undefined` — never `''`, never synthesized. `extractWorkflowIds`
> (`src/observability/legacy.ts:650`) implements only the mappings a real
> producer actually populates today (`sessionId → hostSessionId`, `taskId`,
> `phase → phaseId`, `laneId`, `batchId`, plus the canonical receipt payload
> keys `knowledgeTraceId` and `knowledgeEntryId`, and — since issue #2046
> item 9 — the server-derived council round identity `councilRoundId`); the
> remaining recognized IDs have no current legacy-telemetry producer, and
> inventing an extraction for them would manufacture exactly the join
> issue #2029 item 2 forbids.

Git SHA and config hash (`provenance.gitSha` / `provenance.configHash`) follow
the same rule for a documented reason: obtaining a HEAD SHA on the plugin init
path would require a **third** init-path git subprocess (`ensureSwarmGitExcluded`
already runs two — `git rev-parse --show-toplevel` and `git rev-parse
--git-path info/exclude`, `src/utils/gitignore-warning.ts:290,313` — neither of
which yields a SHA), and AGENTS.md invariant 1 forbids adding unbounded git
work before the plugin manifest returns ("bounded is not free"). Recording them
as explicitly missing rather than `''` or `'unknown'` is issue item 4's own
rule applied to this contract's own producer.

---

## 4. The lossy projection

`toLegacyTelemetryLine` (`src/observability/observe.ts:368-383`) turns a
canonical `ObservabilityEvent` into the line actually written to
`.swarm/telemetry.jsonl`:

```
{ timestamp: event.observedAt, event: event.kind, ...(event.legacy.raw) }
```

**`legacy.raw` is a declared envelope field holding a REFERENCE to the
caller's payload object — an alias, not a copy.** Aliasing is required, not
incidental:

1. **Caller key order** is preserved after `timestamp` and `event`, because the
   *original* object is spread, not a reconstruction of it.
2. **Caller key collisions win on value.** `src/hooks/conflict-resolution.ts:55-66`
   supplies its own `timestamp` and `type` fields; the caller's `timestamp`
   value must keep overwriting the envelope's `timestamp` key while that key
   keeps position 1 in the output — exactly what `...raw` spread last produces.
3. **`undefined`-key elision** is unchanged: `JSON.stringify` drops
   `undefined`-valued keys, and any clone or `zod.parse()` step applied to
   `raw` would change which keys survive or reorder them. No zod parse is ever
   applied to `legacy.raw`.

It is also a hard safety requirement: `src/telemetry.test.ts:137-164` emits
circular objects, functions, `Symbol`s, and `BigInt`s and asserts `emit()` does
not throw. Cloning or `JSON.stringify`-ing `raw` would throw on those payloads;
`createObservation` and `toLegacyTelemetryLine` never do either.

**State this plainly: the written `.swarm/telemetry.jsonl` line is a LOSSY,
LEGACY-PINNED projection of the canonical event, not the canonical event
itself.** The `timestamp` field *is* a real, load-bearing data dependency on
the canonical event (`event.observedAt`), which is why this composition is not
the identity function on the object literal the pre-change inline construction
in `src/telemetry.ts` `emit()` built —
but every field beyond `timestamp` and `event` on the written line comes
straight from the caller's own object, exactly as it did before this change,
and every canonical field not named above is discarded at this boundary (§2).

A non-object, `null`, or array payload yields just `{ timestamp, event }`,
matching what `JSON.stringify({ timestamp, event, ...data })` produced for
those inputs before this change.

---

## 5. The 67-entry catalog

Source: `src/observability/catalog.ts`. Exactly 67 entries = the 38 pre-existing members of
`TelemetryEvent` (`src/telemetry.ts:29-210`) plus `agent_conflict_detected`
(emitted in production via a force-cast past the type system before #2029)
plus `close_archive_result` (issue #2030 — the structured close/archive
result event) plus `knowledge_receipt_transition` (issue #2031, the bounded
diagnostic projection of authoritative receipt transitions) plus
`knowledge_maintenance` (issue #2033 — the metadata-only human-only hive-store
quarantine audit) plus `context_pruned` (the bounded aggregate transcript
mutation audit emitted when context-budget masking and/or pruning changes a
session transcript) plus `residue_health` (issue #2035 — the counts-only
atomic-write residue quarantine health aggregate) plus `context_telemetry_health`
(issue #2037 — the counts-only bounded storage health aggregate for the
`.swarm/context-telemetry.jsonl` store) plus `skill_usage_health` (issue #2038 —
the counts-only bounded storage health aggregate for the
`.swarm/skill-usage.jsonl` store and its authoritative pending sidecar) plus
`trajectory_health` (issue #2041 — the counts-only bounded storage health
aggregate for the `.swarm/trajectories/` PRM session-trajectory store) plus
`pr_subscription_health` (issue #2042 — the counts-only bounded storage health
aggregate for the `.swarm/pr-monitor/` PR-monitor subscription checkpoint
store) plus `learning_health_alarm` (issue #2044 — the counts-and-refs-only
bounded-window alarm transitions raised/sustained/recovered by the
learning-health registry in `src/health/learning-health.ts`) plus
`council_attempt`, `council_round_transition`, and
`council_attempt_unscoped` (issue #2046 item 9 — canonical council
attempt / accepted-transition observations joined to the lifecycle
correlation system via the server-derived `councilRoundId`).

plus seven further post-#2029 additions that §5 catalogs in place (deliberately
not re-enumerated here) plus the two issue-#2482 kinds —
`context_source_attribution` (absorbing #1990) and
`verdict_row_pipe_recovery` (absorbing #2184) — plus the issue-#2511 kind
`delegation_read_uncertain` (advisory delegation-store read stayed uncertain
after its one bounded retry) plus the issue-#2678 kind `prm_hard_stop_terminal`
(the TERMINAL/handoff transition of a PRM hard-stop episode) plus the issue-#2794
kind `plan_recovery_superseded` (counts-only supersession observability for
restart recovery, F-004 on #2777) plus the issue-#2967 kind
`store_lock_stale_broken` (one identifier-free notice per fenced stale
store-lock break, both lock stores) for the honest
38 + 14 + 7 + 3 + 1 + 1 + 1 + 1 + 1 = 67 total (the three trailing +1s are the issue-#2676 kind `execution_attempt_recorded`, the issue-#2794 kind `plan_recovery_superseded`, and the issue-#2967 kind `store_lock_stale_broken`).

Legend: **Owner** is `futureOwnerIssue` when `consumers` is empty (permitted
only together with an owner — an empty consumer list with no owner is a CI
hard failure), otherwise the live reader file:line. **Retention** is
`retentionOwnerIssue`. Privacy classes are defined in §3 (`policy.privacyClass`
row) and repeated inline only where the reason is non-obvious.

`ISSUE_SINK = #2047` (observability sink/consumer, and the default backstop
for a currently-unread kind). `ISSUE_LIFECYCLE_RETENTION = #2045`.
`ISSUE_COST_RETENTION = #2043`. `ISSUE_PLAN_EVIDENCE_RETENTION = #2036`.

### Lifecycle category

#### session_started
Category `lifecycle`, severity `info`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1048`. Consumers: none — owner **#2047**. Retention: **#2045**.
Required workflow IDs: `hostSessionId`. OTel mapping: `openinference`.

#### session_ended
Category `lifecycle`, severity `info`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1052`. Consumers: none — owner **#2047**. Retention: **#2045**.
Required workflow IDs: `hostSessionId`. OTel mapping: `openinference`.

#### agent_activated
Category `lifecycle`, severity `info`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1056`. Consumers: none — owner **#2047**. Retention: **#2045**.
Required workflow IDs: `hostSessionId`. OTel mapping: `openinference`.

#### task_state_changed
Category `lifecycle`, severity `info`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1116`. Consumers: none — owner **#2047**. Retention: **#2045**.
Required workflow IDs: `hostSessionId`, `taskId`. OTel mapping: `openinference`.

#### phase_changed
Category `lifecycle`, severity `info`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1164`. Consumers: none — owner **#2047**. Retention: **#2045**.
Required workflow IDs: `hostSessionId` (the producer emits `oldPhase`/`newPhase`,
not `phase`, so no `phaseId` is extractable — requiring one would violate on
every event). OTel mapping: `openinference`.

#### heartbeat
Category `lifecycle`, severity `debug`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1346`. Consumer: `src/telemetry.ts:305` (in-process
`addTelemetryListener` heartbeat feeding `/swarm status`). Retention: **#2045**.
Required workflow IDs: `hostSessionId`. `allowsLinks: false` — a point-in-time
liveness ping has no work to link to.

#### turbo_mode_changed
Category `lifecycle`, severity `info`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1354`. Consumers: none — owner **#2047**. Retention: **#2045**.
Required workflow IDs: `hostSessionId`.

#### environment_detected
Category `lifecycle`, severity `info`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1379`. Consumers: none — owner **#2047**. Retention: **#2045**.
Required workflow IDs: `hostSessionId`. `allowsLinks: false` — a host-environment
fact, not a unit of work.

### Delegation category

#### delegation_begin
Category `delegation`, severity `info`, privacy `pseudonymous`. Producers
`src/telemetry.ts:1060` and `src/background/delegation-lifecycle.ts`
(`emitDelegationBegin`, lane dispatch — issue #2045). Consumers: none — owner
**#2047**. Retention: **#2045**.
Required workflow IDs: `hostSessionId`, `taskId`. OTel mapping: `genai`.
Lifecycle pair with `delegation_end`: the Task boundary emits the begin in
`tool.execute.before` and the Task handoff emits the matching end (identical
`sessionId`/`agentName`, paired by `callID`); the review engine emits an
adjacent begin/end per dispatch attempt; lane dispatch emits the begin at its
start record and the shared terminal claim emits the matching end. `taskId` is
`''` when no task is current at dispatch — the paired end may then carry the
taskId resolved at completion (deliberate: triple equality holds only for the
review-engine paths). Known gap: a lane begin can remain orphaned when its
settle resolves non-claimed (duplicate/conflict — the winner's own begin/end
pair already exists) or when a lane is stale-swept before any terminal;
cost rollups are unaffected (they key on `delegation_end.record_id`).

#### delegation_end
Category `delegation`, severity `info`, privacy `pseudonymous`. Producers
`src/telemetry.ts:1070` and `src/background/delegation-lifecycle.ts`
(`emitDelegationCostObservation`, claimed lane terminals — issue #2045).
Consumer: `src/services/cost-accounting.ts:405`
(`readTelemetryEvents` → `summarizeTelemetryCosts` → `/swarm costs`). Retention:
**#2043**. Required workflow IDs: `hostSessionId`, `taskId`. OTel mapping:
`genai`. `agentName` is the delegated agent's `subagent_type` as dispatched
(resolved from the begin-side pairing entry), not the parent session's
`activeAgent`.

#### delegation_read_uncertain
Category `delegation`, severity `info`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1103` (`delegationReadUncertain`, called from the advisory
reader `readDelegationsDetailed` in `src/background/pending-delegations.ts`
— issue #2511). Emitted at most once per store root per 60 s cooldown, only
when the advisory delegation-store read stays uncertain after its one
bounded retry (budget: 2 attempts + a 25 ms delay, the
`DELEGATION_READ_RETRY_DELAY_MS` contract). Payload is content-free:
`attempt` (always 2 — a successful retry emits nothing), `reasonCode`
(≤64 chars, stable code derived from the failure reason prefix), and
`source` — expected values `coordination-import` | `coordination-read` |
`fold` (TypeScript-typed at the emit site; not separately validated at
runtime). No
consumers yet; future owner **#2511**. Retention: **#2511**. OTel mapping:
`none`.

#### delegation_cost_correction

Category `delegation`, severity `info`, privacy `pseudonymous`. This append-only
record supersedes one exact `delegation_end` cost record after authoritative
child-session usage arrives late. It carries the same immutable record identity,
an incremented version, and bounded cost evidence. Ambiguous, stale, malformed,
or identity-changing corrections are rejected by the cost-accounting fold.
Retention: **#2043**. Required workflow IDs: `hostSessionId`, `taskId`. OTel
mapping: `genai`.

#### delegation_cost_binding

Category `delegation`, severity `info`, privacy `pseudonymous`. Records the
bounded parent/child-session association recovered after restart before a late
cost correction is emitted. It never changes the original delegation identity.
Retention: **#2043**. Required workflow IDs: `hostSessionId`. OTel mapping:
`none`.

#### delegation_cost_join

Category `delegation`, severity `notice`, privacy `pseudonymous`. Records a
bounded `join_miss` when late child usage cannot be matched to exactly one
unresolved delegation. The miss is observable and leaves cost evidence
inconclusive instead of guessing. Retention: **#2043**. Required workflow IDs:
`hostSessionId`. OTel mapping: `none`.

#### model_fallback
Category `delegation`, severity `notice`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1197`. Consumers: none — owner **#2047**. Retention: **#2045**.
Required workflow IDs: `hostSessionId`. OTel mapping: `genai`.

#### model_unresolved
Category `delegation`, severity `warning`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1211` (issue #2271 bug 4: preflight confirmed a configured
agent model id does not resolve against the provider catalog — fires before
any dispatch attempt, unlike a runtime `model_fallback`). Consumers: none —
owner **#2047**. Retention: **#2045**. Required workflow IDs: `hostSessionId`.
OTel mapping: `genai`. The event carries the sentinel session id `preflight`
(there is no live session at preflight time); OTel consumers will see a
`gen_ai.conversation.id` of `preflight` for this kind — a known, documented
phantom-conversation artifact, not a real session.

### Gate category

#### gate_passed
Category `gate`, severity `info`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1125`. Consumers: none — owner **#2047** (verified:
`src/evaluation/gate-stats.ts:99` filters for `reviewer_gate_decision` only;
nothing reads `gate_passed`). Retention: **#2045**. Required workflow IDs:
`hostSessionId`, `taskId`.

#### gate_failed
Category `gate`, severity `warning`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1142`. Consumers: none — owner **#2047** (same verification as
`gate_passed`). Retention: **#2045**. Required workflow IDs: `hostSessionId`,
`taskId`.

#### gate_parse_error
Category `gate`, severity `warning`, privacy **`sensitive`** (carries a
free-text error message that can embed a path). Producer
`src/telemetry.ts:1129`. Consumers: none — owner **#2047**. Retention: **#2045**.
Required workflow IDs: `taskId` only — verified at `src/telemetry.ts:1128-1134`:
the producer takes only `(taskId, error)` and has **no** `sessionId`, unlike
every sibling helper. Forbidden workflow IDs: `hostSessionId` (a session id on
this kind would mean one was manufactured).

#### reviewer_gate_decision
Category `gate`, severity `info`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1152`. Consumer: `src/evaluation/gate-stats.ts:99`. Retention:
**#2045**. Required workflow IDs: `hostSessionId`, `taskId`.

#### council_attempt
Category `gate`, severity `info`, privacy `pseudonymous`. Producer
`src/council/council-observability.ts:85` (`observeCouncilAuditAppend`, issue
#2046 item 9). Consumers: none — owner **#2048** (rebuildable index /
`/swarm report`). Retention: **#2046**. Required workflow IDs: `councilRoundId`.
Emitted once for every durably-appended council audit record at all three
council levels (task via `convene-council`, phase via
`submit-phase-council-verdicts`, final via `write-final-council-evidence`),
mirroring the durable audit stream (`.swarm/council/attempts/{token}.jsonl`):
`stage` is `received` when a submission is accepted for judgment, `finalized`
when it reaches any outcome (including the early-return dispositions
`council_round_mismatch`, `duplicate_submission`, `council_round_closed`,
`council_pending_state_write_failed`, and every evaluation disposition), and
`recovered` when a crash-staged attempt is re-finalized after restart.
`councilRoundId` is the server-derived scope token shared with the audit file
— never a client-supplied label, so plan/policy drift opens a new round
identity instead of relabeling old evidence. Payload: identifiers, enums,
counts, and hashes only (`sessionId`, `taskId` on task level, `phase` on phase
level, `identityDigest`, `attemptId`, `authoritativeRound`, optional
`clientRound`/`quorumSize`/`verdict`/`transition`/`gateEffect`,
`verdictCount`, `memberCount`). No member names, no evidence paths, no raw
request content — observability is NOT the authoritative gate store; the
durable audit and projection under `.swarm/council/` remain authoritative.

#### council_round_transition
Category `gate`, severity `info`, privacy `pseudonymous`. Producer
`src/council/council-observability.ts:115` (`observeCouncilAuditAppend`,
issue #2046 item 9). Consumers: none — owner **#2048**. Retention: **#2046**.
Required workflow IDs: `councilRoundId`. Emitted only when a
finalized/recovered audit record moves the accepted projection
(`transition: 'advance'` or `'close'`); `'stay'` outcomes (stale round,
duplicate, closed scope, quorum failure, policy rejection) never emit one, and
a blocked or stale attempt can never advance the gate. Payload adds the
projection deltas: `round` (the round the attempt was judged in), `nextRound`,
`roundStatus` (`open`/`closed`), `maxRoundsExhausted`, plus the causing
`attemptId` and the same identity/join fields as `council_attempt`. Same
pseudonymous payload discipline; same non-authoritative contract.

#### council_attempt_unscoped
Category `gate`, severity `warning`, privacy `pseudonymous`. Producer
`src/council/council-observability.ts:152`
(`emitUnscopedCouncilAttemptObservation`, issue #2046 item 9). Consumers: none
— owner **#2048**. Retention: **#2046**. Required workflow IDs: none. Forbidden workflow IDs: `councilRoundId` — these submissions genuinely have no round identity, so a present one was manufactured upstream and is flagged by relationship validation rather than silently joined (the scoped council kinds require the same axis, making round-identity provenance machine-enforced in both directions). Emitted
when a council submission fails before a scope can be resolved — invalid
arguments, wrong working directory, or the round-state
uncertainty/persistence-failure catch-alls — mirroring the durable
`.swarm/council/attempts/unscoped.jsonl` stream. Carries `level`
(task/phase/final as the submitting tool declared), the bounded `disposition`,
a request-shape `fingerprint` (hash, no content), and `attemptId`; `sessionId`
is included when present so the event still joins the lifecycle stream
(hostSessionId is optional because these submissions may arrive without a
session). Warning severity: every occurrence is a malformed, mis-routed, or
state-corrupt submission (cf. `gate_parse_error`).

### Cost category


#### context_source_attribution

Category `cost`, severity `info`, privacy `pseudonymous` — producer `src/services/context-attribution.ts:124` (issue #2482, absorbing #1990). Consumers: none — owner #2047. Retention: #2045.

Recorded once per measured context-source injection. Payload: `sessionId`, optional `taskId`, `source` (`context_pack` | `lane-orientation` | `reflection` | `ask`), `tokensReturned`, `tokensSavedEstimate` (floored at 0), and `estimate: true`. HONESTY RULE: the event is emitted ONLY when the cited-file token total was actually measured; when file sizes are unknown the call records NOTHING — never a zero and never a guess. Aggregated by `/swarm report`.

#### verdict_row_pipe_recovery

Category `gate`, severity `info`, privacy `pseudonymous` — producer `src/pr-review/legacy-transcript-adapter.ts:1157` (issue #2482, absorbing #2184). Consumers: none — owner #2047. Retention: #2045.

Emitted when the verdict-row parser recovers a legacy row with unescaped pipe overflow, carrying the fidelity class into the event lifecycle: `marker`, `itemId`, `recovery` (`legacy-fidelity-safe` | `legacy-lossy`), `fieldCount`. Identifiers and enums only — the 120-character row preview from the debug warning is deliberately NOT included. Mid-row pipes remain accepted per the repository owner's relaxation directive (#2181/#2182); this event makes the safe-vs-lossy distinction observable without debug logging.


#### training_vault_health

Category `guardrail`, severity `notice`, privacy `pseudonymous` — producer `src/telemetry.ts:1548` (issue #2486). Consumers: none — owner #2047. Retention: #2045.

Emitted on capture-stop transitions (quota bytes/records, disk floor, missing consent), on withdrawals, and available for quarantine aggregates for the consented training vault. Payload: `project_ref` (the 16-hex lineage pseudonym), `reason` (a stop/withdrawal enum), `count`. The metadata-only contract holds for the governed-content subsystem: no vault content, no raw paths, no session text ever rides this event.

#### budget_updated
Category `cost`, severity `info`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1168`. Consumers: none — owner **#2047**. Retention: **#2043**.
Required workflow IDs: `hostSessionId`.

### Guardrail category

#### context_pruned
Category `guardrail`, severity `notice`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1187`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`.

Bounded aggregate emitted once per enforcement pass when transcript mutation
actually happens. Payload fields are counts and token totals only:
`trigger`, `usageSource`, `beforeTokens`, `afterTokens`, `modelLimit`,
`maskedMessages`, `maskedToolParts`, `maskedTokensFreed`, `prunedMessages`,
`prunedTextParts`, `prunedToolParts`, and `prunedTokensFreed`. No prompt
content, tool output, path, or fabricated session identifier is written.

#### retrieval_routed

Category `guardrail`, severity `info`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1781`. Consumers: none — owner **#2047**. Retention:
**#2047**. Required workflow IDs: `hostSessionId`.

Emitted once after a retrieval request is routed successfully. Its payload is
bounded routing metadata only: selected mode, graph-hit boolean, closed-set
fallback reason, requested and used token counts, and omitted-context count.
It never includes the question, symbol names, paths, snippets, or result
content.

#### hard_limit_hit
Category `guardrail`, severity `error`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1225`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`.

#### revision_limit_hit
Category `guardrail`, severity `warning`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1234`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`.

#### loop_detected
Category `guardrail`, severity `warning`, privacy **`sensitive`**. Producer
`src/telemetry.ts:1238`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`.

`sensitive`, not `pseudonymous`, because the `loopType` argument carries
filesystem paths today: the guardrail producer at
`src/hooks/guardrails/messages-transform.ts:579` passes `pending.message`, built
at `src/hooks/guardrails/tool-before.ts:2910` as `Modified N file(s): <paths>` —
free text embedding a path, which is exactly the `sensitive` definition in §3.
The kind has a second producer
(`src/hooks/guardrails/nontransient-circuit.ts:389`) that passes a clean
closed-vocabulary `nontransient:<category>`, but a per-kind privacy class must
take the worst case across producers; one clean producer cannot downgrade it.

#### scope_violation
Category `guardrail`, severity `error`, privacy **`sensitive`** (carries `file`,
a repository-relative or absolute path). Producer `src/telemetry.ts:1334`.
Consumers: none — owner **#2047**. Retention: **#2047**. Required workflow IDs:
`hostSessionId`.

#### qa_skip_violation
Category `guardrail`, severity `warning`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1342`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`.

#### auto_oversight_escalation
Category `guardrail`, severity `warning`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1364`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId` (`phase` is an *optional* parameter here,
`src/telemetry.ts:1362`, so `phaseId` is deliberately not required).

### PRM category

#### no_op_strong_warning
Category `guardrail`, severity `warning`, privacy `pseudonymous`. Repeated no-op agent turns crossed the strong-warning threshold.
Producer `src/telemetry.ts:1252`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`. Added to main by #2063 while this PR was open.

#### gate_denial_loop
Category `guardrail`, severity `warning`, privacy `pseudonymous`. The same (session, tool, denial-code) streak reached the hard rung (#2063 B1).
Producer `src/telemetry.ts:1273`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`. Added to main by #2063 while this PR was open.

#### execution_stall_warning
Category `guardrail`, severity `warning`, privacy `pseudonymous`. An ARMED execution episode reached the advisory rung (#2063 B5).
Producer `src/telemetry.ts:1287`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`. Added to main by #2063 while this PR was open.

#### execution_stall_denied
Category `guardrail`, severity `error`, privacy `pseudonymous`. A non-productive tool was hard-denied at the stop rung (#2063 B5).
Producer `src/telemetry.ts:1304`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`. Added to main by #2063 while this PR was open.

#### swarm_internals_read_denied
Category `guardrail`, severity `error`, privacy `sensitive`. A read resolved inside the installed opencode-swarm package and was denied (#2063 B4).
Producer `src/telemetry.ts:1321`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`. Added to main by #2063 while this PR was open.

#### prm_hard_stop_delivered
Category `prm`, severity `error`, privacy `pseudonymous`. DELIVERY of a PRM hard stop, distinct from the `prm_hard_stop` TRIGGER (#2063 C2).
Producer `src/telemetry.ts:1762`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`. Added to main by #2063 while this PR was open.

#### prm_pattern_detected
Category `prm`, severity `notice`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1394`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`.

#### prm_course_correction_injected
Category `prm`, severity `notice`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1408`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`.

#### prm_escalation_triggered
Category `prm`, severity `warning`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1421`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`.

#### prm_hard_stop
Category `prm`, severity `critical`, privacy `pseudonymous`. Producer
`src/telemetry.ts:1435`. Consumers: none — owner **#2047**. Retention: **#2047**.
Required workflow IDs: `hostSessionId`.

#### prm_hard_stop_terminal
Category `prm`, severity `critical`, privacy `pseudonymous`. TERMINAL/handoff
transition of a PRM hard-stop episode (#2678) — the third noninterchangeable
counter after the TRIGGER (`prm_hard_stop`) and DELIVERY
(`prm_hard_stop_delivered`). Producer `src/telemetry.ts:1460`. Consumers:
none — owner **#2047**. Retention: **#2047**. Required workflow IDs:
`hostSessionId`.

### Evidence category (dark — "emitted but no live parallel paths", `src/telemetry.ts:40`)

#### evidence_lock_acquired
Category `evidence`, severity `info`, privacy **`sensitive`** (carries
`directory` and `evidencePath`, both absolute paths). Producer
`src/evidence/lock.ts:161`. Consumers: none — owner **#2047**. Retention:
**#2036**. Required workflow IDs: `taskId`. Forbidden workflow IDs:
`hostSessionId` (this producer never receives a session id).

#### evidence_lock_contended
Category `evidence`, severity `notice`, privacy `sensitive`. Producer
`src/evidence/lock.ts:218`. Consumers: none — owner **#2047**. Retention:
**#2036**. Required workflow IDs: `taskId`. Forbidden workflow IDs:
`hostSessionId`.

#### evidence_lock_stale_recovered
Category `evidence`, severity `notice`, privacy `sensitive`. Producer
`src/evidence/lock.ts:152`. Consumers: none — owner **#2047**. Retention:
**#2036**. Required workflow IDs: `taskId`. Forbidden workflow IDs:
`hostSessionId`.

### Plan category (dark)

#### plan_ledger_cas_retry
Category `plan`, severity `notice`, privacy **`operational`** (only an attempt
counter, a hash prefix, and a delay — no identifiers). Producer
`src/plan/manager.ts:391`. Consumers: none — owner **#2047**. Retention:
**#2036**. Forbidden workflow IDs: `hostSessionId`.

#### plan_md_write_failed
Category `plan`, severity `warning`, privacy **`sensitive`** (carries
`directory` and a free-text filesystem error). Producer
`src/plan/manager.ts:2361`. Consumers: none — owner **#2047**. Retention:
**#2036**. Forbidden workflow IDs: `hostSessionId`.

#### snapshot_failed
Category `plan`, severity `error`, privacy `sensitive` (free-text filesystem
error message). Producer `src/plan/ledger.ts:1641`. Consumers: none — owner
**#2047**. Retention: **#2036**. Forbidden workflow IDs: `hostSessionId`.

#### plan_recovery_superseded
Category `plan`, severity `notice`, privacy **`operational`** (counts only — a
process-wide cumulative `count` — one scalar shared across every
coordination root in the process, so only event OCCURRENCES are meaningful;
it can gap when telemetry is disabled and restarts at 1 per process — and the
closed two-value `trigger`
vocabulary `plan_recovery` / `coordination_fence`; no paths, no session or
project identity). Producer `src/telemetry.ts:1798` (emitted at the snapshot
coordination settlement chokepoint in
`src/session/snapshot-coordination-init.ts`, issue #2794 — the F-004 follow-up
on #2777/#2668). Exactly one event per coordination-initialization attempt
that settles superseded; attempts settling under the deliberate-reset closing
guard are excluded. Consumers: none — owner **#2047**. Retention: **#2036**.
Forbidden workflow IDs: `hostSessionId`.

### Conflict category

#### agent_conflict_detected
Category `conflict`, severity `warning`, privacy `pseudonymous`. Producer
`src/hooks/conflict-resolution.ts:73`. Consumers: none — owner **#2047**.
Retention: **#2047**. Required workflow IDs: `hostSessionId`, `phaseId`
(`sessionId` and `phase` are required on the producer's own input,
`src/hooks/conflict-resolution.ts:12-21`; `taskId` is optional there, so it is
deliberately not required here). **This is the fixed defect instance**: before
this PR the event was emitted via `'agent_conflict_detected' as
Parameters<typeof emit>[0]`, a force-cast past `TelemetryEvent`
(`src/hooks/conflict-resolution.ts:73`, pre-fix); the cast is removed in
favor of a plain typed `emit(...)` call, and the kind is added to both
`TelemetryEvent` and `EVENT_CATALOG`.

#### close_archive_result
Category `lifecycle`, severity `notice`, privacy `operational`. Producer
`src/commands/close/archive-stage.ts:38` (`emitCloseArchiveResult`, called after the clean
stage so `source_disposition` can be finalized to `removed` for cleaned
artifacts). Consumers: none — owner **#2047**. Retention: **#2047**. The payload
is one structured result per archived artifact (`requiredness`/`attempt`/
`validation`/`source_disposition`/`method`/`reason_code`) plus aggregate
`archive_valid`/`archive_empty` health facts and `file_count`. Counts only — no
row content, no session/task identifiers — so `operational` is the truthful
privacy class. PR 16 will alarm on `archive_valid=false`; PR 20 will report the
health facts.

#### knowledge_receipt_transition
Category `knowledge`, severity `info`, privacy `pseudonymous`. Producer
`src/hooks/knowledge-receipt-observability.ts` after an authoritative V2 journal
transition commits. Consumers: none; owner **#2047**. Retention: **#2045**.
No workflow ID is always required: empty retrievals and uncertain legacy
transitions may truthfully hold no trace, entry, session, task, or phase ID.
When held, those IDs are copied without synthesis. The payload contains only a
closed transition kind (including distinct application-marker commits), closed
`reasonCode`, positive `schemaVersion`, positive `receiptSemantics` (issue
#2032: the outcome/source meaning-contract version, currently `2` — distinct
from the journal `schemaVersion` format gate, so health/reports consumers can
distinguish producer behavior and migration uncertainty). An ABSENT
`receiptSemantics` means the transition was emitted before this contract
existed (pre-#2032): consumers MUST treat such events' outcome/source
semantics as unknown, never default them to the current version. Optional
IDs, and bounded `receiptOutcome`/`receiptSource` domain codes drawn from the
canonical outcome/source taxonomy of `src/hooks/knowledge-receipt-ledger.ts`
(`receiptSource: 'delegate'` marks every new delegate terminal; legacy missing
source projects as `unknown`, never coerced). Those receipt
domain values deliberately do not populate the canonical generic `outcome`.
Arbitrary reason text and `nonTransientCircuit` are never accepted. This event
is diagnostic FIFO data only; the canonical-root V2 receipt journal remains the
sole authority. No live reader exists yet, so #2047 owns the future sink.

#### knowledge_maintenance
Category `knowledge`, severity `notice`, privacy `pseudonymous`. Producer
`src/knowledge/hive-quarantine.ts` (single emit site) for each phase of the
human-only exact-ID hive-store quarantine flow (issue #2033): `preview`,
`commit_aborted`, `committed`, `verify_failed`, `rollback_aborted`,
`rolled_back`. Consumers: none; owner **#2047**. Retention: **#2045**. No
workflow ID is required: the maintenance command runs outside any
session/workflow context. The payload is strictly metadata: a bounded `phase`
enum, a bounded `abortReason` code drawn from the module's abort taxonomy,
`selectedCount`, `storeEntriesBefore`/`storeEntriesAfter`, `backupBytes`, a
12-hex `storeSha256Prefix`, and a 12-char `token12` confirmation-token prefix.
Entry IDs are never embedded; lesson text, reasons, and filesystem paths are
never emitted (path redaction by omission — no path ever enters the payload).
The authoritative record of what was quarantined is the backup manifest plus
the hive events log under the platform data dir; this event only audits that
the operator flow ran and why it aborted, if it did.

#### residue_health
Category `lifecycle`, severity `notice`, privacy `operational`. Producer
`src/telemetry.ts:1519` (`residueHealth`, called by
`quarantineSwarmResidue` in `src/services/swarm-residue.ts` after a
residue quarantine run — the close clean stage or `/swarm config doctor
--quarantine-residue`; issue #2035). Consumers: none — owner **#2047**.
Retention: **#2047**. No workflow ID is required: residue handling runs
outside any session/task correlation. The payload is strictly bounded counts:
`trigger`, `scanned`, `matched`, `eligible`, `ambiguous`, `quarantined`,
`preserved`, `total_bytes`, `oldest_age_ms`, and `grammar_counts` keyed by the
frozen registry ids in `src/utils/atomic-write.ts` (bounded by the registry
size). File names, filesystem paths, and file content are never emitted
(path redaction by omission). The authoritative record of what was moved is
the per-batch quarantine manifest under `.swarm/quarantine/`; this event only
reports the health aggregate so later reporting (PR 16/19) can surface residue
pressure without leaking workspace layout.

#### context_telemetry_health
Category `lifecycle`, severity `notice`, privacy `operational`. Producer
`src/telemetry.ts:1563` (`contextTelemetryHealth`, called by the bounded
`.swarm/context-telemetry.jsonl` store in `src/context-map/telemetry.ts` after a
compaction or close cut; issue #2037). Consumers: none — owner **#2047**.
Retention: **#2047**. No workflow ID is required: context-map telemetry is
per-delegation and aggregate-only. The payload is strictly bounded counts:
`trigger` (`compaction`/`close`), `accepted_count`, `compacted_count`,
`retained_count`, `dropped_count`, `corrupt_count`, `oldest_timestamp`,
`newest_timestamp`, `bytes`, and `limit_bytes`. Capsule/query content and
filesystem paths are never emitted (path redaction by omission). This is the
health signal for the issue-#2037 bounded context-map telemetry store; the
store itself (`.swarm/context-telemetry.jsonl` manifest + retained window) is
the authoritative record, and this event only reports the aggregate so later
reporting (PR 16/19) can surface retention pressure without leaking capsule
contents or workspace layout.

#### skill_usage_health
Category `lifecycle`, severity `notice`, privacy `operational`. Producer
`src/telemetry.ts:1600` (`skillUsageHealth`, called for the `.swarm/skill-usage.jsonl`
store during compaction, migration, consumption, and pressure events; issue
#2038). Consumers: none — owner **#2047**. Retention: **#2047**. No workflow
ID is required: skill-usage tracking is aggregate-only and not correlated to a
single session or task. The payload is strictly bounded counts and figures —
`trigger` (`compaction`/`migration`/`consumption`/`pressure`), `accepted`,
`compacted`, `dropped`, `skills_dropped`, `corrupt`, `pending_retained`,
`uncertain_retained`, `uncertain_expired`, `pending_evicted`,
`no_source_knowledge`,
`no_matching_knowledge`, `bump_retry`, `bump_unrecoverable`,
`bump_applied_zero`, `pressure`, `curator_skipped`, `bytes`, `limit_bytes`,
`oldest_timestamp`, `newest_timestamp`, and `coverage`. No skill path, skill
ID, or filesystem path is ever emitted (path redaction by omission) — the
adversarial case is thousands of distinct skill IDs, so a per-skill label
would be an unbounded label set, and this payload is deliberately
aggregate-only. The authoritative record of what was compacted, migrated, or
dropped is `.swarm/skill-usage.jsonl` itself; this event only reports the
health aggregate so later reporting (PR 16/19) can surface skill-usage
pressure without leaking per-skill identifiers.
#### core_events_health
Category `lifecycle`, severity `notice`, privacy `operational`. Producer
`src/telemetry.ts:1626` (`coreEventsHealth`, called by the bounded
`.swarm/events.jsonl` store in `src/events/core-events.ts` after a compaction
or close cut; issue #2039). Consumers: none — owner **#2047**. Retention:
**#2047**. No workflow ID is required: the aggregate is store-level and
counts-only. The payload is strictly bounded counts: `trigger`
(`compaction`/`close`), `accepted_count`, `compacted_count`, `retained_count`,
`dropped_count`, `corrupt_count`, `authority_index_count`,
`authority_evicted_count`, `oldest_timestamp`, `newest_timestamp`, `bytes`,
and `limit_bytes`. Event content and filesystem paths are never emitted (path
redaction by omission). This is the health signal for the issue-#2039 bounded
core event store; `authority_evicted_count` discloses the only reachable
absent-after-compaction case for the authoritative partition lookups (FIFO
eviction past the index cap — a single benign duplicate audit line, never a
changed gate verdict). `authority_index_count` reflects the index state at
the START of a maintenance invocation — a multi-pass drain under-reports
keys folded by its own later passes; the next invocation's emission is
current.

**Schema-version bump checklist:** when a future version bumps
`swarm-events-manifest` (v2) or `events-authority-index` (v2), a v1 reader
treats the new manifest line as an ordinary event line (folded into the
window) and treats the new index as corrupt (authority queries fail closed
with `CORE_EVENT_AUTHORITY_INDEX_UNREADABLE`). Both are safe-by-design for a
staged rollout, but the bump must follow the AGENTS.md invariant-12 cache
migration discipline (announce, then roll), and the v1 fold of a v2 manifest
line is lossy for the window — do not stage a v2 writer against v1 readers
for longer than the cache-refresh window.

#### shell_audit_health
Category `lifecycle`, severity `notice`, privacy `operational`. Producer
`src/telemetry.ts:1650` (`shellAuditHealth`, called by the bounded
`.swarm/session/shell-audit.jsonl` security-audit store in
`src/hooks/guardrails/shell-audit-store.ts` after a compaction or close cut;
issue #2040). Consumers: none — owner **#2047**. Retention: **#2047**. No
workflow ID is required: the aggregate is store-level and counts-only. The
payload is strictly bounded counts: `trigger` (`compaction`/`close`),
`accepted_count`, `compacted_count`, `retained_count`, `dropped_count`,
`corrupt_count`, `oldest_timestamp`, `newest_timestamp`, `bytes`, and
`limit_bytes`. Command content, filesystem paths, agent names, and session
identifiers are never emitted (path redaction by omission — issue #2040
requirement 5: no raw command/path/session/repo IDs in metric labels). This
is the health signal for the issue-#2040 bounded shell-audit store;
`dropped_count` discloses allowed-class decisions folded by the age ceiling
(72 h) while security-class decisions (blocks, violations, sandbox
transitions) are age-exempt — they leave the window only through the
sovereign byte/count budgets, which `compacted_count` and the manifest
per-type folded counts disclose.

#### trajectory_health
Category `lifecycle`, severity `notice`, privacy `operational`. Producer
`src/telemetry.ts:1673` (`trajectoryHealth`, called by the bounded
`.swarm/trajectories/` PRM session-trajectory store in
`src/prm/trajectory-store.ts` after a compaction pass or cleanup sweep, and —
cooldown-bounded to one event per minute — when an append is skipped because
the per-file cross-process lock stayed busy; issue #2041). Consumers: none —
owner **#2047**. Retention: **#2047**. No workflow ID is required: the
aggregate is store-level and counts-only. The payload is strictly bounded
counts: `trigger` (`compaction`/`cleanup`/`append_skip`), `retained_count`,
`dropped_count`, `corrupt_count`, `skipped_lock_count`, `bytes`, and
`limit_bytes`. Trajectory content, filesystem paths, and session identifiers
are never emitted (path redaction by omission). This is the health signal for
the issue-#2041 bounded PRM session-trajectory store: `dropped_count`
discloses entries folded by compaction (the shared `max_trajectory_lines`
line budget or the sovereign derived byte ceiling) and files removed by the
age/count cleanup sweep; `skipped_lock_count` discloses best-effort appends
skipped under lock contention (telemetry loss is preferred over file
corruption in this store).

#### pr_subscription_health
Category `lifecycle`, severity `notice`, privacy `operational`. Producer
`src/telemetry.ts:1702` (`prSubscriptionHealth`, called by the bounded
`.swarm/pr-monitor/` PR-monitor subscription checkpoint store in
`src/background/pr-subscriptions.ts` after a terminal-record compaction, a
legacy-JSONL migration completion (including the one-time read-bootstrap), a
legacy-log archive, or a foreign/corrupt checkpoint recovery; issue #2042).
Consumers: none — owner **#2047**. Retention: **#2047**. No workflow ID is
required: the aggregate is store-level and counts-only. The payload is
strictly bounded counts: `trigger`
(`compact`/`migrate-complete`/`archive`/`foreign-rebind`/`corrupt-quarantine`),
`active_count`, `terminal_count`, `compactions`, `corrupt_count`,
`dropped_audit_count`, `recovery_resets`, `checkpoint_bytes`, and
`limit_bytes`. CorrelationIds,
filesystem paths, and repo identities are never emitted (path redaction by
omission). This is the health signal for the issue-#2042 bounded PR-monitor
subscription store: `corrupt_count` discloses legacy lines skipped by the
bounded fold; `dropped_audit_count` discloses audit-tail transitions dropped
by the high/low-water rewrite; the `/swarm pr status` storage footer surfaces
the same figures synchronously.

#### store_lock_stale_broken
Category `lifecycle`, severity `notice`, privacy `operational`. Producer
`src/parallel/file-locks.ts:691` (`breakStaleLockIfOwnerDead`, the fenced
liveness breaker shared by the evidence lock, the events store, the plain
acquire path's dead-owner probe, and the lane release/cleanup sweeps; issue
#2967). Emitted exactly once per ACTUAL stale-lock break — after the
marker-fenced takeover, the payload byte-identity re-read, and the confirmed
unlink — never on a live-owner backoff or a fail-closed `'unknown'`.
Consumers: none — owner **#2047**. Retention: **#2036**. No workflow ID is
required: the break is store-level and holds no session/task correlation. The
payload is strictly identifier-free — `store` (`evidence` | `events` | `lane`
| `generic`) and `ageMs`; no paths, no pids, no session identity — so
`operational` is the truthful privacy class.

#### learning_health_alarm
Category `lifecycle`, severity `warning`, privacy `operational`. Producer
`src/telemetry.ts:1746` (`learningHealthAlarm`, called by the learning-health
registry in `src/health/learning-health.ts` when one of the eight issue-#2044
alarm families — `headroom_dead_streak`, `model_limit_fallback`,
`retrieval_outcome_liveness`, `role_participation`, `promoted_fixture_share`,
`archive_activity_mismatch`, `recovery_ledger_pressure`,
`compaction_drop_coverage` — raises, re-emits past its per-family cooldown
(`sustained`), or recovers; issue #2044). Consumers: none — stream owner
**#2047**; the `/swarm status` Learning Health section and the `/swarm
diagnose` learning-health check surface the same state synchronously from the
`.swarm/learning-health.json` artifact. Retention: **#2044**. No workflow ID
is required: the aggregate is alarm-level and counts-only. The payload is
bounded counts, closed-vocabulary enums, and ms timestamps: `alarm` (the
closed eight-family set), `transition` (`raised`/`sustained`/`recovered`),
`severity` (`warning`/`critical`), `scope_class`
(`session`/`identity`/`project`), `session_ref` (16-hex salted pseudonym),
`model`, `provider`, `window_ms`, `coverage_facts`, `raise_facts`, `age_ms`,
plus per-family detail: `limit_source` + `denominator_fallback`
(headroom-dead-streak attribution), `pressure_pct` + `band`
(recovery-ledger), `share_pct` + `field_count` + `non_field_count`
(fixture-share), `store` + `dropped` + `corrupt` + `retained` + `accepted`
(store-drop coverage), `gap_type` (receipt liveness), `phase`
(participation), `role` (workflow role for participation; override key
class for the model-limit fallback alarm), `reason` (closed reason codes). Raw session IDs, filesystem
paths, queries, prompts, and responses are never emitted (redaction by
pseudonymous reference and by omission). The registry persists ONLY alarm
transitions and compact per-scope counters to
`.swarm/learning-health.json` — never invocation-owned transient-retry or
`nonTransientCircuit` state (issue #2044 item 9). There is deliberately no
`sink` health-source and no "sink loss" value: #2047 / PR 19 must register
its own real producer and reader.

#### execution_attempt_recorded
Category `lifecycle`, severity `info`, privacy `pseudonymous`. Producer
`src/services/execution-attempt.ts:265` (`recordExecutionAttempt`, called
by the delegation lifecycle begin/terminal observers and the Stage A gate
route hook). Consumers: `/swarm report`'s task-attempts cohort fold
(`src/commands/report.ts`). Retention: **#2676**. Required workflow ID:
`hostSessionId` (the only axis both producers always hold); `councilRoundId`
is forbidden. ONE event per execution attempt, bound to the exact task,
call, invocation, and generation identity the producer holds, with:

- `attemptClass` — the closed vocabulary `denial` / `attempt` / `result` /
  `duplicate` / `late` / `cancelled` / `provider_failed` (see
  `docs/execution-attempt-tracing.md` for the vocabulary semantics and the
  production-producer map).
- `captured` / `unknown` — explicit capture-coverage lists over the join and
  cost fields; a missing capture is listed, never fabricated.
- `cost` — the per-attempt cost block whose unknown axes are strictly `null`
  plus an `unavailable` list entry, never `0` (unknown is not zero).
- `duplicateOf` (class `duplicate` only) — the original record's identity,
  never synthesized. A `late` record must carry its `generation` cursor; both
  constraints are enforced fail-open by the recorder.

---

## 6. The exhaustive producer/consumer matrix (18 rows)

> **Retention columns are owned by the retention registry** —
> `docs/observability-retention-registry.md` + the machine-readable
> `scripts/retention-registry.data.ts` (issue #2036). This matrix stays at
> correlation granularity; byte/age/count limits, read amplification,
> close/archive/reset policy, and final dispositions for every durable stream
> live there. (Row 12's reader citation was corrected for #2036: the
> `startsWith('swarm-')` scan is finalize-idempotency, not retention pruning —
> archive bundles have no prune; see the registry's `close-archive-bundles`
> row.)

**Every row carries a `file:line` citation, but those citations are
UNGATED and go stale on any rebase that shifts a cited file.**
`scripts/check-event-contract.ts` mechanically validates the 47-entry
*catalog* in §5 (catalog ↔ `TelemetryEvent` union parity, per-entry
completeness) — it does not and cannot check this prose matrix. Treat a
citation here as "verified as of `origin/main` `0060f48d`", not as a standing
guarantee: that is the tree the line numbers were last re-verified in full
against. That sweep corrected, across all 16 rows: **8 wrong line numbers**
(including a **writer** citation 28 lines off target in row 7), **2 files that
were cited by **bare filename** and resolve outside the directory their
neighbours imply (`role-filter.ts` is `src/context/`, not `src/hooks/`;
`phase-complete.ts` is `src/tools/`), and **3 shifted `+1` by this PR's own
closeout rebase** (rows 13–15, from an import added upstream to
`src/memory/sqlite-provider.ts`). Making these citations gate-checked —
extending `checkCitationMentions` (`scripts/check-event-contract.ts:130`) over
the matrix, or demoting them to file-level references that cannot rot — **is
not yet owned by any issue.** It is deliberately not filed against #2047, whose
scope is the local segment sink, not this gate. Until an owner exists,
re-verify this section on every rebase; a green `check:events` says nothing
about it. The two are
deliberately different instruments: the catalog covers one store
(`.swarm/telemetry.jsonl`) at kind granularity; this matrix covers every known
observability store in the repository at store granularity, including the ten
this PR does not touch. Rows 1–12 come from a four-lane explorer sweep with a
fifth-lane re-verification pass;
rows 13–16 were added after a plan-critic round flagged them as missing, and
row 17 records the authoritative knowledge-receipt partition added by #2031.

| # | Store | Writer (file:line) | Reader(s) (file:line) | Discriminator | Clock | Schema ver. | Correlation carried | Correlation MISSING | Close/archive | State class | Owner |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `.swarm/telemetry.jsonl` (+`.1`) | `src/telemetry.ts:836` (the `stream?.write(line, …)` call) | `src/services/cost-accounting.ts:763` (`readTelemetryEvents`) → `summarizeTelemetryCosts` (`src/services/cost-accounting.ts:383`) → `/swarm costs`; `src/evaluation/gate-stats.ts:99`; in-process `addTelemetryListener` heartbeat (listener `src/telemetry.ts:305`, `addTelemetryListener` declared at `:888`) → `/swarm status` | `event` | ISO string | none | `sessionId`, `taskId`, `agentName`, `gate` | no trace/span id, no delegation id linking begin↔end; `gate_parse_error` has no `sessionId` (`gateParseError` emit payload, `src/telemetry.ts:1128-1134`) | yes — `ARCHIVE_ARTIFACTS` (`src/commands/close/constants.ts:50-51`) | operational | #2045 (lifecycle/terminals), #2043 (cost provenance) |
| 2 | `.swarm/context-telemetry.jsonl` | `src/context-map/telemetry.ts:705` `recordTelemetry` (writes the store under the exclusive lock; compaction/atomic-rewrite at `compactStore:919` / `atomicReplace:493`) | `src/context-map/telemetry.ts:794` `getTelemetrySummary` → `src/commands/context-map-stats.ts:16` (sole non-test consumer, verified) | none (uniform shape) | ISO string | **2** (manifest header, issue #2037) | `task_id` only | `session_id`, agent identity beyond a free-text `agent_role` | yes — `ARCHIVE_ARTIFACTS` (`src/commands/close/constants.ts:79-86`); not in `ACTIVE_STATE_TO_CLEAN` | operational | **#2037** |
| 3 | `.swarm/skill-usage.jsonl` (+ `.swarm/skill-usage-pending.json`) | `src/hooks/skill-usage-log.ts:535` | `readSkillUsageEntries:770`, `readSkillUsageEntriesTail:808`, `applySkillUsageFeedback:2109` → `bumpKnowledgeConfidenceBatchResult` | `type` (legacy marker variant only; acks now live in the sidecar) | ISO string | `version` on the sidecar document (`skillVersion` versions the *skill*, not the record) | `sessionID`, `agentName`, `taskID`, `skillPath` | no trace/span | `skill_usage_health` (counts-only) | derived (stream) / authoritative (sidecar) | **#2038 — closed** |
| 4 | `.swarm/events.jsonl` | ~30 call sites | `src/services/context-budget-service.ts:257` (`countEvents` → `getCoreEventLifetimeCount`, `src/events/core-events.ts:995`: manifest-based lifetime counter used as the turn-count proxy — does NOT parse event bodies); `src/hooks/curator.ts:1702` (`readCoreEvents` window) | **`event` OR `type`** (split across writers: `src/context/role-filter.ts:152`/`src/tools/phase-complete.ts:2093` use `event:`; `src/hooks/curator.ts:1988`/`src/hooks/full-auto-intercept.ts:284` use `type:`; all four append through `appendCoreEventSync`/`appendCoreEventsSync`) | ISO string | none | inconsistent per writer | `sessionID` absent on `phase_complete`, `auto_oversight`, `context_filtered` | yes — `ARCHIVE_ARTIFACTS` (`src/commands/close/constants.ts:21`) | operational | **#2039** |
| 5 | `<knowledgeStore>/knowledge-events.jsonl` | `src/hooks/knowledge-events.ts` | `curator-postmortem.ts`, `knowledge-escalator.ts` (display-only escalation history), `knowledge-diagnostics.ts`, `learning-metrics.ts`; **no correctness reader** | `type` | ISO string | `schema_version` = 1 | `event_id`, `trace_id`, `session_id`, `task_id`, `phase`, `agent` | not authoritative; rows may be evicted and source values remain #2032-owned | follows the linked knowledge store; bounded FIFO | operational | #2032 (outcome/source normalization) |
| 6 | `<knowledgeStore>/knowledge-application.jsonl` (legacy v2) | `src/hooks/knowledge-application.ts` | compatibility/diagnostic consumers only; gates consume row 17 | none | ISO string | none | `sessionId?`, `taskId?`, `phase?`, `knowledgeId` | `event_id`, `trace_id`; lossy — `n_a` is stored as `acknowledged` | via knowledge store | derived | #2032 |
| 7 | `.swarm/evidence/{taskId}/trajectory.jsonl` | `src/hooks/trajectory-logger.ts:665` | `src/hooks/micro-reflector.ts:269` (`readTaskTrajectory`), `src/services/trajectory-cluster.ts:99` | none | ISO string | none | `agent`, `step` | `task_id`/`session_id`/`trace_id` **only in the path**, never the record body | yes — `evidence/` dir | derived | **#2036** (retention registry; #2041 owns *PRM session* trajectories, not this task-scoped store) |
| 8 | `.swarm/trajectories/{sessionId}.jsonl` | `src/prm/trajectory-store.ts:639` `appendTrajectoryEntry` (locked bounded append) | `src/prm/index.ts:331` (cache fast path) and `src/prm/index.ts:340` cold start via the tail-bounded `readTrajectoryWithCoverage` (issue #2041: newest-window read, coverage disclosed); `src/consensus/corpus.ts` `loadPrmSessions` | none | ISO string | `trajectory` checkpoint v1 (`{sessionId}.jsonl.meta.json`, issue #2041) | `agent`, `step` | `session_id` **only in the filename** | **no** | derived | **#2041** |
| 9 | `.swarm/background-delegations.jsonl` | `src/background/pending-delegations.ts` (checkpoint layer, #2034) | `pr-workflow-session-resolver.ts`, `pr-workflow-gate.ts`, `init-orphan-recovery.ts`, `delegation-gate/worktree-collision-ownership.ts` | `status` | **epoch-ms number** | `schemaVersion` 1\|2\|3 | `correlationId`, `parentSessionId`, `callID`, `jobId`, `planTaskId`, `evidenceTaskId`, `batchId`, `laneId`, `workflowLane`, `worktreeId` | no swarm-run id distinct from `parentSessionId` | bounded — compacted to checkpoint + tail above 1 MiB (#2034); a full projection without a checkpoint while the kept records do not fit in one; `/swarm close` writes it from the rows before it deletes `swarm.db` (#4204) | authoritative | **#2034** |
| 10 | `.swarm/session/shell-audit.jsonl` | `src/hooks/guardrails/audit-log.ts:470` `appendGuardrailDecision` (validated+redacted decision seam; persistence owned by the bounded store `src/hooks/guardrails/shell-audit-store.ts:911` `appendShellAuditLineSync`, called at `audit-log.ts:557`, issue #2040) | `src/hooks/guardrails/shell-audit-store.ts:810` `readShellAuditTail` / `getShellAuditFoldedSummary` (tail-bounded, manifest-stripped); rendered by `src/services/guardrail-log-service.ts:160`. **Correction:** an earlier draft of this row cited `src/commands/archive.ts` as a reader with invented line numbers and behaviour — that file contains no reference to `shell-audit` at all, and the claim was removed (issue #2029 final-critic B-4). **Post-#2040:** the pre-store whole-file reader no longer exists. | `type` (**stripped for `shell`**) | ISO string (caller-supplied) | `swarm-shell-audit-manifest` v1 header (issue #2040) | `sessionID`, `agent`, `tool` (+ `commandHash` on typed command entries, never rendered) | **no `callID`** → cannot join to row 9 (`background-delegations.jsonl`) | via `session/` dir, finalized as a validated cut first (`close.ts` finalize stage, issue #2040) | operational | **#2040** |
| 11 | council evidence + `.swarm/council/{taskId}.rounds.jsonl` | `src/council/council-evidence-writer.ts:98` (`writeCouncilEvidence`) (evidence rewrite at `.swarm/evidence/{taskId}.json`; rounds append) | (council-consuming code paths; not itemized separately from evidence consumers) | none | `synthesis.timestamp` | none (implicit: `quorumSize` defaulted to 1 when absent, `src/council/council-evidence-writer.ts:187-188`) | `sessionId` (= `swarmId`), `roundNumber` | `taskId` only in filename on the rounds log; no `callID` | evidence: yes; `council/`: **no** | authoritative | **#2046** |
| 12 | `.swarm/archive/swarm-{ts}-{suffix}/` | `src/commands/close/archive-stage.ts:146-153` | `src/commands/close/orchestrator.ts:445-447` (`readdir` + `startsWith('swarm-')` — finalize-idempotency + reflection filename scans only; nothing re-reads bundle *contents*) | n/a | ISO in path | preserves bytes verbatim | n/a | n/a | is the archive | governed content | **#2030** |
| 13 | SQLite `memory_events` | `src/memory/sqlite-provider.ts:3847` and `:3902` (`INSERT INTO memory_events`, unchained and chained paths) | memory-provider internal readers (not itemized here — index design is #2048's scope) | `operation` column | `timestamp` column, ISO string | table has no explicit version column (SQLite `_meta` table tracks migration version 4+, not per-row) | `target_id` | no `session_id`/`task_id` column | **no** | authoritative | **#2036** (retention), #2048 (index) |
| 14 | SQLite `memory_recall_usage` | `src/memory/sqlite-provider.ts:1644` (`INSERT INTO memory_recall_usage`) | memory-provider internal readers | `bundle_id` column | `timestamp` column, ISO string | none (migration-versioned schema, not row-versioned) | `bundle_id`, `run_id` (added migration v9) | no `session_id`/`task_id` column | **no** | derived | **#2036**, #2048 |
| 15 | SQLite `memory_reward_events` | `src/memory/sqlite-provider.ts:1759` (`INSERT INTO memory_reward_events`) | memory-provider internal readers | `verdict` column | `timestamp` column, ISO string | none | `memory_id`, `run_id`, `unit_id` | no `session_id`/`task_id` column | **no** | derived | **#2036**, #2048 |
| 16 | `.swarm/pr-monitor/subscriptions.checkpoint.json` (+ bounded `subscriptions.audit.jsonl` transition tail; legacy `subscriptions.jsonl` absorbed then archived; issue #2042) | `src/background/pr-subscriptions.ts` (checkpoint writes serialized under `withEvidenceLock` on the unchanged v1 lock key; atomic tmp+rename) | background PR-monitor poller, `/swarm pr status`, session rehydration (bounded checkpoint read; lock-free; latest validated record per `correlationId` with identity re-validation) | versioned checkpoint `schemaVersion` 1 (records map + migration cursor + maintenance counters); audit line per transition `kind` | epoch-ms number | checkpoint `schemaVersion` 1 (issue #2042) | `correlationId` | no explicit `sessionID`/`taskId` columns beyond `correlationId` | not itemized as archived by `/swarm close` in the localization sweep | operational | **#2042** |
| 17 | canonical project `.swarm/knowledge-receipts-v2.jsonl` + rebuildable snapshot + numbered archive files | `src/hooks/knowledge-receipt-ledger.ts` (`commitDisplayedMembership`, `validateAndCommitTerminalBatch`, phase-close/cutover transitions) | receipt validator/tool, architect/delegate/reviewer acknowledgment paths, application and phase gates, promotion, escalation/quarantine, verdict feedback, and destructive-policy checks | versioned transition `kind` | ISO lifecycle clocks plus monotonic sequence | V2 schema + explicit cutover version | exact `trace_id` + `entry_id`, session/phase/task IDs, criticality, terminal event/source/reason, truthful promotion correlation | absent legacy membership is explicitly `legacy_unverifiable`; no synthesized join | `/swarm close` may copy for forensics but never deletes live or within-grace authority; history moves to archive files that are never deleted | authoritative | **#2031** |
| 18 | `.swarm/learning-health.json` (issue #2044) | `src/health/learning-health.ts` `persistLearningHealth` (fire-and-forget, debounced; `atomicWriteSwarmFile`) | `readLearningHealth` → `/swarm status` Learning Health section (`src/services/status-service.ts`) and `/swarm diagnose` learning-health check (`src/services/diagnose-service.ts`) — both also lazily evaluate windowed alarms | `alarm` (closed 8-family set) + `transition` | epoch-ms numbers | `schemaVersion` 1 | 16-hex salted session refs (`pseudonymousSessionRef`), model/provider identity, project refs | raw session IDs, paths, queries, prompts — deliberately never persisted (redaction by pseudonymous reference) | not itemized as archived by `/swarm close`; health artifact follows the delegation-health precedent | derived-rebuildable | **#2044** |

State classification legend: **authoritative** (the record IS the domain fact —
plan, evidence, background-delegation ownership, council verdict);
**operational** (telemetry/diagnostic signal, not a domain record);
**derived** (computed from, or a projection of, authoritative state);
**governed content** (knowledge/evidence artifacts subject to the repo's
existing knowledge-receipt and retention governance, not telemetry policy).

---

### Core events of the delegation store and of PR workflow lanes (issue #4204)

Both are core events in `.swarm/events.jsonl` (store row 4), not entries of the
telemetry catalog in section 5. Discriminator `type`, ISO string `timestamp`,
best-effort append through `appendCoreEventSync`: a failed append never fails the
operation that it reports. Consumers: none in the plugin; an operator reads them.
Retention and close handling are those of row 4.

- `background_delegations_removed` — privacy `metadata` (counts only, no ids).
  Producer: `recordRemovedDelegations` in `src/background/pending-delegations.ts`,
  once for each compaction pass that removed at least one record; a pass that
  removed none appends nothing. The pruning of closed rows above 2,048 during a
  write is not a pass and is not recorded. Fields: `removedRecords`, `keptLive`,
  `keptClosed`, `checkpointPublished` (`false` for an over-budget pass),
  `ledgerBytes`.
- `pr_workflow_lanes_still_open` — privacy `pseudonymous`. Producer:
  `reportStillOpenPrWorkflowLanes` in `src/hooks/pr-workflow-gate.ts`, after an
  abort or a completion has cleared the gate, when the rows still show an open lane
  of the session or cannot be read. Fields: `sessionID`, `mode`, `trigger`
  (`abort` | `completion`), and either `stillOpenLaneCount` with `stillOpenLanes`
  (at most 10 `correlationId` values) or `laneStateUnknown: true`; and `disclosure`,
  the text that the operator saw.

## 7. Legacy adapter rules

`src/observability/legacy.ts`, `LEGACY_ADAPTER_RULES` (exported as data, not
prose, so the CI check and the unit tests assert against the same statement of
intent the implementation follows):

1. **Preserve unknown fields.** An own key the contract does not recognize is
   kept under `legacy.extra` by reference and is never dropped.
2. **Record the source store and its schema version.** `sourceStore` names the
   file; `sourceSchemaVersion` is the version the store declares.
3. **Preserve originally reported values.** Values are aliased, never coerced,
   normalized, rounded, or re-serialized.
4. **Record timing confidence.** A time read by the writer at record time is
   `writer-clock`, never `exact`.
5. **Unknown is not zero.** The adapter lists in `legacy.unknown` every
   catalogued key the *producer* left `undefined`, and never itself defaults one
   to `0`, `""`, `false`, or `null`. The guarantee stops at the adapter
   boundary: a producer that pre-coerces its own defaults defeats it, because
   the adapter only ever sees the coerced value. The known instance is
   `delegation_end` (`src/telemetry.ts` `delegationEnd`). Before issue #2789 it
   coerced token axes with `?? 0`; it now emits held-null token axes
   (`?? null`, matching `cost_usd`) and `?? 'unavailable'` for `cost_source` —
   so its token fields still never appear in `legacy.unknown` (null is a
   present value, not `undefined`). There, `cost_source: 'unavailable'` is the
   field that keeps absence recoverable.
6. **Missing lineage stays missing.** An absent correlation ID stays
   `undefined` and is never synthesized to make a join succeed.
7. **Never drop unrecognized fields.** No allowlist filter is applied to the
   payload on the way through.

Two details worth stating explicitly because they are easy to get wrong by
analogy with other schema-versioning code in this repo:

- **`sourceSchemaVersion: null` means "this store does not version its
  records" — it does NOT mean version zero.** `.swarm/telemetry.jsonl` carries
  no version field at all; recording that absence as `0` would fabricate a
  fact the store never stated. `null` is a distinct value from `0` on the wire
  and in every consumer that checks it.
- **Missing lineage remains explicitly missing.** `legacy.unknown` lists the
  producer's known keys that were absent or `undefined` on the actual payload
  (`KNOWN_TELEMETRY_KEYS[kind]` in `legacy.ts:61-212`, derived from the emit
  call sites in source, not from captured output — a captured line
  under-reports a producer's key set because `JSON.stringify` elides
  `undefined` values). Nothing is ever backfilled to close a gap in
  `legacy.unknown`.

---

## 8. Sampling and bounded cardinality

`src/observability/sampling.ts`.

**Sampling** (`shouldSample(traceId, rate)`) is deterministic on the trace id:
the **last 8 hex characters** of `traceId` are read as an unsigned integer and
compared against `rate * 0xffffffff`. The same trace therefore samples
identically in every process, on every host, and across restarts — no shared
state, no RNG, no coordination. Fail-open by construction: every unusable input
(non-finite rate, malformed or short trace id) returns `true`, because dropping
an event for a malformed id would lose data silently, which is exactly the
failure mode this contract exists to prevent. `DEFAULT_SAMPLE_RATE = 1`
(sample everything) — this PR introduces no dropping.

> **Caveat — trace-coherent sampling is VACUOUS in this system today.**
> `createObservation` mints a **fresh** `traceId` per event, with `links: []`
> and no `parentSpanId`, so every event is its own single-span trace. At a rate
> below 1 the decision is therefore independent **per event**, not per logical
> trace — a trace never spans two events, so nothing can be kept whole or torn
> apart. Trace continuation (propagating one trace id across the events that
> belong together) is **#2047**'s work; only then does the determinism above
> buy a real property rather than a latent one. Nothing is dropped today
> regardless, because `DEFAULT_SAMPLE_RATE = 1`.

**Bounded cardinality** (`METRIC_LABEL_ALLOWLIST`, `assertBoundedCardinality`):
the only permitted metric labels today are `kind`, `category`, `severity`,
`outcome_status`, `cost_source`, `privacy_class`, `runtime`, `os`, `provider`,
`sampled` — a small, enumerable set that cannot grow with traffic.
`assertBoundedCardinality` additionally rejects any label matching an
identifier suffix (`/id$/i`) or a high-cardinality shape prefix
(`path|file|dir|repo|repository|user|session|task|trace|span`), or containing
`/`.

> **The rule: IDs, paths, users, tasks, and repositories belong in traces and
> logs, not metric labels.** A single unbounded label multiplies the
> time-series count by its cardinality and can take a metrics backend down;
> the trace already carries that detail, keyed to the same event.

---

## 9. OTel mapping pin

`src/observability/otel-mapping.ts` is a **pure lookup table** — no
OpenTelemetry SDK dependency. Its live runtime consumer is the opt-in exporter
`src/observability/otlp-exporter.ts` (**#2485**). It maps envelope paths onto
two external vocabularies:

- `OTEL_GENAI_ATTRIBUTES` — OpenTelemetry GenAI semantic conventions, pinned at
  `OTEL_GENAI_MAPPING_VERSION = '1.29.0'`.
- `OPENINFERENCE_ATTRIBUTES` — OpenInference specification attributes, pinned
  at `OPENINFERENCE_MAPPING_VERSION = '0.1.14'`.

> **Both versions are pinned SEPARATELY from `OBSERVABILITY_SCHEMA_VERSION`
> (`src/observability/envelope.ts:21`).** This is the whole point of issue
> #2029 item 6: the GenAI and OpenInference conventions are external,
> still-unstable vocabularies. If they were versioned together with the
> internal envelope shape, an upstream rename would force a bump of the
> internal domain-state version and every consumer would be told the domain
> shape changed when nothing about the domain actually changed. **External
> convention churn must never change internal domain state.**

`mappingForEntry('none')` returns an empty, frozen table rather than
`undefined` — `'none'` is a real, recorded decision ("this kind has no
external equivalent"), not a missing value, so a consumer never has to
distinguish "no mapping" from "not asked." Since **#2485** these tables have a
live runtime consumer — the opt-in exporter `src/observability/otlp-exporter.ts`
— and they remain consumable as data by the static contract check and this
document.

---

## 10. Known contract gaps found while building this

These are **findings recorded while building the catalog and the matrix**, not
bugs fixed in this PR. Each already has a named downstream owner in the
sequence #2030–#2051.

- **The `event:` vs `type:` discriminator split in `.swarm/events.jsonl`.**
  `src/context/role-filter.ts` and `src/tools/phase-complete.ts` write `event:`; `src/hooks/curator.ts` and `src/hooks/full-auto-intercept.ts`
  write `type:` — the split exists *within a single file*. A generic
  consumer must check both keys or silently miss records. **RESOLVED for
  #2039**: the split is deliberately PRESERVED (normalizing discriminators
  would break every existing consumer and archive), but all producers now
  append through the single `appendCoreEventSync` seam
  (`src/events/core-events.ts`), the store manifest carries a schema version,
  and bounded seam reads are manifest-stripped — new consumers must use the
  seam's read/authority APIs rather than parsing the file directly
  (enforced by `scripts/check-core-events-usage.ts`).
- **Eight of ten named legacy stores have no schema version at all.** Only
  `knowledge-events.jsonl` (`schema_version`, default 1) and
  `background-delegations.jsonl` (`schemaVersion` 1\|2\|3) version their
  records; `.swarm/telemetry.jsonl`, `.swarm/context-telemetry.jsonl`,
  `.swarm/skill-usage.jsonl`, `.swarm/events.jsonl`,
  `knowledge-application.jsonl`, task-scoped trajectory, session-scoped
  trajectory, and `shell-audit.jsonl` cannot express "this record was written
  by an older writer." See §6 rows 1–4, 6–8, 10.
- **Epoch-ms vs ISO clock split.** `background-delegations.jsonl` stores
  `createdAt`/`updatedAt`/`completedAt` as epoch-ms **numbers**; every other
  inventoried JSONL store uses ISO-8601 **strings**. Joining across them
  requires a per-store conversion that no shared code owns today.
- **`phase_complete`, `auto_oversight`, and `context_filtered` carry no
  `sessionID`.** Verified at `src/tools/phase-complete.ts:2092-2100`,
  `src/hooks/full-auto-intercept.ts:283-293`, and
  `src/context/role-filter.ts:151-158`. Not backfilled here: issue #2029 item
  2 forbids manufacturing an ID to make a join succeed, and item 4 says
  missing lineage remains explicitly missing.
- **The guardrail audit log has no `callID`.** `src/hooks/guardrails/audit-log.ts:60-131`
  has no field matching the `callID` that `background-delegations.jsonl` uses
  as its join key (`src/background/pending-delegations.ts:568`), so a guardrail decision
  cannot be joined to the delegation it occurred inside. See §6 row 10.
- **`TrajectoryEntry` is declared twice, and the two declarations have
  drifted.** `src/hooks/trajectory-logger.ts:45-64` requires `tool`,
  `args_summary`, and `elapsed_ms`, and has a `verdict` field.
  `src/prm/types.ts:39-69` makes those three fields optional and has **no**
  `verdict` field. An earlier exploration lane's claim that the two
  declarations were identical was independently re-checked and refuted during the #2029
  investigation.
- **`truncateTrajectoryIfNeeded` was a dead helper — since removed.** At
  the time of #2029 it had no non-test caller. Issue #2041 removed it
  (see the NOTE in `src/prm/__tests__/trajectory-store.test.ts:289`); disk
  bounding is now enforced by the production append path
  (`appendTrajectoryEntry`, `src/prm/trajectory-store.ts:639`).

---

## Related

- `docs/evidence-and-telemetry.md` — the user-facing description of the
  evidence and telemetry systems this contract formalizes the producer side of.
- `docs/engineering-invariants.md` — the invariant this PR establishes (search
  for issue #2029).
- The #2029 release note (a pending fragment, consumed at release time) and
  the #2029 investigation trail are not retained in the repository; the
  GitHub issue #2029 is the durable reference.
