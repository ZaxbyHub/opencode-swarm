---
issue: 3957
---

# Gate dispatch records and self-referential pin checks (#3957, #3956)

## What changed

- Gate roles are pinned to the dedicated `swarm-plan-critic`, `swarm-reviewer`, and `swarm-critic` agent types. `general-purpose` remains available only as a disclosed fallback; the gate artifact records the actual orchestrator dispatch.
- New `3.1.0` traces carry an orchestrator-written dispatch record (`dispatch: subagent_type=<type> invocation=<id>`) for the plan critic, implementation reviewer, and final critic. Validation requires exactly one valid record and either the type mapped to that gate or a valid delegation-failure disclosure. `3.0.0` traces are unchanged apart from a warning that dispatch-record enforcement is not enabled.
- Under `3.1.0`, self-pass cannot produce the independent dispatch record and is not a passing fallback; self-pass remains available only to `3.0.0` traces.
- The acceptance-check reference adds a checklist of seven self-referential pin bypass classes from #3956: glob entries, array spreads, duplicate same-name keys, plugin `config()` hooks, `test.dir`, narrowed `include`, and guards that exclude only the pin.

## Rollback

A bare revert makes the old validator reject every `3.1.0` trace before any command runs, regardless of its phase. Roll back in this order:

1. Revert the dispatch-record change.
2. Before any `trace-check.sh` run, set `protocol: 3.0.0` in `state.md` for every `3.1.0` trace that may still be validated, whatever its phase.
3. Under each trace's gate table, record one line: `rollback-downgrade: <ISO date> protocol 3.1.0 -> 3.0.0 after the revert of the dispatch-record change; dispatch records on this trace are no longer enforced`.
4. Disclose in the same place that dispatch records remain in the artifacts but are no longer checked, while gate rows recorded before the revert remain valid.

The cost is loss of dispatch-record enforcement for every downgraded trace.

## Measurement note

The #3956 baseline records five anchor emissions before the first passing gate and three self-referential classes discovered after freeze 3. No saving is claimed until a qualifying future trace completes.
