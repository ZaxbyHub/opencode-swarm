# README first screen and length

## What changed

- `README.md` is shorter (about 535 lines to about 250) and leads with the outcome: a one-line tagline, a three-point "Why Swarm" list, and a numbered three-step quick start (install, run `opencode`, describe a task).
- The installer details (plugin registration, disabled native `explore` and `general` agents, global config creation, `auto_select_architect`) are in a collapsed "What the installer does" block. The warning that another active agent bypasses the Swarm gates is a one-line callout.
- The README shows real `/swarm status` output, captured by running the status command on an existing `.swarm/` from a two-phase run on this repository. The README names the lines it leaves out: the current-phase line, whose label can show a completed phase as pending (the `completed` and `closed` statuses), and the cost, learning-health, and cohort lines, which contain non-ASCII characters.
- The feature list is five headline items; the rest sit in a collapsed "More features" block. The agent table is collapsed. An npm downloads badge is added.
- Reference sections moved out of the README into the docs:
  - `docs/configuration.md`: new "Model IDs by provider", "Disabling agents", "Full example", and "Automation (`automation`)" sections, and the built-in per-role guardrail limits table.
  - `docs/getting-started.md`: the `.swarm/` tree lists `telemetry.jsonl`, `curator-summary.json`, `memory/`, and the Epic Mode directories.
  - `docs/adding-a-language.md`: new "Supported languages" section with the language tiers.
  - Sections already covered in the docs (file authority, shell write detection, context budget, plan cursor, tool output truncation, summaries, skills, file locking, mode detection, PRM) are now linked from the collapsed "More features" block or the "Going deeper" list.
- `tests/adversarial/mode-semantics-doc-drift.test.ts` now checks the automation section in `docs/configuration.md`, and the masking-predicate check in `tests/unit/docs/config-examples-schema-parity.test.ts` reads `docs/configuration.md` instead of the README.

## Why

The first screen of the README described the mechanism rather than the result, put caveat paragraphs between install and first run, and the file repeated reference material that the docs already hold.

## Migration

None. Documentation only: no configuration key, command, tool, or runtime behavior changes.
