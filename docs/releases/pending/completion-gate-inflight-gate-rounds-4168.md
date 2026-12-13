# Running reviewer/TE rounds keep their tools when the completion gate arms mid-round

## What

The `tests_run` completion gate no longer blocks the tool calls of a gate
round that is still running for the awaiting task. When every required gate
has bound evidence, `canRunWhileTaskAwaitsCompletion` now additionally
allows calls whose calling session is an ACTIVE (non-terminal) gate-agent
delegation record for exactly that task (reviewer, test_engineer, critic
family, docs, designer, explorer, sme). The caller is resolved against the
decision-grade delegation store read (`readDelegationsDetailedForDecisions`),
which fails closed on uncertainty; a terminal record loses the exemption.

## Why

The 2026-11-25 guard half allows DISPATCHING a gate agent for a gate the
awaiting task has not bound yet — but it had no exemption for an
already-dispatched, in-flight round. When a PARALLEL receipt from one gate
round completes the required set mid-round, the gate arms and the OTHER
round's own tools are denied: in the field (2026-12-12, task 3.6.1, route
2×R+2×TE), the T1 pass receipt armed the gate and the still-running T2
round's `shell`, `swarm_command`, and `knowledge_receipt` calls were all
rejected with `TASK_COMPLETION_GATE_VIOLATION`, cutting the test engineer's
protocol short mid-route. The allowance's own dispatch had become a trap.

An active gate-agent round for the awaiting task is finishing work on that
task — the same rationale the dispatch allowance states, extended to the
round's own tool calls.

## Caveats

- Coder rounds are NOT gate agents and stay fully blocked — the completion
  gate's post-verification mutation prohibition is untouched, and gate
  agents' writes remain policed by the scope guard independently.
- The architect read-race facet from the same field series (an inspection
  shell denied in a race with a parallel completion call) is documented in
  #4168 but deliberately not addressed: the gate judges tool names and
  cannot inspect a shell call's read-only intent; that race self-resolves
  through call sequencing.
- Callers that do not pass a session id (legacy call sites) keep the exact
  pre-change verdicts.
