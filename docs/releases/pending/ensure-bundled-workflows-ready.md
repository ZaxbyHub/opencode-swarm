# Bundled mode workflows are available before mode entry

## What

The installed Swarm CLI announced `MODE: SPECIFY` (and would announce other
bundled modes) even when the workflow's `SKILL.md` was absent from the
project's `.swarm/bundled-skills/` tree — observed on the Homebrew tap install,
whose staged layout ships only `dist/`, `package.json/`, `node_modules/` and
`server.js`, so the static workflow assets under `.opencode/skills/` never
reach the installation. The generated `session-retrospective` skill (built
into `dist/`) was the only skill a staged install could materialize, and the
readiness contract treated that partial copy as a complete success.

Changes:

- **Packaging (npm path is verified complete; tap gap pinned).** The
  `package:smoke` gate now pins the FULL installed layout: after plugin init
  from the packed tarball, every bundled workflow (canonical
  `BUNDLED_PROJECT_SKILLS` allowlist, including the generated
  `session-retrospective` asset set) must be readable in the private runtime
  tree. A new leg simulates the tap's staged layout (exactly `dist/`,
  `package.json/`, `node_modules/`, `server.js` — the tap formula fix itself
  lives in the separate tap repo) from the packed tarball and proves the
  staged-layout gap: the static workflows are absent from the staged install,
  so only the generated retrospective skill materializes from `dist/`.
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
- **Smoke coverage for mode entry.** The package smoke exercises standalone
  `opencode-swarm run specify` from the installed package in an isolated
  project outside the clone (including re-entry after the runtime material
  is removed), the staged-layout refusal with unrelated commands still
  available, v1/v2 host manifest resolution within the existing 400 ms
  startup budget, and the architect prompt's DISCOVER/PLAN mode skill
  references compared against the actual file state.
