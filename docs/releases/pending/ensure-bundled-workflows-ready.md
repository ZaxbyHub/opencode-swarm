# Bundled mode workflows are available before mode entry

## What

The installed Swarm CLI announced `MODE: SPECIFY` (and would announce other
bundled modes) even when the workflow's `SKILL.md` was absent from the
project's `.swarm/bundled-skills/` tree — observed on a Homebrew tap install
whose staged layout then shipped only `dist/`, `package.json/`,
`node_modules/` and `server.js`, so the static workflow assets under
`.opencode/skills/` never reached the installation. The generated
`session-retrospective` skill (built into `dist/`) was the only skill that
staged install could materialize, and the readiness contract treated that
partial copy as a complete success.

Changes:

- **Packaging (npm path is verified complete; tap fix shipped).** The
  `package:smoke` gate now pins the FULL installed layout: after plugin init
  from the packed tarball, every bundled workflow (canonical
  `BUNDLED_PROJECT_SKILLS` allowlist, including the generated
  `session-retrospective` asset set) must be readable in the private runtime
  tree. The tap formula now ships the assets (tap PR #236: `libexec.install`
  gains `.opencode/`), and the `package:smoke` leg simulates the SHIPPED tap
  staged layout (exactly `dist/`, `package.json/`, `node_modules/`,
  `server.js`, `.opencode/`) from the packed tarball, pinning it: the
  complete staged layout must yield a working bundled mode (specify
  materializes from the staged `.opencode/` source), while the same layout
  with only `.opencode/` removed must trigger the typed readiness refusal —
  the gap-proof leg, targeting the incident shape still reachable from
  pre-fix installs.
- **Readiness at mode entry.** A bounded destination verification now runs
  before any bundled-mode command emits its `[MODE: …]` signal: a complete
  source restores a removed/missing destination workflow (one bounded
  resync, re-verified against the files on disk — a settled "materialized"
  registry entry is no longer trusted as stale readiness), and an incomplete
  source (a package that cannot supply the requested workflow) yields a
  typed, actionable refusal naming the missing workflow and a recovery
  direction instead of an unusable mode signal. Plugin initialisation stays
  bounded and fail-open, and native skill roots (`.opencode/skills/`,
  `.claude/skills/`, `.agents/skills/`) remain untouched.
  The gate covers every bundled-mode slash command (including
  `pr-feedback`), the model-invoked `swarm_command` tool (the installed
  package root is now threaded into it), and the background auto
  `[MODE: PR_FEEDBACK]` emission (on a non-ready workflow the advisory
  carries a background-specific refusal instead of the mode signal: it states
  that automatic PR feedback was not started for the event, the per-cause
  reason, and the recovery `/swarm pr-feedback <pr url>`; the event is not
  authorized or queued). Refusals are
  distinct per cause: source missing from the package, restore failed
  (including an unexpected resync rejection, logged), readiness budget
  timeout, and in-flight sync limit reached. `SKILL.md` is now published
  last for every bundled workflow, so an interrupted first copy can no
  longer look ready with sibling assets missing.
- **Smoke coverage for mode entry.** The package smoke exercises standalone
  `opencode-swarm run specify` from the installed package in an isolated
  project outside the clone (including re-entry after the runtime material
  is removed), the staged-layout refusal with unrelated commands still
  available, v1/v2 host manifest resolution within the existing 400 ms
  startup budget, and the architect prompt's DISCOVER/PLAN mode skill
  references compared against the actual file state.
