# Self-hosted CI keeps node_modules and skips the Mac cache hang

## What

Merge-queue jobs that run on a persistent self-hosted runner (`quality`, `memory-recall-regression`, `unit`, `coverage-shard`, `coverage`, `integration`, `package-check`, `security`), plus the `host-contract-check` workflow's `check` job on its schedule and manual dispatch, no longer let `actions/checkout` delete `node_modules`. Each of those jobs runs `git clean -ffdx -e /node_modules` instead. GitHub-hosted legs (pull requests, fresh VMs) are unchanged.

`node_modules` is wiped whenever `bun.lock` changes. The clean step compares `git hash-object bun.lock` with `node_modules/.bun-lock-hash` and removes `node_modules` on a mismatch or a missing marker. A "Record node_modules lockfile hash" step writes the marker only after `bun install --frozen-lockfile` succeeds. This is needed because `bun install --frozen-lockfile` neither restores edited files in `node_modules` nor prunes extraneous packages, so a dependency removed from `bun.lock` would otherwise stay resolvable and pass the gate.

Self-hosted macOS jobs skip `actions/cache` for the bun install cache. That applies to `memory-recall-regression`, and to `unit` when `UNIT_MAC_POOL` routes it to the Mac pool.

## Why

A default checkout clean deletes the install on every job. On a self-hosted Mac that measured about 55 seconds, and a cache restore on a laptop runner hung for 8 minutes because the disk already holds the files.
