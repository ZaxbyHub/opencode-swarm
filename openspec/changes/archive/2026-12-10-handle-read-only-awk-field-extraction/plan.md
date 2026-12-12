## Task 1.1 — Advise the read-only route

**Goal:** Give actionable handling of the denied inline evaluation by naming the host grep/read tools as the read-only route. As shipped, no new extraction route was added.

**Files:** `src/hooks/guardrails/tool-before.ts`, `tests/unit/hooks/guardrails-shell-write-awk-eval-3648.test.ts`, and the existing read primitive’s documentation. Do not edit the interpreter classifier for the default route.

**Steps:** Pin the report’s denial and exact expected output `alpha`. Evaluate whether an existing authorised read primitive can directly return the field or return bounded records for client-side literal parsing. Record the chosen primitive, supported inputs and effect boundary before code changes; prefer reuse and keep current inline denial. If reuse is insufficient, stop and update the approved scope before adding a tool: separate its bounded handler/tests from registration in `src/tools/tool-metadata.ts`, `src/tools/manifest.ts` and `src/tools/index.ts`, help/docs and registration/agent-map tests. Schedule `docs/releases/pending/handle-read-only-awk-field-extraction.md` and the repository invariant audit before publication. Do not treat absence of write markers as a safety proof.

**Verify:** `bun test tests/unit/hooks/guardrails-shell-write-awk-eval-3648.test.ts`.

**Commit:** `fix(guardrails): offer safe field extraction for denied awk reads`

## Task 1.2 — Run end-to-end authority controls

**Goal:** An ordinary read works through the supported entry point, and unrelated authority checks remain in force.

**Files:** `tests/unit/hooks/guardrails-shell-write-awk-eval-3648.test.ts`, `tests/unit/hooks/_shell-write-3616-fixtures.ts` (existing fixtures), real host tool adapter used for the live check.

**Steps:** Test stdin and authorised fixture-file input, no match, invalid inputs, no write scope, both eligible and ineligible roles, and a composed request with an independently denied operation. Use trusted synthetic fixtures, observe stdout and confirm input and working tree are unchanged. Test v1/v2 adapter surfaces in use rather than relying on detector-only assertions.

**Verify:** `bun test tests/unit/hooks/guardrails-shell-write-awk-eval-3648.test.ts`; capture the real adapter outputs for the positive and negative controls.

**Commit:** `test(guardrails): verify field extraction does not widen authority`

## Task 2.1 — Smoke-test the package

**Goal:** The installed route works from outside the source checkout.

**Files:** `scripts/package-smoke.mjs` and the chosen host smoke harness.

**Steps:** Install a fresh build in an isolated environment; exercise the originally denied extraction through the supported route and the unchanged-denial control. Record host identity, exact command and outputs, and rerun the affected guard suites.

**Verify:** `bun run build && bun run package:smoke`; record the host-level smoke separately.

**Commit:** `test(guardrails): smoke-test installed field extraction`
