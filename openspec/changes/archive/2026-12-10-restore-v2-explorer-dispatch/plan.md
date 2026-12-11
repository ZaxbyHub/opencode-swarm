## Task 1.1 — Distinguish capabilities

**Goal:** A connected host without async capability is distinguishable from an unavailable host client.

**Files:** `src/tools/dispatch-lanes.ts`, new `tests/unit/tools/dispatch-lanes-async-capabilities.test.ts`, `tests/unit/pr-review/procedural-host-boundary-2586.test.ts` (preserving check), and `docs/host/v2-hook-inventory.md`.

**Steps:** Exercise `executeDispatchLanesAsync` with an absent client (existing `no_client`), a connected session missing `promptAsync` (distinct capability diagnostic and `dispatched: 0`), and a session with `promptAsync` (actual launch call and receipt). Confirm the new connected case fails on the baseline. Improve diagnostics without changing the v2 shim surface, preserving structured compatibility or versioning explicitly. Assert neither refusal creates a child and async-only workflows do not downgrade.

**Verify:** `bun test tests/unit/tools/dispatch-lanes-async-capabilities.test.ts tests/unit/pr-review/procedural-host-boundary-2586.test.ts`.

**Commit:** `fix(dispatch): distinguish unsupported async hosts from absent clients`

## Task 2.1 — Localise the blocking timeout

**Goal:** Establish the causal stage before deciding a timeout fix.

**Files:** `src/tools/dispatch-lanes.ts`, `src/host/v2/session-client.ts`, `tests/unit/host/v2/session-client-lane-failures-3169.test.ts`.

**Steps:** Use a scratch project and a deterministic read-only explorer on OpenCode 2, starting fresh and after an isolated authorised reset. Record create, prompt acceptance, wait and context/result delivery separately. If reproduced, freeze a red check and fix the confirmed stage; otherwise preserve the honest unresolved disposition and do not change deadlines. Cover cancellation, cleanup and unchanged read-only permissions.

**Verify:** `bun test tests/unit/host/v2/session-client-lane-failures-3169.test.ts`; attach the live lifecycle transcript to the implementation evidence.

**Commit:** `fix(dispatch): correct the verified blocking lane failure` only after a confirmed red-to-green regression; otherwise record the investigation without a fix claim.

## Task 2.2 — Smoke-test installed routes

**Goal:** Real explorer dispatch works on supported routes and fails promptly and accurately on unsupported routes.

**Files:** `docs/host/v2-hook-inventory.md`, `tests/unit/host/v2/session-client-lane-3169.test.ts` and the installed host smoke harness.

**Steps:** Build and install in isolation. Compare v1 and v2, async-capable and connected-unsupported routes, successful blocking completion, and bounded failure/cancellation. Use read-only one-lane fixtures outside the source clone and capture host versions and typed results; do not rerun against the tap’s live session.

**Verify:** `bun run build && bun run package:smoke`; attach per-host smoke output and rerun affected dispatcher and cancellation suites.

**Commit:** `test(dispatch): cover installed explorer routes`
