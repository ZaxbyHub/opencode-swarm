---
issue: 3957
---

# Gate dispatch records and self-referential pin checks (#3957, #3956)

## What changed

- Gate roles use the host's dedicated role agent type for each gate. The skill text is host-neutral: ZCode's `swarm-plan-critic`, `swarm-reviewer`, `swarm-critic`, and `swarm-counsel` are named only as the ZCode defaults. Any other agent type is a disclosed substitute, and the gate artifact records the actual orchestrator dispatch.
- New `3.1.0` traces carry an orchestrator-written dispatch record (`dispatch: subagent_type=<type> invocation=<id>`) for the plan critic, implementation reviewer, and final critic. Validation requires exactly one valid record, a type that is not deny-listed, and either the type mapped to that gate or any other type with a non-empty fenced `## Delegation failure` disclosure. `3.0.0` traces enforce no dispatch record and only warn that enforcement is not enabled, but `trace-check.sh phase 0` still validates a present `gate-types:` line on `3.0.0`.
- An optional `state.md` line, `gate-types: plan-critic=<type> implementation-review=<type> final-critic=<type>`, names the host's gate types for one trace. It must name all three gates exactly once. Without it, `trace-check.sh` uses the ZCode defaults. `trace-init.sh` seeds the line as an HTML comment, which the validator ignores. `trace-check.sh phase 0` reports the line as rule `state-gate-types`, and a malformed line also fails every `3.1.0` dispatch check.
- The `gate-types:` line is set in Phase 0 before the first gate dispatch and never names the implementer's agent type. Under `3.1.0`, the orchestrator binds the effective value into the Reviewed section of `06-critic-review.md` at Phase 3 as one line, `gate-types: <state.md value>` or `gate-types: absent`. `trace-check.sh` phases 3, 4.5, and 4.6 and `release-review` fail rule `gate-types-binding` when that line is missing, duplicated, misplaced, or malformed, or when the current `state.md` value differs from it, so a `gate-types:` line added or edited after `06-critic-review.md` is saved with its binding fails every later gate. The plan-critic gate's own type is bound only when `06-critic-review.md` is saved, after the plan critic returns, so the binding protects the implementation-review and final-critic types ahead of their dispatch but cannot prevent a plan-critic type declared after the fact. Upgrading a trace from `3.0.0` to `3.1.0` after Phase 3 is unsupported: its `06-critic-review.md` has no binding, and adding one late protects nothing. Limitation: a coordinated rewrite of both `state.md` and `06-critic-review.md` is not detectable, because the trace directory keeps no history. `3.0.0` and legacy traces skip the rule.
- `trace-check.sh` emits `WARN dispatch-same-type-fallback` (never a failure) when the implementation review and final critic both ran on a substitute of the same type, and `trace-check.sh phase 0` emits `WARN gate-types-same-type` (never a failure) when `gate-types:` maps `implementation-review` and `final-critic` to the same type.
- The orchestrating-subagents skill states the model rule for gate roles: where the harness routes models per subagent, a gate role never runs on the implementer's model; where it cannot, every role shares the session model, the gate artifact discloses that shared model, and fresh context plus a distinct role type are the independence that remains. The issue-tracer skill states the same rule.
- `general`, `general-purpose`, `explore`, and `Explore` are never accepted as gate types, either in `gate-types:` or in a dispatch record, even with a disclosure.
- Under `3.1.0`, self-pass cannot produce the independent dispatch record and is not a passing fallback; self-pass remains available only to `3.0.0` traces.
- The acceptance-check reference adds a checklist of seven self-referential pin bypass classes from #3956: glob entries, array spreads, duplicate same-name keys, plugin `config()` hooks, `test.dir`, narrowed `include`, and guards that exclude only the pin.

## Rollback

Downgrade the traces first, then revert. A revert that lands first makes the old validator reject every `3.1.0` trace before any command runs, regardless of its phase, until each `state.md` is edited. Roll back in this order:

1. Set `protocol: 3.0.0` in `state.md` for every `3.1.0` trace that may still be validated, whatever its phase. The current validator accepts `3.0.0` with a `WARN`.
2. Under each trace's gate table, record one line: `rollback-downgrade: <ISO date> protocol 3.1.0 -> 3.0.0 ahead of the revert of the dispatch-record change; dispatch records on this trace are no longer enforced`.
3. Disclose in the same place that dispatch records remain in the artifacts but are no longer checked, while gate rows recorded before the revert remain valid. Also disclose that any gate passed after the downgrade was either re-run with an independent subagent or recorded as self-pass without a claim of independent validation.
4. Land the revert of the dispatch-record change.

The cost is loss of dispatch-record enforcement for every downgraded trace. Protocol `3.0.0` also re-legitimizes self-pass (`critic-gate.md`), so a gate that `3.1.0` would have rejected can pass on a downgraded trace. A downgraded trace must not reach a gate pass through self-pass: re-run such gates with an independent subagent, or record them as self-pass and do not claim independent validation.

## Measurement note

The #3956 baseline records five anchor emissions before the first passing gate and three self-referential classes discovered after freeze 3. No saving is claimed until a qualifying future trace completes.
