# fix(background): live-child stale-sweep guard, durable advisory delivery channel, gate workspace scope

Consumer field incident 2026-12-03 (session 4cf2e1b2, post-#4014 deployment) — three
root causes identified from the swarm.db delegation ledger, the session export, the
host-side session store, and telemetry; each fix is regression-pinned with executed
falsification (test fails on the pre-fix tree).

## 1. The stale sweep terminalized a subagent that was still working

The 30-minute liveness sweep flipped a running 3.22 coder to `stale` at the
31-minute mark while the child was actively producing host-side messages
(verified in the host session store: continuous messages from dispatch through
11 minutes past the flip; the settlement then stranded and Stage B blocked).
The child-activity guard (task 2.15) existed, but the only OpenCode 2.3
envelopes that prove a native child is alive — `session.tool.progress` and the
subagent `session.inbox.enqueued` idle-round notices — carry the PARENT's
sessionID at the payload top level and name the child only under metadata, so
the child's registry entry was never fed and the guard fail-opened.

- `noteChildActivityFromEnvelope` now also extracts the child id from those
  envelopes (`metadata.sessionID` / `item.payload.metadata.childID`) and notes
  the child's activity; a terminal child notice clears its open-tool window
  (`session_end`). The parent-attributed note is unchanged; malformed
  envelopes remain inert (the pump never breaks).

## 2. Durable background advisories were never delivered to the incident session

Every durable advisory for the architect main session (including the #4014
stale reason+remedy notices) sat at `state=pending` forever: the delivery
vehicle pushed them onto the parent session's `pendingAdvisoryMessages` and
relied on the guardrails architect drain, which requires an in-memory
`agentSessions` entry AND an architect-classified session. The incident
session (a v2-host main session whose seeding events were never observed by
the plugin process — zero `session_started`/`agent_activated` telemetry across
three serve generations) had neither; the parent only learned of lost verdicts
by polling `check_gate_status`.

- The durable advisory transform now injects the prepared advisories DIRECTLY
  into the request (own `swarm-guidance:background-advisories` carrier, same
  `[ADVISORIES]` block format the ack parser commits) — independent of session
  state, session identity, and architect classification. The delivered-check,
  in-place rollback (#1619), and the reflect-back ack boundary are unchanged.
- The session-queue pushes of advisoryInbox/closeoutAdvisories messages are
  removed (`deliverAdvisoryToSession`, the legacy-transfer replacement, and
  the sounding-board/pipeline fast paths) so the durable channel delivers
  exactly once. The `[PLAN CRITIC]` operational warning keeps its queue-only
  best-effort channel (it has no durable slot).

## 3. Sweep-flipped terminals published the bare "failed."

The stale-sweep advisory said `coder task 3.22 failed.` / `test_engineer task
3.21 failed.` — no reason, no remedy (the #4014 enrichment only covered the
freshness pre-flip arm). `failedTerminalAdvisoryOutcome` now names the liveness
reason stored in the typed terminal (`lane presumed stale after …`) and the
re-dispatch remedy for `stale` terminals; `error`/`cancelled` keep their
historical one-word labels.

## 4. Stage-B gates without a declared coder scope reviewed the whole tree

Parallel Stage-B gate dispatches recorded `workspace.scope` = the bare task id
(`"3.17"`, `"3.21"`) whenever the architect session carried no live declared
coder scope. `deriveScopeFiles` drops bare task ids, so the freshness
comparison fell back to the strict whole-tree legs — and the gates' own/sibling
scratch probes flipped fresh verdicts stale (observed: the 3.17 morning
reviewer ×2 + TE triple-stale on a dirtyHash drift with an unchanged gitHead,
with `changedFileHashes` captured for nothing). `resolveGateWorkspaceScope`
now resolves: declared coder scope → the gate prompt's FILE: directives (the
files under review, parenthetical annotations tolerated, malformed lines
skipped in observe mode) → the bare task id (historical fail-closed fallback,
unchanged).
