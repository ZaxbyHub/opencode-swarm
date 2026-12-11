# Installation Guide

## Choose Your Path

**I want to install on my machine** (macOS, Linux, Windows, or Docker)
→ See [Installation: Linux, Windows, and Docker](installation-linux-docker.md)

**I am an LLM or automation tool installing for a user**
→ See [Installation: LLM Operator Guide](installation-llm-operator.md) (executable runbook)

**I want the full reference** (configuration, troubleshooting, all options)
→ Continue below

---

## Quick Start

### 1. Add to OpenCode

Add to your `opencode.json`:

```json
{
  "plugin": ["opencode-swarm"]
}
```

Or install via CLI:

```bash
bunx opencode-swarm install
```

### 2. Configure Models

Edit `$XDG_CONFIG_HOME/opencode/opencode-swarm.json` (`~/.config/opencode/opencode-swarm.json` when `XDG_CONFIG_HOME` is unset); that is the only global config path the plugin reads (an optional project-level `.opencode/opencode-swarm.json` merges over it; see [Configuration](configuration.md)). The installer writes it there even when `OPENCODE_CONFIG_DIR` is set; if an older installer left a copy in `OPENCODE_CONFIG_DIR`, `install` warns and names the path to move it to. If you used the installer above, this file already exists. On a fresh install the installer creates it with `auto_select_architect: true` and default model fallbacks; an existing config is left unchanged, so an upgrade does not add those defaults. Merge the `agents` entries below into it rather than replacing the file. Create it only if you did not run the installer:

```json
{
  "agents": {
    "architect": { "model": "anthropic/claude-sonnet-4-20250514" },
    "explorer": { "model": "google/gemini-2.5-flash" },
    "coder": { "model": "anthropic/claude-sonnet-4-20250514" },
    "sme": { "model": "google/gemini-2.5-flash" },
    "reviewer": { "model": "google/gemini-2.5-flash" },
    "critic": { "model": "google/gemini-2.5-flash" },
    "test_engineer": { "model": "google/gemini-2.5-flash" },
    "docs": { "model": "google/gemini-2.5-flash" },
    "designer": { "model": "google/gemini-2.5-flash" }
  }
}
```

### 3. Start OpenCode

```bash
opencode
```

### 4. Select a Swarm Architect

> **Note:** Fresh installs via `bunx opencode-swarm install` set `auto_select_architect: true`, so the architect is selected automatically when exactly one architect is primary. If you run several swarms (several primary architects), `true` selects none and logs a warning; set `auto_select_architect` to a specific architect name such as `"premium_architect"` instead. If you wrote your config by hand (or set `auto_select_architect` to `false`), you must select a Swarm architect from the agent/mode dropdown in the OpenCode GUI yourself. Using the default `Build` or `Plan` modes bypasses the Swarm plugin entirely.

Confirm the active architect in the OpenCode GUI agent/mode selector. If you need to choose one, pick the architect that matches your config (e.g., `architect` for the `default` swarm, or a prefixed name like `local_architect` if you defined named swarms). The exact names shown in the dropdown come from your configuration.

You do **not** manually switch between the other internal agents (`coder`, `reviewer`, `critic`, etc.) — the architect coordinates them automatically.

### 5. Test It

```
Build me a simple REST API with a health-check endpoint.
```

You should see:
1. Architect checking for `.swarm/plan.md`
2. Explorer scanning the codebase
3. SMEs providing domain guidance
4. A phased plan being created

---

## Host Support

The same package runs on both OpenCode host lines — install it once and the host picks its entrypoint. No separate build, flag, or config is needed.

| Host | Entrypoint | Status |
|------|-----------|--------|
| **OpenCode 1.x** | `server()` — the original v1 plugin path | Supported; **1.18.29 or newer recommended** |
| **OpenCode 2.x** | `setup()` — the v2 adapter (`src/host/v2/`) over the same init core | Supported |

Both paths are continuously verified in CI:

- **OpenCode 1.x:** the merge queue re-runs the full smoke lane — the init-deadline repro (`scripts/repro-704.mjs`), the v2-host cell, and the parity fixture — while bundle-portability and plugin-shape checks run as unit tests on every PR.
- **OpenCode 2.x:** the merge-queue `v2-host-smoke` cell loads the built package under Node (dual-shape export + bounded `setup()` timing), loads a pinned real host (`@opencode/cli@2.0.29`) auth-free to prove agent/command registration, and runs the v1/v2 guidance-parity fixture test. The adapter's types are vendored at pin `@opencode/plugin@2.4.3` (`src/host/v2/types.ts`, refreshed for issue #4010; schema and client are pinned in lockstep); a weekly host-contract digest compares that pin against the live npm corpus and host sources, and the drift check raises a fail-open freshness notice when the pin trails npm-latest by more than five minor series. The refreshed corpus does not imply runtime adoption of the newly represented capabilities.

The full v1→v2 surface mapping (including known per-surface deltas) is in [docs/host/v2-hook-inventory.md](host/v2-hook-inventory.md); the design record is [ADR-0003](decisions/0003-opencode-v2-plugin-api.md).

---

## Upgrading and the plugin cache

OpenCode caches plugins and does not pull a newer version from npm when it restarts. Once the plugin is cached, OpenCode keeps using that copy on every launch. To upgrade, refresh the cache with one of:

```bash
bunx opencode-swarm update     # cache-only refresh, then restart OpenCode
bunx opencode-swarm install    # full reinstall (re-asserts config), then restart OpenCode
```

Both commands clear the known cache layouts listed below and the OpenCode lock files, so the next start resolves the latest package. Only `update` also discovers and clears version-pinned cache directories such as `opencode-swarm@7.143.1` (`discoverVersionPinnedCachePaths` in `src/config/cache-paths.ts`); `install` does not, so use `update` when a version-pinned cache is the stale copy. The lock files are `bun.lock` and `bun.lockb` under the OpenCode cache directory, and `package-lock.json` under the plugin config directory.

The cache directories checked (from `getPluginCachePaths` in `src/config/cache-paths.ts`), where `<cache>` is `$XDG_CACHE_HOME` or `~/.cache`:

| Layout | Path |
|--------|------|
| Current OpenCode layout | `<cache>/opencode/node_modules/opencode-swarm/` |
| Package cache | `<cache>/opencode/packages/opencode-swarm@latest/` |
| Older package cache | `<cache>/opencode/packages/opencode-swarm/` |
| Plugin config directory (older Linux, devcontainers, Codespaces) | `$XDG_CONFIG_HOME/opencode/node_modules/opencode-swarm/`, or `~/.config/opencode/node_modules/opencode-swarm/` when `XDG_CONFIG_HOME` is unset |
| macOS | the same three `opencode/...` layouts under `~/Library/Caches/` |
| Windows | the same three `opencode\...` layouts under `%LOCALAPPDATA%`, plus `%APPDATA%\opencode\node_modules\opencode-swarm\` |

`/swarm diagnose` reports the running version and, when the background check has run, the latest version on npm, so you can tell whether the cache is stale. To turn the background check off, set `version_check: false` in `opencode-swarm.json`.

---

## Configuration Reference

### Model Assignment

Each agent can use a different model:

```json
{
  "agents": {
    "architect": { "model": "anthropic/claude-sonnet-4-20250514" },
    "coder": { "model": "anthropic/claude-sonnet-4-20250514" },
    "explorer": { "model": "google/gemini-2.5-flash" }
  }
}
```

### Disable Agents

```json
{
  "agents": {
    "critic": { "disabled": true }
  }
}
```

### Temperature

Adjust creativity/determinism per agent:

```json
{
  "agents": {
    "architect": { "model": "...", "temperature": 0.1 },
    "coder": { "model": "...", "temperature": 0.2 }
  }
}
```

---

## Multiple Swarms

Run multiple independent swarms with different model configurations.

### Basic Multi-Swarm Setup

```json
{
  "swarms": {
    "cloud": {
      "name": "Cloud",
      "agents": {
        "architect": { "model": "anthropic/claude-sonnet-4-20250514" },
        "coder": { "model": "anthropic/claude-sonnet-4-20250514" },
        "sme": { "model": "google/gemini-2.5-flash" },
        "reviewer": { "model": "openai/gpt-4o" },
        "critic": { "model": "openai/gpt-4o" }
      }
    },
    "local": {
      "name": "Local",
      "agents": {
        "architect": { "model": "ollama/qwen2.5:32b" },
        "coder": { "model": "ollama/qwen2.5:32b" },
        "sme": { "model": "ollama/qwen2.5:14b" },
        "reviewer": { "model": "ollama/qwen2.5:14b" },
        "critic": { "model": "ollama/qwen2.5:14b" }
      }
    }
  }
}
```

### How It Works

1. **`default` swarm is unprefixed**: A swarm explicitly named `"default"` creates standard agent names (`architect`, `coder`, etc.). Other swarm IDs are prefixed.

2. **Non-default swarms are prefixed**: Other swarms prefix all agents with the swarm ID:
   - `local_architect`
   - `local_coder`
   - `local_sme`
   - etc.

3. **Each architect knows its agents**: The `local_architect` prompt is automatically updated to reference `local_explorer`, `local_coder`, etc.

4. **Display names in UI**: The `name` field (e.g., "Local") appears in descriptions.

### Example: Three-Tier Configuration

```json
{
  "swarms": {
    "premium": {
      "name": "Premium (Cloud)",
      "agents": {
        "architect": { "model": "anthropic/claude-sonnet-4-20250514" },
        "coder": { "model": "anthropic/claude-sonnet-4-20250514" },
        "sme": { "model": "anthropic/claude-sonnet-4-20250514" },
        "reviewer": { "model": "openai/gpt-4o" },
        "critic": { "model": "openai/gpt-4o" }
      }
    },
    "balanced": {
      "name": "Balanced",
      "agents": {
        "architect": { "model": "anthropic/claude-sonnet-4-20250514" },
        "coder": { "model": "google/gemini-2.5-flash" },
        "sme": { "model": "google/gemini-2.5-flash" },
        "reviewer": { "model": "google/gemini-2.5-flash" },
        "critic": { "model": "google/gemini-2.5-flash" }
      }
    },
    "local": {
      "name": "Local (Offline)",
      "agents": {
        "architect": { "model": "ollama/qwen2.5:32b" },
        "coder": { "model": "ollama/qwen2.5:32b" },
        "sme": { "model": "ollama/qwen2.5:14b" },
        "reviewer": { "model": "ollama/qwen2.5:14b" },
        "critic": { "model": "ollama/qwen2.5:14b" }
      }
    }
  }
}
```

This creates (only a swarm keyed `default` is unprefixed, so every swarm here is prefixed):
- `premium_architect` (Premium)
- `balanced_architect` (Balanced)
- `local_architect` (Local)

### Swarm-Specific Overrides

Each swarm supports the same configuration options as the legacy `agents` block:

```json
{
  "swarms": {
    "local": {
      "name": "Local",
      "agents": {
        "architect": { "model": "ollama/qwen2.5:32b" },
        "sme": { "model": "ollama/qwen2.5:14b" },
        "reviewer": { "model": "ollama/qwen2.5:14b" },
        "critic": { "disabled": true }
      }
    }
  }
}
```

### Legacy Compatibility

If you don't use `swarms`, the legacy `agents` config still works:

```json
{
  "agents": {
    "architect": { "model": "anthropic/claude-sonnet-4-20250514" }
  }
}
```

This creates a single swarm with standard agent names.

Lower (0.0-0.2) = more deterministic, better for code
Higher (0.5-0.8) = more creative, better for brainstorming

---

## Recommended Configurations

### Budget-Conscious

Use expensive models only where it matters:

```json
{
  "agents": {
    "architect": { "model": "anthropic/claude-sonnet-4-20250514" },
    "coder": { "model": "anthropic/claude-sonnet-4-20250514" },
    "explorer": { "model": "google/gemini-2.5-flash" },
    "sme": { "model": "google/gemini-2.5-flash" },
    "reviewer": { "model": "google/gemini-2.5-flash" },
    "critic": { "model": "google/gemini-2.5-flash" },
    "test_engineer": { "model": "google/gemini-2.5-flash" },
    "docs": { "model": "google/gemini-2.5-flash" },
    "designer": { "model": "google/gemini-2.5-flash" }
  }
}
```

### Maximum Diversity

Different vendors catch different bugs:

```json
{
  "agents": {
    "architect": { "model": "anthropic/claude-sonnet-4-20250514" },
    "coder": { "model": "anthropic/claude-sonnet-4-20250514" },
    "explorer": { "model": "google/gemini-2.5-flash" },
    "sme": { "model": "google/gemini-2.5-flash" },
    "reviewer": { "model": "openai/gpt-4o" },
    "critic": { "model": "google/gemini-2.5-flash" },
    "test_engineer": { "model": "openai/gpt-4o-mini" },
    "docs": { "model": "google/gemini-2.5-flash" },
    "designer": { "model": "google/gemini-2.5-flash" }
  }
}
```

### Local + Cloud Hybrid

Use local models for high-volume agents:

```json
{
  "agents": {
    "architect": { "model": "anthropic/claude-sonnet-4-20250514" },
    "coder": { "model": "anthropic/claude-sonnet-4-20250514" },
    "explorer": { "model": "ollama/qwen2.5:14b" },
    "sme": { "model": "ollama/qwen2.5:14b" },
    "reviewer": { "model": "ollama/qwen2.5:14b" },
    "critic": { "model": "ollama/qwen2.5:14b" },
    "test_engineer": { "model": "ollama/qwen2.5:14b" },
    "docs": { "model": "ollama/qwen2.5:14b" },
    "designer": { "model": "ollama/qwen2.5:14b" }
  }
}
```

### All-Claude (Enterprise)

Single vendor, premium quality:

```json
{
  "agents": {
    "architect": { "model": "anthropic/claude-sonnet-4-20250514" },
    "coder": { "model": "anthropic/claude-sonnet-4-20250514" },
    "explorer": { "model": "anthropic/claude-haiku" },
    "sme": { "model": "anthropic/claude-haiku" },
    "reviewer": { "model": "anthropic/claude-sonnet-4-20250514" },
    "critic": { "model": "anthropic/claude-sonnet-4-20250514" },
    "test_engineer": { "model": "anthropic/claude-haiku" },
    "docs": { "model": "anthropic/claude-haiku" },
    "designer": { "model": "anthropic/claude-haiku" }
  }
}
```

---

## Custom Prompts

Override or extend agent prompts.

### Directory

Place custom prompts in:
```
~/.config/opencode/opencode-swarm/
```

### Replace Entire Prompt

Create `{agent}.md`:
```
~/.config/opencode/opencode-swarm/architect.md
```

### Append to Default

Create `{agent}_append.md`:
```
~/.config/opencode/opencode-swarm/architect_append.md
```

### Example: Add Custom Guidelines

`~/.config/opencode/opencode-swarm/architect_append.md`:
```markdown
## Additional Project Guidelines

- All code must be HIPAA compliant
- Use PowerShell 7+ syntax only
- Include verbose logging with -Verbose support
- Follow company naming conventions: Verb-CompanyNoun
```

---

## Project Files

Swarm creates a `.swarm/` directory in your project:

```
.swarm/
├── swarm.db           # SQLite plan history (shadow, then authority after cutover)
├── plan-ledger.jsonl  # Portable event stream; authority during file-shadow rollout
├── plan.json          # Derived structured plan projection
├── plan.md            # Derived human-readable plan projection
├── context.md         # Project context and selected workflow notes
├── memory/            # Optional memory database and migration artifacts
├── evidence/          # Per-task execution evidence bundles
├── epic/              # Epic Mode (opt-in): open epic, waves, close reports
├── epic-prior/        # Epic Mode: learned project prior (survives /swarm close)
└── session/           # Session-scoped runtime state
```

### Should I Commit These?

**Usually no.** `.swarm/` is runtime state, not normal source documentation. It can contain plans, evidence, shell audit data, local memory, and session files. The plugin checks Git exclusions because tracked `.swarm/` files create noisy diffs and can expose sensitive operational details.

Keep `.swarm/` out of Git unless you have a deliberate, reviewed reason to commit a specific export artifact:

```
.swarm/
```

Use `/swarm export`, `/swarm evidence`, `/swarm handoff`, or archived evidence bundles when you need to share state intentionally.

---

## Resuming Projects

Swarm automatically resumes projects:

1. Architect checks for `.swarm/plan.md`
2. If found, reads current phase and task
3. Continues from where it left off

To start fresh, prefer the built-in command:

```
/swarm reset --confirm
```

For a session-only reset that preserves plan, evidence, and knowledge, use:

```
/swarm reset-session
```

---

## Troubleshooting

### Agents Not Loading

1. Verify plugin in `opencode.json`
2. Check config JSON syntax
3. Restart OpenCode

### Wrong Model Used

1. Check for typos in model names
2. Verify agent-specific overrides in config
3. Check swarm-level vs top-level config precedence

### SMEs Not Being Called

1. Check if domain is disabled
2. Verify Explorer is detecting relevant domains
3. Check context.md for cached guidance (may be skipping)

### Plan Not Created

1. Ensure Architect has write permissions
2. Check for `.swarm/` directory creation
3. Review Architect output for errors

### Tasks Failing Repeatedly

1. Check plan.md for attempt history
2. Review rejection reasons
3. Consider re-scoping task
4. May need clearer acceptance criteria

---

## Hooks Configuration

Control which hooks are active:

```json
{
  "hooks": {
    "system_enhancer": true,
    "compaction": true,
    "agent_activity": true,
    "delegation_tracker": false,
    "agent_awareness_max_chars": 300
  }
}
```

Knowledge settings live in a separate top-level `knowledge` block:

```json
{
  "knowledge": {
    "enabled": true,
    "swarm_max_entries": 100,
    "hive_max_entries": 200,
    "auto_promote_days": 90,
    "max_inject_count": 5,
    "inject_char_budget": 2000,
    "max_lesson_display_chars": 120,
    "dedup_threshold": 0.6,
    "scope_filter": ["global"],
    "hive_enabled": true,
    "rejected_max_entries": 20,
    "validation_enabled": true,
    "evergreen_confidence": 0.9,
    "evergreen_utility": 0.8,
    "low_utility_threshold": 0.3,
    "min_retrievals_for_utility": 3,
    "schema_version": 1
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `system_enhancer` | boolean | `true` | Inject current phase, task, and decisions into agent system prompts |
| `compaction` | boolean | `true` | Enrich session compaction with bounded plan/context facts inside a summary-only, no-tools boundary; includes declarative stored-output facts when `.swarm/summaries/` is populated |
| `agent_activity` | boolean | `true` | Track tool usage per agent, flush activity summary to context.md |
| `delegation_tracker` | boolean | `false` | Log delegation chains in chat.message hook (diagnostic, opt-in) |
| `agent_awareness_max_chars` | number | `300` | Max characters for cross-agent context injection in system prompts |
| `delegation_gate` | boolean | `true` | Enable the delegation gate hook |
| `delegation_max_chars` | number | `4000` | Max characters of a delegation envelope (500-20000) |

---

## Context Budget Configuration

Context budget controls (full schema in `src/config/schema.ts`):

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable token budget tracking and warnings |
| `warn_threshold` | number | `0.7` | Inject warning message at this percentage of token limit |
| `critical_threshold` | number | `0.9` | Inject critical warning at this percentage of token limit |
| `model_limits` | object | `{}` | Token limit OVERRIDES per model, keyed by `"<provider>/<model>"`, `"<model>"`, or `"default"`. Empty by default so the live model context window (`model.limit.context`, reported by the OpenCode host) is used; set an entry only to impose a SMALLER working budget than the real window. |
| `max_injection_tokens` | number | `4000` | Maximum tokens for system prompt injection. Priority‑ordered: phase → task → decisions → agent context |
| `tracked_agents` | string[] | `["architect"]` | List of agents whose messages count toward the budget |
| `enforce` | boolean | `true` | When `true` (default), crossing the critical threshold masks large completed tool outputs and prunes lower-priority messages in the **outgoing request** toward `prune_target`. Execution is never aborted |
| `prune_target` | number | `0.7` | Target token usage after pruning (as a fraction of the model limit) |
| `preserve_last_n_turns` | number | `4` | Number of recent message turns to keep intact during pruning |
| `recent_window` | number | `10` | Age (in turns) beyond which a completed tool output becomes eligible for masking during enforcement; the latest `preserve_last_n_turns` turns are always protected |
| `enforce_on_agent_switch` | boolean | `true` | Enforce a hard context reset when the active agent changes (e.g., from `explorer` to `coder`) |
| `tool_output_mask_threshold` | number | `2000` | Character threshold (chars, not tokens): during enforcement, a completed tool output in a non-protected turn is masked when it is **older than `recent_window` turns OR longer than this many characters** (either condition) |
| `unified_injection_tokens` | number | `undefined` | Opt-in unified ceiling (tokens) for combined system-enhancer + knowledge-injector injection per turn. When set, both hooks share this budget with proportional split |

```json
{
  "context_budget": {
    "enabled": true,
    "warn_threshold": 0.7,
    "critical_threshold": 0.9,
    "model_limits": {
      "default": 128000,
      "anthropic/claude-sonnet-4-20250514": 200000
    },
    "tracked_agents": ["architect"],
    "enforce": true,
    "prune_target": 0.7,
    "preserve_last_n_turns": 4,
    "recent_window": 10,
    "enforce_on_agent_switch": true,
    "tool_output_mask_threshold": 2000
  }
}
```

Monitor and warn about context window usage:

```json
{
  "context_budget": {
    "enabled": true,
    "warn_threshold": 0.7,
    "critical_threshold": 0.9,
    "model_limits": {
      "default": 128000,
      "anthropic/claude-sonnet-4-20250514": 200000
    }
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable token budget tracking and warnings |
| `warn_threshold` | number | `0.7` | Inject warning message at this percentage of token limit |
| `critical_threshold` | number | `0.9` | Inject critical warning at this percentage of token limit |
| `model_limits` | object | `{}` | Token limit OVERRIDES per model, keyed by `"<provider>/<model>"`, `"<model>"`, or `"default"`. Empty by default so the live model context window (`model.limit.context`, reported by the OpenCode host) is used; set an entry only to impose a SMALLER working budget than the real window. |
| `max_injection_tokens` | number | `4000` | Maximum tokens for system prompt injection. Priority-ordered: phase → task → decisions → agent context |

### How It Works

1. On each message transform, total tokens are estimated across all message parts
2. Token estimation uses the canonical estimator (`estimateTokens`, a conservative `chars × 0.33` ratio); provider-reported usage, when available for the turn, is authoritative instead
3. When usage exceeds `warn_threshold`: `[CONTEXT WARNING: ~N% used. Consider summarizing to .swarm/context.md]` (prepended to the current user message on every turn above the threshold)
4. When usage exceeds `critical_threshold`: `[CONTEXT CRITICAL: ~N% used. Offload details immediately]` — and, when `enforce` is `true` (the default), the guard additionally masks large completed tool outputs and prunes lower-priority messages in the **outgoing request** toward `prune_target`. Persisted history and on-disk tool results are never modified; execution is never aborted.

---

## Evidence Configuration

Configure evidence bundle retention:

```json
{
  "evidence": {
    "enabled": true,
    "max_age_days": 90,
    "max_bundles": 1000,
    "auto_archive": false
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable evidence bundle persistence |
| `max_age_days` | number | `90` | Archive evidence older than N days |
| `max_bundles` | number | `1000` | Maximum evidence bundles before auto-archive |
| `auto_archive` | boolean | `false` | Enable automatic archiving of old evidence |
| `cache_max_bytes` | number | _unset_ | Optional byte cap (512 B–50 MiB) for the `web_search`/`web_fetch` documents cache (issue #1184). Unset = append-only. |
| `cache_max_records` | number | _unset_ | Optional record-count cap (10–100 000) for the same cache. Unset = append-only. |

---

## Guardrails Configuration

Control agent execution limits:

```json
{
  "guardrails": {
    "enabled": true,
    "max_tool_calls": 200,
    "max_duration_minutes": 30,
    "max_repetitions": 10,
    "max_consecutive_errors": 5,
    "warning_threshold": 0.75,
    "qa_gates": {
      "required_tools": ["diff", "syntax_check", "placeholder_scan", "lint", "pre_check_batch"],
      "require_reviewer_test_engineer": true
    },
    "profiles": {
      "coder": { "max_tool_calls": 300, "max_duration_minutes": 60 },
      "explorer": { "max_tool_calls": 100, "max_duration_minutes": 10 }
    }
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable guardrail limits for all agents |
| `max_tool_calls` | number | `200` | Maximum tool calls per agent task |
| `max_duration_minutes` | number | `30` | Maximum minutes per agent task |
| `max_repetitions` | number | `10` | Maximum repetitions of similar tool calls |
| `max_consecutive_errors` | number | `5` | Maximum consecutive tool errors before circuit break |
| `warning_threshold` | number | `0.75` | Inject warning at this percentage of any limit |
| `profiles` | object | — | Per-agent overrides. Keys are agent names, values override base settings. |
| `qa_gates.required_tools` | string[] | `diff,syntax_check,placeholder_scan,lint,pre_check_batch` | Tool gates that must be observed before task completion to avoid partial QA warning. |
| `qa_gates.require_reviewer_test_engineer` | boolean | `true` | Add missing reviewer/test_engineer delegation warnings to the architect's prompt. Controls prompt warnings only; it does not change the completion gates. |

Note: built-in per-role profiles override these base values for known roles; see [Guardrails core limits](./configuration.md#guardrails-core-limits-guardrails).

**Default behavior (important):** `qa_gates` is optional. If you omit `guardrails.qa_gates`, opencode-swarm preserves the existing full QA-gate behavior (`diff`, `syntax_check`, `placeholder_scan`, `lint`, `pre_check_batch`) and still requires reviewer/test_engineer delegation evidence. Configure `qa_gates` only when you intentionally want to customize these enforcement rules.

**How to enable/configure (for requested custom behavior):**

- QA gates are already active by default when `guardrails.enabled` is `true` (default).
- To explicitly configure them, add a `guardrails.qa_gates` block in `.opencode/opencode-swarm.json`:

```jsonc
{
  "guardrails": {
    "enabled": true,
    "qa_gates": {
      "required_tools": ["diff", "syntax_check", "placeholder_scan", "lint", "pre_check_batch"],
      "require_reviewer_test_engineer": true
    }
  }
}
```

**Architect is exempt/unlimited by default:** The architect agent has no guardrail limits by default (0 = unlimited). The system uses a 10-second stale delegation window to prevent the architect from inheriting subagent limits during rapid delegation transitions. To override, add a `profiles.architect` entry:

```jsonc
{
  "guardrails": {
    "profiles": {
      "architect": { "max_tool_calls": 500, "max_duration_minutes": 60 }
    }
  }
}
```

---

## Review Passes Configuration

Control the dual-pass security review behavior introduced in v6.0.0:

```jsonc
{
  "review_passes": {
    "always_security_review": false,
    "security_globs": [
      "**/*auth*", "**/*crypto*",
      "**/*session*", "**/*token*",
      "**/*middleware*", "**/*api*",
      "**/*security*"
    ]
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `always_security_review` | boolean | `false` | When `true`, run a security-only review pass on every task regardless of file path. When `false`, only trigger on files matching `security_globs`. |
| `security_globs` | string[] | 7 patterns | Glob patterns for security-sensitive files. When a changed file matches any pattern, the architect triggers an automatic security-only reviewer pass after the general review. |

The security review pass uses **OWASP Top 10 2021** categories as its review framework. It runs as a separate reviewer delegation that reuses the same reviewer agent with security-only framing.

---

## Integration Analysis Configuration

Control whether contract change detection triggers automatic impact analysis:

```jsonc
{
  "integration_analysis": {
    "enabled": true
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `true` | When `true`, the architect runs the `diff` tool after each coder task. If contract changes are detected (exported functions, interfaces, type definitions), the explorer is delegated to run impact analysis across dependent files before review begins. |

### What Counts as a Contract Change

The `diff` tool flags these patterns as contract changes:
- `export function`, `export const`, `export class`, `export interface`, `export type`
- `export default`
- `export { ... }` (re-exports)

When contract changes are detected, the explorer analyzes:
- Which files import the changed exports
- Whether the changes are additive (safe) or breaking (signature changes, removals)
- Downstream impact on dependent modules

---

## Automation Configuration (v6.8)

Control background-first automation and feature flags:

```jsonc
{
  "automation": {
    "mode": "manual",
    "capabilities": {
      "plan_sync": true,
      "phase_preflight": false,
      "config_doctor_on_startup": false,
      "config_doctor_autofix": false,
      "evidence_auto_summaries": true,
      "decision_drift_detection": true
    }
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `mode` | string | `"manual"` | Automation mode: `"manual"` (no background automation), `"hybrid"` (safe ops only), `"auto"` (full automation). **Default: `manual`** for backward compatibility. |
| `plan_sync` | boolean | `true` | Enable automatic plan synchronization. When enabled, Swarm regenerates plan.md from canonical plan.json when they're out of sync. Safe - read-only operation. **Default changed to `true` in v6.8**. |
| `phase_preflight` | boolean | `false` | Enable phase-boundary preflight checks before agent execution. Validates plan completeness, evidence requirements, and blockers. Returns actionable findings. |
| `evidence_auto_summaries` | boolean | `true` | Generate automatic evidence summaries for long-running tasks. Aggregates evidence per task and phase, producing machine-readable JSON and human-readable markdown. **Default changed to `true` in v6.8**. |
| `decision_drift_detection` | boolean | `true` | Detect drift between planned and actual decisions. Caches decisions from `## Decisions` section in context.md, identifies stale decisions and contradictions. |

### How Automation Modes Work

#### Manual (Default)

No background automation. All actions require explicit slash commands:
- `/swarm preflight` - Run preflight checks manually
- `/swarm config doctor` - Validate config manually
- `/swarm sync-plan` - Sync plan.md from plan.json manually

Choose manual when you want full control over background operations.

#### Hybrid

Background automation for safe operations:
- Config Doctor runs on startup with auto-fix (if enabled)
- Evidence summaries generated automatically
- Plan sync happens in background

Manual triggers for sensitive operations:
- Preflight checks run via slash command
- Any manual overrides via `/swarm` commands

Choose hybrid when you want safe-ops automation but manual approval for sensitive changes.

#### Auto

Full background automation (target state):
- All automation features run automatically
- Preflight checks on phase boundaries
- Config Doctor on startup
- Evidence summaries generated automatically
- Plan sync in background

Pick auto once you've tested the individual capabilities and want full throughput.

### Feature Flag Safety

Every automation capability has its own feature flag, individually defaulted
(read-only capabilities on; write/auto-run capabilities off):

- Start with `mode: "manual"` and enable capabilities as you test them
- Never enable everything at once
- Revert to manual mode if something goes wrong

#### Config Doctor security

- Defaults to scan-only mode (`autoFix: false`)
- Auto-fix applies only when you run `/swarm config doctor --fix` (or `-f`), or when `config_doctor_on_startup: true` is combined with `config_doctor_autofix: true` and the automation `mode` is not `manual` (startup runs are skipped in `manual` mode); both capabilities default to `false`
- Creates **plaintext** JSON backups at `.swarm/config-backup-<timestamp>.json` before applying fixes. A backup contains the full config content, so it may include secrets (for example observability export headers) -- do not commit or share it
- There is no `--restore` flag; to roll back, decode the backup's `content` field (a JSON-encoded string) and write it over your config, for example `jq -r .content .swarm/config-backup-<timestamp>.json > <your config file>`

### Compatibility Matrix

Governed default posture by config vintage and preset (#2504; full inventory
with evidence citations at `docs/defaults-governance.md`):

| Config | `auto_review` default | New plans | Kill switch / restore |
|---|---|---|---|
| v7 config, no preset (7.x releases) | `false` (opt-in) | Parallel-first for provably file-disjoint groups (since v7.132.0), gate-enforced serial fallback | `auto_review.enabled: false`; per-plan `execution_profile.parallelization_enabled: false` |
| v7 config, no preset (first 8.x release) | `true` (advisory) — flips automatically | Same as above | Same kill switches; `/swarm config doctor --fix` acknowledges and stamps `config_format_version: 3` |
| `preset: "conservative"` | `false` (v7 posture restored) | Serial (v7 posture restored) | Explicit keys always win over the preset |
| `preset: "default"` | Same as the no-preset rows | Same as the no-preset rows | Same kill switches |
| Fresh install | Installer writes `auto_select_architect: true` (first-run activation, #2493); `auto_review` follows the release rows above | Same as no-preset | The schema default for `auto_select_architect` stays off — no silent change for existing users |

Explicit user values always win over both the preset and any flipped default.
Existing plans are never rewritten on upgrade; only NEW plans pick up the
parallel-first default.

### GUI Visibility

When automation is enabled, Swarm writes status to `.swarm/automation-status.json`:

```json
{
  "timestamp": 1234567890,
  "mode": "manual",
  "enabled": false,
  "currentPhase": 2,
  "lastTrigger": null,
  "pendingActions": 0,
  "lastOutcome": null,
  "capabilities": {
    "plan_sync": false,
    "phase_preflight": false,
    "config_doctor_on_startup": false,
    "config_doctor_autofix": false,
    "evidence_auto_summaries": false,
    "decision_drift_detection": false
  }
}
```

GUI can read this file to show automation status, current phase, and pending actions.

### Slash Commands for Automation

| Command | Function | Use Case |
|---------|----------|----------|
| `/swarm preflight` | Run preflight checks on current plan | Validate before starting phase |
| `/swarm config doctor [--fix]` | Config Doctor with optional auto-fix | Fix configuration issues |
| `/swarm sync-plan` | Force plan.md regeneration from plan.json | Sync plan files |

All automation commands:
- Non-blocking (fire and forget for background operations)
- Async execution (don't block OpenCode UI)
- Log results to console
- Store artifacts in `.swarm/`

### Preflight Readiness States

Preflight separates **planning readiness** from **execution readiness**. The
plan-dependent checks (evidence, requirement coverage) cannot be evaluated
before a Swarm plan exists, so preflight reports what must happen next
instead of asserting execution readiness:

| Plan store state | Effective spec | Overall | Report summary (exact) |
|---|---|---|---|
| No plan artifact (`.swarm/plan.json`, `plan.md`, `plan-ledger.jsonl` all absent) | present | `fail` | `Execution not ready: no Swarm plan found` |
| Plan artifact present but unreadable or invalid, or the plan load throws | any (with or without a spec) | `fail` | `Execution not ready: Swarm plan is unreadable or invalid` |
| Readiness probes themselves failed unexpectedly | any | `fail` | `Execution not ready: plan/spec readiness could not be resolved` |
| No plan artifact | absent | unchanged aggregation | existing behaviour (coverage check skipped: no spec) |
| Plan loaded | any | unchanged aggregation | existing behaviour (phase coverage gate enforced) |

The artifact probe is fail-closed: any entry at an artifact path (including
a dangling symlink) and any probe error other than "not found" counts as an
attempted plan. A readable legacy `plan.md` is migrated by the plan loader
and therefore counts as a loaded plan.

**OpenSpec / SpecKit repositories:** an effective spec projected from
OpenSpec or SpecKit counts as an effective spec, so such a repository with
no `.swarm` plan fails preflight with `Execution not ready: no Swarm plan
found` — on `/swarm preflight` and `opencode-swarm run preflight`. (The
automation `phase_preflight` trigger only fires for a loaded plan, so it is
unaffected.)

In the two pre-plan rows the requirement-coverage check is reported as a
skipped **prerequisite diagnostic** (not a coverage result), and the overall
verdict is forced to `fail` — a pre-plan state with an effective spec can
never aggregate to a pass (the service-level aggregation applies on every
caller, though the automated phase-boundary trigger only fires for a loaded
plan).
With a loaded plan, the existing requirement-coverage failures (missing,
malformed, or incomplete reports) still block execution readiness.

### Preflight Secret Scan Scope

The directory secret scan (the `secretscan` tool and the preflight secrets
check) reports its own scope. Nested independent checkouts — linked git
worktrees, submodules, or nested repositories — are excluded from the
selected checkout's candidate set. Only a **real** marker directly inside a
subdirectory counts: a regular `.git` file whose content starts with
`gitdir:`, or a `.git` directory containing a regular `HEAD` file. An empty
or arbitrary `.git` file, a `.git` directory without `HEAD`, a symlinked
marker, or an unreadable marker excludes nothing. A well-formed marker
excludes its subtree and is always disclosed (below). Anyone who can write the
working tree can forge a well-formed marker to hide a subtree from the scan,
so the disclosure is the mitigation. git refuses to track `.git` path
components directly, but a committed submodule produces a real `gitdir:`
marker once it is initialised, and that subtree is excluded and disclosed. Paths in the
disclosure have control characters escaped (`\xNN` (or `\uNNNN` for U+2028/U+2029)).

Every exclusion is disclosed in the scan result (relative paths only, never
values): `nested_checkouts` lists up to 25 paths, `nested_checkouts_count`
is the real uncapped count, and `nested_checkouts_truncated` is `true` when
the list was clipped. The secrets check message states the exclusion on
every outcome (`N nested checkout(s) excluded from selected scope: …`, with
`(+M more, list truncated)` when clipped), so a report can never claim
coverage of checkouts it did not scan. Selecting a nested worktree directly
scans it in its own right. The explicit-files scan path
(`runSecretscanOnFiles`, used by the `pre_check_batch` changed-file gate) is
unchanged: it scans exactly the requested files and never emits the
`nested_checkouts*` fields. `pre_check_batch` always scans an explicit file
list (no files fails closed as `invalid`); its internal directory fallback, if
ever reached, carries the same disclosure in its summary and persisted
evidence (optional `nested_checkouts`, `nested_checkouts_count`,
`nested_checkouts_truncated` fields).

---

## Quality Gates Configuration (v6.9.0)

Six automated gates enforce code quality before human review. All gates run locally without Docker or network dependencies.

### Basic Configuration

Enable all gates with defaults:

```json
{
  "gates": {
    "syntax_check": { "enabled": true },
    "placeholder_scan": { "enabled": true },
    "sast_scan": { "enabled": true },
    "sbom_generate": { "enabled": true },
    "build_check": { "enabled": true },
    "quality_budget": { "enabled": true }
  }
}
```

### Gate Reference

| Gate | Description | Default | Fail Action |
|------|-------------|---------|-------------|
| `syntax_check` | Tree-sitter parse validation (20 languages) | `true` | Block review |
| `placeholder_scan` | Detect TODO/FIXME/stub implementations | `true` | Block review |
| `sast_scan` | Static security analysis (68 rules across 8 languages) | `true` | Block review |
| `sbom_generate` | Generate CycloneDX SBOM | `true` | Continue (informational) |
| `build_check` | Build/typecheck verification | `true` | Block review |
| `quality_budget` | Enforce maintainability thresholds | `true` | Block review |

### Per-Gate Configuration

#### syntax_check

```json
{
  "gates": {
    "syntax_check": {
      "enabled": true
    }
  }
}
```

Supports TypeScript, JavaScript, Python, Rust, Go, Java, C/C++, Ruby, PHP, and C# via Tree-sitter grammars.

#### placeholder_scan

```json
{
  "gates": {
    "placeholder_scan": {
      "enabled": true,
      "deny_patterns": ["TODO", "FIXME", "TBD", "XXX", "placeholder", "stub", "wip", "not implemented"],
      "allow_globs": ["docs/**", "examples/**", "tests/**", "**/*.test.*", "**/*.spec.*", "**/mocks/**", "**/__tests__/**"],
      "max_allowed_findings": 0,
      "sentinel_allowlist": []
    }
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `true` | Run the placeholder scan |
| `deny_patterns` | string[] | `["TODO", "FIXME", "TBD", "XXX", "placeholder", "stub", "wip", "not implemented"]` | Comment patterns to detect. A non-empty list replaces the built-in comment/string/code pattern set — built-in string-literal and stub-code detection are disabled when this is set. An empty list is ignored and the built-in defaults apply |
| `allow_globs` | string[] | `["docs/**", "examples/**", "tests/**", "**/*.test.*", "**/*.spec.*", "**/mocks/**", "**/__tests__/**"]` | Globs to skip scanning |
| `max_allowed_findings` | number | `0` | Tolerate up to this many findings before the gate fails (0 fails on any finding) |
| `sentinel_allowlist` | string[] | `[]` | Intentional sentinel strings that suppress matching findings |

> **Migration note:** the undocumented-in-schema keys `patterns` and `block_on_empty_functions` were documentation-only ghosts — the loader silently ignored them. Use `deny_patterns` (which replaces the default pattern set). Stub/empty-function detection is built in and not configurable.

#### sast_scan

```json
{
  "gates": {
    "sast_scan": {
      "enabled": true
    }
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `true` | Run the SAST scan |

The severity threshold is a **per-call tool argument** (`sast_threshold` on `sast_scan` / `pre_check_batch`, default `medium`), not a config-file key.

**Local-Only Guarantee**: Built-in rule engine runs without network. Semgrep, when present on PATH, is used automatically as an optional enhancement tier.

> **Migration note:** `severity_threshold` and `use_semgrep_if_available` were documentation-only ghosts — the loader silently ignored them. Threshold control lives in the tool call; Semgrep detection is automatic.

#### sbom_generate

```json
{
  "gates": {
    "sbom_generate": {
      "enabled": true
    }
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `true` | Generate the CycloneDX SBOM. Set `false` to skip the informational SBOM step |

**Supported ecosystems**: npm, Python (pip/Pipfile/poetry), Rust (Cargo), Go, Java (Maven/Gradle), Ruby (Bundler), PHP (Composer), C# (NuGet)

> **Migration note:** `output_format` and `include_dev_dependencies` were documentation-only ghosts — the loader silently ignored them. Output is always CycloneDX JSON under `.swarm/evidence/sbom/`.

#### build_check

```json
{
  "gates": {
    "build_check": {
      "enabled": true
    }
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `true` | Run build/typecheck verification. Set `false` to skip the gate entirely (no build commands are spawned) |

Build commands are auto-detected per ecosystem — there is no config-file override:

- TypeScript: `npm run build` or `tsc --noEmit`
- Rust: `cargo build` or `cargo check`
- Go: `go build`
- Java: `mvn compile` or `gradle build`
- Python: `python -m py_compile`

> **Migration note:** `build_check.commands` was a documentation-only ghost — the loader silently ignored it. Command selection is automatic from detected build files.

#### quality_budget

```json
{
  "gates": {
    "quality_budget": {
      "enabled": true,
      "max_complexity_delta": 5,
      "max_public_api_delta": 10,
      "max_duplication_ratio": 0.05,
      "min_test_to_code_ratio": 0.3,
      "enforce_on_globs": ["src/**"],
      "exclude_globs": ["docs/**", "tests/**", "**/*.test.*"]
    }
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `true` | Run quality budget enforcement |
| `max_complexity_delta` | number | `5` | Max cyclomatic complexity increase per task |
| `max_public_api_delta` | number | `10` | Max new public API surface per task |
| `max_duplication_ratio` | number | `0.05` | Max code duplication ratio (5%) |
| `min_test_to_code_ratio` | number | `0.3` | Minimum test-to-code ratio (30%) |
| `enforce_on_globs` | string[] | `["src/**"]` | Globs the budget applies to |
| `exclude_globs` | string[] | `["docs/**", "tests/**", "**/*.test.*"]` | Globs excluded from the budget |

**Budget Enforcement**:
- Exceeding any budget fails the gate
- Architect can override per-task with explicit decision
- Violations logged to context.md for tracking

### Complete Configuration Example

```json
{
  "agents": {
    "architect": { "model": "anthropic/claude-sonnet-4-20250514" },
    "coder": { "model": "minimax-coding-plan/MiniMax-M2.5" }
  },
  "gates": {
    "syntax_check": {
      "enabled": true
    },
    "placeholder_scan": {
      "enabled": true,
      "deny_patterns": ["TODO", "FIXME", "XXX", "NOTE"],
      "max_allowed_findings": 1
    },
    "sast_scan": {
      "enabled": true
    },
    "sbom_generate": {
      "enabled": true
    },
    "build_check": {
      "enabled": true
    },
    "quality_budget": {
      "enabled": true,
      "max_complexity_delta": 3,
      "max_public_api_delta": 5,
      "max_duplication_ratio": 0.03,
      "min_test_to_code_ratio": 0.4,
      "enforce_on_globs": ["src/**"],
      "exclude_globs": ["docs/**", "tests/**", "**/*.test.*"]
    }
  },
  "guardrails": {
    "max_tool_calls": 200
  }
}
```

### Disabling Gates

To disable specific gates:

```json
{
  "gates": {
    "sbom_generate": { "enabled": false },
    "quality_budget": { "enabled": false }
  }
}
```

Or disable all gates:

```json
{
  "gates": {
    "syntax_check": { "enabled": false },
    "placeholder_scan": { "enabled": false },
    "sast_scan": { "enabled": false },
    "sbom_generate": { "enabled": false },
    "build_check": { "enabled": false },
    "quality_budget": { "enabled": false }
  }
}
```

### Local Quality Gates

Quality gates run on your machine and require no Docker. Optional search-backed features such as General Council use external APIs only when you explicitly enable them and configure credentials.

Optional enhancement: Semgrep CLI (if already on PATH, not required).

---

## Slash Commands

Run `/swarm help` for the current command list. The command registry in `src/commands/registry.ts` is the source of truth, and [`docs/commands.md`](commands.md) explains the user-facing behavior.

### `/swarm status`

Shows current swarm state:
- Current phase and phase status
- Task progress (completed / total) in current phase
- Number of registered agents

```
Phase: 2 [IN PROGRESS]
Tasks: 3/5 complete
Agents: 9 registered
```

### `/swarm show-plan`

Displays the full `.swarm/plan.md` content.

`/swarm plan` remains available as a deprecated alias. Prefer `/swarm show-plan` in documentation and scripts.

### `/swarm show-plan N`

Displays only Phase N from the plan. Example:

```
/swarm show-plan 2
```

Shows the Phase 2 section including all tasks, dependencies, and status.

### `/swarm agents`

Lists all registered agents with their configuration including guardrail profiles:

```
| Agent          | Model                        | Temp | Read-Only | Guardrails        |
|----------------|------------------------------|------|-----------|-------------------|
| architect      | anthropic/claude-sonnet-4-20250514   | 0.1  | No        | max_tools: 200    |
| explorer       | google/gemini-2.5-flash      | 0.1  | Yes       | max_tools: 200    |
| coder          | anthropic/claude-sonnet-4-20250514   | 0.2  | No        | max_tools: 200    |
| ...            | ...                          | ...  | ...       | ...               |
```

### `/swarm history`

View completed phases with status icons.

### `/swarm config`

View current resolved plugin configuration.

### `/swarm diagnose`

Health check for `.swarm/` files, plan structure, and evidence completeness.

### `/swarm export`

Export plan and context as portable JSON.

### `/swarm reset --confirm`

Clear swarm state files. Requires `--confirm` flag as a safety gate.

### `/swarm evidence [task]`

View evidence bundles for a specific task, or list all tasks with evidence when no task ID is provided.

### `/swarm archive [--dry-run]`

Archive old evidence bundles based on the retention policy. Use `--dry-run` to preview what would be archived.

### `/swarm benchmark`

Run performance benchmarks and display metrics. Tracks tool call rates, delegation chains, and evidence-derived pass rates.

### `/swarm retrieve [id]`

Retrieve the full content behind a summary ID (like `S1`, `S2`) when the summary alone is insufficient.
