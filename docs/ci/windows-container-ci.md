# Windows container CI

This lane is additive to the existing Linux, macOS and Windows CI. It runs on PRs, merge groups and `main` pushes using the standard GitHub-hosted `windows-2022` runner; a new push to a PR cancels that PR's in-progress run (PR runs are grouped by PR number). Each job builds and tests in a process-isolated Windows Server Core LTSC 2022 container inside the disposable VM; process isolation is **not** a security boundary for multi-tenant workloads on a shared Windows host. No images are published and no repository credentials are copied into the container.

| Lane | In-container commands |
| --- | --- |
| `unit-1`–`unit-6` | `bun.exe scripts/ci/windows-container/run-suite.ts unit N` |
| `integration` | `bun.exe scripts/ci/windows-container/run-suite.ts integration` |
| `checks` | `bun.exe scripts/ci/windows-container/run-suite.ts checks`; `node.exe --test` from `scripts/swarm-model`; the Node v2 startup, real v2 host and startup-latency smoke commands; `bun.exe run package:smoke` with the packed x64 runner probe |
| `rust` | `cargo.exe build --locked --release`; `cargo.exe test --locked --all-targets -- --nocapture`; `target/release/swarm-sandbox-runner.exe --probe` |

Bun jobs build the release plugin with the frozen lockfile. `run-suite.ts` uses the existing per-command repository validation authority and independently compares the unit and integration file inventories against tracked Git paths. No unit or integration files are filtered for Windows, and native Linux-only behavior stays in its Linux gate. One `win32` platform predicate was added alongside this lane: FB-001 round 2 in `tests/unit/evidence/receipt-containment.test.ts` runs on POSIX only, because it replaces a directory that holds an open lock file, which Windows cannot do. Round 2b covers the same in-lock re-validation on Windows. The `checks` lane also runs security, memory/retrieval regression, smoke and PHP validation commands from the same authority. The packaging smoke remains a separate command. Coverage measurement and the existing required CI contexts remain unchanged.

The base digest is pinned to a Server Core image on the same OS build family as the runner. `prepare-bun.ps1` verifies portable tool archive hashes; the image imports the pinned Pester module and the unit lane verifies the Pester-dependent case ran. `prepare-rust.ps1` stages the pinned Rust, approved installed MSVC and SDK version paths, and the Rust lockfile, and fails unless the staged `rustc.exe`, `link.exe`, `kernel32.lib` and `ucrt.lib` match their pinned SHA-256 values. The checks lane rebuilds the x64 executable, compares it byte-for-byte by SHA-256 with the installed npm tarball executable, and probes the installed copy. Package smoke still exercises normal consumer npm dependency resolution rather than substituting the build tree. Toolchain staging is not test execution. Require native build, test and probe results, not merely the job name or image creation. Bun receipts record pass/skip/todo counts; any platform or capability skip must be accounted for in the qualification evidence.

## Shared runtime changes

Running the suites natively on Windows required changes outside the CI scripts. They apply on every platform:

- `src/turbo/lean/evidence.ts`: exclusive (`wx`), fixed-length temp `.tmp.<pid>.<ms>.<24 hex>.tmp` in the destination directory, `fsync` before rename, and `renameSyncWithRetry` (EPERM/EBUSY/EACCES/EEXIST, at most ~385 ms of synchronous sleep under contention). `src/utils/atomic-write.ts` registers that temp shape under the `dot-numeric-instance-tmp` residue grammar.
- `src/plan/manager.ts` and `src/utils/swarm-artifact-cache.ts`: `loadPlan` passes its decoded `plan.json` text to `readCachedParsedFile`, which reuses a stamp-matched parse only when the cached source text is identical. The miss path still stamps before it reads, and caller text is never parsed or stored.
- `src/lang/dispatch.ts`: manifest-root cache hits are revalidated by re-reading each traced directory's listing (one `readdir` per directory) instead of comparing directory `stat` metadata.
- `scripts/package-smoke.mjs`: the Homebrew-layout tar extraction runs with a relative archive name from the archive's directory (GNU tar reads a drive colon as a remote host), and `SWARM_PACKAGE_SMOKE_PROBE_WIN_X64=1` adds the packed Windows runner probe.
- `scripts/repro-2910-v2-host.mjs`: with `OPENCODE_SWARM_LOOPBACK_HOST_SMOKE=1` the real host runs against a local loopback model, and the classifier requires the prompt request, reply and native exit 0 **in addition to** the default plugin-load evidence.
- `tests/helpers/safe-test-dir.ts`: `safeRmRecursive` unlinks nested junctions and symlinks (without following them) before the recursive removal.

## Docker readiness

Observed: jobs failed because the local engine pipe did not exist, always at their first Docker use. The jobs that waited for it did not recover. In the one job that recorded the `docker` service state, the service was `Stopped` with start type `Automatic`, and a start recovered it. Inferred: the other missing-pipe failures had the same stopped service. Unknown: why the service is stopped.

`Wait-Docker.ps1` requires the default context and the local named pipe, probes the engine up to 24 times at 5 second intervals, and at the third probe starts a stopped `Automatic` or `Manual` service once. It does not retry a build, pull, prune or test. It runs in the cold-proof step, in a step before the main image build and before each packaging build.

The cold-proof step and the step before the main image build call it through `Assert-DockerReady.ps1`. That script prints a `::warning::` when the service was stopped before the check and is running after it. With that warning, and on any `Wait-Docker.ps1` error on a GitHub-hosted runner, it prints up to 20 events each from the `docker` provider and from Service Control Manager entries about Docker since boot: time, event ID, level and provider name, with no message text. On an error it also prints the service state and start type, then rethrows the original error. A failed query prints only its error identifier. Each query runs in a job with a 30 second wait limit. Cleanup can add to it: when a job process hangs before it reports its ID, removing the job takes about 60 more seconds, so about 90 seconds per query and about 4.5 minutes for a failing check with three hung queries. The diagnostics are best effort. A runner that is not GitHub-hosted gets no diagnostics. The checks before the packaging builds do not report.

## Cold proof

The first PR attempt (or a manual run requesting `cold_cache`) must prove empty local image and build-cache inventories before pulling the pinned base, and both layers must download instead of reporting reuse. Cache cleanup is refused outside a stock GitHub-hosted Windows VM with an empty container inventory and a local Docker endpoint. `--no-cache` is always used for image builds; it does not prove a cold base pull by itself. Do not mark qualification complete until three consecutive full runs have executed all nine jobs and at least one has the cold receipt on every job. Link exact run/attempt URLs in the qualification PR.
