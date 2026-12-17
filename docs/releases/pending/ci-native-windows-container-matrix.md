# CI: Add a native Windows container matrix

Windows-applicable OpenCode Swarm test suites now have a dedicated workflow that builds and runs them in pinned Windows Server Core containers on standard GitHub-hosted Windows VMs. The workflow covers pull requests, merge groups, and pushes to main, including a provable cold-image path. Superseded pull-request runs are cancelled when new commits arrive. Existing platform jobs and their required checks are unchanged. No migration or public API changes are required.

Running the suites natively on Windows exposed a few shared runtime paths that needed Windows-safe behavior. These changes apply on every platform:

- **Lean Turbo evidence writes** (`src/turbo/lean/evidence.ts`): each write now creates an exclusive, fixed-length temporary file (`.tmp.<pid>.<ms>.<hex>.tmp`) in the evidence directory, syncs it to disk, then renames it into place. The rename retries briefly (about 385 ms at most) when Windows reports a transient lock. Temporary names no longer grow with the destination name. The temp shape is registered in the atomic-write residue grammar.
- **`plan.json` parse cache** (`src/plan/manager.ts`, `src/utils/swarm-artifact-cache.ts`): `loadPlan` passes the text it just read to the cache. A cached parse is reused only when its source text matches, so a same-size rewrite inside one file-timestamp tick can no longer return the previous plan. The cache still takes its stamp before it reads the file.
- **Language dispatch manifest-root cache** (`src/lang/dispatch.ts`): a cached project root is now revalidated by re-reading each directory listing on the upward path instead of comparing directory timestamps, so a manifest added without a timestamp change is detected.
- **Package smoke** (`scripts/package-smoke.mjs`): tarball extraction uses a relative archive name, which GNU tar on Windows needs. An opt-in `SWARM_PACKAGE_SMOKE_PROBE_WIN_X64=1` check verifies the packed Windows runner.

Test-suite changes: one receipt-containment case that replaces a locked directory now runs on POSIX only, and a new case covers the same in-lock check on every platform, Windows included. Test teardown removes junctions and symlinks before deleting temporary directories.
