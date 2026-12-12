## Task 1.1 — Separate readiness states

**Goal:** An effective spec without a plan prompts planning; it does not assert execution readiness or weaken phase gates.

**Files:** `src/services/preflight-service.ts`, `src/services/preflight-integration.ts`, `tests/unit/services/preflight-service-req-coverage.test.ts`, `src/__tests__/preflight-phase.test.ts`, `docs/installation.md`.

**Steps:** Add red fixtures for OpenSpec projection and native spec with absent, unreadable, and valid plans. Pin `overall: 'fail'` and the exact summary `Execution not ready: no Swarm plan found` when a spec exists but the plan is absent. For an unreadable or invalid plan, pin `overall: 'fail'` and `Execution not ready: Swarm plan is unreadable or invalid`. Document both messages. Use the coverage-row diagnostic to explain the prerequisite without claiming a coverage result. Premise corrected: the automation `phase_preflight` trigger only fires for a loaded plan, so it is unaffected; the change applies to `/swarm preflight` and `opencode-swarm run preflight`. Marking only coverage as skipped would allow the existing aggregate to pass, so the overall result is failed. Keep the planned-phase missing/malformed/incomplete coverage failures and valid coverage and no-spec controls.

**Verify:** `bun test tests/unit/services/preflight-service-req-coverage.test.ts src/__tests__/preflight-phase.test.ts`.

**Commit:** `fix(preflight): distinguish pre-plan from execution readiness`

## Task 2.1 — Report the selected checkout's candidates

**Goal:** Nested linked checkouts do not inflate findings for the selected root, without hiding findings within the selected scope.

**Files:** `src/services/preflight-service.ts`, `src/tools/secretscan.ts`, `tests/unit/services/preflight-service-secrets-evidence.test.ts`.

**Steps:** Reproduce duplicate candidates in a real linked-worktree fixture before changing scan scope or presentation. Do not exclude by generic directory name or comment prefix alone. Verify direct nested selection, source files in similarly named ordinary directories, differing findings in different checkouts, and incomplete/zero/unreadable coverage. Report appropriately redacted candidate metadata. Scope changed as shipped: standalone recursive directory scans (the `secretscan` tool and preflight) no longer descend into nested independent checkouts, and every exclusion is disclosed.

**Verify:** `bun test tests/unit/services/preflight-service-secrets-evidence.test.ts tests/unit/services/preflight-service-secretscan-error.test.ts`.

**Commit:** `fix(preflight): scope candidate findings to the selected checkout`

## Task 3.1 — Smoke-test the installed command

**Goal:** CLI and command-tool reports expose the same readiness distinctions outside the clone.

**Files:** `src/commands/preflight.ts` and `src/commands/registry.ts` (wiring to verify), `tests/unit/services/preflight-service.test.ts`.

**Steps:** Run the installed command and host tool against isolated pre-plan, planned-but-uncovered, and covered fixtures with independently controlled scan findings. Record structured status and human text, including no value disclosure or erroneous execution success. Run the affected service and scanner suites and check the documentation against observed output.

**Verify:** `bun run build && bun run package:smoke`; compare `opencode-swarm run preflight` with the command-tool result in the smoke fixture.

**Commit:** `test(preflight): cover installed readiness output`
