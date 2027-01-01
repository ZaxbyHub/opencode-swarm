# Configuration

Swarm supports both global and per-project configuration.

## Config file locations

Global config:

```text
~/.config/opencode/opencode-swarm.json
```

The global config and the custom prompts directory (`opencode-swarm/`) live in
`$XDG_CONFIG_HOME/opencode` when `XDG_CONFIG_HOME` is set, otherwise
`~/.config/opencode`. `OPENCODE_CONFIG_DIR` does not move them: it makes OpenCode
also read its own config (including `opencode.json`) from that directory, so with it set,
`bunx opencode-swarm install` writes `opencode.json` to that directory and
`opencode-swarm.json` plus `opencode-swarm/` to the XDG directory above.

Project config:

```text
.opencode/opencode-swarm.json
```

Project config merges over global config. The project config file is **opt-in** — the installer and plugin startup never create it. Add it manually only when a project needs to override the global config.

Both locations support a `"$schema"` key pointing at the JSON Schema shipped with the
plugin, which gives supporting editors validation and autocomplete for every
configuration key:

```json
{
  "$schema": "https://unpkg.com/opencode-swarm/opencode-swarm.schema.json"
}
```

The URL above is the canonical always-latest form. Config files created by the plugin
(project init, CLI install) write the same URL pinned to the plugin version that authored
the file (e.g. `https://unpkg.com/opencode-swarm@7.158.1/opencode-swarm.schema.json`) so
validation matches the installed version; both forms resolve to the same published file.
To adopt the reference in an existing config, add the `$schema` line shown above as the
first key. `"$schema"` is pure metadata and is ignored at runtime.

## Environment variables

Most behavior is controlled by `opencode-swarm.json`. Environment variables are reserved for credentials, diagnostics, CI bypasses, advanced backend selection, and a process-wide SDD provider override.

| Variable | Used by | Description |
|---|---|---|
| `TAVILY_API_KEY` | General Council web search | Tavily credential used when `council.general.searchApiKey` is unset and `searchProvider` is `tavily`. |
| `BRAVE_SEARCH_API_KEY` | General Council web search | Brave Search credential used when `council.general.searchApiKey` is unset and `searchProvider` is `brave`. |
| `KEENABLE_API_KEY` | General Council web search | Optional Keenable credential, the only source of the Keenable key (`council.general.searchApiKey` is never forwarded to Keenable). Blank or whitespace-only values count as unset. Without it, requests use Keenable's keyless public endpoint. See the Privacy note under `council.general`. |
| `SPECSTREAM_API_KEY` | General Council web search | Required when `council.general.searchProvider` is `specstream`, and the only source of the SpecStream key (`council.general.searchApiKey` is never forwarded to SpecStream). Blank or whitespace-only values count as unset; without it the provider reports a missing key and sends nothing. |
| `SEARCHAPI_API_KEY` | General Council web search | Required when `council.general.searchProvider` is `searchapi`, and the only source of the SearchApi key (`council.general.searchApiKey` is never forwarded to SearchApi). Blank or whitespace-only values count as unset; without it the provider reports a missing key and sends nothing. |
| `OPENCODE_SWARM_DEBUG=1` | Debug logger | Enables debug-gated log output. Keep disabled for normal use. |
| `OPENCODE_SWARM_VERSION_BANNER=1` | Startup version banner | Restores the raw stderr `[opencode-swarm] running vX.Y.Z` startup line (default off; the banner otherwise appears only under `OPENCODE_SWARM_DEBUG=1`, in the debug logger's stdout output). Use for headless/CLI stale-cache diagnosis — identifying which cached plugin version actually loaded (issue #2236). The raw stderr leg is off by default because the TUI renders plugin stderr as an overlay (issue #3405). |
| `DEBUG_SWARM=1` | Startup and hook diagnostics | Enables additional startup, hook, and plan-manager diagnostics. Keep disabled unless debugging plugin behavior. |
| `OPENCODE_SWARM_ID` | Diagnose service | Identifies the active swarm in diagnostic checks; `/swarm diagnose` reports mismatches between this value and local plan state. |
| `SWARM_LANG_BACKEND=legacy` | `test_runner` | Opts out of the dispatch language backend. Dispatch is the default. |
| `SWARM_ALLOW_FULL_SUITE=1` | `test_runner` | Allows `scope: "all"` in the tool. Interactive repo validation should still use shell commands from `TESTING.md`. |
| `SWARM_SKIP_SPEC_GATE=1` | `save_plan` tests/CI | Bypasses the spec gate. Use only for tests or tightly scoped CI fixtures. |
| `SWARM_SKIP_GATE_SELECTION=1` | `save_plan` tests/CI | Bypasses QA-gate selection validation. Use only for tests or tightly scoped CI fixtures. |
| `SWARM_ALLOW_HUMAN_ONLY_CLI=1` | `bunx opencode-swarm run` | Lets your own automation run human-only and restricted commands without a terminal. Set it only in a script or CI job that you start. It has no effect in a shell that carries the agent mark (see `SWARM_AGENT_SHELL`; on OpenCode 1 restart OpenCode after an update). The guard refuses the agent commands that it can read as setting it. |
| `SWARM_AGENT_SHELL` | `bunx opencode-swarm run` | Do not set this yourself. The plugin sets it on agent shell commands (OpenCode 1). The plugin and the CLI also set it on the processes they start that can run project code (tests, builds, audits, Git hooks). When it is present, even empty, the CLI refuses human-only and restricted commands, also in a terminal and with `SWARM_ALLOW_HUMAN_ONLY_CLI=1`. A non-empty `OPENCODE_SESSION_ID`, which OpenCode 2 sets on agent shell commands, has the same effect. If the CLI refuses your own command, run it in a separate terminal that no agent started. |
| `SWARM_SDD_SOURCE` | SDD resolver (`readEffectiveSpecSync`, `/swarm sdd`) | Selects the SDD provider (`openspec`, `speckit` or `swarm`; case-insensitive) when no `--source` is passed. Overrides `sdd.source` in the config; a native `.swarm/spec.md` still wins. Process-wide: it applies to every repository the process works in, so prefer the per-project `sdd.source` key for pinning. An unrecognized value is reported once in `/swarm diagnose` and ignored. |

## Minimal example

```json
{
  "agents": {
    "coder": { "model": "opencode/nemotron-3.5-lightning-free" },
    "reviewer": { "model": "opencode/big-pickle" }
  }
}
```

You only need to define the agents you want to override.

> If `architect` is not set explicitly, it inherits the currently selected OpenCode UI model.

## Model IDs by provider

Swarm works with any provider that OpenCode supports. Model IDs change over time, so check your provider's current list; the IDs on this page are examples. OpenCode Zen models such as `opencode/big-pickle` need no API key.

| Provider | Format | Example |
|----------|--------|---------|
| OpenCode Zen | `opencode/<model>` | `opencode/big-pickle` |
| Anthropic | `anthropic/<model>` | `anthropic/claude-sonnet-4-20250514` |
| Google | `google/<model>` | `google/gemini-2.5-flash` |
| Z.ai | `zai-coding-plan/<model>` | `zai-coding-plan/<model>` |
| MiniMax | `minimax-coding-plan/<model>` | `minimax-coding-plan/<model>` |
| Kimi | `kimi-for-coding/<model>` | `kimi-for-coding/<model>` |

The architect's model is chosen in the OpenCode UI on OpenCode 1 hosts; on OpenCode 2 a **mappable** explicit `agents.<role>.model` pin (a `provider/model` value) for a primary agent (including the architect) is registered as `Agent.Info.model`, while an unmappable one (a bare model id, or an empty half) gets the bounded operator warning instead, and an unpinned primary stays UI-controlled. For the other roles, using a different model for the reviewer than for the coder helps, because the two models have different blind spots. To switch models on transient errors, set `fallback_models` per agent; see [Model preflight](#model-preflight--configured-enabled-resolved-and-fallback-selections-issue-2680).

## Disabling agents

To remove an agent from the roster, set `disabled: true`:

```json
{
  "agents": {
    "sme": { "disabled": true },
    "designer": { "disabled": true }
  }
}
```

Do not disable `reviewer` or `test_engineer` in a normal setup. On the standard path, `update_task_status` does not mark a coder task complete until both gates pass, and `phase_complete.required_agents` requires both by default; a change proven to touch only `.md` files still needs the reviewer but not the test_engineer, and the other exceptions (a phase whose `required_agents` omits the reviewer, council mode, `external_git` and read-only tasks) are listed in [Balanced mode](modes.md#balanced-default). `guardrails.qa_gates.require_reviewer_test_engineer: false` only removes the missing-delegation warnings from the architect's prompt; it does not lift these gates.

## Full example

The model IDs below are examples; use IDs from your own providers.

```json
{
  "agents": {
    "coder": { "model": "anthropic/claude-sonnet-4-20250514", "fallback_models": ["google/gemini-2.5-flash"] },
    "explorer": { "model": "google/gemini-2.5-flash" },
    "reviewer": { "model": "google/gemini-2.5-flash", "fallback_models": ["opencode/big-pickle"] }
  },
  "guardrails": {
    "profiles": {
      "coder": { "max_tool_calls": 500 }
    }
  },
  "authority": {
    "enabled": true,
    "rules": {
      "coder": {
        "allowedPrefix": ["src/", "lib/"],
        "blockedPrefix": [".swarm/"],
        "blockedZones": ["generated"]
      }
    }
  },
  "review_passes": {
    "always_security_review": false,
    "security_globs": ["**/*auth*", "**/*crypto*", "**/*session*"]
  },
  "epic": {
    "mode": { "enabled": false },
    "cochange": { "enabled": false }
  }
}
```

<!-- opencode-swarm: begin generated top-level-config-keys (regenerate: bun run scripts/generate-config-schema.ts) -->

## Top-level configuration keys

Generated from `PluginConfigSchema` (`src/config/schema.ts`) - do not edit inside the markers. Regenerate with `bun run scripts/generate-config-schema.ts`. See also the topic sections below and the shipped JSON Schema (`opencode-swarm.schema.json`, referenced via `$schema` for editor validation).

| Key | Type | Default | Description | Consumed by |
| --- | ---- | ------- | ----------- | ----------- |
| `$schema` | string | — | JSON Schema URL for editor validation/autocomplete of this file (issue #1663). Ignored at runtime; malformed values are ignored too. | src/services/config-doctor.ts:validateConfigKey |
| `config_format_version` | integer | 1 | Config format version for the migration table. Increment when fields are deprecated. Distinct from knowledge.schema_version. | src/services/config-doctor.ts:validateConfigKey (+1) |
| `preset` | enum(default \| conservative) | — | Defaults profile: "default" applies the governed v8 defaults; "conservative" restores the pre-flip (v7) defaults for every flipped surface (#2504). | src/commands/council.ts:parseArgs (+3) |
| `agents` | record<string, object> | — | Per-agent overrides keyed by agent name for the default swarm (e.g. "architect", "coder"). Multi-swarm setups configure agents under swarms.<id>.agents instead. | src/agents/index.ts:_swarmAgentsMap (+1) |
| `default_agent` | string | — | Agent set as the primary mode. Omitted: every generated *_architect is primary. Exact generated name (e.g. "local_architect"): only that agent. Base role name (e.g. "coder"): every generated agent with that base role. Unknown strings warn once and fall back to architect primaries. | src/agents/index.ts:getAgentConfigs (+2) |
| `auto_select_architect` | boolean \| string | — | Auto-select the swarm architect for new sessions instead of OpenCode built-ins. Omitted or false: manual selection (omitted behaves as false). true: enable auto-select and disable built-in build/plan agents. "<architect_name>" (e.g. "mega_architect"): enable targeting one architect in multi-swarm setups. | src/index.ts:initializeOpenCodeSwarm (+1) |
| `swarms` | record<string, object> | — | Multiple swarms keyed by swarm ID (no underscores allowed). Only a swarm keyed "default" gets unprefixed agent names; agents of every other swarm are prefixed with its ID (for example local_architect). | src/agents/index.ts:createAgents (+3) |
| `max_iterations` | number | 5 | Maximum pipeline iterations per task (1-10). | src/index.ts:initializeOpenCodeSwarm (+1) |
| `pipeline` | object | — | Pipeline stage/model settings. | src/hooks/system-enhancer.ts:createSystemEnhancerHook (+3) |
| `phase_complete` | object | — | Phase-completion gate settings. | src/index.ts:initializeOpenCodeSwarm (+3) |
| `qa_retry_limit` | number | 3 | Maximum QA retry rounds per task (1-10). | src/agents/index.ts:createSwarmAgents (+1) |
| `execution_mode` | enum(strict \| balanced \| fast) | "balanced" | Performance mode controlling optional hook execution overhead: "strict", "balanced", or "fast". | src/agents/architect.ts:createArchitectAgent (+3) |
| `inject_phase_reminders` | boolean | true | Inject phase reminder directives during execution. | src/hooks/pipeline-tracker.ts:createPipelineTrackerHook (+1) |
| `hooks` | object | — | Hook subsystem toggles and settings. | src/commands/registry.ts:handlePrFeedbackCommandWithTransition (+3) |
| `pr_review_resilience` | object (strict) | — | PR review base-wave staged canary/fanout resilience settings. | src/tools/dispatch-lanes.ts:executeDispatchLanesAsync (+1) |
| `review_routing` | object (strict) | — | Semantic review routing receipt enforcement for Stage B (default on; set enforce_receipts=false only as a one-release rollback). | src/background/stage-b-gates.ts:ingestBackgroundStageBCompletion (+3) |
| `lane_liveness_watchdog` | object (strict) | {} | Lane liveness watchdog (default on; set enabled=false to opt out): execution deadline and stall escalation for PR workflow lanes. | src/commands/registry.ts:handlePrFeedbackCommandWithTransition (+3) |
| `dispatch_protection` | object (strict) | — | Dispatch protection: action-local spawn-failure circuit breaker and token-bucket rate limiting for native task delegations. | src/index.ts:initializeOpenCodeSwarm (+1) |
| `pr_review_legacy_transcript_compatibility` | boolean | — | Deprecated migration-only opt-in for transcript-row PR-review base and micro discovery lanes. | src/tools/dispatch-lanes.ts:launchAsyncLane (+1) |
| `gates` | object | — | Quality gate configuration (v6.9 anti-slop features). | src/config/loader.ts:sanitizeGatesConfig (+2) |
| `context_budget` | object | — | Context budget thresholds. | src/hooks/context-budget.ts:createContextBudgetHandler (+3) |
| `pricing` | object | — | Token/cost estimation fallback table. Provider-reported cost wins when present; entries only estimate from usage tokens when reports omit cost. | src/background/delegation-lifecycle.ts:emitDelegationCostObservation (+3) |
| `guardrails` | object | — | Loop containment and safety guardrails: tool-call caps, denial tracking, destructive-command blocking, shell audit. | src/config/loader.ts:buildConfigWithMeta (+3) |
| `watchdog` | object | — | Scope-guard and delegation-ledger watchdog settings. | src/hooks/pr-workflow-gate.ts:evaluateLaneLivenessWatchdogEscalation (+2) |
| `self_review` | object | — | Advisory self-review after coder delegation. | src/index.ts:initializeOpenCodeSwarm (+1) |
| `auto_review` | object | — | Opt-in execution-diff review by the reviewer model in a fresh ephemeral session at task/phase boundaries. | src/agents/index.ts:createSwarmAgents (+3) |
| `tool_filter` | object | — | Controls which plugin tools each agent is allowed to use; enforced through host-side per-agent permission denies (issue #2528). enabled: false lifts the plugin-tool allow-list but keeps each role's read-only write-family floor. | src/agents/index.ts:getAgentConfigs (+2) |
| `authority` | object | — | Per-agent file write authority rules. | src/hooks/delegation-gate/worktree-isolation.ts:maybeSelectRecoverableAuthority (+3) |
| `plan_cursor` | object | — | Compressed plan summary injection settings. | src/hooks/system-enhancer.ts:createSystemEnhancerHook (+1) |
| `context_map` | object | — | Context Map (issue #1104, FR-006) — opt-in. | src/hooks/context-capsule-inject.ts:createContextCapsuleInjectHook (+2) |
| `repo_graph` | object | {} | Repository dependency-graph settings (builder excludes, incremental refresh). Nested defaults materialize when the whole section is omitted. | src/evaluation/retrieval-quality.ts:materializeDisposableWorkspace (+3) |
| `evidence` | object | — | Evidence retention and storage settings. | src/background/candidate-parser.ts:parseText (+3) |
| `summaries` | object | — | Summary generation settings. | src/commands/close/orchestrator.ts:handleCloseCommand (+2) |
| `retention` | object | {} | Retention sweep settings (issue #2483). | src/commands/close/orchestrator.ts:handleCloseCommand (+3) |
| `review_passes` | object | — | Dual-pass security review settings. | src/hooks/system-enhancer.ts:createSystemEnhancerHook (+1) |
| `adversarial_detection` | object | — | Same-model adversarial checker detection settings. | src/hooks/system-enhancer.ts:createSystemEnhancerHook (+1) |
| `adversarial_testing` | object | { … } | Cross-model adversarial testing settings. | src/agents/index.ts:createSwarmAgents (+1) |
| `integration_analysis` | object | — | Integration analysis settings. | src/hooks/system-enhancer.ts:createSystemEnhancerHook (+1) |
| `docs` | object | — | Documentation synthesizer (docs agent) settings. | src/hooks/system-enhancer.ts:createSystemEnhancerHook (+1) |
| `design_docs` | object | — | Structured design-doc generation (issue #1080, docs_design agent) — opt-in. | src/agents/index.ts:createSwarmAgents (+3) |
| `speckit_checkoff` | object | — | Spec-Kit tasks.md check-off round trip (issue #2501) — opt-in, never on by default. | src/sdd/speckit-checkoff.ts:maybePropagateSpeckitCheckoff (+1) |
| `sdd` | object | — | Spec-driven-development (SDD) provider selection. `sdd.source` (openspec \| speckit \| swarm) disambiguates a repo that has both openspec/ and .specify/ without passing --source. The SWARM_SDD_SOURCE environment variable overrides it; --source overrides both. | src/config/loader.ts:readSddSourceSetting (+1) |
| `git` | object | — | Git executable resolution override (issue #2236 hardening). | src/config/loader.ts:exposedGitBinary |
| `ui_review` | object | — | UI/UX review (designer agent) settings. | src/agents/index.ts:createSwarmAgents (+3) |
| `compaction_advisory` | object | — | Compaction advisory settings. | src/hooks/system-enhancer.ts:createSystemEnhancerHook (+1) |
| `lint` | object | — | Lint gate settings. | src/agents/project-context.ts:selectLintCommand (+3) |
| `secretscan` | object | — | Secret scanning settings. | src/hooks/system-enhancer.ts:createSystemEnhancerHook (+2) |
| `checkpoint` | object (strict) | — | Checkpoint settings. | src/background/delegation-health.ts:writeDelegationHealthArtifact (+3) |
| `apply_patch` | object (strict) | — | Apply-patch opt-in fuzzy matching fallback (issue #1718). | src/tools/apply-patch.ts:isUnsupportedPatchFormat (+1) |
| `automation` | object | — | Background automation mode and per-feature toggles (v6.7 background-first rollout). | src/hooks/system-enhancer.ts:createSystemEnhancerHook (+3) |
| `knowledge` | object | — | Two-tier cross-project knowledge base (v6.17). | src/commands/close/orchestrator.ts:handleCloseCommand (+3) |
| `memory` | object | — | Swarm memory substrate — disabled by default so existing flows are unchanged. | src/agents/index.ts:createSwarmAgents (+4) |
| `forge` | object | — | Forge provider (GitHub/GitLab) selection for PR/issue workflows (issue #2733). Ambiguous git remotes (mixed providers, unrecognized self-hosted hosts, or no remote) fail closed and require an explicit selection; forge.base_url passes through the same HTTPS-only / non-private / ASCII-host guards as every forge URL and is never a trust whitelist; combining base_url with provider "github" is rejected as a configuration conflict. | src/providers/forge-provider.ts:resolveForgeContextFromPluginConfig |
| `observability` | object | — | Observability options — remote OTLP/OpenInference export is opt-in and disabled by default (issue #2485). | src/index.ts:initializeOpenCodeSwarm (+1) |
| `learning` | object | — | Learning subsystem: real-time admission, PRM persistence, dedup sweep (issue #1821). | src/hooks/knowledge-dedup-sweep.ts:sweepActiveNearDuplicates (+3) |
| `consensus` | object | — | Consensus mining over completed run evidence (issue #1821). | src/tools/consensus-mine.ts:consensus_mine (+1) |
| `curator` | object | — | Phase context consolidation and drift detection. | src/hooks/phase-monitor.ts:createPhaseMonitorHook (+1) |
| `architectural_supervision` | object | — | Hierarchical summary review (issue #893). | src/agents/index.ts:createSwarmAgents (+3) |
| `knowledge_application` | object | — | Knowledge-application contract (v2): warn or enforce modes, ack tracking. | src/index.ts:initializeOpenCodeSwarm (+1) |
| `skillPropagation` | object | — | Skill propagation gate/injection settings. | src/index.ts:initializeOpenCodeSwarm (+1) |
| `skill_improver` | object | — | Low-frequency, expensive-model skill improvement loop (issue #629, v2). | src/commands/close/finalize-stage.ts:runFinalizeStage (+3) |
| `harness_evolution` | object (strict) | — | Declarative, non-executing HarnessOpt mutation policy (issue #1825). | src/commands/harness.ts:getHarnessConfig (+1) |
| `harness_opt` | object (strict) | — | Governed HarnessOpt optimization capstone (issue #2503). Disabled by default; /swarm harness-opt run requires enabled: true plus --confirm. | src/commands/harness-opt.ts:readHarnessOptConfigFromProject (+1) |
| `spec_writer` | object | — | Spec writer agent (v2) — independent model for .swarm/spec.md authorship. | src/tools/spec-write.ts:MAX_SPEC_BYTES |
| `tool_output` | object | — | Tool output truncation settings (enable/disable, max lines, per-tool overrides). | src/index.ts:initializeOpenCodeSwarm (+1) |
| `slop_detector` | object | — | Slop detector settings (v6.29). | src/index.ts:initializeOpenCodeSwarm (+1) |
| `todo_gate` | object | — | TODO gate (v6.32): warn or block on new high-priority TODOs (FIXME/HACK/XXX). | src/tools/check-gate-status.ts:readEvidenceFile (+2) |
| `incremental_verify` | object | — | Incremental verification settings (v6.29). | src/index.ts:initializeOpenCodeSwarm (+1) |
| `compaction_service` | object | — | Compaction service settings (v6.29). | src/index.ts:initializeOpenCodeSwarm (+1) |
| `prm` | object | — | PRM (Process Remediation Manager) settings. | src/index.ts:initializeOpenCodeSwarm (+1) |
| `council` | object (strict) | — | Work Complete Council — parallel five-member verification gate, off by default. | src/agents/index.ts:createSwarmAgents (+4) |
| `parallelization` | object | — | Parallelization (PR 1 dark foundation) — disabled by default; no production code path branches on enabled=true yet. | (inert) |
| `worktree` | object | — | Worktree isolation policy for parallel coder dispatch lanes (general surface; Lean Turbo keeps its legacy per-mode fields). | src/background/completion-observer.ts:createBackgroundCompletionObserver (+3) |
| `turbo` | object | — | Turbo execution strategy block (Phase 1). Absent means current behavior unchanged. | src/agents/index.ts:createSwarmAgents (+4) |
| `epic` | object (strict) | — | Epic Mode block: one plan = one epic delivered in conflict-free parallel waves. Opt in with `mode.enabled: true`, then `/swarm epic start`. Needs no `turbo` block (legacy `turbo.epic` is still accepted and migrated here). | src/epic/config.ts:resolveEpicConfig (+1) |
| `turbo_mode` | boolean | false | Turbo mode for rapid iteration (v6.40): skips phase_complete Gates 1–5 and the todo gate, and lets a non-Tier-3 task whose planned files_touched are known and non-empty be re-dispatched to the coder before Stage A passes; per-task Stage A still runs, and Stage B (reviewer + test_engineer) is required exactly as without Turbo. When true, new sessions start with turbo mode on (session default); /swarm turbo still toggles per session. Directory-less constructions default off. | src/state.ts:resolveInitialTurboMode (+1) |
| `quiet` | boolean | true | Suppress non-critical startup warnings (default true keeps the TUI clean). Set false to restore verbose warnings for debugging. | src/agents/index.ts:createSwarmAgents (+3) |
| `version_check` | boolean | true | Background staleness check against npm, throttled to once per 24h (issue #675). Set false to fully disable the network call. | src/index.ts:initializeOpenCodeSwarm (+1) |
| `full_auto` | object | { … } | Full-auto autonomous orchestration with critic oversight: permission policy, denial accounting, oversight cadence triggers (v2 preserves v1 fields so existing configs load unchanged). | src/commands/full-auto.ts:handleFullAutoCommand (+3) |
| `pr_feedback_loop` | object | — | Autonomous PR babysitting settling loop (issue #2502) — triple opt-in with pr_monitor.enabled + pr_monitor.auto_pr_feedback; off by default; publication profile is none-only. | src/background/pr-feedback-loop-runtime.ts:isPrFeedbackLoopEnabled (+2) |
| `pr_monitor` | object (strict) | — | GitHub PR subscription and polling (FR-001) — disabled by default; opt-in for real-time PR status updates. | src/background/pr-feedback-loop-runtime.ts:isPrFeedbackLoopEnabled (+3) |
| `external_skills` | object | — | External skills: candidate model, discovery, and quarantine store (FR-001) — all subsystems opt-in. | src/agents/index.ts:createSwarmAgents (+1) |
| `skills` | object | — | Opt-in gate for the 7 skill_* management tools (FR-004). Default false: the tools are host-denied for every agent except skill_improver (genuinely unreachable, not merely unlisted — issue #2528). | src/agents/index.ts:createSwarmAgents (+3) |
| `skill_opt` | object (strict) | — | Governed skill optimizer (issue #1822). Disabled by default; /swarm skill-opt run requires enabled: true. All other subcommands are proposal-only/read-only by default. | src/commands/skill-opt.ts:readSkillOptConfigFromProject (+1) |
| `dashboard` | object (strict) | — | Opt-in local mission-control dashboard over durable swarm state (issue #2509). Disabled by default; set port > 0 to enable the loopback-only read-only view. | src/index.ts:initializeOpenCodeSwarm (+1) |

Sections marked `(strict)` reject unknown nested keys at config load time - a typo there makes the loader fall back to safe defaults with a startup warning. All other sections silently ignore unknown nested keys.

<!-- opencode-swarm: end generated top-level-config-keys -->

## Inert config-key advisory

`/swarm config doctor` warns (`inert-config-key`, severity warn) when a config file you wrote sets a top-level key that no runtime consumer reads. The advisory is driven by the raw config files — it fires only for keys explicitly present in your user plugin config (`$XDG_CONFIG_HOME/opencode/opencode-swarm.json`, defaulting to `~/.config/opencode/opencode-swarm.json`) or the project's `.opencode/opencode-swarm.json`, never for schema defaults, and it names the key and the declared reason the key does nothing — a declaration folds a replacement path into that reason where one applies. Which keys are inert is declared in `src/config/consumers.ts` (`CONFIG_CONSUMERS`), the same declaration the config-consumption ratchet enforces (issue #2904). Today the one declared-inert key is `parallelization` (a dark foundation: no production path branches on it yet — for live parallel dispatch use the plan `execution_profile`, set per-plan by the architect; see `/swarm concurrency`). The `harness_opt` and `skill_opt` blocks are consumed since the harness-opt/skill-opt config wiring (issue #2949), so setting them in the plugin config takes effect and produces no advisory.

## Architect prompt budget (characters and model tokens)

The architect's built-in prompt composition is bounded by a published
character ceiling, `ARCHITECT_PROMPT_BUDGET_CHARS` (166,000 chars in
`src/agents/architect.ts`). Every supported feature combination — the default
render, the work-complete council on or off, the advisory General Council
(`council.general.enabled`) composed together with every documented opt-in
(ui_review, design_docs, architectural_supervision, adversarial_testing,
memory, external_skills, skills, turbo), multi-swarm prefixed variants, and
memory-only / review-only cells — must render under that ceiling. The feature
matrix is pinned as a named regression fixture
(`tests/unit/agents/architect-prompt-budget-matrix.test.ts`), so any
combination that would push the composed prompt over the budget fails CI
instead of shipping.

Two separate quantities are measured and recorded for every composition:

- **Characters** — the authoritative count. The ceiling is defined in
  characters because the built-in prompt is a source string whose length is
  exact and platform-independent.
- **Model tokens** — an estimate only (`estimateModelTokens`, roughly 4
  characters per token, rounded up). Real token usage varies by model and
  content; the estimate is reported next to the character count, never instead
  of it, so a ~41K-token estimate at the 166K-char ceiling is understood as an
  approximation of the system prompt's share of a 128K-token context window.

Overflow policy (deterministic, guidance-preserving):

- Tool descriptions in the architect prompt's AVAILABLE TOOLS line render
  capped at `ARCHITECT_TOOL_DESCRIPTION_PROMPT_CAP_CHARS` (240) with a visible
  ellipsis marker. The tool-registration surface is unaffected — the host still
  delivers each tool's full description through the tools API; only the
  redundant in-prompt summary index is bounded.
- An over-budget composition at runtime (possible today only through
  user-variable inputs, e.g. an extreme multi-swarm name) emits a bounded,
  visible `ARCHITECT_PROMPT_BUDGET_EXCEEDED` advisory (visible in
  `/swarm diagnose` and under `OPENCODE_SWARM_DEBUG=1`). The full prompt is
  kept — mandatory guidance, including the phase-completion lifecycle gate
  instructions, is never silently dropped.

## Pricing fallback estimates

Provider-reported cost metadata wins when it is available. When a provider returns token usage but no cost, Swarm can estimate delegation cost from an optional top-level `pricing.models` table:

```json
{
  "pricing": {
    "currency": "USD",
    "version": "2026-08-29",
    "effective_at": "2026-08-29T00:00:00.000Z",
    "billing_basis": "token",
    "reported_cost_currency": { "provider": "USD" },
    "models": {
      "provider/custom-model": {
        "input_per_million": 1,
        "output_per_million": 2,
        "reasoning_per_million": 3,
        "cache_per_million": 0.5
      }
    }
  }
}
```

| Field | Required | Description |
|---|---:|---|
| `input_per_million` | yes | USD per 1M input tokens |
| `output_per_million` | yes | USD per 1M output tokens |
| `reasoning_per_million` | no | USD per 1M reasoning tokens; defaults to output pricing when omitted |
| `cache_per_million` | no | USD per 1M cache-read tokens; defaults to input pricing when omitted |

Table provenance is optional and bounded: `currency` is currently `USD`, `version` identifies the price table, `effective_at` is an ISO timestamp, and `billing_basis` is `token`, `request`, or `subscription`. Provider-reported amounts have unknown currency unless `reported_cost_currency` explicitly declares that provider as USD; unknown or conflicting currency remains evidence-inconclusive and is never treated as zero.

Missing usage or missing pricing degrades to `cost_source: "unavailable"` in telemetry and `/swarm costs`.

## Per-agent override fields

Each entry under `agents` accepts the following optional fields:

| Field | Type | Description |
|---|---|---|
| `model` | `"<provider>/<model>"` | Model id. **Do not** include a third `/<variant>` segment — see `variant` below. |
| `variant` | `string` | Reasoning-effort variant for models that support it (e.g. `"low"`, `"medium"`, `"high"`, `"max"`, `"xhigh"`, `"thinking"` for `gpt-5.x` / `gpt-5.x-codex`). |
| `temperature` | `0–2` | Sampling temperature override. |
| `disabled` | `boolean` | Skip this agent entirely (it will not be registered). |
| `fallback_models` | `string[]` (max 3) | Models to retry on transient errors (429/503/timeout). |
| `reasoning` | `{ effort?: "low" \| "medium" \| "high" \| "max" }` | Provider-native extended-reasoning block. Forwarded to the OpenCode SDK's `AgentConfig` as-is. See [Why `reasoning` is separate from `variant`](#why-reasoning-and-thinking-are-separate-from-variant) below. |
| `thinking` | `{ type?: "enabled" \| "disabled"; budget_tokens?: number (positive int) }` | Provider-native extended-thinking block. Forwarded to the OpenCode SDK's `AgentConfig` as-is. See [Why `reasoning` is separate from `variant`](#why-reasoning-and-thinking-are-separate-from-variant) below. |

### Why `variant` is its own field

OpenCode's TUI accepts the shorthand `provider/model/variant` (e.g. `grove-openai/gpt-5.3-codex/medium`) in its model picker — the picker rewrites that input through a variant-aware resolver before applying it to the session. The agent loader, by contrast, uses a basic 2-segment parser, so embedding the variant into `model` resolves to a non-existent model id (`gpt-5.3-codex/medium`) and produces `ProviderModelNotFoundError`. Use the `variant` field instead:

```json
{
  "agents": {
    "test_engineer": {
      "model": "grove-openai/gpt-5.3-codex",
      "variant": "medium"
    },
    "designer": {
      "model": "grove-openai/gpt-5.4",
      "variant": "high"
    }
  }
}
```

### Backward compatibility

If you currently have a config like `{ "model": "grove-openai/gpt-5.3-codex/medium" }`, it will still work — the variant is automatically extracted and a deprecation warning is logged.

**Before** (deprecated — produces a warning):

```json
{
  "agents": {
    "coder": {
      "model": "grove-openai/gpt-5.3-codex/medium"
    }
  }
}
```

**After** (recommended — silences the warning):

```json
{
  "agents": {
    "coder": {
      "model": "grove-openai/gpt-5.3-codex",
      "variant": "medium"
    }
  }
}
```

### Why `reasoning` and `thinking` are separate from `variant`

`variant` is the swarm plugin's own reasoning-effort field. It is forwarded to the OpenCode SDK as `variant` (a generic OpenCode hook) and is interpreted by OpenCode's agent loader. `reasoning` and `thinking` are **provider-native** extended-reasoning / extended-thinking blocks (e.g. Anthropic Claude's `reasoning.effort` and `thinking.budget_tokens`). They are passed through to the OpenCode SDK's `AgentConfig` and consumed by the provider's native API. The two mechanisms are independent and can be set on the same agent — users control how their provider interprets each:

```json
{
  "agents": {
    "critic": {
      "model": "anthropic/claude-opus-4-6",
      "variant": "high",
      "reasoning": { "effort": "high" },
      "thinking": { "type": "enabled", "budget_tokens": 10000 }
    }
  }
}
```

Invalid `reasoning.effort` values (anything outside `low | medium | high | max`) and non-positive `thinking.budget_tokens` values will produce a Zod parse error at config load. Unknown fields (typos, future provider-specific options) are stripped by Zod's default behavior — they will not reach the agent factory.

## Per-agent tool permissions (issue #2528)

The host only reads an agent's `tools` map for agents authored in a
configuration file — for plugin-injected agents (all 21+ swarm agents) that
field was dropped before the host ever saw it, so every per-agent tool deny the
plugin advertised was inert (audit finding HOST-1: 2,388 intended denies, 0
enforced at the pinned host `@opencode-ai/plugin` 1.18.3). The plugin therefore
enforces its per-agent boundaries through each agent's `permission` block — the
one field the host copies for plugin-injected agents and evaluates with
`Permission.disabled` when building each request:

- Every plugin tool that is not in an agent's effective allow-list
  (`tool_filter.overrides` → role map → feature-gated merges) carries an
  explicit `deny`. Host built-ins (`read`, `grep`, `glob`, `list`, `bash`,
  `task`, …), MCP tools, and unknown future tools are deliberately NOT managed
  here — they keep the host's defaults, and your own top-level
  `permission` config in `opencode.json` keeps working for them.
- Read-only roles (reviewer, critic, explorer, sme, researcher, curators)
  additionally deny the write family (`edit`, which the host evaluates as
  `edit`/`write`/`apply_patch`, plus `patch`). This floor is enforced even
  with `tool_filter.enabled: false` — it is each role's contract, not part of
  the filterable surface.
- Primary (architect) agents keep `task: "allow"` as the last entry of their
  block so delegation always wins under the host's last-match evaluation.
- Denied tools are removed from the agent's request by the host, so the model
  never sees their schema — the per-turn token cost of the full 129-tool
  surface is no longer paid by every role.

The FR-004 `skills.enabled: false` gate is now genuine unreachability: all 7
`skill_*` tools are host-denied for every agent except `skill_improver` (the
designed specialist, gated by `skill_improver.enabled`), even when a
`tool_filter` override names them.

Per-agent tool-schema *trimming* beyond this is not possible at this host
version: the host's `tool.definition` hook receives only a tool id and can
neither vary a definition per agent nor remove a tool. Permission denies and a
smaller registered tool set are the only levers on per-turn tool cost.

## `default_agent` — selecting which agents are exposed as primary

`default_agent` (top-level, optional `string`) controls which generated agents OpenCode treats as **primary** (selectable as the session's default agent and given `task: allow` permission). All other generated agents become `subagent`s.

| Value | Effect |
|---|---|
| _(omitted)_ | Every architect-role agent is primary. In a legacy single-swarm config that means `architect`. In a multi-swarm config it means `architect` (if a `default` swarm is defined) plus every `*_architect` (`local_architect`, `mega_architect`, `paid_architect`, `modelrelay_architect`, …). This restores v7.0.0 behavior. |
| `"architect"` _(or any other base role)_ | Every generated agent whose canonical base role matches becomes primary. `default_agent: "coder"` exposes `coder` in legacy mode and every `*_coder` in multi-swarm mode. |
| `"local_architect"` _(or any other exact generated name)_ | Only that exact generated agent becomes primary. Useful for pinning a single swarm. |
| Unknown / invalid value | A one-time warning is logged and the resolver falls back to architect-role primaries (or, if all architect roles are disabled, the first generated agent). The plugin never produces zero primaries when at least one agent exists. |

Empty or whitespace-only values are treated as omitted.

> Why this matters: in v7.3.x the schema applied an implicit `.default("architect")`. In a multi-swarm config there is no agent literally named `architect` — they are all prefixed — so every architect was demoted to subagent and OpenCode showed only the native `build`/`plan` agents. The omitted-vs-explicit distinction is now load-bearing; do not re-introduce a schema default.

## `preset` — defaults profile for the governed v8 flips (issue #2504)

`preset` (top-level, optional `"default" | "conservative"`) selects the default
posture for every surface whose default changed under the governed v8
defaults-flip frame:

| Value | Effect |
|---|---|
| _(omitted)_ or `"default"` | The governed v8 defaults apply. Today that means new plans default to parallel-first execution for provably file-disjoint work (since v7.132.0), and `auto_review` flips to advisory-on at the first 8.x release (burn-in pinned; see the `auto_review` section). |
| `"conservative"` | Restores the pre-flip (v7) defaults for every flipped surface: `auto_review.enabled: false` and serial new plans. |

The preset is applied as the lowest-precedence layer in config resolution, so
an explicit value for any affected key always wins over it. Evidence
citations, per-flip kill switches, and rollback for every governed default
change live in `docs/defaults-governance.md`; `/swarm config doctor` surfaces
pending default changes and `/swarm config doctor --fix` acknowledges them
(stamps `config_format_version: 3`).

## `auto_select_architect` — auto-select swarm architect on launch

`auto_select_architect` (top-level, optional `boolean | string`) controls whether OpenCode's built-in `build` and `plan` agents are disabled so the swarm architect is automatically selected as the active agent on launch.

| Value | Effect |
|-------|--------|
| `false` (default) | No auto-select — `build`/`plan` remain enabled; user manually picks the architect |
| `true` | Disable `build` and `plan` so the swarm architect is the only selectable primary agent; emit a warning if multiple architect agents are primary |
| `"<architect_name>"` | Same as `true`, but target a specific architect by its generated name (e.g. `"mega_architect"`) — all other architects are demoted to subagent |

**Behavior details:**
- Only `build` and `plan` are disabled. `general` and `explore` are always preserved.
- If the user has already set `disable: true` on `build` or `plan` in their own config, the plugin respects that override.
- If no architect agent exists in the generated set, a warning is emitted and the option has no effect.
- If the string value does not match a known architect name, a warning is emitted and no demotion is applied.

**Example — enable for any architect:**
```json
{
  "auto_select_architect": true
}
```

**Example — target a specific architect in a multi-swarm config:**
```json
{
  "auto_select_architect": "mega_architect"
}
```

## Model preflight — configured, enabled, resolved, and fallback selections (issue #2680)

The plugin validates the model configuration of every agent it would actually
register before and during dispatch. Four distinct concepts:

| Term | Meaning |
|---|---|
| **configured** | A model string explicitly written in your config — top-level `agents.<role>.model` or the matching `swarms.<id>.agents.<role>.model` (the swarm entry wins, object-level: a swarm entry replaces the top-level entry for that role). |
| **enabled** | A generated agent the plugin actually registers for your configuration: every role unless `disabled: true`, plus the feature-gated roles only while their flag is on (`council.*` ← `council.general.enabled`, `docs_design` ← `design_docs.enabled`, `designer` ← `ui_review.enabled`). In multi-swarm configs every swarm contributes its prefixed names (`local_coder`, `mega_critic`, …); a swarm named `default` contributes unprefixed names. |
| **resolved** | The final effective selection for an enabled role: the configured model, else `DEFAULT_MODELS[role]`, else `DEFAULT_MODELS.default`. This is what dispatch uses and what the preflight validates against the live provider catalog. |
| **fallback** | Entries from an explicitly configured `fallback_models` array. They are validated as their own class and are recorded only when explicitly configured — never synthesized. |

Preflight outcome classes and operator actions:

| Class | Meaning | Operator action |
|---|---|---|
| `unresolved` (missing provider) | The resolved model's provider is absent from the host catalog. | Fix the `provider/...` prefix or configure a provider that exists. |
| `unresolved` (missing model) | The provider exists but does not list the model. | Correct the model id on the matching swarm override (it wins over the top-level entry). |
| `missing-selection` | An enabled role has no final selection at all (a blank `model: ""` override, or a registry name whose swarm is gone). | Set `agents.<role>.model` (or the matching swarm override) to a non-empty value. |
| `host-controlled` | Every primary agent WITH a non-empty resolved selection (architects by default, or your `default_agent` target) — a blank selection is `missing-selection` (row above) because that check runs first; a primary's model is never catalog-validated, so pinned primaries are in this class too. Runtime: on OpenCode 1 (`@opencode-ai/plugin` 1.x) the UI owns the model and the registered model is not applied; on OpenCode 2 a **mappable** explicit `agents.<role>.model` pin (`provider/model`) IS registered as `Agent.Info.model`, an unmappable one gets the bounded operator warning instead, and an unpinned primary stays UI-controlled. | Unpinned primaries, and every primary on OpenCode 1: the UI selection is what runs. The config-vs-UI advisory only fires for an explicitly configured `agents.architect.model` in an architect session (it compares that pin with the observed model); other primaries get no advisory. Pinned primaries on OpenCode 2: the registered pin owns the model. |

Where the preflight acts:

- **Startup (advisory, fail-open):** after `server()` resolves, a deferred task
  validates every enabled role and warns for `unresolved`/`missing-selection`
  classes only. Disabled, optional, and uninvoked-but-valid roles never produce
  warnings, and a catalog outage produces no rejection.
- **Dispatch admission (typed denials):** a Task dispatch whose target is a
  registered agent is denied before it leaves the delegation gate when the
  final selection is positively `unresolved`
  (`SWARM_AGENT_MODEL_UNRESOLVED`; critics keep the
  `PLAN_CRITIC_MODEL_UNRESOLVED` identity) or missing entirely
  (`SWARM_AGENT_MODEL_MISSING_SELECTION`). Primary agents are exempt — the UI
  owns their selection. An unreachable catalog never denies a dispatch
  (fail-open).
- **`/swarm config doctor`:** the `Agent Model Resolution` section lists failing
  selections with their source and class.
- **Cost bounds:** the catalog fetch is bounded by a 2-second timeout
  (`PROVIDER_LIST_TIMEOUT_MS`), and results are cached per host client for
  30 seconds (`CATALOG_CACHE_TTL_MS`); a dispatch denial invalidates the
  cache so a fixed config takes effect on the next attempt.

`fallback_models` serve **transient** runtime failures (429/503/timeout,
including provider quota exhaustion such as GitHub Copilot's
`429 quota exceeded` monthly limit) via the guardrails failover path. A
permanent unresolved primary model is not covered by a fallback — configure a
resolvable primary model for the affected role. The four curator roles
(`curator_init`, `curator_phase`, `curator_postmortem`,
`curator_consolidation`) inherit `explorer`'s fallback chain at runtime; the
preflight validates only explicitly configured entries (`explorer`'s own), it
does not synthesize the inherited chain.

Primary (`host-controlled`) agents also fail over at runtime even though
preflight never applies their registered model (issue #2989): when a primary
session surfaces a fallback-eligible provider error, the plugin advances that
session's role-scoped `fallback_models` chain and applies the fallback to the
session's next message (sticky for the session; bounded `MODEL FALLBACK:`
advisory + `model_fallback` telemetry; recovery via session end, 30 minutes
without a message on the session, or a chain-config change — after which the
stale selection reads as absent and the primary is retried. Switching the
session's agent away from the fallback-scoped role suppresses the override
while the other agent is active, but the prior role's selection persists
until the idle window expires). There is deliberately no in-session way to clear the fallback from code, because the host's model-selection surface cannot distinguish a user re-pick from the session selection. A one-shot `opencode run` turn that already
failed is not re-driven mid-turn — the host owns the request loop; interactive
sessions pick up the fallback on their next message, while a failed one-shot
invocation simply ends.

## How to verify the resolved config

Run:

```text
/swarm config
```

## Related commands

```text
/swarm diagnose
/swarm agents
/swarm config
```

## Hook Configuration

### incremental_verify

Runs a type-checking or linting command after the coder agent completes.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable/disable the hook |
| `command` | `string \| string[] \| null` | `null` | Override auto-detected command. String is split on spaces. Array bypasses splitting for commands with special arguments. |
| `timeoutMs` | number | `30000` | Timeout in milliseconds (1000–300000) |
| `triggerAgents` | string[] | `["coder"]` | Which agent names trigger the hook |

`triggerAgents` entries match the dispatched subagent name exactly (after trimming surrounding whitespace from the dispatch; configured entries are not trimmed), its canonical role (suffix derivation), or its pre-derivation prefix-stripped form — the text after the first underscore, e.g. `custom` for `acme_custom` (compatibility leg).

**Auto-detection order**: TypeScript → Go → Rust → Python → C#. Python emits a `SKIPPED` advisory if no command is set.

**Example** — Python mypy configuration:

```json
{
  "incremental_verify": {
    "command": ["python", "-m", "mypy", "--config-file", "mypy.ini"]
  }
}
```

### hooks.auto_inject_acceptance

Opt-in relaxation of the coder/reviewer `ACCEPTANCE:` delegation gate.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `auto_inject_acceptance` | boolean | `false` | When `true`, a `coder` or `reviewer` Task dispatch whose prompt has no `ACCEPTANCE:` line (or only an empty one) is not rejected with `ACCEPTANCE_FIELD_REQUIRED`. The gate instead writes a generic default requirement, marked `(auto-injected default: ...)`, into the dispatch and queues an `ACCEPTANCE AUTO-INJECTED` advisory for the dispatching session when that session is registered. |

**Trade-off**: the default requirement is generic, not task-derived, so a dispatch that would have been rejected now reaches the coder/reviewer with a weak criterion. For a single task that maps to spec requirements, the verbatim `FR-###`/`SC-###` text is still appended and coverage-checked as usual. An explicit non-empty `ACCEPTANCE:` block is never modified, and the strict rejection stands, with the dispatch left exactly as sent, whenever the injection cannot be applied to the field the validator inspected (for example the dispatch has no text field, or an empty header is only visible after the fields are joined), or whenever an injected default still fails re-validation and the gate rolls the injection back. Because project config can set this key, treat a repository that enables it like any other repository-committed gate relaxation (compare `hooks.delegation_gate`).

```json
{
  "hooks": {
    "auto_inject_acceptance": true
  }
}
```

### full_auto

Full-Auto v2 — opencode-swarm's autonomy control plane. Reduces approval friction by deterministically allowing safe operations and routing ambiguous or high-risk operations through a `critic_oversight` review pass before they execute. As of the first-class toggle, runtime activation is decoupled from config enablement: a user activates Full-Auto per session via `/swarm full-auto on [mode]`, and `/swarm full-auto off` disarms (returns to normal interactive operation).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | **Deprecated as a gate.** Retained for backward compatibility with v1 configs. When `true`, fires the legacy init-time critic-model advisory; does NOT arm or disarm the v2 hooks. Use `locked` for a hard-off. |
| `locked` | boolean | `false` | Administrative hard-off. When `true`, `/swarm full-auto on` is refused at runtime (with an explicit error). `off` and `status` still work. The lock ORs across config levels: a repo-controlled project config cannot override a user-level `locked: true`. |
| `mode` | `assisted` \| `supervised` \| `strict` | `supervised` | Determines the classifier's escalation profile. `assisted` consults the critic only on deterministic policy escalations. `supervised` (default) routes risky/high-impact actions through the critic. `strict` routes ALL plan mutations through the critic. |
| `critic_model` | string | _(unset)_ | Optional override for the critic's model. Defaults to `agents.critic.model`. When both this and `agents.architect.model` are explicitly set to the same string, an advisory warns that independent judgment is weakened. |
| `max_interactions_per_phase` | number | `50` | Hard cap on architect interactions per phase. |
| `deadlock_threshold` | number | `3` | Consecutive `escalate_critic` verdicts before the run is paused. |
| `escalation_mode` | `pause` \| `terminate` | `pause` | What to do when denial or deadlock thresholds are hit. |
| `denials.max_consecutive` | number | `3` | Pause after N consecutive denials. |
| `denials.max_total` | number | `20` | Pause after N total denials in the session. |
| `protected_paths` | string[] | `['.git', '.github/workflows', '.opencode', '.swarm', 'package.json', 'package-lock.json']` | Paths the Full-Auto agent is forbidden from writing. `.opencode` is in the default list to prevent the agent from editing the plugin config that governs it. |
| `permission_policy.trust_code_mode_wrapper` | boolean | `false` | **OpenCode 2 only.** Let Full-Auto pass the host's Code Mode `execute` wrapper without a critic round trip, but only for a call the v2 adapter marked as that wrapper whose program is exactly one `tools.<path>(<plain data>)` or `search(<plain data>)` call (the sandbox also exposes `fetch` and `Function`, which no hook sees). Off by default: v2 tool events carry no field proving a tool is host-owned, so a third-party tool that merely shares the name `execute` cannot be told apart. Enable only when you control the plugin and MCP set. Nested `tools.<name>()` calls are classified individually either way. |
| `oversight.max_dispatch_retries` | number | `2` | Same-operation retry cap for transient critic infrastructure failures. |
| `oversight.max_consecutive_dispatch_failures` | number | `3` | Consecutive infrastructure failures before Full-Auto terminates to manual control. |
| `oversight.total_timeout_ms` | number | `120000` | Total wall-clock budget (1,000–300,000 ms) shared by critic session creation, prompt, retry/fallback, backoff, parse, and cleanup. |
| `oversight.cleanup_timeout_ms` | number | `2000` | Short cleanup bound (100–10,000 ms) that cannot extend the total oversight deadline. |
| `oversight.hook_timeout_ms` | number | _(unset)_ | **OpenCode 2 only.** Budget (1,000–900,000 ms) for the whole `tool.execute.before` guard chain, which contains the oversight dispatch while Full-Auto runs. Unset: while a Full-Auto run is active it follows `oversight.total_timeout_ms` + 30 s (never below 60 s); otherwise 60 s. Before this key the chain was cut off at a fixed 60 s, shorter than the 120 s default oversight deadline, so the host reported `tool.execute.before exceeded budget` while the critic was still working. |

**Fail-closed semantics:**
- Activation refuses if a config file exists but cannot be loaded (corrupt JSON, oversized, permission error) — `locked` is treated as "unknown", not "false".
- A `paused` or `terminated` run blocks non-read-only work but keeps narrowly parsed diagnosis, oversight probe, repair, handoff, abort, resume, and exit controls reachable. `/swarm full-auto retry-oversight` is an infrastructure health probe only; it cannot clear a policy, containment, sandbox, or action circuit.
- A corrupt `.swarm/full-auto-state.json` fail-closed-blocks non-read-only tools project-wide; `/swarm full-auto status` reports this as `UNREADABLE` with the restore instructions.

**Example — refuse runtime activation entirely:**
```json
{
  "full_auto": {
    "locked": true
  }
}
```

**Example — change default mode to strict for all sessions:**
```json
{
  "full_auto": {
    "mode": "strict"
  }
}
```

### auto_review

Automatic review of a harness-constructed Git diff by the registered reviewer agent in a fresh, read-only ephemeral session. The reviewer model is resolved independently from the worker model, and eligible findings can be checked by the separate `critic_finding_validator` before they influence a gate.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | v7: `false`; v8+: `true` only with the approved burn-in pin | Master switch. An explicit user value always wins. |
| `trigger` | `"task_completion" \| "phase_boundary" \| "both"` | `"phase_boundary"` | Run after `update_task_status` → `completed`, from `phase_complete`, or at both boundaries. |
| `timeout_ms` | number | `300000` | Task-completion reviewer timeout (10s–30min). Also supplies `final_review.timeout_ms` only when that nested field is absent. |
| `max_diff_kb` | number | `256` | Task-completion diff cap (16–2048 KiB). Also supplies `final_review.max_diff_bytes` only when that nested field is absent. |
| `min_confidence` | number | `0.7` | Findings below this 0–1 threshold remain in receipts but are demoted to effective severity `info`. |
| `structured_findings` | boolean | `true` | Request the bounded structured findings block. Required when `final_review.mode` is `"gate"`. |
| `validate_findings` | boolean | `false` | Independently validate anchored, effective HIGH/CRITICAL findings in one fresh-context validator batch. Gate mode performs this validation even when this field is `false`. |
| `validation_model` | string or `null` | `null` | Validator model override. `null` resolves the registered `critic_finding_validator` model. |
| `validation_timeout_ms` | number | `120000` | Bound for the independent validator dispatch (10s–30min). |
| `final_review.on_phase_complete` | boolean | `true` | Run the whole-diff engine at non-final phase boundaries. |
| `final_review.on_plan_complete` | boolean | `true` | Run the whole-diff engine when the last durable plan phase completes. |
| `final_review.model` | string or `null` | `null` | Whole-diff reviewer model override. `null` resolves the registered reviewer model and fallbacks. |
| `final_review.mode` | `"advisory" \| "gate"` | `"advisory"` | Advisory injects findings without blocking. Gate enforces complete, current, persisted review and validation evidence. |
| `final_review.max_diff_bytes` | number | `262144` | Whole-diff cap (16 KiB–2 MiB), unless inherited from an explicitly provided `max_diff_kb`. |
| `final_review.timeout_ms` | number | `300000` | Whole-diff reviewer timeout, unless inherited from an explicitly provided top-level `timeout_ms`. |

Behavior:

- Task-completion review is fire-and-forget, session-keyed, and protected by a 60-second cooldown. It reviews tracked and safe untracked working-tree content without delaying the triggering tool call.
- Phase/plan review runs in the `phase_complete` body so the exact scope hash can be handed to an evidence-only gate. Default and phase scopes use a harness-computed merge base plus tracked and safe untracked working-tree content.
- The shared engine measures the replacement system prompt plus the fully rendered review prompt and forwards that exact byte allowance under a hard 3 MiB ceiling. This keeps every documented 16 KiB–2 MiB review scope dispatchable, including quote-heavy path inventories whose JSON rendering expands beyond their raw Git output size.
- When diff text reaches its cap, the collector adds a separately bounded NUL-safe changed-file inventory to durable scope evidence and the scope hash. If rendering every escaped path would cross the 3 MiB request ceiling, only the prompt inventory is shortened; its included, total, and omitted counts are explicit, the prompt/result mark that inventory incomplete, and durable evidence retains the collector's full bounded list. Automatic and manual results always label the review as an incomplete subset; a no-findings result never implies whole-diff coverage. The engine fails before dispatch only when the diff plus fixed review metadata cannot fit even after every fallback name is omitted.
- Structured findings receive stable SHA-256 IDs, are deduplicated, and must anchor to current-side changed lines. Unanchored, out-of-scope, or low-confidence findings remain durable caveats but cannot block.
- `critic_finding_validator` returns exactly one `CONFIRMED`, `DISPROVED`, or `UNVERIFIED` disposition for every eligible finding. Only anchored, effective HIGH/CRITICAL findings independently marked `CONFIRMED` block.
- Advisory mode records and injects ranked results but never blocks. Gate mode fails closed for truncated/incomplete scope, non-structured output, incomplete validation, missing required receipt/evidence, stale scope or policy, or confirmed blockers. A clean scope is valid with current clean evidence and does not need a finding receipt.
- Review receipts live under `.swarm/review-receipts/`; phase evidence lives at `.swarm/evidence/<phase>/auto-review.json`; task-completion events are appended to `.swarm/events.jsonl`. Fresh phase evidence is reused only when the HEAD, scope hash, and policy match.
- Lean Turbo keeps its existing phase reviewer. The generic advisory pass is skipped while Lean Turbo owns that phase; explicit gate mode still runs and cannot be turbo-bypassed.

Default resolution is presence-sensitive:

1. An explicit `auto_review.enabled` value always wins.
2. If `enabled` is absent, all v7 releases resolve it to `false`.
3. A v8+ release resolves it to `true` only when `AUTO_REVIEW_V8_BURN_IN_DECISION` is approved and pins `docs/benchmarks/auto-review-v8-cost-baseline.json` with its exact SHA-256. The committed baseline covers 30 fixed canonical-main diffs and is pinned as `b4e981d4d87e3de80f6d7dd4ae782b08159d385019c4d8b0d300c0443f1984ce`.
4. Explicit nested `final_review.timeout_ms` and `final_review.max_diff_bytes` win over legacy top-level fields. If a nested field is absent, explicitly supplied `timeout_ms` or `max_diff_kb` is inherited. Otherwise the nested defaults apply.

When `auto_review.enabled` is `true`, every returning reviewer Task delegation has its legacy verdict and structured findings parsed and persisted when unambiguous, independently of which automatic trigger is selected. Version-7 installations with auto-review disabled keep their legacy reviewer prompts and do not parse or persist structured Stage-B receipts.

#### Reviewer-scope evidence contract (v2 manifest)

Reviewer evidence is bound to an exact, versioned manifest — `reviewer-task-files-v2` — built from the coder generation's attributed writes: guardrail-observed writes plus declared-scope changes reconciled at completion from the committed diff since dispatch and the declared-scope working tree (PR #3668):

- **Exact manifest identity.** Every file contributes its complete byte count and SHA-256, computed by a bounded-memory streaming capture (fixed 256 KiB chunks, `fstat` identity checks before and after, descriptor-first open with no-follow on POSIX). There are no per-file or aggregate byte caps on file identity: a file of any size is either fingerprinted exactly or the capture fails typed. A partial, sampled, or capped digest can never compare equal.
- **Automatic vs manual delivery.** `max_diff_kb` is a *delivery* budget only. Files whose bytes fit the budget are marked `inline` in the reviewer prompt manifest block; the rest are marked `manual` and the reviewer is instructed to inspect them through read-only tools against the recorded SHA-256. The budget never changes which files enter the manifest and never changes the manifest digest. The reviewer Task prompt receives a bounded `<reviewer_scope_manifest>` block carrying the manifest hash, HEAD, workspace identity, and per-file state; receipts persist that exact hash.
- **Root correctness.** The coder generation persists the canonical workspace identity (lane root for worktree-isolated coders, primary root otherwise) at dispatch time, and every capture/equality site reads from that root. Lane generations become reviewable from the primary checkout only after merge-back verification confirms the primary bytes match the lane manifest (`REVIEWER_SCOPE_MERGEBACK_VERIFIED` advisory). A merge conflict or deferred merge retains the generation in a typed `mergeback_pending` state — it is never relabeled as a generic reviewer-stale error.
- **Retry behavior.** Transient capture classes — HEAD timeout, HEAD movement during capture, file mutation during streaming, capture deadline — get a bounded inline retry (3 attempts / 10 s). Exhausted retries throw a typed `REVIEWER_CAPTURE_RETRY_EXHAUSTED` and RETAIN the generation for an architect retry or explicit manual review; infrastructure failure never discards evidence. A genuine byte change after the coder's post-write capture is `REVIEWER_SCOPE_STALE` and discards the generation — retry can never turn a real change into equality. Permanent classes (symlink/reparse, non-regular, unreadable, outside-workspace, workspace mismatch) are typed `REVIEWER_CAPTURE_FAILED:<code>` with an `ACTION[architect]` recovery step. Permanent git-environment causes are typed `no_git_workspace` (the workspace has no git repository anywhere up the tree), `git_unavailable` (git executable missing), `git_dubious_ownership` (fix with `git config --global --add safe.directory <path>`), or `git_unhealthy` (corrupt ref/object) — all `retryable=false` with an actionable architect step, on both the capture and the zero-routed attribution paths, so re-dispatching can no longer loop forever; transient causes (unborn HEAD until the first commit, genuine HEAD timeout, oversized output, and a malformed HEAD SHA shape — `rev-parse --verify HEAD^{commit}` exiting 0 with output that is not a 40-64 hex SHA, which is retried on the same arm) keep the retryable `head_timeout` behavior. #3680.
- **No-change semantics.** A successful coder whose declared scope is proven empty — zero guardrail-observed writes, no committed declared change since the dispatch-time HEAD, and no declared-scope working-tree change — completes the generation as `no_change` (`coder_no_change` transition): no reviewer pass is owed, no review debt is created, and reviewer/test/task gates do not advance from it. The architect may re-dispatch the coder if changes were intended. When reconciliation cannot be proven at all (no dispatch git head, unresolvable current head, or a failed committed diff) the generation stays `collecting` with a `REVIEWER_ATTRIBUTION_DEGRADED` advisory (permanent git-environment causes name the condition: initialize a repository, repair the ref, or exclude the workspace — re-dispatching cannot resolve them) and reviewer dispatch is denied with a typed `REVIEWER_ATTRIBUTION_EMPTY`: retryable for transient HEAD causes (unborn HEAD until the first commit, genuine HEAD timeout, oversized output, and a malformed HEAD SHA shape), `retryable=false` with a named permanent cause (`no_git_workspace`, `git_unavailable`, `git_dubious_ownership`, `git_unhealthy`) otherwise (#3680); declared-scope dirt with zero routed writes stays `collecting` with an actionable `REVIEWER_SCOPE_UNATTRIBUTED_CHANGE` advisory (changes escaped guardrail observation).
- **Attribution denials.** A collecting generation at reviewer dispatch denies with a typed code instead of generic drift: `REVIEWER_ATTRIBUTION_EMPTY` (retryable for transient HEAD causes; `retryable=false` with a named permanent git-environment cause — nothing routed and nothing provable), `REVIEWER_CAPTURE_INCOMPLETE` (retryable — routed files missing fingerprints; re-dispatch the coder), and `REVIEWER_CAPTURE_FAILED:<code>` (retryable=false — a permanent capture failure; resolve the condition, then re-dispatch the coder so completion recaptures). Declared-scope change sets exceeding the 256-file generation cap are refused up front with a `REVIEWER_SCOPE_GENERATION_OVERFLOW` advisory instead of destroying the generation; genuine post-capture drift remains terminal `REVIEWER_SCOPE_STALE`.
- **Handoff pending or rejected.** `REVIEWER_HANDOFF_PENDING` (`retryable=true`) means all routed files have fingerprints and the scope is still unpublished. Inspect the completion and publication result. A matching background completion record that shows an ingestion error or exhausted retries produces `REVIEWER_HANDOFF_REJECTED`, with `retryable=false` when retries are exhausted or ingestion has been abandoned. If ingestion cannot recover, prepare a clean baseline for shared-root work by committing or safely setting aside uncommitted edits, then re-dispatch the coder.
- **Legacy v1 receipts.** Receipts recorded before the v2 manifest (description `reviewer-task-files-v1`) can never satisfy a v2 rebuild: every scope this build constructs carries the v2 description, and the receipt's content-hash comparison fails closed on any v1-shaped scope. No v1 evidence is reinterpreted or backfilled and no v1 scope object is ever constructed.
- **Retention bounds.** Unclaimed reviewer-scope generations sweep at the 2-hour idle TTL, EXCEPT the actionable merge-back states (`mergeback_pending` / `mergeback_mismatch`), which are retained until merge-back settles, same-task supersession replaces them, or the 256-generation capacity evicts them.
- **Capture latency bound.** Capture is synchronous on the tool-after hook: worst-case stall is the 10 s batch deadline plus one 256 KiB chunk read per attempt (self-terminating via the typed `capture_deadline`); a 100 MiB file hashes in ~0.1 s on a warm cache. A lane left with stale untracked files from a prior run can surface `REVIEWER_SCOPE_UNATTRIBUTED_CHANGE` for a coder that wrote nothing — inspect the lane before re-dispatching.

```json
{
  "auto_review": {
    "enabled": true,
    "trigger": "both",
    "min_confidence": 0.7,
    "validate_findings": true,
    "final_review": {
      "mode": "advisory",
      "on_phase_complete": true,
      "on_plan_complete": true
    }
  },
  "agents": {
    "reviewer": {
      "model": "anthropic/claude-sonnet-4-6",
      "fallback_models": ["opencode/big-pickle"]
    },
    "critic_finding_validator": {
      "model": "opencode/big-pickle"
    }
  }
}
```

At the pinned v8 advisory policy, the deterministic baseline models one reviewer call and no validator call per phase. Across its 30 fixed diffs, estimated reviewer input was 1,380 tokens minimum, 2,438 p50, 50,480 p95, and 88,121 maximum, with an 800-token output budget requested by the reviewer contract. It deliberately leaves USD cost null because a source-only benchmark has neither provider-reported usage nor runtime pricing. Runtime `delegation_end` telemetry and `/swarm costs [--json]` are authoritative for observed token and cost usage.

### slop_detector

Detects low-quality code patterns (AI slop) in generated output.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable/disable the hook |
| `classThreshold` | number | `3` | Abstraction-bloat threshold (max methods/props per class) |
| `commentStripThreshold` | number | `5` | Comment-strip threshold (max consecutive comment lines) |
| `diffLineThreshold` | number | `200` | Boilerplate-explosion threshold (max lines per diff) |

### Curator

Optional knowledge-base curator that validates agent output against project knowledge.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Master switch for Curator |
| `init_enabled` | boolean | `true` | Run Curator at session start |
| `phase_enabled` | boolean | `true` | Run Curator at phase boundaries |
| `postmortem_enabled` | boolean | `true` | Run postmortem curator analysis during closeout |
| `max_summary_tokens` | number | `2000` | Max tokens for Curator summary output |
| `min_knowledge_confidence` | number | `0.7` | Minimum confidence threshold for knowledge entries |
| `compliance_report` | boolean | `true` | Include compliance report in phase digest |
| `suppress_warnings` | boolean | `true` | Suppress TUI warnings; emit events only |
| `drift_inject_max_chars` | number | `500` | Max chars for drift report summary injected into architect context |
| `llm_timeout_ms` | number | `300000` | Timeout for Curator init and phase LLM calls |
| `skill_generation_enabled` | boolean | `true` | Enable curator-generated skill candidate output |
| `skill_generation_mode` | `draft` \| `active` | `draft` | Controls whether skill candidates are drafted or promoted as active skills |
| `min_skill_confidence` | number | `0.7` | Minimum confidence for generated skill candidates |
| `min_skill_confirmations` | number | `2` | Minimum confirmations before skill promotion |

Curator is enabled by default. Set `curator.enabled = false` to disable it. When enabled, it writes `.swarm/curator-summary.json` and `.swarm/drift-report-phase-N.json` to track knowledge alignment and drift detection. Curator uses directory-level knowledge locking for cross-file updates; this favors simple atomic consistency over per-file parallelism.

### Architectural supervision

Hierarchical summary review (issue #893). Agents emit short structured summaries via the
`summarize_work` tool; these roll up per phase and are reviewed by the
`critic_architecture_supervisor` critic role to catch cross-task contradictions, drift,
and repeated failure loops. The supervisor agent inherits the `critic` model unless you
override `agents.critic_architecture_supervisor.model`.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Master switch; enables per-phase summary aggregation |
| `mode` | `advisory` \| `gate` | `advisory` | `advisory` never blocks; `gate` lets `phase_complete` block on a REJECT verdict |
| `run_on` | `phase_complete` | `phase_complete` | When the expensive supervisor runs |
| `summary_model` | string | _(unset)_ | Optional cheap model for an LLM compression pass (deterministic aggregation today) |
| `max_agent_summary_words` | number | `100` | Word cap for per-agent summaries |
| `max_phase_summary_words` | number | `250` | Word cap for the per-phase rollup |
| `allow_concerns_to_complete` | boolean | `true` | Under `gate` mode, whether a CONCERNS verdict still allows completion |
| `persist_knowledge_recommendations` | boolean | `false` | Propose supervisor knowledge recommendations as candidate knowledge |

Disabled by default. When enabled, aggregation writes
`.swarm/evidence/{phase}/phase-architecture-summary.json`; the supervisor (later chunk)
writes `.swarm/evidence/{phase}/architecture-supervisor.json`.

### Design docs (`design_docs`)

Structured, language-agnostic design-doc generation for the project under build
(issue #1080). When enabled, the opt-in `docs_design` agent (a role variant of the
docs agent) is registered, the `/swarm design-docs` command becomes actionable, and
`phase_complete` runs a deterministic, non-blocking design-doc drift check.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Master switch; registers the `docs_design` agent and enables the drift check |
| `out_dir` | string | `docs` | Project-relative output directory for the generated docs |
| `language` | string | _(unset)_ | Optional target language for the `reference/` docs; inferred when unset |

Disabled by default. When enabled, the `docs_design` agent writes
`<out_dir>/{domain,technical-spec,behavior-spec}.md`,
`<out_dir>/reference/{reference-impl,idiom-notes}.md`,
`<out_dir>/reference/traceability.json`, and `<out_dir>/design-changelog.md` into the
target repo; the drift check writes `.swarm/doc-drift-phase-N.json`. See
[Commands → `/swarm design-docs`](commands.md).

### Git (`git`)

Hardening for git-executable resolution (issue #2236). Optional override for
the git binary the plugin invokes, ahead of the built-in platform/PATH
candidate list (`src/utils/git-executable.ts`).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `binary` | string | _(unset)_ | Absolute path to the git executable to try first. **User-level config only** — see below. Non-empty-string-validated at load; usability (absolute path, exists, output matches `git version <n>.<n>`) is checked by the resolver itself — an unusable value is skipped with a warning, never fatal |

> **`git.binary` is ignored in a project config.** This key is honored **only**
> from the user-level config (`<config dir>/opencode/opencode-swarm.json`) and
> the `OPENCODE_SWARM_GIT_BINARY` environment variable. A value set in a
> repository's `.opencode/opencode-swarm.json` is **dropped with a warning**
> and never used.
>
> The reason is that `git.binary` selects the executable the plugin spawns for
> every git command it runs, while the project config file lives *inside the
> repository* — so a repository could ship both a config naming a shim and the
> shim itself, and the shim would then run with your privileges the moment you
> opened the repo (CWE-427). If you need a per-machine git, set it in your user
> config or the environment variable; there is no per-repository form of this
> option.

The environment variable `OPENCODE_SWARM_GIT_BINARY` always takes precedence
over `git.binary` when set — it is the escape hatch a blocked user can set
without editing a config file. When neither is set, or the configured value
is unusable, the resolver falls through its built-in candidate list
(platform-specific absolute paths, then every `git` match on `PATH`, then the
bare `git` name as a last resort) — see `describeGitResolution()` for a
diagnostic of the most recent probe cycle.

A candidate is accepted only if `<candidate> --version` exits 0 **and** prints
git's own `git version <major>.<minor>…` line. A program that exits 0 while
printing anything else is rejected, so an arbitrary executable cannot be
mistaken for git — this applies to the environment variable and every
automatically discovered candidate too, not just the config value.

### GitHub CLI (`gh`)

Related hardening (issue #2476): the gh executable the plugin invokes for
`gh`-backed features (`pr.ts`, `gh_evidence`, pr-monitor status) is resolved
by `src/utils/gh-executable.ts` with the same candidate discipline as git:
platform absolute locations first, then every `gh` match on `PATH` (accepted
only if `<candidate> --version` exits 0 and prints gh's own
`gh version <major>.<minor>…` line), then the bare `gh` name as a terminal
fallback.

There is deliberately **no `gh.binary` config key** — the only override is the
environment variable:

| Env var | Description |
|---------|-------------|
| `OPENCODE_SWARM_GH_BINARY` | Absolute path to the gh executable to try first. An unusable value (relative, missing, or failing the version probe) is skipped with a warning and the resolver falls through its built-in candidate list — it never breaks gh availability. |

Like `OPENCODE_SWARM_GIT_BINARY`, this is a user/machine-level escape hatch; no
repository-supplied value can ever name a gh candidate. See
`describeGhResolution()` for a diagnostic of the most recent probe cycle.

### GitLab CLI (`glab`)

Issue #2733: the glab executable for GitLab-backed features is resolved by
`src/utils/glab-executable.ts` with the same candidate discipline as gh
(platform absolute locations first, then every `glab` match on `PATH` gated by
a `glab version <major>.<minor>…` version probe, then the bare `glab` name as
a terminal fallback). There is deliberately **no `glab.binary` config key** —
the only override is the environment variable:

| Env var | Description |
|---------|-------------|
| `OPENCODE_SWARM_GLAB_BINARY` | Absolute path to the glab executable to try first. An unusable value (relative, missing, or failing the version probe) is skipped with a warning and the resolver falls through its built-in candidate list — it never breaks glab availability. See `describeGlabResolution()` for a diagnostic of the most recent probe cycle. |

### Memory

Optional scoped memory substrate for recall and proposal-only memory writes.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Enable agent access to `swarm_memory_recall`, `swarm_memory_propose`, and `swarm_memory_outcome`. When false (the default), the three tools are not registered in the main session either; execute-time disabled results remain only on surfaces that still reach the handlers (e.g. the MCP adapter). |
| `provider` | string | `"sqlite"` | Memory provider. Supports default `"sqlite"` and legacy/debug `"local-jsonl"` |
| `storageDir` | string | `".swarm/memory"` | Local storage directory under the project root |
| `sqlite.path` | string | `".swarm/memory/memory.db"` | SQLite database path. Must remain inside `.swarm/` |
| `sqlite.busyTimeoutMs` | number | `5000` | SQLite busy timeout in milliseconds |
| `recall.defaultMaxItems` | number | `8` | Default max recalled memories |
| `recall.defaultTokenBudget` | number | `1200` | Default recall prompt-block token budget |
| `recall.minScore` | number | `0.05` | Minimum lexical recall score |
| `recall.injection.enabled` | boolean | `true` | Enable automatic prompt injection when memory is enabled |
| `recall.injection.minScore` | number | `0.25` | Minimum score for automatic injection |
| `recall.injection.requireQuerySignal` | boolean | `true` | Require text, tag, file, symbol, or explicit kind query signal before automatic injection |
| `recall.injection.maxItems` | number | `6` | Maximum memories automatically injected into agent context |
| `recall.injection.tokenBudget` | number | `1000` | Token budget for automatic memory injection |
| `reflection.enabled` | boolean | `false` | When `memory.enabled=true`, regenerate `.swarm/reflections/lessons.{md,json}` and allow bounded system-prompt reflection injection |
| `reflection.halfLifeDays` | number | `30` | Half-life used for signed outcome decay |
| `writes.mode` | string | `"propose"` | Normal agents can only create proposals |
| `redaction.rejectDurableSecrets` | boolean | `true` | Reject durable memories that contain likely secrets |
| `redaction.detectPii` | boolean | `false` | Run the PII detector over durable memory text at the write boundary and attach a types/score summary to proposals (issue #1466) |
| `redaction.piiDetector` | `"regex" \| "ner"` | `"regex"` | PII detector implementation: `regex` (dependency-free) or `ner` (requires the optional `@xenova/transformers` peer dependency; typed error when absent) |
| `redaction.rejectDurablePii` | boolean | `false` | Reject durable memory proposals whose PII score exceeds `piiThreshold`; rejections are logged to the memory audit log (SQLite provider) as `pii_rejected` (types/score only, never matched text) |
| `redaction.piiThreshold` | number | `0.7` | PII score threshold (max finding confidence) above which durable memories are rejected. Exclusive: a finding rejects only when its score is strictly GREATER; must be < 1 (scores never reach 1, so 1 would silently disable rejection and is rejected at parse) |
| `maintenance.lowUtilityMaxConfidence` | number | `0.45` | Confidence threshold used by `/swarm memory stale` low-utility reporting |
| `maintenance.lowUtilityMinAgeDays` | number | `30` | Age threshold used by `/swarm memory stale` low-utility reporting |

Memory stores durable state in `.swarm/memory/memory.db` by default. Legacy JSONL files under `.swarm/memory/` are migrated once into SQLite, backed up, and remain available through `memory.provider="local-jsonl"` for legacy/debug mode. Recall is scope-filtered and labels retrieved memory as untrusted background. Proposals do not become durable memory without curator or trusted gateway review. Reflection remains off unless both `memory.enabled` and `memory.reflection.enabled` are true. See [Swarm Memory](memory.md).

### PR Monitor

GitHub PR subscription and background polling infrastructure (FR-001). When enabled, the architect can subscribe to GitHub PRs and receive real-time status updates via the AutomationEventBus. Uses the `gh` CLI for all GitHub API calls; requires `gh` to be authenticated (`gh auth login`).

**Auto-subscribe**: when `pr_monitor.enabled: true` is set, PR monitoring is available without an additional feature flag — sessions can subscribe to PRs immediately via `/swarm pr subscribe`. In addition, when `auto_subscribe_on_pr_create` (default `true`) is set, a successful `gh pr create` run through the bash tool automatically subscribes the current session to the created PR — no manual command needed.

**Durable store**: subscription state is persisted to a bounded, crash-safe checkpoint at `.swarm/pr-monitor/subscriptions.checkpoint.json` (latest record per `correlationId` = sessionID + repoFullName + prNumber), with a bounded transition-audit tail at `.swarm/pr-monitor/subscriptions.audit.jsonl` (issue #2042). Reads are bounded by the live set — never by history. Pre-#2042 append-only `subscriptions.jsonl` logs migrate in crash-resumable 1 MiB chunks with an 8 MiB mutation budget plus at most one valid-record boundary (64 KiB); oversized corrupt lines are discarded incrementally, a larger in-budget source returns a retryable migration-in-progress error after the cursor is persisted, and sources above the 64 MiB admission ceiling refuse mutations before checkpoint publication and surface a repair hint. The cursor carries a bounded pre-migration baseline so a replaced legacy generation can restart cleanly without retaining stale folded records or dropping native subscriptions that existed before migration began. Archive replacement keeps the prior archive in a bounded rollback slot until the new candidate is verified and installed. Multiple sessions may independently subscribe to the same PR using a composite key. `/swarm pr status` surfaces storage health (checkpoint age, counts, bytes/pressure, corrupt/dropped counters, recovery resets, recovery source). A copied or moved store rebinds only after quarantining the foreign checkpoint and any co-copied legacy log to bounded slots; if quarantine cannot complete, the mutation fails closed and the existing state is preserved.

**Event types**: all PR events flow through the AutomationEventBus with types:
- `pr.subscribed`, `pr.unsubscribed`, `pr.status.updated`
- `pr.ci.failed`, `pr.ci.passed`
- `pr.new.comment`, `pr.merge.conflict`, `pr.merge.conflict_resolved`
- `pr.merged`, `pr.closed`
- `pr.review.approved`, `pr.review.changes_requested`
- `pr.subscription.expired`

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Master feature flag — enables PR monitoring |
| `poll_interval_seconds` | number | `60` | Seconds between poll cycles (30–300) |
| `max_subscriptions` | number | `20` | Maximum concurrent PR subscriptions (1–100) |
| `max_prs_per_cycle` | number | `5` | Maximum PRs polled per cycle (1–20) |
| `max_concurrent_pr_polls` | number | `3` | Maximum concurrent PR polls (1–10) |
| `poll_timeout_ms` | number | `30000` | Per-poll timeout in milliseconds (5000–120000) |
| `failure_threshold` | number | `5` | Consecutive failures before circuit breaker trips (1–20) |
| `cooldown_seconds` | number | `30` | Circuit breaker cooldown in seconds (5–600) |
| `max_cooldown_seconds` | number | `300` | Maximum cooldown with exponential backoff in seconds (30–3600) |
| `cleanup_ttl_days` | number | `7` | TTL in days for stale subscription cleanup (1–90) |
| `auto_unsubscribe_on_merge` | boolean | `true` | Automatically unsubscribe when PR is merged |
| `auto_unsubscribe_on_close` | boolean | `true` | Automatically unsubscribe when PR is closed (without merge) |
| `notify_ci_failure` | boolean | `true` | Emit notification on CI failure |
| `notify_new_comments` | boolean | `true` | Emit notification on new comments |
| `notify_merge_conflict` | boolean | `true` | Emit notification on merge conflict detection and resolution (`pr.merge.conflict` + `pr.merge.conflict_resolved`) |
| `notify_review_activity` | boolean | `true` | Emit notification on review state changes (`pr.review.changes_requested` + `pr.review.approved`) |
| `notify_merged` | boolean | `true` | Emit notification when the PR is merged (terminal event) |
| `notify_closed` | boolean | `true` | Emit notification when the PR is closed without merge (terminal event) |
| `notify_ci_success` | boolean | `false` | Emit notification when CI recovers / all checks pass (quiet by default) |
| `auto_pr_feedback` | boolean | `false` | When enabled, CI failure and merge-conflict events mechanically establish PR_FEEDBACK before routing fix work. Events arriving during PR_REVIEW or after a PR_FEEDBACK inventory freezes are durably queued and delivered mode-neutrally for a later round; they never override the active controller. |
| `event_delivery` | string | `"prompt"` | `"prompt"` wakes the subscribed session with a structured `<pr-activity>` message via the SDK session prompt; `"advisory"` is the legacy passive channel (session advisories surface on the next model turn) |
| `auto_subscribe_on_pr_create` | boolean | `true` | Automatically subscribe the session to a PR created via `gh pr create` in a bash tool call |

**Example** — enable PR Monitor with defaults:

```json
{
  "pr_monitor": {
    "enabled": true
  }
}
```

**Example** — customize polling parameters:

```json
{
  "pr_monitor": {
    "enabled": true,
    "poll_interval_seconds": 30,
    "max_subscriptions": 50,
    "max_concurrent_pr_polls": 5,
    "failure_threshold": 3,
    "auto_unsubscribe_on_merge": true
  }
}
```

**GH CLI wrappers** (`src/git/pr.ts`): since the #1660/#2471 poll consolidation, each per-PR poll issues exactly two `gh` spawns — one `gh pr view --json` snapshot (`getPRPollSnapshot`, returning status, merge state, review decision, and the full issue-comment list in a single payload) plus one `gh api repos/N/pulls/M/comments` call (`getPRReviewComments`) for inline review comments, which have no `gh pr view --json` equivalent. The five pre-consolidation wrappers (`getPRStatus`, `getPRChecks`, `getPRComments`, `getMergeState`, `getPRReviewState`) were removed; callers consume `PRPollSnapshot` instead.

Both remaining wrappers use `_internals.ghExecAsync` — they share the same DI seam pattern (see `gitignore-warning.ts:_internals`). No synchronous `ghExec`-based wrappers are currently exposed for PR monitoring.

**Polling worker** (`src/background/pr-monitor-worker.ts`): `PrMonitorWorker` is a standalone background class with start/stop/dispose lifecycle. It implements **two-phase change detection**:
1. `computeChanges()` — fetches current PR state (status, comments, merge, review) via async gh wrappers, then diffs against the last stored snapshot to produce a list of events and snapshot updates
2. `applyChanges()` — atomically emits events and persists snapshot updates

The worker is **lazily started** on first subscription (gated by `pr_monitor.enabled`). It is **timeout-guarded** — each per-PR poll races a `poll_timeout_ms` deadline, and `isTimedOut` closures guard every state mutation so late results never clobber the snapshot after a timeout. Plugin wiring in `src/index.ts` registers a `process.on('exit')` cleanup handler that stops the worker and unregisters event subscribers/delivery on shutdown. Stale subscriptions are removed via `sweepStale()` on each cycle.

**Event subscribers** (`src/background/pr-event-subscribers.ts`): subscribers attach to the AutomationEventBus for all nine gated event types (`pr.ci.failed`, `pr.ci.passed`, `pr.new.comment`, `pr.merge.conflict`, `pr.merge.conflict_resolved`, `pr.review.changes_requested`, `pr.review.approved`, `pr.merged`, `pr.closed`) and deliver each event to every subscribed session. Delivery chooses one channel per event+session (at-least-once: a wake accepted after the acceptance timeout can duplicate onto the advisory channel; duplicates share a dedup token):
- **Wake delivery** (`event_delivery: "prompt"`, default — `src/background/pr-event-delivery.ts`): the subscribed session is woken with a structured `<pr-activity>` message via the SDK session prompt, so idle sessions act on events immediately. Per-session queues are bounded (20 events, drop-oldest) with FIFO session eviction; events arriving while the session is busy are coalesced into one wake message flushed on `session.idle`. On wake failure the event falls back to the advisory push.
- **Advisory delivery** (`event_delivery: "advisory"`, legacy): events queue as session-scoped advisories with dedup tokens and surface on the session's next model turn.

After a successful delivery the subscription's `hasUnaddressedEvents` flag is cleared, so delivered events no longer exempt the subscription from the TTL sweep indefinitely.

### pr_review_resilience

Controls staged canary/fanout resilience for Profile A `PR_REVIEW` base waves.
**Disabled by default** (issue #2381): the legacy single-wave base dispatch is
the default path at every depth tier while the #2380 PR-review repair program is
incomplete. When explicitly enabled, depth tiers M and L must run each base
attempt as a singleton canary batch followed by a fanout batch for the remaining
unresolved obligations. Attempt 0 plus at most two retry attempts are allowed.
Tier S always keeps the legacy single-wave base dispatch.

The resilience circuit (issue #2382) counts only durable, typed terminal
provider failures: a lane settled as an error with a structured provider
classification. Observer deadlines, missing host clients, parser rejections,
policy gates, filesystem/Git errors, cancellations, and presumed-stale
observations never open, reopen, or close it. The threshold counts distinct
failed lanes per provider class — never owned dimensions, never repeated
collections of the same lane. An opened circuit blocks only new resilience
retry dispatch; collect, diagnose, cancel, abort, gap reporting, and disabling
this config block all remain available. After `circuit_open_duration_ms` the
circuit admits exactly one recovery canary probe: a typed provider failure
reopens it with a fresh interval, a success closes it and clears the evidence,
and an inconclusive outcome restarts the cooldown without changing any state.
Circuits that were persisted by older, unversioned plugin builds migrate once
to a closed, non-blocking record whose historical evidence is waterlined. The
current `enabled` value is always authoritative: flipping it to `false`
disarms an already-admitted workflow immediately (the persisted circuit stays
on disk for audit only), and re-enabling later starts from a clean closed
generation that cannot resurrect pre-disable evidence. Residual caveat: if the
process crashes in the instant between the config flip and the next dispatch,
the disable marker write can be lost; the circuit is inert the whole time
resilience stays disabled, and after a later re-enable an already-open
circuit recovers through the normal probe cycle instead of receiving the
clean reset.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Enable staged canary/fanout base-wave resilience for Profile A PR review. The default `false` uses the legacy one-wave base dispatch; set `true` to opt in. |
| `canary_probe_ms` | number | `300000` | Milliseconds to wait before probing whether an unresolved canary lane is still live (1–3600000). |
| `status_probe_timeout_ms` | number | `2000` | Deadline for the bounded status probe that decides whether a canary is still live before admitting a later retry (1–60000). |
| `correlated_failure_threshold` | number | `2` | Number of distinct terminal provider-failed lanes of the same provider class that opens the resilience circuit and blocks further staged attempts (2–8). One consolidated lane counts once regardless of how many dimensions it owns, and repeated collections of one lane count once. |
| `max_retry_attempts_after_initial` | number | `2` | Maximum retry attempts after attempt 0. The controller therefore allows attempts 0, 1, and 2 by default (0–2). |
| `circuit_open_duration_ms` | number | `60000` | How long an opened resilience circuit stays open before it admits exactly one recovery canary probe (1000–1800000). Applies to the initial open and to every provider-failure reopen. |

**Example** — opt in to staged canary/fanout resilience (off by default):

```json
{
  "pr_review_resilience": {
    "enabled": true
  }
}
```

**Example** — the default: staged canary/fanout off, legacy one-wave base dispatch:

```json
{
  "pr_review_resilience": {
    "enabled": false
  }
}
```

### review_routing

Controls the issue #2491 semantic-review route receipt gate. Newly routed
Stage-B work is checked against a versioned receipt naming the exact reviewer
and test-engineer identities required by the semantic router. A task durably
exempt from the `test_engineer` gate (see the exemption notes in the "QA
gates reference" section) gets a receipt with zero test-engineer slots, and completeness
then covers the reviewer identities only. Missing,
malformed, duplicate, foreign, or wrong-role receipts block advancement.
Router failures are fail-open only when the producer writes an explicit typed
router-error receipt (including `NO_CHANGED_FILES`); the outcome remains
visible in the `.swarm/pr-review/route-receipts/` audit record.

The default is on. Existing in-flight work created before versioned route
receipts are available follows a one-release `legacy_unrouted` compatibility
path with disclosure. Set `enforce_receipts` to `false` only as a temporary
operator rollback; the route producer continues recording receipts.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enforce_receipts` | boolean | `true` | Require exact version-1 semantic-review route receipts before Stage-B advancement. Set `false` for the one-release rollback. |

**Example** — temporary rollback during migration:

```json
{
  "review_routing": {
    "enforce_receipts": false
  }
}
```

### dispatch_protection

Dispatch protection for native `task` delegations (issue #2507): an
action-local spawn-failure circuit breaker plus a token-bucket dispatch rate
limit. **Enabled by default** (matching the guardrails family —
`guardrails.enabled` also defaults to true); the defaults are conservative and
never wait in normal use. Set `enabled: false` to opt out of both mechanisms,
or `rate_per_second: 0` to disable only the limiter.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Master switch. `false` disables the spawn circuit and the rate limiter entirely. |
| `spawn_failure_threshold` | integer | `3` | Repeated actual dispatch failures of the SAME semantic action (1–50) that open that action's circuit. |
| `half_open_after_ms` | integer | `30000` | How long an open circuit stays open (1–3,600,000 ms) before exactly one recovery probe is admitted. An OPEN episode always denies at least once before any probe. |
| `rate_per_second` | number | `10` | Token-bucket refill rate per second (0–10,000). `0` disables rate limiting. Fractional rates (e.g. `0.2`) are accepted. |
| `burst_capacity` | integer | `10` | Tokens available immediately before pacing begins (1–10,000). Dispatches beyond the burst are PACED (awaited), never denied. |

Behavior notes:

- The circuit is keyed by session + invocation + semantic action digest
  (`createActionIdentity`), denies only the matching action, and a corrected
  success clears only that action. Read, diagnose, repair, rescope, abort and
  handoff controls remain reachable while a circuit is open; there is no
  global breaker.
- Rate limiting applies only to the native `task` tool; read/diagnose/repair
  controls never wait.
- Per-project bucket state persists in the existing coordination store
  (namespace `dispatch.token-bucket`); a fresh process rehydrates from that
  row, so an exhausted bucket does not grant a fresh burst after a restart.
  Persistence is debounced to PACED acquires (those that had to wait): a
  burst fully consumed without ever pacing writes no row, so a restart in
  that window grants one fresh burst. If persistence writes fail, the
  in-memory bucket keeps pacing the live process (fail-open) and a restart
  likewise grants one fresh burst.

**Example** — opt out entirely:

```json
{
  "dispatch_protection": {
    "enabled": false
  }
}
```

**Example** — keep the breaker, disable only the rate limiter:

```json
{
  "dispatch_protection": {
    "rate_per_second": 0
  }
}
```

### lane_liveness_watchdog

Controls the lane-liveness watchdog for PR workflow lanes (issue #2506): a
typed execution deadline and an advisory stall escalation. **Enabled by
default** (flipped from the original #2506 default-off contract by the
#3312/#3313 settlement-honesty work): an omitted section and an empty
section `{}` both resolve the enabled watchdog with the frozen defaults
below, so every PR-lane settlement observes one coherent policy without any
configuration. `enabled: false` is the full opt-out — with it (and only with
it, short of a `0` knob) PR-lane settlement is byte-identical to the
pre-#2506 substrate (age-only settlement, the fail-open liveness probe,
probe retention, and the human-only force abort). Each numeric field still
disables its own feature at `0` while leaving the others armed.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Arm the watchdog (default). `false` runs no probes, writes no watchdog events, and forces the 30-minute reachability floor as the settlement horizon, overriding any `timeout_ms`. |
| `timeout_ms` | number | `1800000` | When enabled and non-zero, the single effective PR-lane settlement horizon in milliseconds (0–86400000); the default equals the 30-minute reachability floor. `0` disables the execution deadline and restores the reachability-floor fallback. |
| `stall_threshold_ms` | number | `300000` | Activity window for stall detection in milliseconds (0–86400000). Stall escalation is active only when this and both thresholds below are non-zero. |
| `stall_min_steps` | number | `5` | Observable transcript steps within the window that count as progress (0–10000). |
| `stall_token_threshold` | number | `200` | Estimated tokens within the window that count as progress (0–1000000). |

**The single effective horizon.** An enabled watchdog with `timeout_ms > 0`
owns the PR-lane settlement horizon. Everything else — `enabled: false` (the
opt-out) or `timeout_ms: 0` — falls back to the 30-minute
reachability floor (`DEFAULT_STALE_DELEGATION_TIMEOUT_MS`), which must never
disappear: it is the guarantee that abort and completion cannot be
permanently blocked by a lane whose backing process died. A disagreement
with `hooks.background_pending_timeout_minutes` is disclosed
(`conflictDisclosed` on the gate's horizon resolution) but never resolved
into a second horizon; the effective horizon remains the one settlement
authority.

**Typed liveness conditions.** The watchdog keeps five conditions
distinguishable, with the frozen precedence `completed_failure` >
`observer_deadline` > `provider_retry_in_flight` > `execution_deadline` >
`idle_failed_child`:

- `observer_deadline` — the caller's collection wait budget expired while the session is live or unknown; observer noise, never child failure, never a terminal transition.
- `provider_retry_in_flight` — the host reports the session in `retry`: provider latency with its own bounded retry owner; retained even past the horizon.
- `completed_failure` — the ledger already holds a terminal error: the lane completed with a real (failed) outcome, not a liveness signal.
- `idle_failed_child` — an open record whose session is idle or absent below the horizon: no terminal write AND no observed progress. This is also the condition family stall-escalation events carry for lanes that are still running but producing below both thresholds.
- `execution_deadline` — the lane exceeded the effective execution horizon: aborted best-effort and settled with its real outcome. With the deadline active this overrides probe retention for `busy` lanes (a `retry` lane stays retained — provider latency owns its retry).

**Stall escalation and the `pr_workflow_lane_watchdog` event.** When stall
escalation is armed, the gate evaluates the lanes a settlement still
considers open — one shared status query, the same directory-wide probe the
settlement path uses, with no per-lane fan-out. Each `busy`/`retry` lane
whose observed activity in the last `stall_threshold_ms` missed BOTH the
step and the estimated-token thresholds is escalated; escalation is advisory
only (an escalated lane is never settled or aborted by it — the operator
inspects the transcript or uses the human-only force abort). Every
escalation and progression observation is disclosed as a
`pr_workflow_lane_watchdog` event in `.swarm/events.jsonl`, carrying the
typed condition, the effective horizon and its source, the escalated lane
ids (bounded to 10), and the stall thresholds. Re-escalation is durably
deduped per (session, lane label): a lane is not escalated again until
activity is observed since its last escalation, proven from the durable
event log itself (an `escalated: false` + `activityObserved: true`
observation record), so the dedup survives state resets without forking a
second durable state file. The suppression window is bounded by the event
log's retention — an escalation stops suppressing once it folds out of the
log (7-day fold or tail truncation, whichever comes first). Sessions never
suppress each other: the dedup only reads events written by the settling
session's own ID.

**Activity reading in v1 is zero-by-default.** The host API exposes no
provider-true per-session token counts and no bounded per-lane transcript
read that fits the frozen one-status-call probe budget, so the built-in
activity reader treats EVERY lane as zero activity: each open `busy`/`retry`
lane escalates once per (session, label) when the stall window fires, and
the progression/re-arm path activates when a transcript-backed reader is
wired (the `readLaneActivity` seam exists for exactly that). The
`stall_min_steps` and `stall_token_threshold` values are the thresholds the
escalation disclosure reports and the bounds a future reader satisfies;
with the v1 zero reader no activity input can exceed them, which is the
conservative direction for stall escalation (escalate, then let the
operator inspect). A structured `stall` block on each escalation event
carries the first escalated lane's observed values beside those thresholds.

**Example** — the default: watchdog on with the frozen defaults (30-minute
horizon, 5-minute stall window, 5 steps / ~200 estimated tokens). An omitted
or empty section resolves exactly this policy:

```json
{
  "lane_liveness_watchdog": {
    "enabled": true
  }
}
```

**Example** — opt out entirely (settlement falls back to the age-only
substrate described above):

```json
{
  "lane_liveness_watchdog": {
    "enabled": false
  }
}
```

### pr_review_legacy_transcript_compatibility

Controls the deprecated transcript-row fallback for Profile A `PR_REVIEW`
base and micro discovery lanes.

Default: `false`. When omitted or `false`, newly dispatched Profile A
discovery lanes are structured-only: they must settle through exactly one
`submit_pr_review_result` receipt, and later prose, truncation, or transcript
incompleteness cannot replace that receipt. The legacy `[CANDIDATE]` and
`[CLEAN]` transcript rows remain a migration-only compatibility path.

Enable this only to collect legacy in-flight lanes or to interoperate with an
older host during the migration window. The compatibility decision is snapped
into each dispatched lane, so toggling the config later does not silently widen
or strand an already-running review. A present-but-invalid structured result
still fails closed and never falls back to transcript parsing.

Profiles B/C are unchanged by this setting: without the Profile A controller,
their lane transcripts remain the native exchange surface.

Structured submissions persist background-delegation schema v4 records. Before
downgrading to a binary without schema v4 support, drain active structured
reviews or apply a compatible migration/reader. An older lenient reader skips
the entire unknown v4 record, so the lane appears absent and later mutations
become no-ops; strict recovery rejects the store as incompatible and fails
closed. Neither outcome preserves an active structured review.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `pr_review_legacy_transcript_compatibility` | boolean | `false` | Opt in to the deprecated transcript-row fallback for Profile A PR-review base/micro discovery lanes during migration. |

**Example** — temporarily enable the legacy transcript fallback:

```json
{
  "pr_review_legacy_transcript_compatibility": true
}
```

### todo_gate

Controls the TODO gate that warns about or blocks high-priority TODO/FIXME/HACK/XXX comments recorded as task gate evidence.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable/disable the TODO gate (producer recording and both consumers) |
| `max_high_priority` | number | `0` | Maximum allowed high-priority TODOs (FIXME/HACK/XXX) before warning. `0` means warn on any occurrence. Set to `-1` to disable the threshold check. |
| `block_on_threshold` | boolean | `false` | If `true`, block phase completion when the threshold is exceeded. If `false`, the gate is advisory only (warns but does not block). |

**How it works:**

- **Producer:** `todo_extract` accepts an optional `task_id` (N.M format). When provided and `todo_gate.enabled` is not `false`, the scan records its high-priority (FIXME/HACK/XXX) count as a `todo_scan` field in `.swarm/evidence/{task_id}.json` (priority, count, per-entry `file:line` details capped at 50, and a `recorded_at` timestamp). The evidence is a point-in-time snapshot of the scanned paths — re-run `todo_extract` with the same `task_id` after resolving comments to refresh it.
- **Consumer `check_gate_status`:** the recorded count is returned in the `todo_scan` field and compared against `max_high_priority`. When the count exceeds the threshold, the tool appends an advisory line to `message` (default), or with `block_on_threshold: true` marks the task `incomplete` with a `todo_gate (BLOCKED — N high-priority TODOs exceed max M)` missing-gate entry. A malformed config file is recovered by the config loader to schema defaults, so the TODO gate is evaluated with DEFAULT settings (advisory, `max_high_priority: 0`) rather than skipped — only an unexpected loader error skips evaluation (debug-logged). This differs from `phase_complete`, which fails closed on config parse errors.
- **Producer tag scoping:** `todo_extract` only records `todo_scan` evidence when the invocation's tag set covers the full high-priority class (`FIXME,HACK,XXX`). A custom `tags` filter that omits any of them skips recording (debug-logged) — a filtered scan cannot certify the task-level high-priority count the gate enforces. The default tag set always qualifies.
- **Consumer `phase_complete`:** the `todo_gate` preflight gate evaluates the recorded `todo_scan` evidence of every task in the phase. With the threshold exceeded it warns (advisory) or blocks (with `block_on_threshold: true`) phase completion, listing the recorded `file:line` evidence and a repair step (resolve or remove the listed comments, or adjust the `todo_gate` config, then re-run `todo_extract` with the `task_id` to refresh the evidence). The gate is bypassed under an active Turbo policy like the other standard gates.
- **No producer, no gate:** when no task carries `todo_scan` evidence, neither consumer warns or blocks — a gate cannot act without an available producer. `enabled: false` disables recording and both consumers entirely.

### skillPropagation

Intelligent skill tracking, scoring, and recommendation system for agent delegations.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable/disable automatic discovery, scoring, warnings, recommendations, and injection. Explicit `SKILLS:` integrity remains enforced. |
| `enforce` | boolean | `false` | When `true`, block delegations missing the `SKILLS:` field. Advisory mode (default) only warns. |
| `audiences` | string[] | `[]` | Project/domain tags accepted in addition to `swarm-plugin` (maximum 16 lowercase tokens, 64 characters each). Reserved `swarm-plugin` and `runner:*` values are rejected. |

**What it does:**
- Logs all skill delegations to `.swarm/skill-usage.jsonl` with session-scoped entries
- Scores available skills by relevance based on frequency, compliance, recency, and task diversity
- Provides recommendations when delegating without a `SKILLS:` field
- Auto-populates `.swarm/context.md` with an "Available Skills" section
- Supports explicit routing via `.opencode/skill-routing.yaml` (Phase 2)
- Filters tagged skills by project/domain audience and the active `runner:opencode` dimension

**Guardrails:**
- Relevance scoring threshold: 0.5 (skills below this are not recommended)
- Maximum recommendations per delegation: 5
- Scoring budget safeguard: Skipped when session exceeds 500 skill-usage entries
- Graceful degradation: Zero installed skills = zero friction (no warnings, no blocks)
- Explicit `SKILLS:` references must resolve to a readable, in-project SKILL.md with valid frontmatter and a matching audience even when automatic propagation is disabled

**Example:**

```json
{
  "skillPropagation": {
    "enabled": true,
    "enforce": false,
    "audiences": ["ragappv3"]
  }
}
```

Skill frontmatter may declare one domain or a bounded list of domain and runner constraints under the spec `metadata:` map (issue #2907; a legacy top-level `audience:` still resolves during the transition):

```yaml
metadata:
  audience: ragappv3
```

or, with a runner constraint (a single `audience` key — a second `audience`
child under the same `metadata:` block is a duplicate key and fails closed):

```yaml
metadata:
  audience: '["ragappv3", "runner:opencode"]'
```

Domain values use OR semantics with other domain values; `runner:*` values use OR semantics with other runner values; the two dimensions are ANDed. Thus `["ragappv3", "runner:claude"]` does not match an OpenCode runner even when the project accepts `ragappv3`. An absent audience remains unscoped/match-all for backward compatibility; an explicitly empty or malformed audience fails closed, as does a metadata-vs-top-level audience conflict.

**Skill routing file** (`.opencode/skill-routing.yaml`):

```yaml
version: 1
routing:
  coder:
    - path: .claude/skills/writing-tests/SKILL.md
      keywords: ["test", "testing", "writing tests"]
    - path: .claude/skills/engineering-conventions/SKILL.md
      keywords: ["engineering", "conventions", "invariants"]
  reviewer:
    - path: .claude/skills/swarm-pr-review/SKILL.md
      keywords: ["review", "security", "audit"]
  test_engineer:
    - path: .claude/skills/running-tests/SKILL.md
      keywords: ["test execution", "test runner", "running tests"]
  sme:
    - path: .claude/skills/research-first/SKILL.md
      keywords: ["research", "documentation", "external sources"]
  docs:
    - path: .claude/skills/quality-docs-manager/SKILL.md
      keywords: ["documentation", "knowledge", "ADRs"]
  designer:
    - path: .claude/skills/frontend-design/SKILL.md
      keywords: ["frontend", "UI", "design"]
```

Routing skills are merged with scored recommendations, with explicitly routed skills receiving a boosted score (0.9) to prioritize them.

## Guardrails core limits (`guardrails.*`)

Reference for the base guardrail fields, taken from `GuardrailsConfigSchema`
(`src/config/schema.ts:1202`). Out-of-range values fail schema validation.
Per-agent overrides live under `guardrails.profiles` (a record of profile
objects keyed by name); the loop-containment and sandbox fields have their own
sections below.

| Field | Type | Default | Range | Meaning |
|-------|------|---------|-------|---------|
| `enabled` | boolean | `true` | — | Master switch for optional guardrail enforcement. See [Mandatory lifecycle vs optional enforcement](#mandatory-lifecycle-vs-optional-enforcement-guardrailsenabled-issue-2664). |
| `max_tool_calls` | number | `200` | 0–1000 | Tool-call budget per agent window. `0` disables the tool-call limit (the check only runs when the value is above 0). |
| `max_duration_minutes` | number | `30` | 0–480 | Elapsed-time budget per agent window, in minutes. `0` disables the duration limit. |
| `max_repetitions` | number | `10` | 3–50 | Repetition count at which the repetition limit trips. |
| `max_consecutive_errors` | number | `5` | 2–20 | Consecutive tool errors at which the error limit trips. |
| `max_transient_retries` | number | `5` | 0–20 | Declared retry allowance for transient failures. The schema carries no further description. |
| `warning_threshold` | number | `0.75` | 0.1–0.9 | Fraction of a limit (tool calls, duration, repetitions, errors) at which a soft warning is raised before the hard limit. |
| `idle_timeout_minutes` | number | `60` | 5–240 | Minutes without a successful tool call at which the idle limit trips. For coder roles it also sets the coder-settlement liveness quiet period (the longest coder value of every project and worktree lane loaded in the process, at least 30 minutes; issue #4199). |
| `no_op_warning_threshold` | number | `15` | 1–100 | Threshold at which the first stage of the no-op (non-writing) warning ladder latches. |
| `max_coder_revisions` | integer | `5` | 1–20 | Coder revision count at which a `CODER REVISION LIMIT` advisory is pushed telling the architect to escalate or change approach (`src/hooks/guardrails/index.ts:1513`). |
| `runaway_output_max_turns` | integer | `5` | 1–20 | Consecutive long-output turns without a tool call at which the runaway-output hard STOP guidance is injected (`src/hooks/guardrails/messages-transform.ts:517`). |
| `block_destructive_commands` | boolean | `true` | — | Block destructive shell commands. |
| `interpreter_allowed_agents` | string[] | unset | — | Restricts the bash/shell interpreter to the listed agent roles (matched case-insensitively after swarm-prefix stripping). Unset means every agent may use bash/shell. An empty array blocks **all** agents including the architect; omit the field instead. |
| `shell_audit_log` | boolean | `true` | — | Append every bash/shell invocation, with known secret patterns redacted, to `.swarm/session/shell-audit.jsonl`. |
| `qa_gates.required_tools` | string[] | `["diff","syntax_check","placeholder_scan","lint","pre_check_batch"]` | — | Declared by the schema as part of the optional `qa_gates` object; the schema carries no further description. |
| `qa_gates.require_reviewer_test_engineer` | boolean | `true` | — | Declared by the schema as part of the optional `qa_gates` object; the schema carries no further description. |

**Built-in per-role profiles override these base values.** For known roles,
`resolveGuardrailsConfig` merges `{...config, ...builtInProfile, ...userProfile}`
(`src/config/schema.ts:1406-1410`), where the built-in profiles come from
`DEFAULT_AGENT_PROFILES` (`src/config/schema.ts:1145-1196`). A top-level
`guardrails.max_tool_calls`, `max_duration_minutes`, `max_consecutive_errors`,
or `warning_threshold` therefore does not change those fields for a role that
has a built-in profile. For example, `architect` runs with no tool-call or
duration limit (`0`/`0`), and `coder` runs with `max_tool_calls: 400`,
`max_duration_minutes: 45`, `max_consecutive_errors: 8`, and
`warning_threshold: 0.85`. Only an entry under `guardrails.profiles.<role>`
takes precedence over the built-in profile; the defaults in the table apply to
roles without one.

The coder duration also bounds coder-settlement recovery (issue #4199): an
in-process coder dispatch claim is reclaimed without `--force`, by the next
recovery of that task, once its settlement record is older than the stale-claim TTL: the longest
coder-role `max_duration_minutes` of every project and worktree lane loaded
in that process plus 30 minutes (at least 2 hours). No coder session in that
process may have a tool call in flight younger than that TTL, or activity
within the liveness quiet period: the
longest coder-role `idle_timeout_minutes` (60 by default) of every project
and worktree lane loaded in that process, at least 30 minutes, so a coder
that guardrails still treats as live is not reclaimed, except a single tool
call older than that TTL, which guardrails cannot trip until that call
returns. A coder that resumes after more than 2 hours of complete silence
is no longer recognised as a coder until its next agent message, so it does
not keep the claim (the process has dropped its session, and unless the
host names the agent on each tool call, its next tool call is recorded as
the architect's). Setting any coder-role `max_duration_minutes` to `0` or
`idle_timeout_minutes` above 120 (the process drops a session after 2 hours
without activity, so a longer quiet period cannot be honoured),
`guardrails.enabled` to `false`, or `hooks.agent_activity` to `false` turns
that reclaim off, and it does so for every claim in the process when any
project or worktree lane loaded there sets it. Each worktree-lane dispatch
registers its own lane's settings, and its settings keep counting until
OpenCode restarts, even after that project or lane is closed; at the
256-registration cap the oldest registration whose project holds no live
claim is dropped and its settings carry over to a newer one (if every
registration holds a claim, the oldest is dropped and its claims fall back
to `--force`). A lane whose
plugin init never registered has no hooks, so its coder is invisible to both
the guard and the reclaim policy. `idle_timeout_minutes` has no disabled value (the schema
requires 5 to 240); a coder idle timeout that is not a positive finite
number, which only a programmatically built config can carry, also turns
the reclaim off rather than presuming the coder idle. Like the duration limit itself, the value is
taken from the config loaded at plugin startup (both the TTL and the quiet
period); editing the file mid-session changes neither until OpenCode
restarts. See
`docs/coder-settlement-recovery.md`.

The built-in per-role limits:

| Role | Tool calls | Minutes | Consecutive errors |
|------|-----------:|--------:|-------------------:|
| `architect` | unlimited | unlimited | 8 |
| `coder`, `test_engineer` | 400 | 45 | 8 |
| `reviewer` | 200 | 30 | 8 |
| `explorer` | 150 | 20 | 8 |
| `designer` | 150 | 20 | 5 |
| `critic`, `sme`, `docs` | 200 | 30 | 5 |

The `designer`, `critic`, `sme`, and `docs` profiles do not set `max_consecutive_errors`, so their 5 is the base `guardrails.max_consecutive_errors` default, and a top-level value changes it for them.

## Guardrails — loop containment (`guardrails`)

Two escalation ladders bound the failure modes where an agent keeps burning
turns without making progress (issue #2063). Both are per-session, in-memory,
and additive to the existing `guardrails` block — omit them and the defaults
below apply.

### Mandatory lifecycle vs optional enforcement (`guardrails.enabled`, issue #2664)

`guardrails.enabled: false` disables OPTIONAL policy enforcement only:
deny rules, authority/scope denials, destructive-command blocks, sandbox
enforcement, budget limits, and prompt-directive advisories. MANDATORY
lifecycle bookkeeping stays active in BOTH modes (AGENTS.md invariant 9):

- Stage A pre-check receipts: every `pre_check_batch` outcome is correlated
  with its task and durably recorded (`stage_a_passed` / `stage_a_failed`
  workflow transitions), so accepted and rejected work stays observable.
- Exact-bound scope-lease maintenance: a successful authorized write still
  renews the owning scope binding's lease (revision CAS bump + expiry
  extension). Foreign, expired, and released ownership never renews.
- One structural bound stays fail-closed in both modes: patch payloads over
  1 MB (1,000,000 bytes) are rejected (`WRITE BLOCKED: Patch payload exceeds
  1 MB`) because authority cannot be verified for an unbounded write set.
- Verifier-config protection is ALSO unconditional (#3120): writes to the
  built-in verifier-config globs (`**/oxlintrc*`, `**/.oxlintrc*`,
  `**/.eslintrc*`, `**/eslint.config.*`, `**/.prettierrc*`,
  `**/prettier.config.*`, `**/biome.json`, `**/biome.jsonc`,
  `**/tsconfig*.json`, `**/.secretscanignore`, `**/.golangci*` — the exact
  `BUILT_IN_VERIFIER_CONFIG_GLOBS` set, plus configured
  `authority.verifier_config_paths`) are denied for EVERY agent role,
  including the OpenCode-native roles otherwise exempt from swarm write
  restrictions, and the denial fires even with `guardrails.enabled: false`.
  These files are owner policy for the verification system itself (the
  secretscan Stage-A gate trusts `.secretscanignore`), so their integrity is
  not switchable by the general enforcement knob. Boundary note: script
  runners (`npm run <script>`, `bun run <script>`, `node <file>`) are not
  treated as shell write vectors — their targets are not statically
  knowable and blocking them would break every legitimate build; see the
  `shell-write-detect` module documentation.

Every completed `pre_check_batch` call also records exactly ONE bounded
route event (`type: "stage_a_gate_route"`) in `.swarm/events.jsonl`, with
fields `route`, `sessionID`, `callID`, `taskId` (null when unattributable),
`guardrailsEnabled`, `ts`. Every string field is sanitized and sliced to at
most 128 characters, so a worst-case line stays far below the core event
store's 256 KiB per-line cap. The closed route vocabulary:

| route | Meaning | Operator recovery |
|---|---|---|
| valid_pass | Correlated PASS applied; task advanced to pre_check_passed | None — proceed to Stage B |
| pre_check_failed | Correlated FAIL applied; task moved to rework_required | Re-dispatch the coder with the findings |
| pre_check_infra_failed | Correlated FAIL classified as infrastructure-only (a gate execution/persistence error — e.g. a missing tool, a scan-process failure, or an evidence-bundle write error — with no findings on the code under gate); NO transition written, the task's retry budget and workflow state are untouched | Do NOT re-dispatch a coder — repair the environment or the reported storage condition, then re-run the gate |
| invalid_result | Result not decodable as a valid pre_check_batch outcome; no transition | Re-run the gate; check the tool output contract |
| no_task_correlation | Completed gate call with no attributable task | Run `/swarm recover` to repair attribution, then re-run the gate |
| attribution_ambiguous | Durable fallback could not safely attribute (multiple candidates, or sole candidate unbound/unverifiable) | Run `/swarm recover` to repair Stage A attribution |
| late_result | Correlation generation stale (task repaired/re-generated meanwhile); nothing written | Re-run the gate against the current generation |
| duplicate_result | Idempotent replay of an already-applied receipt; no state change | None — the receipt already landed |
| terminal_settlement_wedge | Scanned files match a task whose workflow sits at idle/blocked behind a COMMITTED (terminal) coder settlement — the mechanical Stage A write is state-blocked, so the result was not recorded | Run `recover_stage_a_task` (architect-only, audited) when the settlement still justifies Stage A; otherwise dispatch a coder round with a real in-scope mutation, then re-run the gate |

Registered-host validation: `tests/integration/guardrails-registered-host-stage-a.test.ts`
boots the real plugin `server()` (XDG-hermetic), executes `placeholder_scan`
and `syntax_check` through the registered tool map, and drives
valid/rejected receipts through the registered `tool.execute.before/after`
hooks with guardrails enabled and disabled; expected result classes are
bounded JSON tool outputs plus the durable states and route events above.

### Communication debug log maintenance (`prune_communication_log`)

A project that keeps a `.swarm/swarm_communication_debug.md` incident log
(the swarm-communication debugging convention) gets two maintenance paths:

- **Auto-prune** (session-close maintenance pass): a `## Vorfall` incident
  whose `Status:` line says closed (leading verdict word wins —
  `GESCHLOSSEN`/`closed`/`OFFEN`/`open`, bold markdown accepted) AND whose
  every `Task-ID:` has workflow evidence at terminal `complete` is removed
  automatically; every removal appends a `communication_log_pruned` core
  event. The pass is bounded (1 MB), idempotent, mtime-memoed, lock-serialized,
  and fail-open — a locked or failing pass leaves the file untouched for the
  next run.
- **AI release** (the `prune_communication_log` tool, architect-only,
  audited): everything else — a closed entry whose task is not provably
  complete (or that names no task), or an entry without a Status line — is
  never auto-removed. The tool's no-argument mode reports the AI-release
  worklist with per-entry reasons; with `entry_headline` + `reason` it
  removes exactly ONE closed-or-unclear entry and audits the decision to
  the core events log. Open incidents and the structural sections (header,
  format, open-points lists) are never touched.

### File authority defaults (`authority`)

Each agent role has a default write rule, defined in `src/hooks/guardrails/file-authority.ts` (`DEFAULT_AGENT_AUTHORITY_RULES` and `AUTHORITY_ROLE_CAPABILITIES`). Override them with `authority.rules.<role>`, which accepts fields such as `allowedPrefix`, `blockedPrefix`, `allowedExact`, `blockedExact`, `blockedZones`, and `readOnly`.

| Role | Default write rule |
|------|--------------------|
| `architect` | Anywhere except `.swarm/plan.md`, `.swarm/plan.json`, the `generated` and `config` zones, and linter and formatter configuration files. |
| `coder` | No allowlist: anywhere except `.swarm/` and the `generated` and `config` zones. |
| `reviewer` | `.swarm/evidence/` and `.swarm/outputs/` only. `src/` and `.swarm/plan.*` are blocked. |
| `test_engineer` | `tests/`, `test/`, and test-file naming conventions at any depth, plus `.swarm/evidence/`. Other paths under `src/` are blocked. |
| `docs`, `docs_design`, `designer` | `docs/`, Markdown, MDX, and reStructuredText files, and `.swarm/outputs/`. `docs_design` is also blocked from `src/**` and `lib/**` and may write `reference/traceability.json`. |
| `critic` | `.swarm/evidence/` only. |
| `critic_oversight`, `critic_finding_validator` | No direct writes. They change state only through their dedicated tools. |
| `curator_init`, `curator_phase`, `curator_postmortem`, `curator_consolidation`, `skill_improver`, `spec_writer` | No direct writes. They change state only through their dedicated tools. |
| `build`, `plan`, `general`, `explore` (OpenCode-native roles) | No swarm role or scope write rules (`DEFAULT_AGENT_AUTHORITY_RULES` in `src/hooks/guardrails/file-authority.ts` gives them empty rule sets). The checks that apply to every agent still apply: the universal deny paths, workspace containment, the symlink block, and the protected verifier configuration files. |
| `compaction`, `title`, `summary` (OpenCode-native roles) | No authority classification. While `authority.enabled` is true (the default), a direct file write from these roles is denied as an unknown agent (`AUTHORITY_UNKNOWN_AGENT`). |
| `explorer`, `sme`, `researcher`, `critic_sounding_board`, `critic_drift_verifier`, `critic_hallucination_verifier`, `critic_architecture_supervisor`, `council_generalist`, `council_skeptic`, `council_domain_expert` | Read-only. |

### File zones and `blockedZones` (architect write authority)

`classifyFile` (src/context/zone-classifier.ts) assigns every path one of
`production`, `test`, `config`, `generated`, `docs`, `build`, `state`. The
`state` zone is ONLY `.swarm/loop/**` — the architect's own loop-run state
(the `AUTHORITY_POLICY_DENY` wedge fix). Gate-integrity surfaces under
`.swarm/` keep their base classifications (`.json` → `config`, ledgers and
logs → `production`), so the architect's default `blockedZones`
(`generated`, `config` — the #894 lint-bypass class) keeps blocking evidence
bundles, route receipts, `full-auto-state.json`, and `session/` state; a
consumer that must lock the loop state down too can add `blockedZones:
["state"]` to an agent rule (older plugin versions reject the value —
7.205.12+ accepts it).

### Gate-denial escalation

Every fail-closed `tool.execute.before` hook (guardrails authority, scope
guard, delegation gate, PR-workflow obligations, Full-Auto) blocks a tool call
by throwing. Nothing previously counted how many times the *same* denial was
re-triggered, so an agent could re-issue an identical rejected dispatch
indefinitely. Denials are now classified by the leading code token of the error
message (`ACCEPTANCE_FIELD_REQUIRED`, `SCOPE_NOT_DECLARED`, …) and counted per
session, tool, and code.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `gate_denial_warn_threshold` | number (≥ 1) | `3` | Consecutive same-cause denials before "do NOT retry the same dispatch" guidance is appended to the denial text the agent reads. |
| `gate_denial_stop_threshold` | number (≥ 1) | `5` | Consecutive same-cause denials before the denial additionally carries a hard STOP directive, an advisory is queued, and a `gate_denial_loop` telemetry event is emitted. |

The agent prompts separately instruct stopping after **2** failed self-recovery
attempts for the same error code — deliberately stricter than this mechanical
3/5 ladder, which is the backstop for an agent that ignores its prompt.

Guidance is **appended only** — the original message, and therefore the leading
code token, is preserved byte-for-byte, and the error still propagates so the
tool call is still rejected. User cancellations (`AbortError`) are excluded
entirely: they neither count toward a streak nor clear one.

A streak is tracked per (session, tool, dispatch target, cause) and resets only
when the chain lets *that* tool through *for that dispatch target* — so a
successful `Task` to `explorer` does not clear an in-progress denial loop
against `coder`. Denials whose message carries no recognizable leading code
token are pooled under a single `UNCLASSIFIED` bucket; that bucket can still
reach `gate_denial_warn_threshold`, but never the STOP rung, because repeats
there are not evidence of one repeating cause.

### Execution-stall ladder

Bounds a session that is armed for execution (a subagent dispatch was attempted,
or a task moved to `in_progress`) but keeps making tool calls that produce no
progress event.

An episode disarms — resetting every counter — on **either** of two conditions:

- **Idleness**: `execution_stall_episode_minutes` with no tool calls at all.
  Idleness, not elapsed time since arming, so a long slow stall still reaches
  the hard rung.
- **No open task**: the plan carries no task with status `in_progress`. Checked
  right after a status update settles a task, and again on the periodic
  workspace probe so an out-of-band plan change is picked up too. This is what
  keeps a session that finishes its execution phase and moves on to commit, CI,
  and reporting work from being denied. A missing or unreadable plan is *not*
  treated as "no open task" — only a plan that parses and has zero `in_progress`
  tasks disarms.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `execution_stall_warn_calls` | number (≥ 1) | `30` | Non-progress tool calls in an armed episode before a strong advisory fires. |
| `execution_stall_stop_calls` | number (≥ 1) | `60` | Non-progress tool calls before read/glob/grep/bash are hard-denied. Delegation, `update_task_status`, plan/status/query tools, and advisory surfacing always remain allowed. |
| `execution_stall_episode_minutes` | number (≥ 1) | `30` | Minutes of complete tool inactivity after which the episode disarms and all counters reset. The no-open-task disarm above is unconditional and not configurable. |

**Example** — tighter denial containment, looser stall budget:

```json
{
  "guardrails": {
    "gate_denial_warn_threshold": 2,
    "gate_denial_stop_threshold": 3,
    "execution_stall_warn_calls": 50,
    "execution_stall_stop_calls": 100
  }
}
```

### Sandbox enforcement requirements (`guardrails.sandbox`)

`guardrails.sandbox` makes containment requirements explicit. The default
`advisory` mode preserves existing fail-open behavior and records a one-time
warning plus audit event when containment is unavailable. `required` mode
blocks a shell command before mutation or execution unless every requested
dimension is reported `real` by the capability probe.

| Field | Default | Meaning |
| --- | --- | --- |
| `mode` | `advisory` | `required` fails closed; `advisory` warns and audits. |
| `require_filesystem` | `false` | Require real filesystem containment. |
| `require_network` | `false` | Require real network containment. |
| `require_process` | `false` | Require real process containment. |
| `network_mode` | `off` | Requested network posture (`off` or `on`). |
| `network_allowlist` | `[]` | Bounded network allowlist used for capability identity. |
| `writable_roots` | `[]` | Additional bounded writable roots used for capability identity. |

On Linux the Bubblewrap sandbox mounts the session workspace (canonical path)
read-only before the declared scope paths, so a command can read the whole
project it is working in (for example a test loading the module it exercises)
while only the scope paths, `writable_roots`, and the private `/tmp` and `/dev`
tmpfs mounts are writable. A workspace that itself lives under `/tmp` is hidden
by that tmpfs.

The read-only mount exposes everything in the workspace to sandboxed commands,
including `.env` files, credentials in `.git/config`, and `.swarm/` state. With
`network_mode: on` that content can leave the sandbox (network defaults to
`off`). macOS `sandbox-exec` and the Windows executors ignore `readonly_roots`
(containment on macOS is write-only).

When a bash call is about to be wrapped by Bubblewrap and the command itself
starts with `bwrap`, it is refused before it runs: a nested bwrap fails with
"No permissions to create new namespace". Re-issue the plain command. The
refusal is a best-effort check on the first word of the command, not a
security boundary: a command it does not recognise is normally wrapped as
before and fails at runtime. It refuses `bwrap` (bare, or a `/bin`, `/usr/bin` or
`/usr/local/bin` path), also when it sits behind `exec`, `env`, `/bin/env` or
`/usr/bin/env` with env flags or `NAME=value` assignments, for example
`env -i bwrap`, `env FOO=1 bwrap`, `/usr/bin/env bwrap` and `exec env bwrap`.
It does not recognise `env -u VAR bwrap`, `env -C DIR bwrap`,
`exec -a NAME bwrap`, `env - bwrap`, `env 'FOO=1' bwrap`, a bare
`FOO=1 bwrap`, `/usr/local/bin/env bwrap`, `sudo`, `command`, `sh -c`,
pipelines, or `cd x && bwrap`; those are wrapped and fail at runtime as
before. Because an option's separate argument is not recognised,
`env -u bwrap ls` is also refused; nothing runs.

The status surface reports filesystem, network, process, and effective
strength separately as `real`, `weak`, or `none`. Linux reports missing
seccomp explicitly; macOS does not claim network/process containment; Windows
fallbacks remain weak/none unless independently verified.

### macOS sandbox activation (`guardrails.sandbox_macos_enabled`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `sandbox_macos_enabled` | boolean | `false` | Enables `sandbox-exec` containment for bash/shell tool calls on macOS. |

Issue #2236 (RC2) found that the macOS sandbox availability probe invoked
`sandbox-exec --version` — a flag that does not exist in `sandbox-exec(8)`'s
BSD-getopt argument grammar. The invalid flag made the probe fail on **every**
macOS host, so `MacOSSandboxExecutor` has never actually activated in
production; bash/shell commands ran unsandboxed with only tool-layer
enforcement, silently. The probe is now corrected (gates on exit code 0 only,
never on stdout/stderr content) and shares its SBPL profile shape with the
production profile, so probe success reliably implies the production
profile's primitives parse.

That correction alone is not sufficient to turn the sandbox on by default.
The production profile's last-match-wins primitive ordering
(`src/sandbox/macos/sandbox-exec-executor.ts`, see the `buildSandboxProfile`
doc comment) is reasoned from documented SBPL semantics but has not been
empirically re-verified against a real macOS host's `sandbox-exec` from this
project's Windows/Linux development environments. If that ordering is wrong,
every declared scope write would be denied and bash would break for macOS
users — strictly worse than today's fail-open (unsandboxed) behavior.

`sandbox_macos_enabled` therefore defaults to `false`. When `false`,
`getExecutor()` behaves exactly as it did before the probe fix: it resolves
to `null`, and every consumer (`applySandboxExecution`, `/swarm diagnose`)
reports the same "executor not available, running unsandboxed" state as
before. Set it to `true` only after verifying the production SBPL profile on
a real macOS host — for example, confirming that a command targeting an
in-scope path succeeds and a command targeting an out-of-scope path is denied
under a real `sandbox-exec -p <profile>` invocation (the executor passes the
profile inline, as the probe does). The profile also grants write access to the
temp directory (`os.tmpdir()`, the per-user `$TMPDIR` on macOS), so that whole
tree is writable by wrapped commands.

When enabled on macOS, `applySandboxExecution` also applies the DYLD
injection-variable hardening declared by
`MacOSSandboxExecutor.getEnvOverrides()` — unsetting `DYLD_INSERT_LIBRARIES`,
`DYLD_LIBRARY_PATH`, `DYLD_FRAMEWORK_PATH`, `DYLD_ROOT_PATH`, and
`DYLD_FORCE_FLAT_NAMESPACE`, and pinning
`PATH` to the base-OS bin directories — inside the wrapped command itself: the
inner shell runs the unsets and exports before the user command. The SBPL
profile carries no environment directives because the Sandbox Profile Language
cannot mutate the sandboxed process's environment (`setenv`/`unsetenv` are not
SBPL operations; emitting them made every profile unparseable and silently
disabled the executor until issue #2590 removed that emission). This wiring is
macOS-only: Windows
and Linux `getEnvOverrides()` implementations remain unwired in this release
(Windows strong mode's `PATH: null` would be a separate, riskier behavior
change applied to real commands for the first time). Note that the #2590 fix
makes the macOS hardening effective for the first time: commands that need
non-system `PATH` entries (for example Homebrew or a version manager) must
extend `PATH` themselves when the macOS sandbox is enabled.

```json
{
  "guardrails": {
    "sandbox_macos_enabled": true
  }
}
```

## Automation (`automation`)

Default mode: `manual`. The mode is set with `automation.mode`.

- `manual`: no background automation. Every action goes through an explicit slash command.
- `hybrid` and `auto`: background automation enabled. The two values behave the same today: no code path distinguishes them, so either one turns on the capability flags below.

The capability flags take effect only outside `manual` mode. Their defaults:

- `plan_sync`: `true`. Syncs `plan.json` to `plan.md` in the background with `fs.watch`, debounced writes (500ms), and a 2-second polling fallback.
- `phase_preflight`: `false`. Opt-in phase preflight checks before agent execution.
- `config_doctor_on_startup`: `false`. Validates the configuration on startup.
- `config_doctor_autofix`: `false`. Opt-in automatic fixes for the config doctor. It applies only to the startup run, so it has no effect unless `config_doctor_on_startup` is also `true`.
- `evidence_auto_summaries`: `true`. Generates summaries for evidence bundles.
- `decision_drift_detection`: `true`. Detects drift between planned and actual decisions.

The background services behind these flags are described in [architecture](architecture.md#automation-modes).

## Watchdog (`watchdog`)

Two independent hook toggles, defined by `WatchdogConfigSchema`
(`src/config/schema.ts:1339`). Not to be confused with
[`lane_liveness_watchdog`](#lane_liveness_watchdog), which is a separate
top-level key for PR workflow lanes.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `watchdog.scope_guard` | boolean | `true` | Enable the scope-guard hook, which blocks non-architect agents from writing outside the declared scope. |
| `watchdog.delegation_ledger` | boolean | `true` | Enable the delegation-ledger hook, which injects a DELEGATION SUMMARY when the architect resumes. |

## Context budget (`context_budget`)

Defined by `ContextBudgetConfigSchema` (`src/config/schema.ts:415`). The whole
block is optional; omitted fields take the defaults below.

| Field | Type | Default | Range | Meaning |
|-------|------|---------|-------|---------|
| `enabled` | boolean | `true` | — | Enable the context-budget hook. |
| `warn_threshold` | number | `0.7` | 0–1 | Context-usage fraction at which the warning threshold applies. |
| `critical_threshold` | number | `0.9` | 0–1 | Context-usage fraction at which the critical threshold applies. |
| `model_limits` | record<string, number> | `{}` | each ≥ 1000 | User-authored context-window overrides keyed by `<providerID>/<modelID>`, `<modelID>`, or `default`. An explicit entry outranks the live `model.limit.context` reported by the host, so write one only to ask for a smaller *working* budget than the physical window. |
| `max_injection_tokens` | number | `4000` | 100–50000 | Token cap for injected context. |
| `unified_injection_tokens` | number | unset | 100–50000 | Unified per-turn ceiling (tokens) for combined system-enhancer and knowledge-injector injection. Opt-in: only active when explicitly configured. |
| `tracked_agents` | string[] | `["architect"]` | — | Agents whose context is tracked. |
| `scoring` | object | unset | — | Optional scoring sub-configuration (`ScoringConfigSchema`). |
| `enforce` | boolean | `true` | — | Enforce the budget. |
| `prune_target` | number | `0.7` | 0–1 | Target fraction when pruning. |
| `preserve_last_n_turns` | number | `4` | 0–100 | Most recent turns kept when pruning. |
| `recent_window` | number | `10` | 1–100 | Size of the recent-turn window. |
| `enforce_on_agent_switch` | boolean | `true` | — | Apply enforcement when the active agent changes. |
| `tool_output_mask_threshold` | number | `2000` | 100–100000 | Tool-output size above which masking applies (consumer: `src/hooks/context-budget.ts:289`). |

### Scoring sub-configuration (`context_budget.scoring`)

`scoring` is optional and off by default. When `scoring.enabled` is `true`, context injection ranks candidates by priority instead of using the default injection path.

| Field | Type | Default | Range | Meaning |
|-------|------|---------|-------|---------|
| `scoring.enabled` | boolean | `false` | — | Enable context scoring and ranking. |
| `scoring.max_candidates` | number | `100` | 10–500 | Maximum number of items to score. |
| `scoring.weights` | object | see below | each 0–5 | Per-signal priority weights. Only the eight keys below are read; unknown keys are stripped by the schema. |
| `scoring.decision_decay` | object | `{ mode: "exponential", half_life_hours: 24 }` | `mode`: `linear` or `exponential`; `half_life_hours`: 1–168 | How quickly a decision's relevance decays. |
| `scoring.token_ratios` | object | `{ prose: 0.25, code: 0.4, markdown: 0.3, json: 0.35 }` | each 0.1–1.0 | Deprecated and inert. The schema still accepts the key for backward compatibility, but no runtime code reads it. |

Default `scoring.weights`: `phase: 1.0`, `current_task: 2.0`, `blocked_task: 1.5`, `recent_failure: 2.5`, `recent_success: 0.5`, `evidence_presence: 1.0`, `decision_recency: 1.5`, `dependency_proximity: 1.0`.

Token costs, for both normal and scoring accounting, always come from the one canonical estimator (`estimateTokens` in `src/hooks/utils.ts`, a flat 0.33 tokens per character). When the provider reports prompt token usage for an assistant turn, that figure is the anchor: the guard adds estimated tokens for that message's own content and for every message after it, so newly appended content stays estimated (`computeContextUsage` in `src/hooks/context-usage.ts`).

### How the guard behaves

- **What it measures.** The total tokens across every text part of every message in the conversation (prompts, model responses, and injected content), divided by the model's context window. It does not measure only swarm-injected content and does not read `max_injection_tokens`.
- **Where the window comes from.** The first usable value in this order: a `model_limits` entry for `"<provider>/<model>"`, then `"<model>"`, then `"default"`; the context window the OpenCode host reports for the live model (`model.limit.context`, already specific to the provider); the static fallback table in `src/hooks/model-limits.ts`; and `128000` when nothing else is known. Set a `model_limits` entry only to impose a smaller working budget than the model's real window.
- **Warning threshold.** At `warn_threshold` (0.7) of the window, for example about 89,600 tokens on a 128k model, the architect receives an advisory recommending a summary offload to `.swarm/context.md`. Execution continues.
- **Critical threshold.** At `critical_threshold` (0.9), for example about 115,200 tokens on a 128k model, the architect receives a critical alert recommending `/swarm handoff`. With `enforce: true` (the default) the guard also trims the outgoing request.
- **Enforcement.** Crossing the critical threshold masks eligible completed tool outputs and prunes lower-priority messages toward `prune_target` of the window. A tool output is eligible when it is older than `recent_window` turns or longer than `tool_output_mask_threshold` characters, and it sits in a turn not protected by `preserve_last_n_turns`. Pruning is best effort: it stops at the target or when no eligible message remains.
- **Only the outgoing request changes.** Masking and pruning act on the message array sent to the provider for the current turn. The stored conversation, `.swarm/` artifacts, and tool results on disk are never rewritten, and a masked tool output is only a placeholder in that request. The guard never blocks or aborts execution.
- **Repetition.** The warning text is prepended to the current user message on every turn above the threshold, with no once-per-session suppression. Masking and pruning re-apply on each turn while usage stays above the critical threshold.
- **Audience.** Only the architect receives the warnings (`tracked_agents` defaults to `["architect"]`).
- **Independent of compaction.** The guard does not interact with `compaction.auto`, which has its own configuration.
- **Status check.** The architect can call the `context_status` tool at any time to read tokens used, the model limit, usage percent, threshold state, model ID, and provider. It triggers no advisory and changes no state, and it works even when `context_budget.enabled` is `false`.
- **Disabling.** Set `context_budget.enabled: false`.

### Example: aggressive settings for long sessions

The `model_limits` entry below is an intentional 128k working-budget cap, not a default. Drop it to use the model's real window.

```json
{
  "context_budget": {
    "enabled": true,
    "max_injection_tokens": 2000,
    "warn_threshold": 0.5,
    "critical_threshold": 0.75,
    "enforce": true,
    "prune_target": 0.6,
    "preserve_last_n_turns": 2,
    "recent_window": 5,
    "tracked_agents": ["architect"],
    "enforce_on_agent_switch": true,
    "model_limits": { "default": 128000 },
    "tool_output_mask_threshold": 1500,
    "scoring": {
      "enabled": true,
      "max_candidates": 50,
      "weights": { "phase": 1.5, "current_task": 3.0, "recent_failure": 3.0, "recent_success": 0.3, "decision_recency": 2.0 },
      "decision_decay": { "mode": "linear", "half_life_hours": 12 }
    }
  }
}
```

## Summaries (`summaries`)

Defined by `SummaryConfigSchema` (`src/config/schema.ts:634`): summarization of
large tool outputs, retrievable later with `retrieve_summary`.

| Field | Type | Default | Range | Meaning |
|-------|------|---------|-------|---------|
| `enabled` | boolean | `true` | — | Enable summary generation. |
| `threshold_bytes` | number | `16384` | 1024–1048576 | Output size in bytes above which an output is summarized. |
| `max_summary_chars` | number | `1000` | 100–5000 | Maximum characters in a generated summary. |
| `max_stored_bytes` | number | `10485760` | 10240–104857600 | Maximum total bytes of stored summaries. |
| `retention_days` | number | `7` | 1–365 | Days stored summaries are kept. |
| `exempt_tools` | string[] | `["retrieve_summary","retrieve_lane_output","task","read","dispatch_lanes","dispatch_lanes_async","collect_lane_results","parse_lane_candidates"]` | — | Additional tools whose output is never summarized. The built-in `SUMMARIZER_EXEMPT_TOOL_NAMES` list (`src/config/constants.ts:463`, shown as this field's default) is an always-exempt floor that applies regardless of configuration: names you configure are added on top of it, and narrowing or emptying this array cannot remove a floor entry (`src/hooks/tool-summarizer.ts:61-71`). |

## Tool output truncation (`tool_output`)

Optional block (`src/config/schema.ts:4413`) controlling truncation of tool
output.

| Field | Type | Default | Range | Meaning |
|-------|------|---------|-------|---------|
| `truncation_enabled` | boolean | `true` | — | Enable or disable truncation. |
| `max_lines` | number | `150` | 10–500 | Maximum output lines kept. |
| `per_tool` | record<string, number> | unset | — | Per-tool overrides of the line limit, keyed by tool name (consumer: `src/index.ts:5617`, falls back to `max_lines`). |
| `truncation_tools` | string[] | unset | — | Tools to apply truncation to. When unset: `diff`, `symbols`, `bash`, `shell`, `test_runner`, `lint`, `pre_check_batch`, `complexity_hotspots`, `pkg_audit`, `sbom_generate`, `schema_drift`. |

Truncation runs only when a `tool_output` block is present in your config. The block has no default, so without it no tool output is truncated. A `per_tool` entry only takes effect for a tool that is in the effective `truncation_tools` set. When an output is truncated, the head lines and a 10-line tail are kept, and a footer is appended:

```text
[... N lines omitted ...]
Tool: <tool name>
Use /swarm retrieve <id> to get the full content
```

`retrieve_summary` (and `/swarm retrieve`) supports paginated retrieval through `offset` and `limit`. Retrieval and lane tools are always exempt from summarization, because summarizing them would destroy the references needed to recover their full outputs.

## Plan cursor (`plan_cursor`)

Defined by `PlanCursorConfigSchema` (`src/config/schema.ts:1434`): injection of
a compressed plan cursor instead of the full phase markdown.

| Field | Type | Default | Range | Meaning |
|-------|------|---------|-------|---------|
| `enabled` | boolean | `true` | — | When true, inject the compressed plan cursor instead of full phase markdown. |
| `max_tokens` | number | `1500` | 500–4000 | Maximum tokens for the cursor output. |
| `lookahead_tasks` | number | `2` | 0–5 | Number of upcoming tasks beyond the current task to include. |

The cursor holds the current phase summary, the full current task, and up to `lookahead_tasks` upcoming tasks. Earlier phases are reduced to one-line summaries. Set `lookahead_tasks` to `0` to show only the current task.

All three controls apply on both context-injection paths (the default path and the opt-in `context_budget.scoring` ranking path) and in the context-budget report's token accounting. Setting `enabled` to `false` suppresses the cursor block and leaves the other injections unchanged: the phase header line on the default path, and the phase and current-task candidates on the scoring path. The full plan text is never injected in its place.

When the cursor exceeds `max_tokens`, the compact rebuild reduces lookahead to one task and collapses earlier phases to one-line summaries. A phase marked `[BLOCKED]` appears as a one-line `## Phase N [BLOCKED]` summary in both renders. That summary is reserved ahead of generic budget truncation, so it is not dropped while it fits within `max_tokens`. Only when the summary alone cannot fit the bound does the bound win, as for every section.

## System enhancer (`hooks.system_enhancer`)

`system_enhancer` is a boolean feature flag inside the `hooks` block
(`HooksConfigSchema`, `src/config/schema.ts:315`), default `true`. It has no
sub-fields of its own. The system-enhancer hook is active unless the value is
`false` (`src/hooks/system-enhancer.ts:1088`); when active it injects current
phase, task, and decision context into agent system prompts. The related
injection budget is `context_budget.max_injection_tokens` /
`context_budget.unified_injection_tokens` above, and the plan-cursor injection
is controlled by `plan_cursor`.

## PRM

Controls the Process Remediation Manager (PRM) — the subagent-session trajectory
monitor that detects stuck-loop patterns (repetition, ping-pong delegation,
scope drift, test-fix cycling, context thrash) and escalates course-correction
guidance to the agent before a hard stop.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Master switch for PRM trajectory monitoring. When `false`, no trajectory entries are recorded and no patterns are detected. |
| `pattern_thresholds.repetition_loop` | number (≥ 1) | `2` | Occurrences before a "same agent, same file, same action within N steps" loop is flagged. |
| `pattern_thresholds.ping_pong` | number (≥ 1) | `2` | Occurrences before an alternating A→B→A delegation pattern targeting the same file is flagged. |
| `pattern_thresholds.expansion_drift` | number (≥ 1) | `3` | Occurrences before successive plans whose unique-target scope grows by more than 50% are flagged. |
| `pattern_thresholds.stuck_on_test` | number (≥ 1) | `3` | Occurrences before an edit → test-fail → edit-same-file cycle is flagged. |
| `pattern_thresholds.context_thrash` | number (≥ 1) | `10` | Consecutive steps before a monotonically increasing unique-target set (no plateaus) is flagged. Raised from `3` in #2134: three consecutive new targets is indistinguishable from an agent simply reading three files. |
| `escalation_enabled` | boolean | `true` | Enable the count-based escalation ladder (advisory → hard stop) once a pattern's threshold is met repeatedly. |
| `max_trajectory_lines` | number (≥ 10, ≤ 10000) | `1000` | Maximum trajectory entries retained per session before older entries are evicted. Upper bound caps the emergent per-project trajectory footprint (#2041). |
| `detection_timeout_ms` | number (≥ 10) | `100` | Bounded time budget for a single pattern-detection pass; detection is skipped (fail-open) if it would exceed this. |

**Example** — tighten the repetition-loop and ping-pong thresholds:

```json
{
  "prm": {
    "enabled": true,
    "pattern_thresholds": {
      "repetition_loop": 1,
      "ping_pong": 1
    }
  }
}
```

### How the escalation ladder counts (issue #2134)

A strike is recorded per **occurrence**, not per detection. Detectors re-emit the
same ongoing episode on every tool call with a growing end step — a coder reading
one more file extends its single `context_thrash` run — so PRM keeps a per-session
ledger of the episodes that have already struck. A match earns a strike only when
it is a **new episode**, or when the episode it belongs to has grown by another
full `pattern_thresholds` worth of occurrences since it last struck. A single tool
call can never advance the ladder by more than one rung.

Strikes are also counted per **behaviour**, not per pattern type. A pattern that
names a single target — `repetition_loop`, `ping_pong`, `stuck_on_test` — gets its
own 1→2→3 ladder for that target, so repeating yourself once each on three
different files is three level-1 advisories rather than a hard stop; reaching the
hard stop takes three strikes against *the same* target. Patterns that report a
growing set of targets (`context_thrash`, `expansion_drift`) keep one ladder for
the pattern, because a per-target ladder would restart on every tool call and they
could never escalate at all.

An agent that genuinely keeps going still reaches the hard stop, because the
growth rung keeps firing. At default thresholds an unbroken `repetition_loop`
strikes at 2, 4 and 6 occurrences; a `context_thrash` run strikes at 10, 20 and 30
consecutive brand-new targets with no revisits. What can no longer happen is a
hard stop earned by making tool calls rather than by repeating the behaviour.

### Hard-stop episode state machine (bounded stops and terminal handoff)

A PRM hard stop is not an endless loop: each ladder (one `pattern|target`
identity, or bare `pattern` for a growing target set) runs a bounded EPISODE
state machine whose states are `none -> hard-stop -> terminal (handoff)`:

1. **First hard stop** (3rd strike of the episode). The trigger telemetry
   (`prm_hard_stop`) fires ONCE on this false-to-true transition, and the
   one-shot deny/inject tokens arm for delivery.
2. **Terminal / handoff** (the first repeated stop — one more detection at
   count >= 3). The episode escalates to its bounded TERMINAL state: the
   distinct `prm_hard_stop_terminal` telemetry event fires exactly once, the
   `[HARD STOP (TERMINAL — HAND OFF)]` advisory is delivered once, and the
   stop tokens are NOT re-armed afterwards. From here the operator, not the
   loop, owns the outcome.
3. **Cooldown.** After the terminal transition, re-escalation of the SAME
   ladder is suppressed for 15 minutes; detections inside the window are
   absorbed (no count advance, no telemetry, no re-arm). When the cooldown
   lapses with no corrected-success clear, the episode state resets while the
   ladder COUNT is preserved — a genuinely continuing pattern may re-escalate
   through a FRESH episode, firing the trigger again on the new transition.

**Cooldown and reset ownership.** Episode state is keyed by the exact session
tracker + ladder identity (the pattern type is the failure category), and a
`generation` counter advances on every episode-state transition. A
corrected-success clear (`clearAction`) removes ONLY the matching ladder —
its strike count, its episode record, and the one-shot stop token it armed —
leaving unrelated ladders untouched. An AUDITED reset carries an owner token
(`{ sessionId, generation }`): a stale generation or a foreign session fails
closed and clears nothing; only the exact current session AND generation
succeeds. Ownerless in-session clears (possession of the tracker) also
succeed — generation advances only on owner-verified clears, so late results
from an older generation can never clear current recovery state. The
whole-tracker `reset()` remains the delegation/new-session boundary.

`clearAction` is the public corrected-success seam for future integration
callers (e.g. a corrected-work hook): no built-in hook invokes it yet, so the
only clears that fire in production today are the whole-tracker `reset()` at
delegation boundaries and `/swarm reset-session`.

The episode bound (one repeated stop before the terminal handoff) and the
15-minute cooldown are FIXED CONSTANTS in `src/prm/escalation.ts`
(`PRM_HARD_STOP_TERMINAL_REPEATS`, `PRM_TERMINAL_COOLDOWN_MS`), deliberately
not configurable in this first landing — they are safety bounds, not tuning
surfaces; revisit only with a maintainer-reviewed motivation.

**Operator controls stay reachable.** Because a terminal episode stops
re-arming the deny token, every control path remains reachable after the
bound: `read`/`grep`/`glob` tools, `/swarm diagnose`, scope rescope and
repair flows, handoff, and abort. The PRM deny is one-shot per arming (it
never wedges a session permanently), and after the terminal transition it
does not re-arm at all.

**Three noninterchangeable counters.** `prm_hard_stop` counts TRIGGERS (one
per false-to-true transition per episode), `prm_hard_stop_delivered` counts
DELIVERIES (denials actually thrown at the agent, emitted by the guardrails
consumer), and `prm_hard_stop_terminal` counts TERMINAL handoffs (one per
episode terminal transition). They answer different questions — armed vs
reached the model vs terminally handed off — and must never be summed or
substituted for one another. Historical TRIGGER totals across sessions are
descriptive observability only: they are NOT causal failure-rate evidence (a
count of stops says nothing about why patterns recur), and no automation may
treat them as one.

### Clearing a stuck escalation

PRM escalation state is per session and entirely in memory — it is never written
to `.swarm/session/state.json`, and a rehydrated session always starts at level 0.
Two things clear it:

- **A new delegation with a declared scope.** When a Task dispatch claims a coder
  scope binding, the child session's PRM state is reset, so a coder never inherits
  a previous delegation's escalation level or an armed hard-stop token. A dispatch
  that never declares a scope (`SCOPE_NOT_DECLARED`) does not reach that reset.
- **`/swarm reset-session`.** Clears escalation counts, both hard-stop tokens, the
  trajectory cursor, and the episode ledger for every tracked agent session, while
  preserving the plan, evidence, and knowledge stores.

```bash
/swarm reset-session
```

To disable the ladder entirely while leaving pattern detection and its telemetry
in place, set `prm.escalation_enabled` to `false`; to turn PRM off altogether, set
`prm.enabled` to `false`.

## Phase Complete Configuration

Controls phase completion gating and validation.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable/disable phase completion validation |
| `required_agents` | string[] | `["coder", "reviewer", "test_engineer"]` | Agents that must be dispatched before a phase can complete |
| `require_docs` | boolean | `true` | Require a successful docs-agent completion. This belongs to `phase_complete`, not the QA gate profile. Successful participation is persisted against the exact plan structure and phase so it survives session restart. |
| `policy` | `"enforce" \| "warn"` | `"enforce"` | When `"enforce"`: missing agents block phase completion. When `"warn"`: missing agents produce warnings only. |
| `regression_sweep.enforce` | boolean | `false` | If `true`, phase_complete warns when no regression-sweep result is found for any task in the phase. Advisory only — does not block phase completion. |

**Example** — Enable regression sweep enforcement:

```json
{
  "phase_complete": {
    "required_agents": ["coder", "reviewer", "test_engineer"],
    "require_docs": true,
    "policy": "enforce",
    "regression_sweep": {
      "enforce": true
    }
  }
}
```

When required participation is missing, `phase_complete` returns `recovery_guidance`: dispatch the named role and retry. Docs proof is stored in the bounded `.swarm/evidence/phase-participation.json` projection; its policy digest is audit provenance, while proof validity is bound to the exact plan structure, phase, role, workspace identity, and successful completion. Because the plan's displayed `current_phase` value is authored once at plan creation and is not advanced by the runtime, a docs dispatch completed while that value trails the phase being completed is recorded with the stale number; `phase_complete` accepts such a receipt for the phase being completed and re-stamps it to that phase on success, so each later phase still requires fresh docs participation. If docs was added only by `require_docs`, set `phase_complete.require_docs` to `false` only when documentation is genuinely unnecessary. `policy: "warn"` weakens enforcement for every missing role; it does not create participation proof. A readable corrupt docs-participation projection is quarantined on a genuine re-dispatch, while unreadable, oversized, or quarantine-capacity failures require operator repair.

## Repo Graph Configuration (`repo_graph`)

Controls the persistent repository dependency graph, its bounded freshness
probe, and automatic incremental refresh behavior.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Master switch. When `false`, no startup or write-trigger maintenance runs, `repo_map` returns a disabled notice, and graph context is not injected. The tool remains registered. |
| `init_refresh` | boolean | `true` | Probe the persisted fingerprint on session start and refresh only detected drift. Set to `false` to retain the legacy full rebuild on every session start. |
| `refresh_cap` | integer (0-500) | `50` | Maximum complete drift set that a `repo_map` read may refresh incrementally. `0` disables read-time auto-refresh. Startup also uses this value in its incremental-versus-full-build cutover. |
| `walk_budget_ms` | integer (1000-60000) | `5000` | Wall-clock budget for graph and freshness walks. An incomplete freshness walk is `inconclusive` and never authorizes refresh or deletion. |
| `max_files` | integer (100-100000) | `10000` | Source-file cap for graph and freshness walks. Hitting the cap is conservative and produces an incomplete result. |
| `exclude_dirs` | string[] | `[]` | Extra directory **names** to skip when scanning the workspace, in addition to the built-in defaults. |
| `storage` | `'json' \| 'indexed'` | `'json'` | Storage mode for the persisted graph. `'json'` keeps the single `.swarm/repo-graph.json` document as the sole store. `'indexed'` additionally maintains a derived `.swarm/repo-memory.sqlite` index that accelerates bounded neighbourhood lookups. See "Storage modes" below. |

The graph scanner already skips common generated directories by default:
`node_modules`, `.git`, `dist`, `build`, `out`, `coverage`, `.next`, `.nuxt`,
`.cache`, `vendor`, `.svn`, `.hg`, and `.svelte-kit`. Use `exclude_dirs` to add
your own (for example a custom generated-code or fixtures directory).

Matching is by directory **basename at any depth** — the same mechanism the
built-in defaults use — so `".svelte-kit"` skips every `.svelte-kit` directory
in the workspace. Entries are directory names, **not** glob or path patterns.
The exclude also applies to write-triggered incremental updates, so files under
an excluded directory are never (re-)added to the graph.

Changing the exclusion policy invalidates the prior fingerprint and causes a
configured startup rebuild. Changes to `package.json`, `Cargo.toml`,
`pyproject.toml`, or `go.mod` also require a full rebuild because those
manifests affect inferred package boundaries rather than a single source node.

The freshness sidecar at `.swarm/repo-graph.fingerprint.json` records file size
and modification time for source files and package manifests. This is a bounded
`readdir` plus `stat` walk; it does not read or hash file contents. A change that
preserves both size and filesystem mtime is outside the probe's detection model.
Probe results are cached per normalized workspace for up to 30 seconds with
bounded LRU eviction.

`clean` means the current walk matches the persisted fingerprint. `drifted`
means a complete walk found additions, metadata changes, or removals.
`no-fingerprint` triggers a startup rebuild. `inconclusive` means a budget, cap,
or filesystem error prevented complete observation; existing query answers are
served with freshness marked unknown, and no refresh or deletion is attempted.
Coder/reviewer graph context follows the same rule: inconclusive results remain
available as freshness-unknown, while uncertified graphs and complete drift
above `refresh_cap` are suppressed.

**Example** — exclude a generated-code directory and a docs build dir:

```json
{
  "repo_graph": {
    "enabled": true,
    "init_refresh": true,
    "refresh_cap": 30,
    "walk_budget_ms": 8000,
    "max_files": 25000,
    "exclude_dirs": ["generated", "site"]
  }
}
```

> Note: even without configuring `exclude_dirs`, a single unparseable or
> minified file can no longer abort the whole graph build — such files are
> skipped individually (issue #1448).

### Storage modes

`repo_graph.storage` selects how the persisted graph is stored on disk
(issue #1534):

- **`'json'` (default).** The graph lives solely in `.swarm/repo-graph.json`.
  Behavior is unchanged from prior releases.
- **`'indexed'`.** In addition to `.swarm/repo-graph.json`, a derived
  `.swarm/repo-memory.sqlite` index is maintained. `.swarm/repo-graph.json`
  is **always written and remains authoritative in both modes** — the index
  is never a second source of truth, only a read-side accelerator built from
  it.

> **Enabling `indexed` does not build the index immediately.** The index is
> created by the next graph save (for example `repo_map action="build"`, a
> session-start rebuild, or a write-triggered incremental update). There is
> deliberately no build-on-read path, because that would put a full JSON parse
> plus a full index build on the synchronous system-prompt path. Until the next
> save, reads transparently use the JSON path — nothing fails, it is simply not
> yet accelerated.

What the index accelerates: bounded neighbourhood lookups that today require
parsing the full JSON document — the coder localization block and reviewer
blast-radius block (which query a small set of changed files' dependents and
dependencies), and memory-reflection anchor resolution on repositories whose
`repo-graph.json` exceeds the 16 MB bounded-read budget the reflection
service enforces. On a fresh-parse turn, indexed lookups avoid reading and
parsing the entire document.

Fail-safe behavior: a missing, corrupt, or stale index (for example after a
`storage` mode flip back to `'json'`, or after manual deletion) is detected
and the affected read silently falls back to the JSON path — it never
surfaces an error to the caller. Deleting `.swarm/repo-memory.sqlite` (and
any `-wal`/`-shm` sidecars) by hand is always safe; it is rebuilt on the next
graph save.

Honest performance tradeoff — this is not a blanket speedup:

- On repositories where `repo-graph.json` is large, and on turns that call
  only one of the graph-consuming blocks, indexed mode is a clear win: it
  avoids a full JSON parse.
- On a turn where **multiple** injection blocks run against the same
  directory right after a graph change (a full-graph in-memory cache miss),
  indexed mode costs slightly **more** than JSON mode. The first block takes
  the cheaper subgraph branch instead of warming the full-graph cache for the
  document, so a later whole-graph consumer in the same turn still pays a
  full parse — on top of the subgraph query the first block already did.
  Single-block turns, and turns after the full-graph cache is already warm,
  are unaffected by this.

## Observability export (issue #2485)

Opt-in remote OTLP/OpenInference export, disabled by default. When enabled, canonical observability events are projected onto the pinned attribute tables (OTLP GenAI 1.29.0 / OpenInference 0.1.14 — see `src/observability/otel-mapping.ts`) and shipped as OTLP/HTTP JSON to `{endpoint}/v1/traces`.

| Key | Type | Default | Notes |
| --- | --- | --- | --- |
| `observability.export.enabled` | boolean | `false` | Master switch. Off ⇒ no listener, no timers, no network, no `.swarm/otlp-export/` directory. |
| `observability.export.endpoint` | string | `""` | Collector base URL. `https:` required for remote hosts; plain `http:` is accepted only for loopback test collectors. |
| `observability.export.convention` | `genai` \| `openinference` | `genai` | Which pinned attribute table projects. |
| `observability.export.headers` | record | — | Extra headers (e.g. `Authorization`). Values are secrets: never logged or included in health. |
| `observability.export.batchSize` | number | `64` | Max spans per export request (1–512). |
| `observability.export.flushIntervalMs` | number | `5000` | Interval flush trigger while records are pending (250–300000). |
| `observability.export.requestTimeoutMs` | number | `5000` | Per-request timeout (250–60000). |
| `observability.export.spoolMaxBytes` | number | `1048576` | Spool byte budget; oldest records dropped with reason `spool_cap` (16 KiB–16 MiB). |
| `observability.export.spoolMaxAgeMs` | number | `86400000` | Spool age budget; expired records dropped with reason `spool_age` (1 min–30 days). |
| `observability.export.maxRetries` | number | `3` | Transient-failure retries per flush cycle (0–10). |
| `observability.export.backoffBaseMs` / `backoffMaxMs` | number | `200` / `30000` | Capped exponential backoff with jitter; also caps an honored 429 `Retry-After`. |
| `observability.export.circuitThreshold` | number | `5` | Consecutive failed flush cycles before the circuit opens. |
| `observability.export.circuitCooldownMs` | number | `60000` | Cooldown while open; one recovery probe afterwards. |

Export is one process-wide slot: while any plugin instance has it enabled, events from every project loaded in that process are sent to that instance's collector.

Independent kill switch: set `SWARM_OTLP_EXPORT_DISABLE=1` to force the exporter off even when config-enabled. Local operation (init, SQLite sink, `/swarm report`, recovery) never depends on the exporter or the collector. Exporter health is surfaced through `/swarm report` (state, mapping version, spooled records/bytes, accepted/exported/retried/dropped by reason, circuit state). Privacy: attributes come only from the pinned tables plus a closed `swarm.*` set, `content`-class events never export, and records are filtered before the spool append — no prompt/command/code/path/tool payload text reaches the spool or the wire. Known limitation: corporate HTTP proxies are not supported in this first bounded exporter.

## Local mission-control dashboard (issue #2509)

An opt-in, read-only, loopback-only web view over the project's durable swarm state: gates & circuits, pending-delegation age bands, lane liveness, task board, and the activity timeline. It complements (does not replace) `/swarm report` and `/swarm status`. The page is served from inline TS-string assets — no frontend build step, no framework dependency (ADR 0002 reimplementation).

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `dashboard.port` | number | `0` | Loopback port for the dashboard. `0` or absent = fully disabled (the default). Any `1`–`65535` value enables it. |

```json
{
	"dashboard": { "port": 47832 }
}
```

When `dashboard.port` is `0`/absent the feature is completely inert: no listener, no post-resolution startup task, no `.swarm` artifact. When enabled, the server binds `127.0.0.1` only, starts after plugin init resolves (never on the init await path), mints a fresh per-boot capability token, validates Host/Origin against a loopback allowlist (DNS-rebinding defense), answers `GET`/`HEAD` only (no state-changing verb exists — the CSRF policy), bounds every response, and sanitizes all rendered text. A port conflict disables the dashboard with a notice instead of failing startup. `/swarm dashboard` prints the tokened URL while the listener is live; the token is never written to disk. The dashboard performs no mutations — abort/recover actions remain in the swarm commands and tools.

## Evidence Retention Configuration

Controls evidence bundle archival for `/swarm finalize` and `/swarm archive`. The two commands use different defaults: finalize uses tighter retention (30 days / 10 bundles) to keep only recent evidence; archive targets long-term retention (90 days / 1000 bundles) for periodic cleanup.

| Field | Type | Default (finalize) | Default (archive) | Range | Description |
|-------|------|:---:|:---:|:---:|---|
| `enabled` | boolean | `true` | `true` | — | Master switch |
| `max_age_days` | number | **30** | 90 | 1–365 | Age threshold for archiving |
| `max_bundles` | number | **10** | 1000 | 10–10000 | Count cap |
| `auto_archive` | boolean | `false` | `false` | — | Future gate (config-only) |
| `cache_max_bytes` | number | _unset_ | _unset_ | 512 B–50 MiB | Optional byte cap for the web_search/web_fetch documents cache (issue #1184). When unset, the cache is append-only. |
| `cache_max_records` | number | _unset_ | _unset_ | 10–100 000 | Optional record-count cap for the same documents cache. |

> **Note:** `/swarm finalize` applies tighter retention (30 days / 10 bundles) by default to keep only recent evidence for the current project. `/swarm archive` targets long-term retention (90 days / 1000 bundles). Both are configurable via `evidence.max_age_days` and `evidence.max_bundles` in your project config.

### Documents cache retention (issue #1184)

The web_search / web_fetch evidence cache (`.swarm/evidence-cache/documents.jsonl`)
is **append-only by default**. Set `evidence.cache_max_bytes` and/or
`evidence.cache_max_records` to opt in to bounded retention — both `/swarm archive`
and `/swarm finalize` will then prune oldest cache rows (by `capturedAt`) until
the file is within the configured cap(s), apart from rows added during the
prune. When neither cap is set, the cache grows without bound exactly as before. See
[docs/evidence-and-telemetry.md](evidence-and-telemetry.md#documents-cache-retention-issue-1184)
for the full bounded-prune contract (atomic rewrite, corrupt-row handling,
index limit, append-vs-rewrite race tradeoff). The cache file can have any size.

**Example** — Tighten finalize retention:

```json
{
  "evidence": {
    "max_age_days": 14,
    "max_bundles": 5
  }
}
```

## Council

Opt-in verification gate that runs five specialized reviewers in parallel before a task advances to `completed`.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Master switch for the council gate |
| `maxRounds` | number | `3` | Maximum REJECT-retry rounds before architect must escalate to user (1–10) |
| `parallelTimeoutMs` | number | `30000` | **DEPRECATED — inert.** No runtime consumer exists and no timeout is enforced; accepted only for parse compatibility. Config doctor warns when it is explicitly set. Remove the key — dispatch timeouts are governed by the agent host. Scheduled for removal. |
| `vetoPriority` | boolean | `true` | When `true`, any single REJECT blocks advancement |
| `requireAllMembers` | boolean | `false` | When `true`, reject synthesis if fewer than 5 verdicts provided. Equivalent to `minimumMembers: 5`. (Task/phase councils only.) |
| `minimumMembers` | number | `3` | Minimum distinct council members required for quorum (1–5) at the **task/phase** level. Set to 1 to disable quorum enforcement. `requireAllMembers: true` overrides this to 5 (stricter constraint wins). The **final** council is governed separately by `finalCompletionPolicy`. |
| `escalateOnMaxRounds` | string? | undefined | **Inert.** Declared for escalation, but no handler/webhook execution exists or runs (#1650). Config doctor warns when it is set. Max-rounds exhaustion instead emits a durable structured event (`.swarm/council/events/max-rounds-exhaustion.jsonl`) and a user escalation message; the run stays fail-closed. Wiring real outbound escalation requires a separate security review. |
| `finalCompletionPolicy` | object | `{ "mode": "all_required" }` | Final-council completion policy. `all_required` (default) preserves the exact legacy requirement: all five canonical roles, five distinct members, zero absentees. `quorum` is an explicit, bounded weakening requiring `minimumMembers` (3–5) distinct canonical members — unknown, duplicate, and cross-swarm identities never count, and config doctor visibly flags quorum mode as weaker. Member names may be exact canonical roles or multi-swarm prefixed names (e.g. `local_critic`). The normalized policy participates in the council policy digest, so any change invalidates previously accepted final-council evidence. |
| `freshnessMaxAgeHours` | number | `24` | Maximum age in hours (1–720) for phase-council, architecture-supervisor, and final-council evidence. One shared evaluator and one captured preflight clock govern all three gates; future/invalid timestamps and evidence predating the phase retrospective fail closed. Part of the council policy digest. |

When `enabled: false`, the council gate is completely inert. When enabled, `submit_council_verdicts` must be called before a task can transition to `completed`. See the [Council guide](council/README.md) for the full workflow.

**Example** — Enable the council gate:

```json
{
  "council": {
    "enabled": true,
    "maxRounds": 3,
    "vetoPriority": true,
    "requireAllMembers": false,
    "minimumMembers": 3
  }
}
```

For a full configuration reference, see the [Full Configuration Reference](../README.md) section in the README (expand the "Full Configuration Reference" details block).

### `council.general` — General Council Mode (advisory)

Distinct from the Work Complete Council above. Where the Work Complete Council is a **verdict-based QA gate** that blocks task completion, the General Council is an **advisory deliberation system**: a fixed three-agent council (`council_generalist`, `council_skeptic`, `council_domain_expert`) reviews a question using an architect-supplied RESEARCH CONTEXT block, with one optional disagreement-targeted reconciliation round. The architect synthesizes the final answer directly using inline output rules.

The three council agents derive their models from the `reviewer`, `critic`, and `sme` swarm config entries respectively (generalist→reviewer, skeptic→critic, domain_expert→SME). They have no tools — for General Council dispatch, the architect runs `web_search` 1–3 times before dispatch and passes the results in. Separately, SME agents may call `web_search` directly for external skill/source research when `council.general.enabled=true` and a Tavily or Brave API key is configured (Keenable works without a key).

Triggered by `/swarm council <question>` (see [Commands](commands.md#swarm-council)) or offered as an early workflow option in MODE: BRAINSTORM (Phase 1b) and MODE: PLAN before `save_plan` when enabled.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Master switch for the General Council feature |
| `searchProvider` | `'tavily' \| 'brave' \| 'keenable' \| 'specstream' \| 'searchapi'` | `'tavily'` | Web search backend used by the architect's pre-search pass |
| `searchApiKey` | string? | undefined | API key for `tavily` or `brave`. Falls back to `TAVILY_API_KEY` / `BRAVE_SEARCH_API_KEY` when unset. Not used for `keenable`: a shared key is intentionally not forwarded to another vendor; the Keenable key comes only from `KEENABLE_API_KEY`, and Keenable works with no key. Not used for `specstream` either: its key comes only from `SPECSTREAM_API_KEY`. Not used for `searchapi` either: its key comes only from `SEARCHAPI_API_KEY`. |
| `deliberate` | boolean | `true` | When `true`, the architect routes Round 1 disagreements back to disputing agents for a single Round 2 reconciliation |
| `maxSourcesPerMember` | number | `5` | Hard cap on results per `web_search` call (1–20) |

**Privacy note (Keenable).** Without `KEENABLE_API_KEY`, requests go to the keyless endpoint `https://api.keenable.ai/v1/search/public`. Per Keenable's documentation ([rate limits](https://docs.keenable.ai/rate-limits)), Keenable logs the query and the client IP on that endpoint, and keyless use is limited to 1,000 requests per hour and 10 per second per IP. Freshness is not mapped for Keenable (the provider sends no time-range filter), so `freshness` is not reported as applied in `web_search` output.

**Data sent (SpecStream).** Each search is one `GET https://api.specstream.ai/v1/web-search?q=<query>&num=<max results>` with `Authorization: Bearer <SPECSTREAM_API_KEY>`; redirects are refused, so the key never leaves api.specstream.ai. Results are the reply's `data.sources` (title, URL, snippet). A search of up to 10 results costs $0.005 of SpecStream credit and a search with no results costs nothing. Freshness is not mapped for SpecStream, so `freshness` is not reported as applied.

**Data sent (SearchApi).** Each search is one `GET https://www.searchapi.io/api/v1/search?engine=google&q=<query>` with `Authorization: Bearer <SEARCHAPI_API_KEY>`; redirects are refused, so the key never leaves www.searchapi.io. A search has 15 seconds to finish. Freshness adds `time_period=last_day`, `last_week`, `last_month` or `last_year`. Results are the reply's `organic_results` (title, link, snippet), cut to the requested maximum (one page is requested, so there can be fewer); inline images in the reply are not passed on. Some links are Google redirects (`https://www.google.com/goto?url=...`): they are kept as returned, with the site in the title, as in `Title (example.com)`, and `web_fetch` on them can return a Google check page instead of the page behind them. API reference: https://www.searchapi.io/docs/google.

**Deprecated fields** (retained on the strict schema for backward compatibility; ignored at runtime):

| Field | Type | Notes |
|-------|------|-------|
| `members` | array | No longer used — the council is a fixed three-agent set. |
| `presets` | record | No longer used — preset-based member selection has been removed. |
| `moderator` | boolean | No longer used — the architect synthesizes the final answer directly. |
| `moderatorModel` | string? | No longer used — setting this triggers a deferred deprecation warning. |

**Example** — Enable the general council and customize the underlying models via the regular agent config:

```json
{
  "council": {
    "enabled": false,
    "general": {
      "enabled": true,
      "searchProvider": "tavily",
      "searchApiKey": "tvly-xxxxxxxx",
      "deliberate": true,
      "maxSourcesPerMember": 5
    }
  },
  "agents": {
    "reviewer": { "model": "anthropic/claude-opus-4-7" },
    "critic": { "model": "openai/gpt-5" },
    "sme": { "model": "google/gemini-2.5-pro" }
  }
}
```

> ⚠️ **Strict-validation warning.** `CouncilConfigSchema` is `.strict()`. A typo in any `council.general.*` key (e.g. `searchProvder`) causes the *entire* user config to fail Zod validation. The loader (`src/config/loader.ts`) then falls back to **guardrail-only defaults** — silently losing every setting in `opencode-swarm.json`, not just the misspelled field. Validate with `/swarm config` after editing, and watch for the `[opencode-swarm] ⚠️ SECURITY: Falling back to conservative defaults` warning in the console.

> **appendPrompt note.** Council agents (`council_generalist`, `council_skeptic`, `council_domain_expert`) do **not** inherit `appendPrompt` from the underlying agent config entries (`agents.reviewer.appendPrompt`, etc.). Council prompts are fixed and self-contained — they define a specific council persona and must not be contaminated by workflow-role customizations. This omission is intentional. If you need consistent context across all agents including council roles, add it to the council prompts via a custom build rather than via `appendPrompt`.

> **Reduced-council warning.** If `council.general.enabled` is `true` but you have disabled `reviewer`, `critic`, or `sme` in `agents`, the corresponding council role (`council_generalist`, `council_skeptic`, or `council_domain_expert` respectively) will not be registered and a deferred warning will be emitted. Re-enable the base agent or accept a reduced council. This warning is replayed when you run `/swarm diagnose`.

## Knowledge settings (`knowledge`)

Field reference for `KnowledgeConfigSchema` (`src/config/schema.ts:1651`).
Behavior is described in [Knowledge System](knowledge.md); this table lists only
what the schema declares. The nested `realtime_learning_nudge` fields are
documented under [Real-Time Learning Nudges](#real-time-learning-nudges).

| Field | Type | Default | Range | Meaning |
|-------|------|---------|-------|---------|
| `enabled` | boolean | `true` | — | Enable or disable the knowledge system entirely. |
| `swarm_max_entries` | number | `100` | 1–10000 | Maximum entries kept in the per-project swarm store. |
| `hive_max_entries` | number | `200` | 1–100000 | Maximum entries kept in the cross-project hive store. |
| `auto_promote_days` | number | `90` | 1–3650 | Days after which a swarm entry is eligible for auto-promotion to the hive. |
| `max_inject_count` | number | `5` | 0–50 | Maximum knowledge entries injected into context per phase. |
| `delegate_max_inject_count` | number | `8` | 0–50 | Maximum knowledge directives injected into a delegated subagent's prompt. |
| `inject_char_budget` | number | `2000` | 200–10000 | Maximum total characters for the whole injection block (preamble, lessons, run memory, rejected warnings). |
| `context_budget_threshold` | integer | unset | > 0 | Minimum headroom, in characters, required for knowledge injection; injection is skipped when remaining headroom is below it. Unset uses 300. |
| `max_lesson_display_chars` | number | `120` | 40–280 | Maximum display characters per lesson at injection time; truncation only, the stored lesson is never modified. |
| `dedup_threshold` | number | `0.6` | 0–1 | Jaccard bigram threshold for near-duplicate detection. |
| `scope_filter` | string[] | `["global"]` | — | Scope tags included when filtering lessons for injection. |
| `hive_enabled` | boolean | `true` | — | Enable the hive (cross-project) tier for reading and promotion. |
| `rejected_max_entries` | number | `20` | 1–1000 | Maximum rejected lessons retained in the rejected log. |
| `validation_enabled` | boolean | `true` | — | Enable structural, content, and semantic validation of new lessons. |
| `evergreen_confidence` | number | `0.9` | 0–1 | Confidence above which a lesson is treated as evergreen. |
| `evergreen_utility` | number | `0.8` | 0–1 | Utility score above which a lesson is retained without review. |
| `low_utility_threshold` | number | `0.3` | 0–1 | Utility score below which a lesson is flagged for potential removal. |
| `min_retrievals_for_utility` | number | `3` | 1–100 | Minimum retrieval events before utility scoring applies. |
| `receipt_close_grace_days` | integer | `7` | 0–3650 | Days closed V2 receipt membership is retained after phase closure. |
| `schema_version` | integer | `1` | ≥ 1 | Schema version of the knowledge store format. |
| `directive_min_confidence` | number | `0.75` | 0–1 | Confidence above which a tool/agent match strongly boosts ranking. |
| `same_project_weight` | number | `1.0` | 0–5 | Weighted scoring: multiplier for encounters from the source project. |
| `cross_project_weight` | number | `0.5` | 0–5 | Weighted scoring: multiplier for encounters from other projects. |
| `min_encounter_score` | number | `0.1` | 0–1 | Weighted scoring: minimum encounter score floor. |
| `initial_encounter_score` | number | `1.0` | 0–5 | Weighted scoring: initial score for newly promoted hive entries. |
| `encounter_increment` | number | `0.1` | 0–1 | Weighted scoring: score increment per encounter. |
| `max_encounter_score` | number | `10.0` | 1–20 | Weighted scoring: maximum encounter score cap. |
| `default_max_phases` | integer | `10` | > 0 | Default N-phase TTL for knowledge entries. |
| `todo_max_phases` | integer | `3` | > 0 | N-phase TTL for `todo` category entries. |
| `sweep_enabled` | boolean | `true` | — | Enable the age-based sweep of stale entries. |
| `confidence_floor_action` | `none` \| `demote` \| `quarantine` | `demote` | — | Action for an entry sitting at the confidence floor (0.1) with a net-negative outcome signal. `demote` strips the retrieval status boost (reversible); `quarantine` routes through quarantine; `none` keeps the legacy no-op behavior. |
| `confidence_floor_min_outcomes` | integer | `3` | ≥ 0 | Minimum total outcome-evidence count before acting on a floor entry. |
| `confidence_floor_signal_threshold` | number | `0` | -1–1 | Outcome-signal threshold below which a floor entry is acted on. |
| `contradiction_threshold_action` | `tag_only` \| `quarantine` | `quarantine` | — | Action when an entry's contradicted count crosses the threshold within the window. `tag_only` keeps legacy behavior (curator tags only); `quarantine` auto-quarantines. |
| `contradiction_quarantine_threshold` | integer | `3` | > 0 | Number of `contradicted` events within the window that fires the action. |
| `contradiction_quarantine_window_days` | integer | `30` | > 0 | Window, in days, for counting `contradicted` events. |
| `promoted_demotion_min_negative_phases` | integer | `3` | > 0 | Consecutive net-negative phase evaluations required to demote a `promoted` entry to `established`. |
| `promoted_demotion_signal_threshold` | number | `-0.3` | -1–1 | Outcome-signal threshold at or below which a promoted entry's negative-phase count increments. Defaults to `OUTCOME_BLOCK_THRESHOLD`, the same value that blocks promotion. |
| `promotion_min_terminal_applications` | number | `1` | 0–100 | Minimum independent validated terminal-application receipts for the `validated_terminal_applications` promotion gate. The default `1` activates the gate; `0` opts out (neither credits nor blocks). |
| `promotion_min_distinct_cohorts` | number | `0` | 0–50 | Minimum distinct canonical cohort ids among those receipts. |
| `promotion_require_actionable` | boolean | `true` | — | Require an actionable directive before promotion; see the [Real-Time Learning Nudges](#real-time-learning-nudges) table below. |
| `realtime_learning_nudge.*` | object | see section | — | Architect-only in-session learning nudge (`enabled`, `first_after_tool_calls`, `repeat_after_tool_calls`). |
| `retrieval.mmr_lambda` | number | `0.5` | 0–1 | MMR diversity trade-off: 1 is pure relevance, 0 is pure diversity. The optional `retrieval` object is unset unless configured. |
| `retrieval.cold_start_bonus` | number | `0.08` | 0–0.5 | Additive exploration bonus for brand-new, never-applied entries. |
| `retrieval.cold_start_max_age_phases` | integer | `3` | 0–100 | Maximum age (phases) for an entry to still earn the cold-start bonus. |
| `retrieval.synonym_min_cooccurrence` | integer | `3` | 1–100 | Tag co-occurrence count at or above which a pair is treated as synonyms. |
| `retrieval.synonym_map_max_pairs` | integer | `500` | 1–10000 | Hard cap on retained synonym pairs (LRU-evicted by recency). |
| `enrichment.max_calls_per_day` | integer | `30` | 0–1000 | Dedicated daily quota for LLM enrichment of plain-prose lessons into v3 directives. |
| `enrichment.quota_window` | `utc` \| `local` | `utc` | — | Day boundary used by the enrichment quota. |
| `enrichment.batch_size` | integer | unset | 1–100 | Optional enrichment batch size. |

## Real-Time Learning Nudges

Architect sessions can receive a cadence-bounded learning nudge while work is
still in progress. The nudge asks the architect to capture durable procedural
lessons with `knowledge_add` when the lesson is obvious, and to leave
evidence-level review to the existing curator phase/postmortem path when the
signal depends on repeated outcomes or generated-skill health. It does not
auto-activate skills.

```jsonc
{
  "knowledge": {
    "realtime_learning_nudge": {
      "enabled": true,
      "first_after_tool_calls": 10,
      "repeat_after_tool_calls": 25
    },
    "receipt_close_grace_days": 7
  }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `knowledge.realtime_learning_nudge.enabled` | boolean | `true` | Enables the architect-only in-session learning nudge when knowledge is enabled. |
| `knowledge.realtime_learning_nudge.first_after_tool_calls` | number | `10` | First total session tool-call count that can trigger the nudge. |
| `knowledge.realtime_learning_nudge.repeat_after_tool_calls` | number | `25` | Minimum additional tool calls before the same session can be nudged again. |
| `knowledge.receipt_close_grace_days` | integer | `7` | Retains resolved V2 receipt membership for this many days after durable phase closure before archival/compaction eligibility. Accepts `0`-`3650`; live or unresolved membership is never age-evicted. |
| `knowledge.promotion_require_actionable` | boolean | `true` | Enforces the actionability floor on **every** hive-promotion path — automatic promotion, `/swarm promote <text>`, and `/swarm promote --from-swarm <id>`. A lesson is promotable only if it carries at least one predicate (`required_actions`, `forbidden_actions`, `verification_checks`) **and** at least one scope (`applies_to_tools`, `applies_to_agents`). See [the promote command](./commands.md#swarm-promote) for the flags that supply them. |
| `knowledge.promotion_min_terminal_applications` | number | `1` | Minimum independent validated terminal-application receipts required for promotion (issue #3820). Default 1 activates the application-evidence gate on every hive-promotion route; set `0` to opt out of this gate (which weakens provenance enforcement). Legacy records receive no synthetic credit. |

### Instruction cache key and invalidation inputs (issue #2672)

The architect knowledge-injector keeps a per-instance context cache so an
identical conversational context (for example after compaction) re-injects the
same instruction block instead of regenerating it. The cache key covers:

- the current phase, active tool/action/target-agent/task id, recent file
  paths, and the last user message;
- the knowledge corpus generation counter (bumped on every store admission);
- a payload-input fingerprint of every other input the cached text embeds:
  the curator briefing (`.swarm/curator-briefing.md`), rejected lessons,
  the run-memory summary, recent escalations, and the latest curator drift
  report. Each input is read once per hook invocation, hashed canonically
  (key-sorted), and fail-open — an unreadable input digests as `0`.

Invalidation contract: any change to an embedded input changes the
fingerprint, so the next injection regenerates with the fresh instruction
set even when the conversational context is byte-identical. Unrelated
event-file churn does not invalidate (the escalation input hashes content,
not file stamps).

### Paired instruction-selection evaluation (issue #2672)

`/swarm memory evaluate --instruction-pairing` runs the paired
cached-vs-uncached control: for each deterministic offline task, the same
task/model/budget is measured once on a cold cache (regeneration reference)
and once on a warm cache replaying identical context. The durable report is
written to `.swarm/memory/instruction-pairing-report.json`.

Measurement denominators (absolute values only — the report deliberately
contains no percentage or savings fields):

- `latency_denominator`: wall-clock milliseconds of the measured hook
  invocation per arm.
- `cost_denominator`: the uncached arm's regeneration latency in
  milliseconds, reported on both arms as the paired avoided-regeneration
  reference.
- `prefix_denominator`: characters of the injected host-renderable guidance
  carrier.

Negative results are retained rows: a pair where caching did not improve the
paired quality outcome carries `negative_result: true`. On the offline
deterministic corpus both arms run the same selection, so identical quality
is the expected, honestly-reported outcome. The report's
`identity.instruction_set_digest` changes whenever the paired task corpus,
budget, or cache-invalidation verdict changes and is the handle a HarnessOpt lineage record (issue
#2503, the broad held-out comparison owner) can reference — this command
feeds that harness evidence and does not duplicate it. (The injector's
own payload inputs are fingerprinted separately in its cache key — see
the invalidation contract above.) The flag is mutually exclusive with
`--fixtures`, which applies to the recall evaluation.

Receipt authority is stored only under the canonical project's `.swarm/`
directory. It is not redirected by knowledge links, hive configuration, or a
cohort label. `knowledge-events.jsonl` remains a bounded diagnostic projection;
its presence, absence, or eviction never changes a receipt or gate decision.
Receipt migration runs lazily on the first V2 operation, not during plugin
initialization, and incomplete legacy membership remains typed
`legacy_unverifiable` rather than being inferred.

> **`knowledge.promotion_require_actionable` is default-ON and is a behavior change (issue #1821).** Before
> this, a lesson could reach hive knowledge as un-actionable prose that no agent could act on. Now such a
> lesson is **blocked** rather than silently promoted, and that applies to entries which previously
> auto-promoted. `--force --reason "<why>"` still overrides and records a durable audited override naming the
> failed gate; set this key to `false` to restore the previous behavior wholesale.

> **Superseded by real-time admission (issue #1821).** When
> `learning.realtime_admission.enabled` is `true` (the default) the nudge is suppressed, because the
> admission loop below does the same job for real — it validates and admits candidates instead of asking the
> model to remember to. Set `learning.realtime_admission.supersede_nudge` to `false` to keep both, or disable
> `learning.realtime_admission` to fall back to the nudge alone.

## Learning Data Plane

The learning data plane turns in-session observations into durable knowledge under explicit budgets, and
mines accumulated evidence into improvement proposals. It never activates a skill or edits an active
artifact on its own.

Note this is the **top-level `learning` block**, which is unrelated to `memory.learning` (the memory
subsystem's Q-learning tuning).

```jsonc
{
  "learning": {
    "realtime_admission": { "enabled": true, "max_queue_size": 50, "max_drain_wall_time_ms": 10000 },
    "prm_persistence": { "enabled": true, "min_support": 3, "cooldown_ms": 900000 },
    "dedup_sweep": { "enabled": true, "max_comparisons": 2000, "max_merges_per_sweep": 10 }
  },
  "consensus": { "enabled": true, "default_min_support": 3, "default_min_successful_runs": 2 }
}
```

### `learning.realtime_admission`

Admits knowledge candidates while the session is still running, so a lesson captured early can be retrieved
by a later delegation. Every field is a hard cap; the phase-boundary curator remains the durable backstop, so
disabling this loses nothing but timeliness.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable mid-session admission. |
| `max_queue_size` | number | `50` | Per-session candidate queue cap (drop-oldest). |
| `min_drain` / `max_drain` | number | `1` / `10` | Bounds on the adaptive drain batch size. |
| `drain_depth_factor` / `drain_velocity_factor` | number | `0.5` / `0.25` | How queue depth and arrival velocity scale the batch. |
| `max_llm_calls_per_session` | number | `20` | Cap on validation model calls per session. |
| `max_tokens_per_session` | number | `50000` | Token budget per session. |
| `max_concurrent_admissions` | number | `2` | Concurrency limit. |
| `max_retries_per_candidate` | number | `1` | Retries before a candidate is requeued. |
| `per_candidate_llm_timeout_ms` | number | `60000` | Per-candidate bound on cancellable model work. |
| `max_drain_wall_time_ms` | number | `10000` | Total wall-clock budget for one drain. |
| `supersede_nudge` | boolean | `true` | Suppress the prompt-only nudge while this loop is active. |

### `learning.prm_persistence`

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Persist repeated PRM patterns as knowledge. |
| `min_support` | number | `3` | Distinct occurrences required before a pattern is persisted. |
| `cooldown_ms` | number | `900000` | Per-pattern cooldown after a persist. |

### `learning.dedup_sweep`

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Merge active near-duplicate knowledge entries at curator phase boundaries. |
| `max_comparisons` | number | `2000` | Upper bound on pairwise comparisons per sweep. |
| `max_merges_per_sweep` | number | `10` | Upper bound on merges applied per sweep. |

### Cross-producer recommendation dedup

Three mechanisms propose learning recommendations — the curator sweep, the skill improver's
macro-reflector, and the consensus miner. They share one dedup memory so a lesson one of them has
already emitted is not emitted again. There is nothing to configure; the behaviour is always on and
always fails open (an unreadable or unwritable ledger emits everything, which is the pre-dedup
behaviour).

| Property | Value |
|----------|-------|
| Location | `learning/recommendation-ledger.jsonl` under the resolved knowledge store — `<project>/.swarm/` normally, the shared cohort store when the worktree is linked. Survives `/swarm close` and `/swarm reset`, like `knowledge.jsonl` |
| Identity | Normalized recommendation text plus its scope keys — deliberately independent of which mechanism produced it, and of the target it names |
| Retention | 500 entries, oldest-first eviction, applied on a whole-file rewrite at every append; each entry capped at 4 KB. Eviction is by position, not by producer, so one mechanism's append can evict another's oldest entries |
| Provenance | Each entry carries a `LearningProvenanceV1` record (mechanism, source knowledge/task/evidence/run/model refs, write origin) |
| Visibility | `/swarm consolidate` prints `Duplicate recommendations suppressed`; `consensus_mine` returns a `recommendation_ledger` block whose `duplicate_recommendation_count` counts keys the ledger had already seen — including this miner's own earlier emissions, not only other producers' (see [Reading `duplicate_recommendation_count`](./consensus-mining.md#reading-duplicate_recommendation_count), and [Response shape](./consensus-mining.md#response-shape) for every field it returns) — and whose `degraded: true` says the fail-open path was taken and **nothing** was recorded; curator suppressions land in its `skipped` tally and the debug log |

Matching is **exact** over normalized text, so two mechanisms suppress each other only when they emit
the same sentence. The improver and the miner build statements from fixed templates while the curator
emits free-form lessons, so in practice this mostly deduplicates each mechanism against its own
earlier runs; treat cross-mechanism suppression as a bonus rather than the common case.

Because retention is bounded, a recommendation older than the most recent 500 emissions can surface
again. Retention is also independent of `knowledge.swarm_max_entries` (default 100), so a lesson the
knowledge store has already evicted can still be suppressed until its ledger entry ages out.

A generated motif or workflow proposal removed from `.swarm/skills/proposals/` is **not** regenerated
— the ledger has already recorded it. This matters most on the automated path: a full-auto or
post-mortem `REJECT` deletes the proposal, which now retires that motif until its ledger entry ages
out. Knowledge-derived skill drafts are not routed through the ledger and are unaffected.

### `consensus`

Governs the `consensus_mine` tool. It mutates none of the evidence it reads, writes no knowledge entry,
and admits no durable memory record — but it is not write-minimal: besides its own immutable report it
prunes its own older reports, rewrites the shared dedup ledger, leaves a lock sentinel per report id,
and (when `memory.enabled`) mirrors each proposal into a pending memory proposal. See
[What a mining run writes](./consensus-mining.md#what-a-mining-run-writes) for the complete list,
[Finding the reports](./consensus-mining.md#finding-the-reports) for how to read what it produced, and
[Response shape](./consensus-mining.md#response-shape) for what the tool returns.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable consensus mining. |
| `default_min_support` | number | `3` | Minimum distinct supporting runs. |
| `default_min_successful_runs` | number | `2` | Minimum successful runs. |
| `default_max_evidence_items` | number | `50` | Cap on evidence items loaded per mine. |
| `max_excerpt_chars` | number | `500` | Per-excerpt length bound (excerpts are also secret-redacted). |
| `llm_summarization_enabled` | boolean | `true` | Allow optional statement summarization after the deterministic pass. When on and an OpenCode client is wired, a mine issues up to **20** `session.create` + `session.prompt` calls. |
| `llm_timeout_ms` | number | `60000` | Bound on summarization calls. |
| `report_retention` | number | `50` | Reports retained under `.swarm/evolution/consensus/`. Pruning runs after **every** mine, so at the default the steady state of a long-lived project is that each run deletes the oldest report. `0` **disables** pruning (retain everything) rather than deleting everything; the tool then reports `retention.pruning_enabled: false` and omits `retention.retained` and `retention.corrupt`. |

## Skill Improver Consolidation

`skill_improver` can run manually or at safe scheduled cadence points.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Enables the skill-improver service and consolidation command. |
| `trigger` | `"manual" \| "scheduled"` | `"manual"` | `scheduled` allows opportunistic startup and phase-complete consolidation. |
| `max_calls_per_day` | number | `10` | Hard daily quota for skill-improver proposal calls. |
| `consolidation_interval_hours` | number | `24` | Minimum hours between scheduled consolidation runs. |
| `consolidation_max_calls_per_run` | number | `1` | Per-run reservation for scheduled consolidation, capped by `max_calls_per_day`. |
| `write_mode` | `"proposal" \| "draft_skills"` | `"proposal"` | Whether consolidation only writes improver proposals or also drafts generated skill proposals. |

Scheduled consolidation is fire-and-forget, validates drafted skills against
matching eval fixtures, and never auto-activates skills. Use `/swarm
consolidate` for an explicit pass.

## Governed Skill Optimizer

`skill_opt` governs the `/swarm skill-opt` command family (issue #1822 —
SkillOpt 3/7): a manually-activated optimizer that drives one allowlisted
`SKILL.md` candidate at a time through deterministic draft → static smoke →
evaluation-substrate validation (`split:'test'`) → manual approval → atomic
activation (or rollback). See `docs/skill-optimizer.md` for the full
architecture.

Disabled by default. `/swarm skill-opt run` requires `enabled: true` AND
`--confirm`; `approve`/`activate`/`reject`/`rollback` are human-only. The
config is consulted only inside command handlers — never on the plugin init
path. The block reaches the `plan`/`run` handlers via plugin config from
`opencode-swarm.json` (project or user config); `opencode.json` is not a
config surface for this family.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Master opt-in for executing optimization rounds. `plan`/`status`/`diff`/`history` are always available (read-only / proposal-only). |
| `max_rounds` | number | `5` | Hard cap on draft/smoke retries before a validation (the held-out test set is single-use, so a single `run` performs at most one validation). |
| `max_candidates_per_round` | number | `3` | Max candidates drafted per round. (Forward-compatible; one candidate is drafted per round in v1.) |
| `max_validations_per_round` | number | `1` | Max validation runs per round (held-out test consumptions). |
| `max_round_time_ms` | number | `3600000` | Forwarded as a per-task validation timeout in v1 (no wall-clock round timer enforced yet). |
| `max_tokens_per_round` | number | `50000` | Soft token spend budget for LLM drafting across a round. (Forward-compatible; not yet enforced in v1.) |
| `max_rejections` | number | `5` | Max consecutive rejections before a multi-validation controller stops. (Forward-compatible in v1 — single validation per run.) |
| `max_inconclusive_rounds` | number | `2` | Max consecutive inconclusive results before a multi-validation controller stops. (Forward-compatible in v1.) |
| `max_transient_retries` | number | `5` | Max transient-infra retries before an infra failure becomes inconclusive. |
| `convergence_non_improvements` | number | `3` | K consecutive draft/smoke non-progress results before the controller stops. |
| `max_changed_lines` | number | `200` | Trust region: max changed lines in a candidate `SKILL.md`. |
| `max_changed_bytes` | number | `20000` | Trust region: max changed bytes in a candidate `SKILL.md`. |
| `max_changed_sections` | number | `6` | Trust region: max distinct frontmatter/body sections changed. |
| `deadband` | number | `0` | Promotion policy deadband forwarded to the evaluation substrate (`PromotionPolicyV1.deadband`). |
| `retirement_min_age_days` | number | `60` | Wall-clock retirement: minimum age (days) before a never-used skill is eligible for archival retirement. Real usage signal is still required; this is a floor. |

## Declarative Harness Evolution

`harness_evolution` configures the bounded, non-executing HarnessOpt mutation
surface. It does not run during plugin initialization, generate candidates,
apply source patches, or activate a candidate automatically. Blueprint and
candidate commands are read-only; activation and rollback are package-API
operations guarded by exact, one-shot `/swarm approve-write` facts.

Source candidates are inert manifests. Their patches are validated against the
current Git commit, project containment, the explicit source allowlist, the
shared protected-path policy, text-only limits, and configured size caps. The
runtime never applies or evaluates the stored patch.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `source_allowlist` | string[] | `[]` | Project-relative prefixes eligible for inert source candidates. Empty means source candidates are denied. |
| `extra_protected_paths` | string[] | `[]` | Additional project-relative prefixes denied even when allowlisted. Built-in protected paths always remain denied. |
| `max_patch_bytes` | number | `1048576` | Maximum UTF-8 patch size. |
| `max_files` | number | `64` | Maximum files represented by one candidate. |
| `max_file_bytes` | number | `524288` | Maximum before/after size of an individual text file. |
| `max_total_bytes` | number | `4194304` | Maximum aggregate candidate output size. |
| `max_changed_lines` | number | `10000` | Maximum aggregate added plus removed lines. |
| `max_versions` | number | `100` | Maximum active-history projection size; rollback ancestry remains durable. |
| `max_inactive_candidates` | number | `32` | Maximum additional inactive candidate records retained on disk after compaction. Candidates referenced by retained versions are always kept, and the newest inactive candidate is always retained as the activation handoff even when this is `0`. |
| `max_replay_records` | number | `10000` | Maximum ledger records replayed by one operation. Replay exhaustion fails closed. |
| `max_output_bytes` | number | `262144` | Maximum command output size. |

Durable state lives under `.swarm/evolution/harness/`. The segmented,
hash-chained ledger is authoritative; `current.json` is only a derived
projection and read commands never repair it implicitly. Once the store has to
compact, it rewrites the active ledger to a single authenticated snapshot under
the ledger generation pointer, prunes inactive candidate directories not named
by that snapshot, and leaves version-linked candidates available for rollback.

## Governed HarnessOpt Capstone

`harness_opt` governs the `/swarm harness-opt` command family (issue #2503):
the executing capstone over the declarative `harness_evolution` surface. It is
disabled by default; `/swarm harness-opt run` requires `enabled: true` AND an
explicit `--confirm`, executes ONE governed round through the production
evaluation substrate inside a disposable worktree (the substrate
fingerprints the active checkout before and after every execution, so the
running checkout is never mutated), and records durable round lineage with
task-cost accounting
(missing host token data stays `unknown`, never zero). A `test` split consumes
the held-out set exactly once, enforced by the substrate. Activation and
rollback are NOT part of this surface — they stay on the human-only
`/swarm approve-write` + harness store path. Consulted only inside command
handlers, never on the plugin init path. The block reaches the
`run`/`compare` handlers via plugin config from `opencode-swarm.json`
(project or user config); `opencode.json` is not a config surface for this
family.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Master opt-in for executing governed rounds. |
| `max_rounds` | number | `5` | Max governed rounds before the controller stops (1–50). |
| `max_transient_retries` | number | `2` | Max transient-retries per round, the retry-circuit bound (0–10). |
| `max_wall_clock_ms` | number | `3600000` | Hard wall-clock budget for a single round; exceeding it stops the round with `wall_clock_budget_exhausted`. |
| `max_spend_usd` | number | — | Optional soft spend budget for a single round; host-reported spend above it stops the round with `spend_budget_exhausted`. |
| `run_ablation_arm` | boolean | `true` | Run the ablation arm in `harness-opt compare` (the baseline arm always runs). |
| `run_simple_agent_arm` | boolean | `true` | Run the simple-agent control arm in `harness-opt compare`. |

## External Skills Curation Pipeline

Opt-in pipeline for discovering, quarantining, evaluating, and promoting external skill candidates from configured sources. Candidates are stored under `.swarm/skills/candidates/<uuid>.json`.

**Requires `curation_enabled: true`** to activate. When disabled, all 7 external skill tools return a disabled message.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `curation_enabled` | boolean | `false` | Master switch for the external skill curation pipeline |
| `max_candidates` | number | `500` | Maximum candidates in the quarantine store (1–10000) |
| `max_bytes_per_candidate` | number | `1048576` | Max file size per candidate in bytes (1024–10485760) |
| `eviction_policy` | `"fifo"` | `"fifo"` | Eviction strategy when `max_candidates` is reached |
| `ttl_days` | number | `90` | Candidate TTL in days before automatic eviction (1–3650) |
| `evaluation_enabled` | boolean | `false` | Enable SME evaluation workflow for candidates |
| `sources` | array | `[]` | Discovery source configurations (see DiscoverySource schema) |
| `max_candidates_per_discovery` | number | `50` | Max candidates per discovery run (1–1000) |
| `max_concurrent_fetches` | number | `5` | Max concurrent source fetches (1–20) |
| `fetch_timeout_ms` | number | `30000` | Per-fetch timeout in milliseconds (1000–300000) |

### Discovery sources

Each source in `sources` must match `DiscoverySourceSchema`:

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `type` | `"github" \| "url" \| "collection" \| "manual_import"` | Yes | — | Source type |
| `location` | string | Yes | — | Source URL, file path, or identifier |
| `enabled` | boolean | No | `true` | Whether this source is active |
| `trust_level` | `"low" \| "medium" \| "high"` | No | `"low"` | Trust level for gate modulation |

### Validation pipeline

Every candidate passes three gates before it enters quarantine (`src/services/external-skill-validator.ts`):

| Gate | Name | Checks |
|------|------|--------|
| 1 | Prompt injection scan | 12 regex patterns plus an invisible-format-character check, covering hidden system directives, role hijacking, and instruction-override attempts. |
| 2 | Unsafe instruction scan | 25 patterns covering shell commands, file system attacks, network exfiltration, and privilege escalation. |
| 3 | Provenance integrity | SHA-256 format and content-hash verification, a `fetched_at` timestamp that is neither in the future nor stale, source URL validity, and a publisher value. |

Trust level modulates the result at discovery time: `low` promotes warning-severity findings to errors, while `medium` and `high` leave warnings advisory. Error-severity findings always block, whatever the trust level. `external_skill_promote` is stricter: it re-validates every candidate at `low` trust regardless of the configured level, so a candidate that has warnings can pass discovery at `medium` or `high` trust and still be refused at promotion (`src/tools/external-skill-promote.ts:622-632`).

### Security properties and limits

- All candidates stay quarantined until a human reviews and promotes them. `external_skill_promote` requires user approval, and there is no auto-promotion.
- No network call is made until `curation_enabled` is `true`.
- The promote step re-runs all three gates against the stored content (TOCTOU re-validation), and a content-hash mismatch blocks promotion.
- A fetch request must match a configured source by origin and path boundary.
- Fetches and discovery are bounded by `max_concurrent_fetches` (5), `max_candidates_per_discovery` (50), `max_bytes_per_candidate`, and `max_candidates`.
- Detection uses static regex patterns only; there is no LLM-based detection.
- Candidates are not cryptographically signed, and there is no batch import.

### Available tools

When `curation_enabled: true`, the architect agent gains access to 7 tools:

| Tool | Description |
|------|-------------|
| `external_skill_discover` | Discover external skill candidates from configured sources |
| `external_skill_list` | List candidates in the quarantine store |
| `external_skill_inspect` | Inspect a specific candidate by ID |
| `external_skill_promote` | Promote a validated candidate to an active generated skill |
| `external_skill_reject` | Reject a candidate after evaluation (promoted and revoked candidates are refused; revoke a promoted candidate instead) |
| `external_skill_delete` | Delete a candidate from the quarantine store (records with unrevoked promotion history, malformed history, or unparseable JSON are kept and refused) |
| `external_skill_revoke` | Revoke a previously promoted skill, including a rejected candidate with promotion history; refuses malformed or unverifiable promotion identities and leaves the record unchanged |

**Example** — Enable external skill curation with a URL source:

```json
{
  "external_skills": {
    "curation_enabled": true,
    "max_candidates": 500,
    "ttl_days": 90,
    "sources": [
      {
        "type": "url",
        "location": "https://example.com/skills/",
        "enabled": true,
        "trust_level": "medium"
      }
    ]
  }
}
```

### Troubleshooting

**"All tools return disabled message"**
→ Check `external_skills.curation_enabled: true` is set in your config. The pipeline is disabled by default.

**"Discover says source not in configured sources"**
→ The `location` field in your source config must match the URL passed to discover. URLs are validated against configured sources before fetching.

**"Candidate fails validation but content looks safe"**
→ Check the `trust_level` setting. With `low` trust, warning-level findings are promoted to errors. Try `medium` or `high` trust for less strict gating.

**"Promote fails with 'file already exists'"**
→ A skill with the same slug already exists in the target directory. Revoke the existing skill first, or choose a different candidate.

**"Promote fails with 'content hash mismatch'"**
→ The candidate was modified after discovery (TOCTOU detection). Re-discover the candidate to get a fresh evaluation.

**"Revoke cannot determine the legacy skill slug"**
→ Inspect the candidate's promotion history and generated-skill path; structured records use their recorded target. Do not delete a mismatched artifact without reviewing it.

## Turbo Configuration

Lean Turbo is a lane-planning execution strategy that partitions phase tasks into parallel lanes based on file-scope conflicts, enabling multiple coders to work concurrently on non-conflicting tasks. It composes with all session modes (Turbo, Full-Auto, Balanced) except an open epic: `/swarm epic start` refuses while a Lean run is running, and while an epic is open `/swarm turbo` refuses every enabling form. Epic plans its own waves and never dispatches through the Lean runner.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `strategy` | `"standard" \| "lean"` | `"standard"` | Execution strategy. `"lean"` enables Lean Turbo lane planning; `"standard"` uses single-coder Turbo. |
| `lean` | object | _(see below)_ | Lean-mode configuration. Only used when `strategy` is `"lean"`. |

### `turbo.lean` — Lean Turbo settings

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `max_parallel_coders` | number | `4` | Maximum number of parallel coders in lean mode (1–6). Set to `1` for serial execution. |
| `require_declared_scope` | boolean | `true` | When `true`, all tasks must have a declared file scope to be eligible for parallel lanes. Tasks without scope are serialized. |
| `conflict_policy` | `"serialize" \| "degrade"` | `"serialize"` | How to handle file-scope conflicts between parallel tasks. `"serialize"` queues conflicting tasks; `"degrade"` falls back to standard serial flow. |
| `degrade_on_risk` | boolean | `true` | When `true`, Lean Turbo degrades to serial execution if risk conditions are detected (e.g., protected paths, cross-lane dependencies). |
| `phase_reviewer` | boolean | `true` | Dispatch an additive phase-level reviewer gate at `phase_complete`. This is in addition to per-task Stage B review — it does NOT skip Stage B. |
| `phase_critic` | boolean | `true` | Dispatch an additive phase-level critic gate at `phase_complete`. This is in addition to per-task Stage B review — it does NOT skip Stage B. |
| `integrated_diff_required` | boolean | `true` | Require an integrated diff before accepting changes from a lane. Ensures cross-lane file changes are coherent. Behavior change (#2954): the default is now `true` on every path, including projects with no `turbo` config block — set `turbo.lean.integrated_diff_required: false` to restore the previous permissive behavior. |
| `allow_docs_only_without_reviewer` | boolean | `false` | Allow docs-only phases to complete when the reviewer agent is not available. |
| `worktree_isolation` | boolean | `true` | Use git worktree isolation for parallel coders to enable true file-system-level parallelism. When `true`, each lane gets its own worktree. |
| `merge_strategy` | `"merge" \| "rebase" \| "cherry-pick"` | `"merge"` | Branch merge strategy after lane worktree completion. Controls how completed lane branches are merged back into the main branch. |
| `worktree_dir` | string | _(none)_ | Optional user-specified worktree directory override. When set, worktrees are created under this path instead of the default `<project>/.swarm-worktrees/<sessionId>/<laneId>` (issue #2527: the default base lives INSIDE the project; a start-time migration moves owned lanes from the legacy parent-level base). Accepts absolute and relative paths (relative paths are resolved against the project root). |
| `deps_strategy` | `"skip" \| "copy" \| "link"` | `"skip"` | How to handle `node_modules` when provisioning a lane worktree. `"skip"` (default) does not copy dependencies — the lane runs without access to host packages. `"copy"` uses `cpSync` to duplicate `node_modules`. `"link"` creates symlinks/junctions. Only applies when `worktree_isolation: true`. See `worktree` config section for per-lane overrides. |
| `runtime_isolation` | object | _(see below)_ | Per-lane environment isolation configuration. Controls port allocation, environment variable overrides, and cache redirection for sandboxed lane execution. |

#### `turbo.lean.runtime_isolation` — Per-lane runtime isolation settings

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Enable per-lane runtime isolation. When enabled, each lane receives isolated port allocations and optional environment overrides. **Off by default — zero behavior change when omitted.** |
| `port_base` | number | _(none — no PORT injection)_ | Base port number for lane-specific port allocations. Each lane gets `port_base + laneIndex * port_stride`. Must be explicitly set to enable PORT injection. |
| `port_stride` | number | `1` | Port increment between consecutive lanes. |
| `env_overrides` | `Record<string, string>` | `{}` | Environment variable overrides applied to each lane's execution environment. Keys are variable names; values are the override values. Values are copied verbatim — no template substitution. |
| `cache_redirects` | `Record<string, string>` | `{}` | Cache directory redirects for lane isolation. Keys must be valid env var names (e.g. `XDG_CACHE_HOME`, `TMPDIR`); values are redirected base paths. Useful for sandboxing cache access per lane. (The implementation appends `/lane-{laneIndex}` to each value as a per-lane suffix.) |

**Cross-platform sandbox mechanism:**

| Platform | Sandbox | Soft-fail |
|----------|---------|-----------|
| Linux | `bubblewrap` | Falls back to env+port only if `bwrap` is unavailable |
| macOS | `sandbox-exec` | Falls back to env+port only if `sandbox-exec` is unavailable |
| Windows | `native-runner/{mode}` with `PowerShell wrapper` fallback | Falls back to env+port only if sandbox preparation fails |

A lane **never hard-fails** due to sandbox unavailability — env var and port injection always work regardless of whether the OS-level sandbox envelope was successfully prepared (SC-132).

**When to enable:** parallel coders running port-binding test servers, integration suites that need per-lane database or cache isolation, or dev servers requiring isolated temp directories.

**Example** — Enable Lean Turbo with worktree isolation and rebase strategy:

```json
{
  "turbo": {
    "strategy": "lean",
    "lean": {
      "max_parallel_coders": 4,
      "require_declared_scope": true,
      "conflict_policy": "serialize",
      "degrade_on_risk": true,
      "phase_reviewer": true,
      "phase_critic": true,
      "integrated_diff_required": true,
      "allow_docs_only_without_reviewer": false,
      "worktree_isolation": true,
      "merge_strategy": "rebase",
      "worktree_dir": ".worktrees"
    }
  }
}
```

### `worktree` — Worktree Isolation Settings

Extended worktree isolation configuration. These settings apply to all worktree operations regardless of the `turbo.strategy` setting.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `policy` | `"auto" \| "required" \| "disabled"` | `"auto"` | Worktree isolation policy. `"auto"` uses isolated worktrees for eligible parallel coders and blocks additional parallel dispatches if isolation cannot be prepared. `"required"` always requires isolation and blocks if it cannot be prepared. `"disabled"` preserves shared-tree behavior (no worktree isolation). Under an open git epic every coder requires an isolated worktree regardless of this policy; with `"disabled"` epic coder dispatch is refused `EPIC_ISOLATION_DEGRADED`. |
| `merge_strategy` | `"merge" \| "rebase" \| "cherry-pick"` | `"merge"` | Branch merge strategy after lane worktree completion. |
| `worktree_dir` | string | _(none)_ | Optional user-specified worktree directory override. When set, worktrees are created under this path instead of the default `<project>/.swarm-worktrees/<sessionId>/<laneId>` (issue #2527: the default base lives INSIDE the project; a start-time migration moves owned lanes from the legacy parent-level base). |
| `deps_strategy` | `"skip" \| "copy" \| "link"` | `"skip"` | How to handle `node_modules` when provisioning a lane worktree. `"skip"` (default) does not copy — the lane runs without host packages. `"copy"` uses `cpSync` to duplicate `node_modules`. `"link"` creates symlinks (POSIX) or junctions (Windows). |
| `lane_permissions` | `"scoped_allow" \| "deny" \| "off"` | `"scoped_allow"` | Permission policy for OpenCode instances running **inside** a worktree lane. See below. Has no effect outside a lane — ordinary sessions are never modified by this setting. |
| `serialization_release_after_dispatches` | number | `5` | Release a serialized session after this many successful dispatches have completed and merged back from that session. Only applies when serialization mode is active. |
| `serialization_release_after_ms` | number | `60000` | Release a serialized session after this many milliseconds have elapsed since the session was first serialized (even if zero dispatches have succeeded). Acts as a TTL ceiling on serialized sessions. |
| `session_create_timeout_ms` | number | `30000` | Client-side budget (ms) for the lane child `session.create` call in worktree-isolated dispatches (and the recovery-lane equivalent). Integer, 1000–120,000. Raised from the old hardcoded 5000 default: on hosts where a fresh lane’s child-session init legitimately exceeds 5 s, every dispatch used to fail at the deadline and leak the late-accepted child session, which locked the lane’s `swarm.db` (issue #2599). Deadline errors name this knob. |

**`deps_strategy` behavior:**

| Value | Behavior | Use case |
|-------|----------|----------|
| `"skip"` (default) | No `node_modules` copy. Lane has no access to host packages. | Lightweight tasks with no external dependencies, or tasks that bundle dependencies. |
| `"copy"` | `cpSync` duplicates the entire `node_modules` directory. | Tasks that require exact package versions and cannot tolerate symlink issues. |
| `"link"` | Creates symlinks (POSIX) or directory junctions (Windows). | Projects with many packages where copying is slow; requires filesystem support for symlinks. |

> **Advisory for `deps_strategy: "skip"`:** When a task's gates include test/build commands and the lane was provisioned with `deps_strategy: "skip"`, the system emits a `WORKTREE_DEPS_SKIP` advisory suggesting to set `deps_strategy` to `"copy"` or `"link"` if the task requires host dependencies.

Landed cleanup removes a git-ignored copied `node_modules` tree and unlinks a
root `node_modules` link to the project's own without touching its target. It
refuses content it cannot prove disposable, such as credential-like files; see
[coder settlement recovery](coder-settlement-recovery.md).

#### `worktree.lane_permissions` — Permission policy inside a lane

OpenCode partitions **all** permission state by directory. A worktree lane runs in its own OpenCode instance, so it starts with an empty `approved` list — every prior "Allow always" is forgotten — and a private pending-prompt map. Because no TUI is attached to a lane instance, an `external_directory` prompt raised there can never be answered, and the lane blocks indefinitely.

This setting decides how that is resolved. It applies **only** inside a swarm worktree lane; every other session is left exactly as it is today.

| Value | Behavior |
|-------|----------|
| `"scoped_allow"` (default) | Pre-grant `external_directory` access to a justified allowlist and deny everything else outright, so no request can be left pending. See the allowlist below. |
| `"deny"` | Emit no allowlist — only the catch-all deny. Anything you have explicitly allowed in `permission.external_directory` still applies (your configuration is merged last and always wins), so this denies everything the plugin would otherwise have granted rather than literally every request. Still resolves rather than hanging. |
| `"off"` | Apply no lane-specific rules. **This restores the hanging behavior described above** — an unanswerable prompt inside a lane will block that lane until the server is restarted. Provided only as an escape hatch. |

Under `"scoped_allow"` the allowlist is:

- the parent project the lane is a git worktree of, and the lane itself;
- both OpenCode config directories — the XDG one (`~/.config/opencode`) and, when set, the `OPENCODE_CONFIG_DIR` override. OpenCode reads config from both, but does **not** base-allow either to an agent, so granting them is a deliberate widening (see the note below);
- OpenCode's own temp directory (`<os-temp>/opencode`), and on Windows only the shortened-worktree lane root (`<os-temp>/swwt`) used by the path-budget fallback;
- OpenCode's plan storage (`<data>/plans`), which the host natively allows to its built-in `plan` agent;
- the skill roots OpenCode itself scans, mirroring its `{skill,skills}` glob (see the table below);
- any directories listed in your `skills.paths` config, resolved the same way OpenCode resolves them (`~/` expands to your home directory, relative paths anchor to the lane);
- **only if you configure `skills.urls`**, the URL-skill cache root `$XDG_CACHE_HOME/opencode/skills` (default `~/.cache/opencode/skills`). With no `skills.urls` set, nothing under the cache is granted — see the note below.

> **These are WRITE grants too.** OpenCode's `external_directory` permission has no read/write split, so every allowlist entry also permits writes. The list is deliberately narrow for that reason: the whole OS temp directory is **not** granted (only the two subtrees above), and neither are the opencode-swarm plugin cache/install locations — a lane writing to its own installed plugin would be executed in-process by the host on the next load. OpenCode's data directory is not granted either — only the `plans` subdirectory is, so session storage and the primary `auth.json` stay outside the grant. The user-level `~/.opencode` tree is deliberately **not** granted for the same reason: OpenCode's GitLab OAuth helper stores credentials at `~/.opencode/auth.json` when `XDG_DATA_HOME` is unset (the default on Windows and macOS). Its skill subdirectories (`~/.opencode/skill` and `~/.opencode/skills`) are granted individually instead. If a lane genuinely needs more of `~/.opencode`, add an explicit `permission.external_directory` allow — but be aware of what else lives there.

Explicit configuration mostly wins: any `permission.external_directory` entry you set in `opencode.json` is merged **after** the generated rules, so your own `allow` and `deny` entries override both the allowlist and the catch-all deny.

> **Known residual — a hand-made worktree at the exact lane path.** A worktree you create yourself at literally `<parent>/.swarm-worktrees/ses_<letters-and-digits>/<id>` is treated as a lane even on your own branch, and will get the scoped rules. This is accepted rather than fixed: it takes a deliberately lane-shaped directory name to reach, and the same leniency is what keeps a real lane recognised after you check out a different branch inside it. Use a directory name outside that shape, or set `worktree.lane_permissions: "off"`.

> **Known narrowing — `references` directories.** OpenCode base-allows any directory listed in your top-level `references` config for every agent, but the plugin cannot resolve those paths from the config hook, so they are **not** re-granted inside a lane and a lane will be denied access to them. If you use `references`, add each directory explicitly: `{ "permission": { "external_directory": { "/path/to/reference/*": "allow" } } }`. The other families OpenCode base-allows for an agent — its own temp directory and the tool-output directory — are preserved inside a lane, as are the skill roots enumerated in the table below. The OpenCode config directories are granted as well; that one is a deliberate widening rather than a restoration, since OpenCode does not base-allow them to an agent. The user-level `~/.opencode` tree is **not** granted (only its skill subdirectories are) — see the write-grant note above.

#### Skill roots reachable from a lane

OpenCode discovers skills with two globs: `skills/**/SKILL.md` under `.claude` and `.agents` (plural only), and `{skill,skills}/**/SKILL.md` under each of its config directories (either spelling). The allowlist mirrors both, so every layout OpenCode supports stays reachable. Measured effective actions inside a lane under `scoped_allow`:

| Skill layout | Action in a lane |
|---|---|
| `~/.claude/skills/<skill>` | allow |
| `~/.agents/skills/<skill>` | allow |
| `~/.opencode/skills/<skill>` | allow |
| `~/.opencode/skill/<skill>` | allow |
| `<xdg-config>/opencode/skill/<skill>` | allow |
| `<project>/.claude/skills/<skill>` | allow |
| `<project>/.agents/skills/<skill>` | allow |
| `<project>/.opencode/{skill,skills}/<skill>` | allow |
| `$XDG_CACHE_HOME/opencode/skills/<skill>` (URL-sourced) | allow |
| `~/.opencode` (the tree itself) | **deny** |
| `$XDG_CACHE_HOME/opencode` (the cache parent) | **deny** |

> **`skills.urls` are covered — conditionally, and as a superset.** OpenCode pulls URL-sourced skills into `$XDG_CACHE_HOME/opencode/skills` (default `~/.cache/opencode/skills`) and adds each pulled skill's directory to the set it base-allows every agent, so a lane needs that root to read them. The grant is made **only when your config actually declares `skills.urls`** — otherwise nothing under the cache is base-allowed to an ordinary session either, and granting it would make a lane *more* permissive than a normal session.
>
> Note this is a **superset** of what OpenCode base-allows: the host allows each individual pulled directory, whereas the plugin grants the whole root (a rule pattern's `*` spans path separators). Because `external_directory` grants writes as well as reads, and OpenCode skips downloading a file whose destination already exists, a lane with this grant could pre-place content at a deterministic cache path that a later, different session would then load as skill instructions. That risk is accepted only when you have opted into `skills.urls`; set `worktree.lane_permissions: "deny"` if you would rather a lane never reach the cache.
>
> Only that subdirectory is granted — **not** the cache parent `$XDG_CACHE_HOME/opencode`, which contains `bin/`, a directory OpenCode executes from; granting the parent would place executable code inside a lane's write grant.

> **Exception — `"ask"` becomes `"deny"` inside a lane.** A lane instance has no TUI attached, so an `ask` there is not a third policy choice; nothing can ever answer it, and the lane blocks forever. Any `external_directory` `"ask"` you configure — top level or per agent, string shorthand or pattern map — is therefore applied as `"deny"` inside a lane only, and the affected patterns are named in the advisory and in the `.swarm/events.jsonl` record. Use an explicit `"allow"` or `"deny"` to control the behavior, or `worktree.lane_permissions: "off"` if you really want the prompting (and hanging) restored. Outside a lane, `"ask"` is untouched.

A denial cannot carry a message — a permission rule holds an action, not text. So when lane scoping activates, the plugin emits one advisory (visible via `/swarm diagnose`) and appends a `lane_permissions` record to `.swarm/events.jsonl` naming the lane, the parent project, the full allowlist with justifications, and the remedy below.

**To widen the allowlist**, add the directory to `opencode.json`:

```json
{
  "permission": {
    "external_directory": {
      "/absolute/path/to/dir/*": "allow"
    }
  }
}
```

**Example** — deny all external directory access inside lanes:

```json
{
  "worktree": {
    "lane_permissions": "deny"
  }
}
```

#### `worktree.runtime_isolation` — Per-lane runtime isolation settings

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Enable per-lane runtime isolation. **Off by default — zero behavior change when omitted.** |
| `port_base` | number | _(none — no PORT injection)_ | Base port number for lane-specific port allocations. Each lane gets `port_base + laneIndex * port_stride`. Must be explicitly set to enable PORT injection. |
| `port_stride` | number | `1` | Port increment between consecutive lanes. |
| `env_overrides` | `Record<string, string>` | `{}` | Environment variable overrides applied to each lane's execution environment. Keys are variable names; values are the override values. Values are copied verbatim — no template substitution. |
| `cache_redirects` | `Record<string, string>` | `{}` | Cache directory redirects for lane isolation. Keys must be valid env var names (e.g. `XDG_CACHE_HOME`, `TMPDIR`); values are redirected base paths. Useful for sandboxing cache access per lane. (The implementation appends `/lane-{laneIndex}` to each value as a per-lane suffix.) |

**Cross-platform sandbox mechanism:**

| Platform | Sandbox | Soft-fail |
|----------|---------|-----------|
| Linux | `bwrap` (bubblewrap) | Falls back to env+port only if `bwrap` is unavailable |
| macOS | `sandbox-exec` | Falls back to env+port only if `sandbox-exec` is unavailable |
| Windows | `native-runner/{mode}` with `powershell wrapper` fallback | Falls back to env+port only if sandbox preparation fails |

Same cross-platform behavior as `turbo.lean.runtime_isolation` — a lane never hard-fails due to sandbox unavailability.

**Example** — Configure worktree isolation with `deps_strategy: "copy"` and faster serialization release:

```json
{
  "worktree": {
    "policy": "auto",
    "deps_strategy": "copy",
    "serialization_release_after_dispatches": 3,
    "serialization_release_after_ms": 30000
  }
}
```

See [Modes Guide](modes.md#lean-turbo-lane-planning-engine) for the full Lean Turbo lane planning algorithm and conflict resolution rules.

## Execution Profile

The execution profile controls plan-scoped execution preferences. MODE: PLAN drafts the task graph, freezes the exact `swarm_id` plus plan title, asks the unified QA/parallelism/commit/auto-proceed question, calls `set_qa_gates` against that identity before the first `save_plan`, then saves the full profile with the same identity. SPECIFY, BRAINSTORM, and issue ingestion defer these choices because they do not yet have final task scopes. If an upgraded plan reports that its QA profile is not exact-bound, recover by rerunning `set_qa_gates` with the same `swarm_id`, the same `plan_title`, and `adopt_legacy_binding_only: true`; this exact-binds the existing profile without mutating gates or the lock.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `parallelization_enabled` | boolean | `false` (schema) / `true` (new plans, v8) | Enable parallel task execution within phases (composes with Lean Turbo). **v8 (#1674):** new plans created via `save_plan` default to `true`; the execution gate enforces serial automatically when the active phase's pending tasks are not provably file-disjoint. Existing plans are unchanged on upgrade. Opt out per-plan with `parallelization_enabled: false`. While an epic is open the active `epic_next_wave` wave decides concurrency instead (this flag is not consulted). |
| `max_concurrent_tasks` | number | `10` | Maximum tasks that may run concurrently when `parallelization_enabled: true` (1–64). Not used while an epic is open: the wave width is `turbo.lean.max_parallel_coders` (default 4; 1 in a non-git project) |
| `council_parallel` | boolean | `true` | Allow council review phases to run council members in parallel |
| `auto_proceed` | boolean | `false` | Skip the "Ready for Phase N+1?" prompt and advance automatically at phase boundaries |
| `commit_after_each_completed_task` | boolean | `false` | Create an advisory, idempotent checkpoint after a task completes and all pre-commit gates pass |

**Auto-proceed:** When `true`, the swarm advances from one phase to the next without asking for confirmation. The session override (`/swarm auto-proceed on|off`) always takes precedence over the plan default. The architect sees the effective value via an injected `AUTO PROCEED STATUS` banner. The first-boundary nudge offers to enable it once per session when the plan default is `false` and no session override is set.

### `epic` — Epic Mode settings

Epic Mode is an optional, coupling-aware execution mode: once an epic is opened for an epic-sized plan, `epic_next_wave` issues the plan's tasks as concurrent waves (non-conflicting declared scopes, one task per densely coupled component, phases in order) that the architect dispatches as visible coder `Task` calls. Epic is off by default (`mode.enabled: false`; every other key only matters once it is on); see [Epic Mode](modes.md#epic-mode-preview) for the design.

**Two independent opt-in master gates:**

- `epic.mode.enabled` gates Epic Mode itself. Without it, `/swarm epic start` and `epic_next_wave` refuse with reason `epic-disabled-by-config`, the architect is not granted the Epic tools (`epic_next_wave`, `epic_phase_review`), and the project-scoped Epic behaviours of an open epic (required worktree isolation and commit-at-landing for epic coders, residue commits for non-coder writers, the epic refs, the `epic_phase_readiness` gate in `phase_complete`, the Epic banner) never run. `/swarm epic close|status|report|learning|prior` keep working. Epic itself is opened per plan with `/swarm epic start` (the former `/swarm epic on|off` toggles were removed).
- `epic.cochange.enabled` gates only the git co-change conflict signal. Without it, `epic_next_wave` keeps wave members apart on declared-path conflicts only (with it, co-changing tasks also go to different waves), and `/swarm coupling` records `cochangeSignal: 'disabled-by-config'`.

**No `turbo` block needed.** `epic` is a top-level block; Epic Mode is its own mode, not a Turbo overlay. (Epic still reads `turbo.lean.max_parallel_coders` for a git epic's wave width when a Lean block is configured — default 4.)

**Legacy path `turbo.epic` (still accepted, no removal planned).** Before Epic v2 C9 this block lived under `turbo.epic`, inside a `turbo` block that had to declare a valid `strategy`. The loader now moves a `turbo.epic` block to top-level `epic` before validation, so it works with or without `turbo.strategy`. The move happens in each config file before the user and project files are merged. Within a file, top-level `epic` wins for each key it sets (a per-key deep merge), and the legacy block fills in the rest. Across files the usual precedence applies (project over user), whichever path each file used. A `turbo` block that held only `epic` is dropped after the move, and any other `turbo` keys are left as they are. The loader logs one warning (`turbo.epic is deprecated — move it to top-level epic`) whenever any file has `turbo.epic`. `/swarm config doctor` reports `legacy-epic-config-path` for each such file (report-only, with no automatic fix) and validates the file as the loader does, so a strategy-less legacy block raises no `turbo.strategy` error, and a problem inside it is reported at its `turbo.epic.*` path.

**Editor validation.** The JSON schema marks `turbo.epic` as `deprecated`, but it still describes `turbo` as requiring `strategy`. An editor therefore flags a strategy-less legacy `turbo` block that the plugin itself accepts. Move the block to top-level `epic` to clear it.

**Invalid values.** An invalid `epic` value (wrong type, unknown key) goes through the loader's standard validation recovery, like any other known key: the offending key or section is dropped with a warning, and the rest of the config is kept. Keys recovered from a legacy block are labelled `(from turbo.epic)` in the warning and in the recovery metadata.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `mode.enabled` | boolean | `false` | Master gate for Epic Mode (see above). |
| `mode.activation_threshold` | number | `0.3` | **Intra-component density threshold** (Epic v2 C5 — new meaning). `epic_next_wave` splits a phase's pending tasks into conflict components (path ∪ co-change); a component whose density (conflicting pairs / all pairs inside it) exceeds this value is `serial-component` and contributes one task per wave, otherwise its non-conflicting tasks share waves. Range 0–1: lower serializes more clusters; `1` keeps tasks apart only where they conflict. See [Wave composition](modes.md#the-epic_next_wave-flow). |
| `mode.min_commits_for_signal` | — | — | **Retired** (Epic v2 C5). Accepted and ignored — stripped before validation, read by nothing — with a precise "retired" warning from the loader (once, `/swarm diagnose`) and a `retired-config-key` finding from `/swarm config doctor`, instead of an unrecognized-key `stripped_keys` recovery. Marked `deprecated` in the JSON schema. Remove it. |
| `cochange.enabled` | boolean | `false` | Master gate for the co-change conflict signal (see above). |
| `cochange.threshold` | number | `0.6` | NPMI floor (range `[-1, 1]`) for a file pair to be treated as historically co-changing. Stricter than `co_change_analyzer`'s discovery default (`0.5`). |
| `cochange.min_co_changes` | number | `5` | Minimum raw co-change count required before NPMI is considered, to suppress small-sample noise. Stricter than the analyzer's discovery default (`3`). |
| `learning.enabled` | boolean | `true` | Master gate for Epic learning (Epic v2 C6): learned co-writes (a task that declared D but also wrote f makes later tasks declaring D conflict with tasks on f — planner analysis only, never write authorization) and the decaying hot set (files with excess incidents — undeclared writes, merge conflicts, Stage B failures, rework, reopens — over clean exposures, minus the writes its strongest learned co-writer already explains; a task declaring one runs alone). Learned per epic (posterior, updated at each wave close) and merged at close into the project prior `.swarm/epic-prior/learning.json`, which survives `/swarm close`. Off ⇒ nothing is learned, read, or written. Inert unless `mode.enabled` is true. See [Learning across waves and epics](modes.md#learning-across-waves-and-epics). |
| `learning.decay_per_epic` | number | `0.7` | Multiplier (0–1) applied to the project prior at every epic close that learned something (an epic with no learning signal leaves the prior untouched). |
| `learning.half_life_days` | number | `60` | Half-life (days, > 0) of learned evidence, counted in whole half-lives when it is read: full weight until a half-life has passed, then halved per half-life. |
| `learning.hot_excess` | number | `0.25` | A file is hot when its incident rate exceeds the prior mean 0.1 by more than this (0–1), with at least one full incident. |
| `calibration` | — | — | **Retired** (Epic v2 C6): the whole Epic v1 block (`enabled`, `floor_threshold`, `tighten_step`, `loosen_step`, `loosen_window`) is accepted and ignored with a "retired" loader warning naming `epic.learning` and a `retired-config-key` finding from `/swarm config doctor`; marked `deprecated` in the JSON schema. `calibration.enabled: false` does not disable learning — set `learning.enabled: false`. Remove it. |
| `sizing.min_tasks` | integer | `6` | `/swarm epic start` refuses (`not-epic-sized`, reason `too-few-tasks`) a plan with fewer pending tasks. |
| `sizing.min_scope_coverage` | number | `0.8` | Minimum share (0–1) of pending tasks with a live declared scope or `files_touched` (`insufficient-scope-coverage`). |
| `sizing.min_effective_speedup` | number | `1.25` | Minimum Amdahl speedup S_eff = 1 / ((1 − coder_fraction) + coder_fraction / S), with S = pending tasks / serial steps of a dry run of the Epic component planner — the one `epic_next_wave` uses, with the same learned hot files and co-writes (from the project prior), co-change signal and density threshold (`insufficient-parallelism`). Must be ≥ 1. |
| `sizing.coder_fraction` | number | `0.6` | Share (0–1) of a task's time that parallel coders overlap; QA and architect turns stay serial. |
| `commit_policy` | `"epic-branch"` \| `"current-branch"` | `"epic-branch"` | Git projects. `epic-branch`: `/swarm epic start` checks out `swarm/epic/<epicKey>` (refusing a detached HEAD or a leftover branch of the same name), every Epic commit goes there, `epic_next_wave` blocks with `EPIC_BRANCH_MISMATCH` while HEAD is elsewhere, and `/swarm epic close` lands it onto the original branch (`--land squash` default — staged, uncommitted; `merge`; `none`). `current-branch`: commits stay on the branch current at start; close lands nothing. See [Epic branch and landing](modes.md#epic-branch-and-landing). |
| `retain_refs` | boolean | `false` | Git projects. Keep the epic's refs `refs/swarm/epics/<epicKey>/{base,waves/<seq>,tasks/<id>}` after `/swarm epic close` (and `/swarm close` finalization). Off: close deletes them after the close report recorded their values. The refs are never pushed or cloned by default (`--mirror` copies them). See [Commits: landing, residue, refs](modes.md#commits-landing-residue-refs). |
| `phase_review.timeout_ms` | integer | `300000` | Per-role dispatch budget for `epic_phase_review` (the phase reviewer, then the critic), 10 000 – 1 800 000 ms — the same bounds and default as `auto_review.timeout_ms`. An empty-response retry shares the budget. A timed-out role is recorded fail-closed as REJECTED and the review is re-run; raise it for slow models. |

`/swarm epic start --force` opens an epic for a plan that is not epic-sized and records it as forced (in the epic record and its [scorecard](modes.md#scorecard-and-report)). The `sizing` block is `.strict()` like the rest of `epic`: an unknown key fails validation (retired keys, listed above, are the only keys accepted and ignored).

**Example** — Enable Epic Mode with the co-change signal:

```json
{
  "epic": {
    "mode": { "enabled": true, "activation_threshold": 0.3 },
    "cochange": { "enabled": true, "threshold": 0.6, "min_co_changes": 5 }
  }
}
```

Then run `/swarm epic start`. For the maintainer view (module map, invariants, seams), see [`src/epic/README.md`](../src/epic/README.md).

## QA gates reference

The QA gate profile (per-plan, persisted in the project DB) controls which quality gates fire during a plan's execution. MODE: PLAN configures it through `set_qa_gates` using the frozen `swarm_id` and `plan_title` before the first plan save, eliminating any dependency on transient context files. Existing-plan administration remains available through `/swarm qa-gates enable <gate>...`. Upgraded legacy rows stay fail-closed until they are exact-bound; the supported recovery is `set_qa_gates({ swarm_id, plan_title, adopt_legacy_binding_only: true })`, which binds the current plan identity without changing gates or the lock.

All gates are **ratchet-tighter** — once enabled they cannot be disabled until the profile is reset, and once locked (after critic approval) no changes are accepted at all.

> **Not a YAML config key.** Every gate below — including `critic_pre_plan` — is a
> per-plan SQLite profile field, configured via the gate-selection dialogue or
> `set_qa_gates` / `/swarm qa-gates`, **not** a key under `config.qa_gates` in your
> OpenCode configuration file (`qa_gates` there is the unrelated guardrails config
> holding `required_tools` and `require_reviewer_test_engineer`). Writing
> `qa_gates.critic_pre_plan` in YAML has no effect; use `set_qa_gates` instead.

`test_engineer` is exempted for a coder task only when both its immutable
declared scope and the observed Git changes are non-empty, contain exact
case-sensitive `.md` final extensions, and the observed paths remain within
the declaration. Missing Git provenance, mixed files, scope mismatches, legacy
background records, and any non-`.md` path keep the full gate. `reviewer` and
`council_mode` behavior are unchanged.

The exemption is a durable `test_engineer_exempt` flag in the task's evidence
file, set at coder settlement from that classification; it is read from the
unauthenticated `.swarm/evidence/<task>.json` (no MAC), and it only applies
while `test_engineer` is not in the task's `required_gates`. A durably exempt
task gets a review route receipt with zero test-engineer slots, so route
completeness covers the reviewers only and a reviewer-only completion can
advance the task.

| Gate | Default | Description |
|------|---------|-------------|
| `reviewer` | ON | Code review of coder output |
| `test_engineer` | ON | Test verification of coder output; automatically exempted only for proven exact `.md`-only tasks |
| `sme_enabled` | ON | SME consultation during planning / clarification |
| `critic_pre_plan` | ON | Critic review before plan finalization |
| `sast_enabled` | ON | Static security scanning |
| `council_mode` | OFF | Replaces per-task Stage B (reviewer + test_engineer) with full 5-member council per task (recommended for high-impact architecture, public APIs, schema/data mutation, security-sensitive code) |
| `hallucination_guard` | OFF | Mandatory per-phase API/signature/claim/citation verification at PHASE-WRAP; blocks `phase_complete` until evidence is APPROVED |
| `mutation_test` | OFF | Runs mutation testing on source files touched this phase at PHASE-WRAP; FAIL blocks `phase_complete`, WARN is non-blocking |
| `drift_check` | ON | Mandatory per-phase drift verification at PHASE-WRAP; compares implemented changes against effective spec intent; hard-blocks `phase_complete` when an effective spec exists and drift evidence is missing or REJECTED; advisory-only when no effective spec exists |
| `phase_council` | OFF | Full 5-member council reviews all work in a phase holistically at `phase_complete` time. Additive to per-task gates. |
| `final_council` | OFF | Full 5-member council (NOT General Council) reviews the entire project at the last phase. Requires approved `.swarm/evidence/final-council.json`. |
