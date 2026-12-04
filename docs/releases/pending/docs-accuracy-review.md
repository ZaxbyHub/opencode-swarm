# Documentation accuracy review

## What changed

A documentation pass that corrects statements that no longer matched the
shipped behavior and fills the largest gaps in the configuration reference,
plus a few small message and help-text corrections found along the way.

- **Messages and help text** — the `recovery_guidance` returned when
  `update_task_status` or `save_plan` hits a held plan lock no longer claims the
  lock "will expire automatically"; it now says a lock held by a running process
  never expires, a lock whose owner has exited is normally broken automatically
  (up to 5 minutes after a recent break attempt), and an empty, unreadable or
  malformed lock file is broken automatically once it is more than 5 minutes old.
  `/swarm help` and `docs/commands.md` now list the `/swarm config doctor`
  flags (`--fix`, `--integrity`, `--quarantine-residue`,
  `--rollback-residue-quarantine`), noting none is available through
  `swarm_command` (run the CLI instead), and the architect prompt no longer
  shows args for commands that agents cannot pass args to. The `swarms` and
  `council` config descriptions (editor schema and generated config docs)
  now say only a swarm keyed `default` is unprefixed and the council is
  five-member.

- **README and installation docs** — corrected examples, defaults, and
  descriptions that had drifted from the code (for example the summarization
  threshold, the default truncated-tool list, how to disable agents, and what
  the installer creates), and fixed the Docker and operator install commands
  (the npm package is `opencode-ai`; Node.js 22.13 or newer is required).
- **File locking** — the README now describes the real locking semantics: a
  lock whose owner process is alive is never expired by age, only a lock whose
  owner is provably dead (or whose lock file is empty, unreadable or malformed and
  more than 5 minutes old) is broken, the lock-contention message does not name
  the holder, and the `phase_complete` completion event is appended after the
  plan lock is released under its own event-store lock.
- **Defaults** — corrected the documented file-authority defaults, the
  `warning_threshold` default (0.75), and the `decision_drift_detection`
  default (`true`). Architect mode detection now describes the plan-state rules
  actually used.
- **Config Doctor** — removed the nonexistent `--restore` flag (roll back by
  copying the backup's `content` field over your config) and documented that
  config backups are plaintext. Startup auto-fix also requires an automation
  mode other than `manual`.
- **Configuration reference** (`docs/configuration.md`) — added field-level
  tables (field, type, default, range, meaning) for the `guardrails` core
  limits, `watchdog.scope_guard` / `watchdog.delegation_ledger`, `knowledge.*`,
  `context_budget.*`, `summaries.*`, `tool_output.*`, `plan_cursor.*`, and
  `hooks.system_enhancer`, and noted the built-in per-role guardrail profiles.
  Values are taken directly from the config schema.
- **Execution modes** (`docs/modes.md`) — documented that
  `execution_mode: "strict"` also selects the strict planning ceremony (an
  effective spec, the full clarification funnel, and a questionnaire answered
  before the plan is saved), and corrected the `protected_paths` default count.
- **Contributor docs** — updated the contributing guide and testing guide to
  describe the current CI, plus the engineering invariants and related
  reference pages. The change also adds a pull request template that includes
  the required Invariant audit.
- **Architecture, briefing, and design-rationale pages** — corrected how the
  documents describe the tiered QA gate (Tier 3 runs the full 15-step gate,
  Tier 2 omits the adversarial step, lower tiers run a subset), the task
  completion rule (on the standard Stage B path, completion is accepted only
  when the required gates' durable evidence is complete and the durable
  workflow state is `tests_run` or `complete`; in-memory session state cannot
  satisfy it; council mode, QA-exempt phases without `reviewer`, and
  `external_git` tasks skip that reviewer gate), that the scope check
  fires on any undeclared file, that architect self-coding detection is
  advisory rather than a hard block, and that the model-fallback counter is not
  wired.
- **New files** — `docs/credits.md` and a pull request template.
- **Links and commands** — fixed broken cross-document anchors and replaced the
  deprecated `/swarm doctor` alias with `/swarm config doctor` in the
  configuration guide.

## Why

An independent review compared the documentation against the source and found
stale defaults, incorrect examples, undocumented configuration fields, and
broken links. The docs should be a reliable reference for what the plugin does.

## Migration steps

None. No config keys, defaults, or tool behavior changed; only message text,
help text, and schema descriptions were corrected. The architect prompt now
hides args for commands agents cannot pass args to; today that affects only
`/swarm config doctor`, whose args were newly added in this change.

## Breaking changes

None.

## Known caveats

If you copied a value from an older README or installation example (such as a
summarization threshold, another documented default, or a Docker install command), re-check it against the
corrected text and the configuration reference.

Config Doctor backups at `.swarm/config-backup-<timestamp>.json` are plaintext
and contain the full config content, so they may include secrets (for example
observability export headers). Do not commit or share them.
