# Restore bundled workflows before entering a mode

## Symptom

The installed Swarm CLI announces SPECIFY, but the architect has no workflow to load. The tap session also could not find the DISCOVER and PLAN workflows. This blocks the reported specification/planning workflow; it does not establish a general host outage.

## Environment

Homebrew `opencode-plugin-swarm` 7.206.2 (`opencode-swarm --version` → `7.206.2`). The tap incident is recorded in the local OpenCode 2 session titled `Brew manage MCP servers`; the source checkout exhibited the same symptom when invoked through that installed CLI. The tap’s `.swarm` removal/reset was reported, not repeated during review.

## Reproduction Steps

From the source checkout, invoke the installed CLI, then read the destination:

```text
$ opencode-swarm run specify 'Check bundled-workflow readiness'
[MODE: SPECIFY] Check bundled-workflow readiness
$ ls -1 .swarm/bundled-skills
session-retrospective
```

In the tap’s logged session, `opencode-swarm run specify` also emitted `[MODE: SPECIFY]`; subsequent reads could not find the bundled workflows. The local command reproduction did not need to reset or delete live state.

## Expected vs Actual

**Expected:** Before a mode is announced, its private runtime workflow is readable in the target worktree. If it cannot be supplied, the caller gets a bounded diagnostic instead of an unusable mode signal.

**Actual:** SPECIFY emitted a mode signal even though `specify/SKILL.md` was absent. DISCOVER and PLAN files were absent too; their command entry points were not freshly exercised.
