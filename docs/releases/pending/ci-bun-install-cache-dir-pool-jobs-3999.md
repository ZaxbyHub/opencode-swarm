# `ci`: every pool-routed `ci.yml` job exports `BUN_INSTALL_CACHE_DIR`, the cache variable `bun install` reads

## What changed

- The seven `ci.yml` jobs whose first step isolates their temp directory on self-hosted runners and previously exported only `BUN_CACHE` — `quality`, `memory-recall-regression`, `coverage-shard`, `coverage`, `integration`, `package-check`, `security` — now also export `BUN_INSTALL_CACHE_DIR=$RUNNER_TEMP/bun-cache` in that same step. The step's `run:` uses the same block form the `unit` job has had since PR #3969: `TMPDIR` at `$RUNNER_TEMP` itself, `BUN_CACHE` and `BUN_INSTALL_CACHE_DIR` both at `$RUNNER_TEMP/bun-cache`. The `unit` job is unchanged.
- `BUN_CACHE` keeps naming only the folder `actions/cache` restores into (`path: ${{ env.BUN_CACHE || '~/.bun/install/cache' }}`); `BUN_INSTALL_CACHE_DIR` is the directory `bun install` itself reads. The restored archive is now the directory Bun installs from and writes to, instead of being restored next to a live shared cache it never touches.
- The routing sweep in `tests/unit/scripts/ci/ci-self-hosted-routing.test.ts` ("every runner-routed ci.yml job isolates its temp dir on self-hosted runners") now requires every runner-routed job's first step to export `BUN_INSTALL_CACHE_DIR=$RUNNER_TEMP/bun-cache` in addition to `BUN_CACHE`. The assertion was red against the seven jobs before this change and is green after, so a future job that restores the archive but installs from the shared live cache fails the test.
- `tests/unit/skills/commit-pr-validation-parity.test.ts` — the quality-job command extraction exempts the temp-isolation step's echoes from the contributor-facing skill-parity surface; that exemption entry is updated to the step's new multi-line form (the extractor joins block-scalar lines with ` && `).
- `docs/ci/required-check-evidence.json` — the local `.github/workflows/ci.yml` SHA-256 is re-pinned, as it must be for any workflow edit (the hash `scripts/check-required-check-contract.ts` computes and compares).

## Why

Issue #3999, filed from the review of PR #3969: that PR added the isolation step to every pool-routed job but exported `BUN_INSTALL_CACHE_DIR` only for `unit`. `BUN_CACHE` does nothing to `bun install` — it only names the `actions/cache` archive path — so on a host with several runner registrations (the pool Mac has four), two of those jobs installing at the same time still wrote the one live `~/.bun/install/cache`, the exact corruption (`FileNotFound` during cache copy in two merge-group batches) the isolation step was added against.

That `bun install` reads `BUN_INSTALL_CACHE_DIR` and ignores `BUN_CACHE` was verified for this change with Bun 1.3.14 on Linux: `BUN_CACHE=/tmp/swarm-probe-a BUN_INSTALL_CACHE_DIR=/tmp/swarm-probe-b bun pm cache` prints `/tmp/swarm-probe-b`, while `BUN_CACHE` alone (and neither variable) prints the default `~/.bun/install/cache`. The issue's own probes showed the same on the pool's pinned Bun 1.3.13 (macOS) and on Windows Bun 1.3.14.

This also closes the "Known caveats" item `docs/releases/pending/ci-mac-unit-shards-self-hosted-pool.md` recorded for the `unit`-only fix.

## Migration steps

None. The added export is one line in a step that runs only when `runner.environment == 'self-hosted'`; GitHub-hosted legs skip the step entirely, and the `actions/cache` keys and restore paths are unchanged.

## Known caveats

- The seven jobs still restore the same `actions/cache` archive under the same key as before; this change only redirects Bun's live install cache to the per-job `RUNNER_TEMP`, which the runner empties between jobs.
- The pool remains one machine whose four slots are four runner registrations; `TMPDIR`/cache isolation is hygiene against cross-job state, not a sandbox.
- The Bun-behaviour regression floor (AC2: `bun pm cache` reporting `BUN_INSTALL_CACHE_DIR` over `BUN_CACHE`) is not automated in CI; it was executed manually for this change. A future Bun that starts honoring `BUN_CACHE` would make the extra export redundant, not harmful.
