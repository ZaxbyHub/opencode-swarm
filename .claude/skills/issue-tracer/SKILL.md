---
name: issue-tracer
description: >
  Use when asked to trace, investigate, root-cause, reproduce, plan, fix,
  resolve, close, or prepare a PR for an issue, bug report, defect, regression,
  failing test, or confusing runtime behavior. This Claude Code adapter
  delegates to the canonical protocol at .opencode, which owns the
  Full-Resolution Contract, reproduction, reasoning-guided localization,
  no-gap fix planning, recurrence-class eradication, independent critic and
  implementation review, and PR-ready closure.
metadata:
  version: 3.2.0
  audience: swarm-plugin
---

# Issue Tracer

Follow the canonical workflow at `../../../.opencode/skills/issue-tracer/SKILL.md` as the canonical workflow contract.

## Claude Code Tools

- File-edit: `Edit`, `Write`, `MultiEdit`. Tasklist: `TodoWrite`. Web: `WebFetch`, `WebSearch`.
- Search: `Grep`, `Glob`, `Read`. Subagent: `Agent` (legacy alias `Task`). Bash: for scripts/git.

## Gates and Delegation

Plan critic (Phase 3), implementation review (Phase 4.5), and final critic (Phase 4.6) run via `Agent` subagent tool using each gate's dedicated role type: the trace's `gate-types:` line in `state.md`, or the defaults (in ZCode, `swarm-plan-critic`, `swarm-reviewer`, and `swarm-critic`). When the session's roster lacks those defaults, declare the role types it does have in `gate-types:`; `general`, `general-purpose`, `explore`, and `Explore` are never gate types under `3.1.0` and later. The orchestrator writes each dispatch record from its own call. Receive only diff and artifacts from the canonical protocol's `.opencode/skills/issue-tracer/references/critic-gate.md`. Under protocol `3.1.0` and later, the self-pass fallback cannot carry a record and cannot pass; it remains available to `3.0.0` traces only. With no independent subagent available on `3.1.0` and later, stop and record why in `state.md`. A failed `general-purpose` attempt is never recorded as the producer of an artifact it did not produce.

## Scripts and Publication

Trace directory created by `.opencode/skills/issue-tracer/scripts/trace-init.sh <issue-slug>` (from repo root). Deferred-work gate: `.opencode/skills/issue-tracer/scripts/scan-deferred.sh`. Publication via `.claude/skills/commit-pr/SKILL.md` only when user asks to commit/push/open PR.
