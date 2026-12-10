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
  and the actionable alternative text. The host `grep`/`read` tools do not pass
  through the shell-write gate and are not driven by these tests. End-to-end
  controls drive the real `tool.execute.before` adapter over trusted synthetic
  fixtures — piped and fixture-file shell `grep` shapes, malformed input, no
  write scope, read-only and write-capable roles, and a composed request whose
  extraction half is admitted while the appended inline eval is denied by the
  eval arm for a scope-less role — asserting the shell read shapes are admitted
  while every independent shell/file-authority check stays in force. Each
  eval-denial control runs as a scope-less role so the eval arm, not the cwd
  scope check, is the gate that denies; guard processing leaves the synthetic
  input and working tree unchanged (the gate never executes the command).

- **Installed-package smoke:** `scripts/package-smoke.mjs` now exercises the
  installed guard's handling of the incident in a fresh install outside the
  checkout (supported route admitted, incident extraction still denied with the
  incident sentence and the actionable alternative, no mutation). A standalone
  host-level harness, `scripts/repro-3648-host-smoke.mjs`, records the same
  evidence with host identity, exact commands, and outputs
  (`node scripts/repro-3648-host-smoke.mjs`; run under node — portable across POSIX and Windows).
  The advice names the host `grep`/`read` tools as the intended route; this
  change does not assert those tools are available in every session state.

- **Explain surface:** `/swarm guardrail explain` renders the same read-only
  extraction advice for the inline-eval denial.

- **Docs:** `docs/shell-write-detection.md` documents the awk inline-eval
  denial, the fail-closed rationale, and the supported read-only alternative.
