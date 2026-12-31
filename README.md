<div align="center">

# OpenCode Swarm

Reviewed, tested code from OpenCode, one gated task at a time.

[![npm version](https://img.shields.io/npm/v/opencode-swarm?color=brightgreen&label=npm)](https://www.npmjs.com/package/opencode-swarm)
[![npm downloads](https://img.shields.io/npm/dm/opencode-swarm?label=downloads)](https://www.npmjs.com/package/opencode-swarm)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/ZaxbyHub/opencode-swarm/actions/workflows/ci.yml/badge.svg)](https://github.com/ZaxbyHub/opencode-swarm/actions/workflows/ci.yml)

[Website](https://swarmai.site/) · [Docs](docs/index.md) · [Getting Started](docs/getting-started.md) · [Configuration](docs/configuration.md) · [Architecture](docs/architecture.md)

</div>

OpenCode Swarm is a plugin for [OpenCode](https://opencode.ai). An architect agent plans the work and delegates each task to specialized agents.

## Why Swarm

- **Separate agents write and review.** One agent writes the code, a different agent reviews it, and a test engineer writes and runs the tests.
- **A task is done only when review and tests pass.** Each gate result is recorded as evidence you can inspect with `/swarm evidence`.
- **Work is resumable.** Plans, evidence, and context live in `.swarm/`, so a later session picks up where the last one stopped.

## Quick start

1. Install the plugin:

   ```bash
   bunx opencode-swarm install
   ```

   Or with npm: `npm install -g opencode-swarm && opencode-swarm install`.

2. Run `opencode` in your project and check that a Swarm architect is selected in the agent picker.

3. Describe a task, for example:

   ```text
   Build me a JWT auth helper with tests.
   ```

Follow progress with `/swarm status` and inspect test and review results with `/swarm evidence`. Requirements: Bun 1.3.13 or newer, or Node.js 22.13 or newer, and OpenCode 1.x (1.18.29 or newer recommended) or 2.x; see [Host support](docs/installation.md#host-support).

> [!IMPORTANT]
> If an agent other than the Swarm architect is active, the Swarm gates, reviewers, and test agents are bypassed.

<details>
<summary>What the installer does</summary>

- Registers the plugin in the OpenCode config.
- Disables OpenCode's native `explore` and `general` agents.
- Creates the global plugin config at `$XDG_CONFIG_HOME/opencode/opencode-swarm.json` (`~/.config/opencode/opencode-swarm.json` when `XDG_CONFIG_HOME` is unset) if it is missing. A project-level `.opencode/opencode-swarm.json` is optional: create it only to override the global config for one project.
- Selects the Swarm architect automatically on fresh installs (`auto_select_architect: true`). Otherwise, select it in the OpenCode agent or mode picker. The architect coordinates the other agents, so you never switch between them yourself.

To check the install, run `/swarm agents` to list the registered agents and `/swarm diagnose` for a health check. [Getting Started](docs/getting-started.md) walks through a first run in about 15 minutes, including troubleshooting.

</details>

This is `/swarm status` from a real two-phase run on this repository, trimmed to the lines below. The current-phase line is left out because its status label can show a completed phase as pending (a phase stored with the `completed` or `closed` status), and the cost, learning-health, and cohort lines are left out because they contain non-ASCII characters.

```text
## Swarm Status

**Tasks**: 5/5 complete
**Agents**: 21 registered

**Decision drift detected**: 3 stale, 1 contradictory decisions. See .swarm/context.md.
```

## Example workflow

You say:

```text
Build me a JWT auth system.
```

Swarm then:

1. Asks clarifying questions if the request is ambiguous.
2. Scans the codebase to see what already exists.
3. Consults the SME agent when domain knowledge is needed, and caches the guidance in `.swarm/context.md`.
4. Writes a phased implementation plan.
5. Sends the plan through the critic before any code is written.
6. Runs each task through the QA pipeline. Tasks whose declared scopes are disjoint can run concurrently in isolated worktrees; otherwise tasks run one at a time:
   - The coder writes the code.
   - Automated checks run.
   - The reviewer checks correctness.
   - The test engineer writes and runs tests.
   - The architect runs a regression sweep.
   - Failures loop back to the coder with structured feedback.
7. After each phase, updates docs and writes a retrospective.

If `.swarm/` already exists, the architect resumes from it instead of repeating discovery.

## Features

- **Gated pipeline.** Each task is reviewed and tested before it counts as done, and phase completion has its own gates ([Quality gates](#quality-gates)).
- **Security checks per task.** SAST, secret scanning, and dependency audit run as tool steps, plus shell write detection and per-role file authority ([shell write detection](docs/shell-write-detection.md)).
- **Execution modes.** Balanced, Turbo, Lean Turbo, Full-Auto, and opt-in Epic Mode for running independent tasks in parallel ([Execution modes](#execution-modes)).
- **Whole-diff review.** `/swarm review` reviews the working tree or a range in a fresh read-only session and records structured findings as evidence ([`auto_review`](docs/configuration.md#auto_review)).
- **Any OpenCode model.** Set a model per agent, including free OpenCode Zen models such as `opencode/big-pickle` that need no API key ([Models](#models)).

<details>
<summary>More features</summary>

- Knowledge and memory: lessons are kept per project and can be promoted across projects ([knowledge](docs/knowledge.md), [memory](docs/memory.md)).
- General Council: advisory agents (`council_generalist`, `council_skeptic`, `council_domain_expert`) that discuss a question, optionally on different models and with web search through Tavily, Brave Search, SpecStream, SearchApi, or the keyless Keenable provider ([council docs](docs/council/README.md)). Web search calls external APIs only when you enable it and supply a key, except the keyless Keenable provider.
- Deep dive: a read-only codebase audit with parallel explorers ([`/swarm deep-dive`](docs/commands.md)).
- Skills: generated skills ([skills](docs/skills.md)), external skill curation ([configuration](docs/configuration.md#external-skills-curation-pipeline)), and governed optimizers for skills and the harness ([skill optimizer](docs/skill-optimizer.md), [harness optimizer](docs/harness-optimizer.md)).
- Forges: GitHub and GitLab pull request review, feedback, and CI monitoring through `gh` and `glab` ([`/swarm pr-review`](docs/commands.md), [GitLab CLI](docs/configuration.md#gitlab-cli-glab)).
- PR monitor: opt-in background polling of subscribed pull requests ([configuration](docs/configuration.md#pr-monitor)).
- GitHub Action: the `swarm-implement.yml` workflow runs the gated implementation pipeline for an issue labeled `swarm:implement`, or from `workflow_dispatch` with an issue reference ([CI docs](docs/ci.md#gated-github-action-swarm-implement)).
- Process remediation (PRM): detects repetition loops, ping-pong between agents, expansion drift, stuck failing tests, and context thrashing, and escalates from an advisory to a hard stop ([PRM](docs/configuration.md#prm)).
- Context management: a context budget guard, a compact plan cursor, tool output truncation, and summarization of large outputs ([context budget](docs/configuration.md#context-budget-context_budget)).
- Languages: 13 language profiles in three tiers, with tree-sitter parse validation ([supported languages](docs/adding-a-language.md#supported-languages)).

</details>

## Execution modes

| Mode | What it does | When to use |
|------|--------------|-------------|
| Balanced (default) | Runs every gate. | Everyday development. |
| Turbo | Skips the phase-level `phase_complete` gates and the todo gate; per-task QA still runs ([details](docs/modes.md#turbo)). | Fast iteration on non-critical code. |
| Lean Turbo | Runs non-conflicting tasks as parallel lanes, configured under `turbo.lean.*`. | Phases with many independent tasks. |
| Full-Auto | Applies a deterministic permission policy and sends risky actions to `critic_oversight`. | Unattended runs. |
| Epic (opt-in) | Runs one plan as an epic, issuing each phase as parallel waves of tasks with disjoint scopes. | Large plans with many independent tasks. |

Session modes are switched per session: `/swarm turbo [on|off]`, `/swarm full-auto [on|off]`, or `/swarm epic start|close` (Epic Mode needs `epic.mode.enabled: true`). The persistent project mode is set with the `execution_mode` config key (`strict`, `balanced`, or `fast`). See [docs/modes.md](docs/modes.md) for how the modes combine and for Full-Auto's fail-closed behavior.

## Commands

```text
/swarm help [command]      List commands, or show help for one command
/swarm status              Current phase and task
/swarm show-plan [N]       Full plan, or one phase
/swarm agents              Registered agents and their models
/swarm diagnose            Health check
/swarm evidence [task]     Test and review results
/swarm review              Whole-diff review of the working tree or a range
/swarm epic status         Open epic, current wave, landing state (Epic Mode)
/swarm reset --confirm     Clear Swarm state
```

Nine subcommands share names with Claude Code built-in slash commands, such as `/plan`, `/reset`, and `/status`. In a host that also loads Claude Code commands, the bare form runs a different command, which can be destructive, so always type `/swarm <command>`. `/swarm help` marks these nine with a warning. See [Claude Code command conflicts](docs/commands.md#claude-code-command-conflicts). The full reference is [docs/commands.md](docs/commands.md), generated from `src/commands/registry.ts`.

## Agents

The architect delegates to the agents below. `/swarm agents` lists the ones registered in your session. The designer, the design-doc author, and the council agents are registered only when `ui_review.enabled`, `design_docs.enabled`, or `council.general.enabled` is set.

<details>
<summary>All agents (26)</summary>

| Agent | Role |
|-------|------|
| `architect` | Plans the work, delegates tasks, and enforces the gates. |
| `explorer` | Scans the codebase and reports facts. |
| `coder` | Implements one task. |
| `reviewer` | Checks a change for correctness and vulnerabilities. Also reviews a whole phase under Epic Mode. |
| `test_engineer` | Writes and runs tests, including adversarial tests. |
| `critic` | Reviews the plan before implementation. Also challenges a whole phase under Epic Mode. |
| `critic_finding_validator` | Confirms or disproves candidate review findings in a fresh context. |
| `critic_oversight` | Acts as the quality gate in Full-Auto mode. |
| `critic_sounding_board` | Pushes back on the architect's reasoning before escalation. |
| `critic_drift_verifier` | Checks that each task in a completed phase was implemented as specified. |
| `critic_hallucination_verifier` | Checks that referenced APIs exist. |
| `critic_architecture_supervisor` | Reviews a phase's compressed summaries for system-level inconsistencies. |
| `sme` | Gives domain-specific technical guidance. |
| `researcher` | Gathers and cites information from the web, GitHub, documentation, and code search. Read-only. |
| `docs` | Updates documentation to match the implementation. |
| `docs_design` | Generates and maintains language-agnostic design documents. |
| `designer` | Writes UI design specifications. |
| `curator_init` | Consolidates prior session knowledge into a briefing at session start. |
| `curator_phase` | Consolidates a completed phase into a digest. |
| `curator_postmortem` | Writes a project post-mortem from `.swarm/` evidence. |
| `curator_consolidation` | Distills clusters of episodic memory into durable facts. |
| `council_generalist` | Gives a broad, synthesizing view in the General Council. |
| `council_skeptic` | Stress-tests assumptions in the General Council. |
| `council_domain_expert` | Gives a technically deep, domain-specific view in the General Council. |
| `skill_improver` | Reviews knowledge, skills, the spec, and the architect prompt, and proposes improvements. |
| `spec_writer` | Produces or revises `.swarm/spec.md`. |

</details>

## Quality gates

These tools check each task locally. No Docker is required.

| Tool | Description |
|------|-------------|
| `syntax_check` | Tree-sitter parse validation across the configured languages. |
| `placeholder_scan` | Finds TODOs, FIXMEs, stubs, and placeholder text. |
| `sast_scan` | Offline static security analysis; uses Semgrep as well when it is on PATH. |
| `sbom_generate` | Generates a CycloneDX dependency inventory. |
| `build_check` | Runs the project's native build and typecheck commands. |
| `quality_budget` | Enforces complexity, duplication, and test-ratio limits. |
| `pre_check_batch` | Runs lint, secret scan, SAST, and the quality budget in parallel. |
| `mutation_test` | Opt-in mutation-testing gate that measures the test kill rate. |
| `phase_complete` | Commits a phase only when every applicable gate still passes. |
| `epic_phase_review` | Epic Mode: requires an approved phase reviewer and phase critic before `phase_complete`. |

The full tool contracts are in [architecture](docs/architecture.md#gate-and-workflow-tool-contracts). Enable or tune a gate under `gates.*`; see [installation](docs/installation.md#disabling-gates).

## Models

Swarm works with any provider that OpenCode supports. On OpenCode 1 the architect's model is chosen in the OpenCode UI; on OpenCode 2 an explicit `agents.<name>.model` pin for a primary (including the architect) is registered as `Agent.Info.model`. Set any agent's model under `agents.<name>.model` in `opencode-swarm.json`. OpenCode Zen models such as `opencode/big-pickle` need no API key. A different model for the reviewer than for the coder helps, because the two models have different blind spots. See the [minimal example](docs/configuration.md#minimal-example), [model IDs by provider](docs/configuration.md#model-ids-by-provider), and [`fallback_models`](docs/configuration.md#model-preflight--configured-enabled-resolved-and-fallback-selections-issue-2680).

## Upgrading

OpenCode caches plugins and does not fetch a newer version from npm when it restarts. Run `bunx opencode-swarm update` to refresh the cache (or `bunx opencode-swarm install` for a full reinstall that re-asserts the config), then restart OpenCode. `/swarm diagnose` shows the running version and the latest version on npm. See [Upgrading and the plugin cache](docs/installation.md#upgrading-and-the-plugin-cache).

## Going deeper

- [Configuration](docs/configuration.md): config file locations, [model IDs by provider](docs/configuration.md#model-ids-by-provider), [disabling agents](docs/configuration.md#disabling-agents), and a [full example](docs/configuration.md#full-example).
- [Guardrails](docs/configuration.md#guardrails-core-limits-guardrails) and [file authority](docs/configuration.md#file-authority-defaults-authority): per-role limits and write rules.
- [Shell write detection](docs/shell-write-detection.md): what shell writes are detected and blocked.
- Context management: [context budget](docs/configuration.md#context-budget-context_budget), [plan cursor](docs/configuration.md#plan-cursor-plan_cursor), [tool output truncation](docs/configuration.md#tool-output-truncation-tool_output), and [summaries](docs/configuration.md#summaries-summaries).
- [Automation](docs/configuration.md#automation-automation): background automation modes and capability flags.
- [What Swarm stores in `.swarm/`](docs/getting-started.md#what-success-looks-like) and [plan durability and file locking](docs/plan-durability.md).
- [Modes guide](docs/modes.md), [Commands reference](docs/commands.md), and [Planning guide](docs/planning.md).
- [Supported languages](docs/adding-a-language.md#supported-languages) and [adding a language](docs/adding-a-language.md).
- [Architecture](docs/architecture.md) (including [mode detection](docs/architecture.md#mode-detection-v613)) and [Design rationale](docs/design-rationale.md).
- [Troubleshooting and recovery](docs/troubleshooting/recovery-guide.md).
- [Epic Mode maintainer guide](src/epic/README.md), [Contributing](contributing.md), and [Testing](TESTING.md). Run the unit suite with `bun run test:unit:ci`, not a bare `bun test`.
- [Documentation index](docs/index.md): everything else.

## Contributors

Thank you to everyone who has contributed to OpenCode Swarm. Below is a selection of code contributors. The full list is in [docs/credits.md](docs/credits.md).

- [@stockh0lm](https://github.com/stockh0lm): background coder settlement and scope-binding fixes ([#3921](https://github.com/ZaxbyHub/opencode-swarm/pull/3921), [#3968](https://github.com/ZaxbyHub/opencode-swarm/pull/3968), [#4032](https://github.com/ZaxbyHub/opencode-swarm/pull/4032)), Stage B route and gate-receipt wedges ([#3919](https://github.com/ZaxbyHub/opencode-swarm/pull/3919), [#4014](https://github.com/ZaxbyHub/opencode-swarm/pull/4014)), and async subagent lifecycle repairs ([#3922](https://github.com/ZaxbyHub/opencode-swarm/pull/3922)).
- [@thehaven](https://github.com/thehaven): scope-binding admission-map age cap ([#3890](https://github.com/ZaxbyHub/opencode-swarm/pull/3890)), OpenCode 2 host fixes including lane sessions and Full-Auto support ([#3559](https://github.com/ZaxbyHub/opencode-swarm/pull/3559), [#3447](https://github.com/ZaxbyHub/opencode-swarm/pull/3447)), and sandbox and guardrail fixes ([#3465](https://github.com/ZaxbyHub/opencode-swarm/pull/3465), [#3368](https://github.com/ZaxbyHub/opencode-swarm/pull/3368)).
- [@acd17sk](https://github.com/acd17sk): epic mode v2 with plan-bound epics and gate-enforced waves ([#3066](https://github.com/ZaxbyHub/opencode-swarm/pull/3066)), turbo check fixes and Stage B rule docs ([#3638](https://github.com/ZaxbyHub/opencode-swarm/pull/3638), [#3633](https://github.com/ZaxbyHub/opencode-swarm/pull/3633)), and plugin runtime hardening ([#3146](https://github.com/ZaxbyHub/opencode-swarm/pull/3146)).
- [@CrystalMethod](https://github.com/CrystalMethod): first-class Java backend with symbols routing ([#2914](https://github.com/ZaxbyHub/opencode-swarm/pull/2914)) and Maven and Gradle test-runner target fixes ([#3021](https://github.com/ZaxbyHub/opencode-swarm/pull/3021), [#3073](https://github.com/ZaxbyHub/opencode-swarm/pull/3073)).
- [@celsopitta](https://github.com/celsopitta): Linux sandbox read-only workspace mount and nested bwrap refusal ([#3059](https://github.com/ZaxbyHub/opencode-swarm/pull/3059)), and `/dev/null` redirect handling in guardrails ([#3058](https://github.com/ZaxbyHub/opencode-swarm/pull/3058)).
- [@deuriib](https://github.com/deuriib): configurable per-agent file write authority rules ([#378](https://github.com/ZaxbyHub/opencode-swarm/pull/378)) and glob pattern support for file authority ([#437](https://github.com/ZaxbyHub/opencode-swarm/pull/437)).
- [@mattv8](https://github.com/mattv8): restored the native `apply_patch` tool name ([#1511](https://github.com/ZaxbyHub/opencode-swarm/pull/1511)) and linked advisory lane sessions to their parent ([#1567](https://github.com/ZaxbyHub/opencode-swarm/pull/1567)).
- [@KGKallasmaa](https://github.com/KGKallasmaa): Keenable as an optional council web search provider ([#3753](https://github.com/ZaxbyHub/opencode-swarm/pull/3753)).
- [@MonolithBeta](https://github.com/MonolithBeta): task-gate evidence keyed by plan identity ([#3468](https://github.com/ZaxbyHub/opencode-swarm/pull/3468)).
- [@XGGMasterX](https://github.com/XGGMasterX): own-key lookups for web-fetch entities, lean-turbo scopes and concurrency presets ([#3433](https://github.com/ZaxbyHub/opencode-swarm/pull/3433)).
- [@IvanWeissVanDerPol](https://github.com/IvanWeissVanDerPol): fixed the `knowledge_recall` boolean enum that broke Gemini API providers ([#2354](https://github.com/ZaxbyHub/opencode-swarm/pull/2354)).

Issue reporters: [@suse-coder](https://github.com/suse-coder), [@thehaven](https://github.com/thehaven), [@CrystalMethod](https://github.com/CrystalMethod), [@dalemarchand](https://github.com/dalemarchand), [@TommyC81](https://github.com/TommyC81), [@woss](https://github.com/woss), [@skerit](https://github.com/skerit), [@lordvandal76](https://github.com/lordvandal76), [@Moeinich](https://github.com/Moeinich), [@andrewjfiore](https://github.com/andrewjfiore).

## License

MIT. See [LICENSE](LICENSE).
