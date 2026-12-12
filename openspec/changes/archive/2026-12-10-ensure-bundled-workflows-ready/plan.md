## Task 1.1 — Package the workflows

**Goal:** The installed layout, not just the source tree, contains the static workflow assets.

**Files:** `package.json`, `scripts/package-smoke.mjs`; in the tap, `Formula/opencode-plugin-swarm.rb` (separate approval and checkout).

**Steps:** Pin the expected paths in an installed-layout check; confirm the current Homebrew layout fails. Fix only the gaps each packaging path exhibits. Verify the canonical allowlist, npm tarball manifest and Homebrew staged installation independently, including the generated retrospective asset.

**Verify:** `bun run build && bun run package:smoke`; capture the equivalent staged-layout assertion for an isolated Homebrew install.

**Commit:** `fix(packaging): retain bundled workflow assets`

## Task 2.1 — Verify readiness before announcing the mode

**Goal:** A complete source restores missing files; incomplete sources never yield a misleading mode-ready result.

**Files:** `src/config/bundled-skills.ts`, `src/commands/registry.ts`; `src/hooks/bundled-skills-first-turn-gate.ts` and `tests/unit/config/bundled-skills-first-turn-gate-3364.test.ts` were examined but not changed.

**Steps:** Reproduce a stale success in a scratch root after successful sync, then remove a destination skill; reproduce an incomplete package independently. Implement bounded destination verification/retry and a typed or actionable mode refusal; keep host registration fail-open. Preserve the healthy, timed-out, malformed/unreadable and unrelated-command branches, and assert no writes to native skill roots.

**Verify:** `bun test tests/unit/config/bundled-skills-first-turn-gate-3364.test.ts tests/unit/config/bundled-skills-async.test.ts`.

**Commit:** `fix(skills): verify mode workflow readiness`

## Task 2.2 — Smoke-test mode entry

**Goal:** Real entry points exercise readiness from packaged code.

**Files:** `scripts/package-smoke.mjs`, `src/index.ts` and `src/agents/architect.ts` (wiring to verify), and the applicable host smoke harness.

**Steps:** Exercise standalone `opencode-swarm run specify` in an isolated project outside the clone; repeat after removing only fixture runtime material. Exercise `/swarm specify` on v1/v2. Modes the architect enters on its own outside a slash command (`src/agents/architect.ts` transitions) were examined but are out of scope for this change; `swarm-plan` is never gated. Cover complete and incomplete sources and verify the manifest returns within the existing startup budget. Compare the mode output with actual file state.

**Verify:** `bun run build && bun run package:smoke`; record the installed CLI, v1/v2 host and startup smoke outputs separately.

**Commit:** `test(skills): cover installed bundled mode entry`
