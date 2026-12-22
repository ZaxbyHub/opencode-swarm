# zmem-closeout skill for cloud and store-less sessions

## What changed

- Adds the repo-internal skill `.claude/skills/zmem-closeout/SKILL.md`. It runs the zmem memory closeout in sessions that cannot reach the zmem store, such as Claude Code cloud sessions and project PR-review threads.
- The skill applies the same capture bar as the local zmem `closeout`, then delivers a portable JSON harvest (pasted, written to `zmem-harvest/<id>.json`, and attached to the thread) for a later `/zmem:ingest-harvest` on the machine that owns the store.
- The skill never creates or writes a store in the cloud container.

## Why

The `swarm-pr-feedback` closeout step names `zmem:closeout` and `closeout-remote`. Both are zmem plugin skills. Anthropic-hosted cloud sessions skip a repository's `extraKnownMarketplaces` and do not install a project-only `enabledPlugins` entry, so neither skill ever loaded in PR-review threads and the closeout was silently skipped. A plain `.claude/skills/` skill is the one route that loads in those sessions.

## Migration steps

No repository migration is required. Cloud and review sessions start from the default branch, so the skill is available after this merges. A session on a store-owning machine keeps using the zmem plugin `closeout`.

## Breaking changes

None.

## Known caveats

The skill is a vendored copy of zmem `skills/closeout-remote` plus the cloud delivery rules. The zmem repository is the source; refresh this copy when that skill changes. Ingestion stays a separate step: a delivered harvest is not stored until `/zmem:ingest-harvest` runs against it.
