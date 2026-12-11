# pre_check_batch now lints non-JS/TS projects instead of reporting "no linter"

## What

The lint component of `pre_check_batch` now falls back to the additional
language linters when no JS/TS linter resolves, mirroring the `lint` tool's
own detection chain (`detectResolvedLinter` → `detectAdditionalLinter` →
`runAdditionalLint`):

- On a project where neither biome nor eslint resolves, the batch now
  detects the project's language linter — ruff (Python, via `ruff.toml` or a
  `[tool.ruff]` section in `pyproject.toml`), cargo clippy (Rust),
  golangci-lint (Go), ktlint (Kotlin), dotnet format (C#), cppcheck (C/C++),
  swiftlint (Swift), dart analyze (Dart), rubocop (Ruby), and the PHP
  linters — and runs it in check mode.
- Additional linters have no per-file mode, so the fallback always runs the
  project-wide check (bounded by the existing linter run timeout), including
  when the batch itself was invoked with a changed-files list. The result is
  real lint evidence where the component previously always died with
  `lint: { ran: false, error: 'No linter found (biome or eslint)' }`.
- When nothing at all resolves, the error message now names every supported
  language linter (derived from a single exported list in `lint.ts`, so it
  cannot drift from detection) instead of just biome/eslint.
- Precedence is unchanged: a resolved biome/eslint always wins and the
  fallback never fires.

## Why

The batch's lint wrapper only consulted the JS/TS linter resolver, while the
standalone `lint` tool already had the full multi-language fallback. On
non-JS/TS projects the lint component was therefore dead weight — every run
reported `ran: false` with the biome/eslint message, so batches on such
projects carried no lint evidence at all and the architect had to gather
language-linter proofs manually via the `lint` tool.

Field note for accuracy: lint is informational-only for `gates_passed` in
this batch (and was before this change) — a missing or failing linter never
flips the gate. This change only affects whether real lint evidence is
produced; gate semantics are untouched and pinned by regression tests.

## Caveats

- `gates_passed` semantics are unchanged: lint findings (including
  additional-linter findings) surface as evidence, never as a gate failure.
- The additional-linter run is project-wide even for file-scoped batches;
  it is bounded by the existing linter execution timeout.
- A linter that exceeds the 30s run timeout (`LINTER_RUN_TIMEOUT_MS`; a cold
  `cargo clippy` or `dotnet format` may) or cannot start is reported as
  `ran: true` with `success: false` rather than `ran: false`.
- The fallback runs the project's own toolchain (cargo build scripts,
  `dotnet restore`, `bundle exec`), which may write build artifacts such as
  `Cargo.lock` or `obj/` into the project directory.
