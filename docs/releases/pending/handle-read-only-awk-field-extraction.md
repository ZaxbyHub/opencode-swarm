# Read-only field extraction for denied awk reads (#3648)

A read-only comparison that extracted a literal-delimited field from markdown
table rows with an inline `awk` program was denied by the #3648 inline-eval
policy without guidance on how to get the same data. The denial stays
fail-closed — no classifier change — but is now actionable.

## Changes

- **Actionable inline-eval denial:** the blanket `awk`/`python -c`/`node -e`
  inline-eval denial in the shell-write guard (`src/hooks/guardrails/tool-before.ts`)
  now appends the supported read-only route: if the intent is read-only
  field/record extraction, use the `grep` or `read` host tool on the input and
  parse the field from the returned record client-side — that route needs no
  write authority. The first-sentence denial text is unchanged.

- **Incident pins + authority controls:** `tests/unit/hooks/guardrails-shell-write-awk-eval-3648.test.ts`
  pins the incident's exact reproduction command, the denial's first sentence,
  the actionable alternative, and the exact expected output `alpha` (pinned
  through the client-side literal parse the supported route relies on). End-to-end
  controls drive the real `tool.execute.before` adapter over trusted synthetic
  fixtures — stdin and fixture-file input, no match, malformed input, no write
  scope, eligible and ineligible roles, and composed requests with an
  independently denied operation — asserting the extraction is admitted as an
  ordinary read while every independent shell/file-authority check stays in
  force and the input + working tree are left unchanged.

- **Installed-package smoke:** `scripts/package-smoke.mjs` now exercises the
  installed guard's handling of the incident in a fresh install outside the
  checkout (supported route admitted, incident extraction still denied with the
  incident sentence and the actionable alternative, no mutation). A standalone
  host-level harness, `scripts/repro-3648-host-smoke.mjs`, records the same
  evidence with host identity, exact commands, and outputs
  (`bun scripts/repro-3648-host-smoke.mjs`).

- **Docs:** `docs/shell-write-detection.md` documents the awk inline-eval
  denial, the fail-closed rationale, and the supported read-only alternative.
