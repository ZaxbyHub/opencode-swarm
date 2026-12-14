# Windows container CI

This lane is additive to the existing Linux, macOS and Windows CI. It runs on PRs, merge groups and `main` pushes using the standard GitHub-hosted `windows-2022` runner. Each job builds and tests in a process-isolated Windows Server Core LTSC 2022 container inside the disposable VM; process isolation is **not** a security boundary for multi-tenant workloads on a shared Windows host. No images are published and no repository credentials are copied into the container.

| Lane | In-container commands |
| --- | --- |
| `unit-1`–`unit-6` | `bun.exe scripts/ci/windows-container/run-suite.ts unit N` |
| `integration` | `bun.exe scripts/ci/windows-container/run-suite.ts integration` |
| `checks` | `bun.exe scripts/ci/windows-container/run-suite.ts checks`; `node.exe --test` from `scripts/swarm-model`; the Node v2 startup, real v2 host and startup-latency smoke commands; `bun.exe run package:smoke` with the packed x64 runner probe |
| `rust` | `cargo.exe build --locked --release`; `cargo.exe test --locked --all-targets -- --nocapture`; `target/release/swarm-sandbox-runner.exe --probe` |

Bun jobs build the release plugin with the frozen lockfile. `run-suite.ts` uses the existing per-command repository validation authority and independently compares the unit and integration file inventories against tracked Git paths. No unit or integration files are filtered for Windows; platform predicates already in the tests remain unchanged, and native Linux-only behavior stays in its Linux gate. The `checks` lane also runs security, memory/retrieval regression, smoke and PHP validation commands from the same authority. The packaging smoke remains a separate command. Coverage measurement and the existing required CI contexts remain unchanged.

The base digest is pinned to a Server Core image on the same OS build family as the runner. `prepare-bun.ps1` verifies portable tool archive hashes; the image imports the pinned Pester module and the unit lane verifies the Pester-dependent case ran. `prepare-rust.ps1` stages the pinned Rust, approved installed MSVC and SDK version paths, and the Rust lockfile. The checks lane rebuilds the x64 executable, compares it byte-for-byte by SHA-256 with the installed npm tarball executable, and probes the installed copy. Package smoke still exercises normal consumer npm dependency resolution rather than substituting the build tree. Toolchain staging is not test execution. Require native build, test and probe results, not merely the job name or image creation. Bun receipts record pass/skip/todo counts; any platform or capability skip must be accounted for in the qualification evidence.

## Cold proof

The first PR attempt (or a manual run requesting `cold_cache`) must prove empty local image and build-cache inventories before pulling the pinned base, and both layers must download instead of reporting reuse. Cache cleanup is refused outside a stock GitHub-hosted Windows VM with an empty container inventory and a local Docker endpoint. `--no-cache` is always used for image builds; it does not prove a cold base pull by itself. Do not mark qualification complete until three consecutive full runs have executed all nine jobs and at least one has the cold receipt on every job. Link exact run/attempt URLs in the qualification PR.
