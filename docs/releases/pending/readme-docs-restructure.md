# README restructure and documentation corrections

## What changed

- `README.md` is restructured from about 1370 lines to about 535. It keeps the install steps, the example workflow, the execution modes, the command summary, the agent table, the provider formats and the advanced topics, each as a short summary with a link to the full reference. The unchecked comparison table, the 30-second demo, version tags and issue-number history are removed.
- Detail that was only in the README moved into the docs first:
  - `docs/shell-write-detection.md` (new): what shell write detection finds, which destructive commands are blocked, and how scope bindings persist across processes. It is linked from `docs/index.md`.
  - `docs/plan-durability.md`: a new "Plan file locking" section.
  - `docs/architecture.md`: a new "Gate and workflow tool contracts" section.
  - `docs/configuration.md`: context budget scoring and guard behavior, external skill validation and its limits, file authority defaults per role, plan cursor and tool output truncation details.
  - `docs/installation.md`: a new "Upgrading and the plugin cache" section listing the cache locations.
  - `docs/skills.md`: the `skill_retire` tool and the retirement and cleanup rules.
- Facts corrected while moving them. The README and docs now state:
  - the per-role guardrail limits;
  - where declared scopes are stored (`.swarm/swarm.db`, with `.swarm/scopes/` holding derived files);
  - the agent roster from `ALL_AGENT_NAMES`;
  - that `hybrid` and `auto` automation modes behave the same;
  - that Turbo and Lean Turbo do not combine with an open epic;
  - the test command `bun run test:unit:ci`.
- `docs/modes.md`: `/swarm turbo lean on` starts Lean Turbo without any config. `turbo.strategy` only changes what a bare `/swarm turbo on` does.
- `AGENTS.md` and both `engineering-conventions` skill copies (`.claude/skills` and `.opencode/skills`): the `## Invariant audit` section is required on every PR. PR Standards enforces this on every PR except those opened by bots and Copilot.
- `docs/credits.md`: adds stockh0lm, Specstreamai and jseiden12, moves thehaven to second in the reporters list, and describes #3633 as the docs change it was.

## Why

The README had grown to the point that it repeated the docs, carried claims nobody had checked against the code, and contradicted itself in places (for example on Lean Turbo and epics, and on who holds a plan lock). Short sections with links keep one source of truth per topic. The invariant audit wording matched neither the PR Standards check nor the commit-pr skill.

## Migration

No migration. Documentation only: no configuration key, command, tool or runtime behavior changes.

## Known caveats

None.
