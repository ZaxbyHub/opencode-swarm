<!-- If this PR resolves an issue, replace this line with: Closes #<issue-number>  (it must be the first line of the body; CI only warns if it is missing). -->

<!--
The pr-standards CI check requires these three headings, spelled exactly like this,
each on its own line, in this order: Summary, then Invariant audit, then Test plan.
Do not rename, reorder, or delete them.
-->

## Summary

<!-- 1-3 bullets: what changed and why. Link related issues/PRs. -->

-

## Invariant audit

<!--
Required on every PR. List all 12 invariants from AGENTS.md (see "Invariant audit required in PRs"
and docs/engineering-invariants.md). Format (source of truth: .claude/skills/commit-pr/SKILL.md):
  - N (<name>): touched / not touched - <evidence>
Replace each "<evidence>" with concrete evidence (command + output, a proving test, a grep, or a spec
citation) and choose "touched" or "not touched". "Looks fine" is not evidence.
Delete this comment once filled in.
-->

- 1 (plugin init): touched / not touched - <evidence>
- 2 (runtime portability): touched / not touched - <evidence>
- 3 (subprocesses): touched / not touched - <evidence>
- 4 (.swarm containment): touched / not touched - <evidence>
- 5 (plan durability): touched / not touched - <evidence>
- 6 (test_runner safety): touched / not touched - <evidence>
- 7 (test writing): touched / not touched - <evidence>
- 8 (session state): touched / not touched - <evidence>
- 9 (guardrails/retry): touched / not touched - <evidence>
- 10 (chat/system msg): touched / not touched - <evidence>
- 11 (tool registration): touched / not touched - <evidence>
- 12 (release/cache): touched / not touched - <evidence>

## Test plan

<!--
The exact commands you ran and their results (typecheck, biome ci, the relevant tests, build/smoke if applicable).
Anything you did not validate must be explicitly justified here.
-->

- [ ]
