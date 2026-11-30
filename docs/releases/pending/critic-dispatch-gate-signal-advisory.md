# A critic dispatch without the plan-gate signal now warns at dispatch time

## What happened

The `critic_pre_plan` gate only auto-records an APPROVED verdict from a
critic dispatch that carries the explicit plan-gate signal (`critic-gate` in
the prompt; audit P2-1 — only an explicit plan-gate dispatch may auto-record,
and without the signal there is no pre-execution baseline to bind, P1-6.3).
That boundary is correct. But an architect who dispatches a genuine plan
re-review WITHOUT the signal (field: a cycle-2 "Re-review the revised plan…
Verify both fixes" prompt; the critic returned VERDICT: APPROVED /
CONFIDENCE: HIGH) learned that the verdict would not release the gate only
when the coder delegation failed with `PLAN_CRITIC_GATE_VIOLATION` — after
the verdict was already delivered — and had to escape via the audited manual
`approve_plan_critic` override (issue #2012 silent-loss class, 7th
documented field instance).

## What changed

At dispatch time (`toolBefore`), when the delegation target is a critic, the
prompt carries no plan-gate signal, and the `critic_pre_plan` gate is
effectively REQUIRED for the plan (profile + session ratchet, same resolution
the coder-dispatch gate uses), the gate now pushes a non-blocking advisory
naming the consequence and both remedies: re-dispatch with the plan-gate
signal for an auto-recorded review, or call `approve_plan_critic` after a
genuine approval. The advisory is skipped when a recorded critic-approved
snapshot already covers the current plan (coder delegation would pass in that
state). The advisory itself never blocks the dispatch (fail-open; later
dispatch gates still apply as before) and the recording conditions are
untouched — the advisory only closes the diagnosis gap while the choice is
still cheap.
