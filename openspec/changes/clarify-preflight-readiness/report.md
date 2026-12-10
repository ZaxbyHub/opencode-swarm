# Make preflight actionable before planning

## Symptom

Preflight failed before the tap had a Swarm plan. It reported six secret matches across three copies of the same two script comments and required a phase coverage report despite separately saying there was no plan to check.

## Environment

This is a preflight result from the tap’s local OpenCode 2 session `Brew manage MCP servers`, not a shell guard denial. The repository had an effective OpenSpec projection and no native Swarm spec.

## Reproduction Steps

1. In a repository with an effective OpenSpec projection and no Swarm plan, call `swarm_command({command: 'preflight'})`.
2. For the scan leg, use an isolated fixture with two benign comment matches reproduced inside nested linked worktrees; use the tool’s result metadata, not matched values.

The original session records the following preflight excerpts:

```text
Secrets check failed: Found 6 secret(s): 0 critical, 3 high
No plan found to check evidence against
Requirement coverage report missing but effective spec exists
```

`swarm_command({command: 'sdd status', args: ['--json']})` in that session reported `provider: openspec_projection`, `swSpecExists: false`, and `openSpecExists: true`. A subsequent repository-scoped `secretscan` grouped its six hits under the root, `.claude/worktrees/`, and `.worktrees/`. The root paths were `scripts/tap-auto-update.sh:34` and `scripts/test-bump-formula.sh:9`. Two line-number-only `sed` probes confirmed both are shell comments; `cmp -s` returned zero for each root file against each nested copy (four comparisons). This does not establish that comments in general are safe to ignore.

## Expected vs Actual

**Expected:** Preflight distinguishes pre-plan readiness from execution readiness, says what must happen next, and reports scan findings from a clearly defined scope without counting nested-worktree copies as separate blockers for the selected checkout.

**Actual:** Preflight made both findings blocking. Whether the coverage check was meant as an execution-only gate is a contract question, not inferred from the error alone.
