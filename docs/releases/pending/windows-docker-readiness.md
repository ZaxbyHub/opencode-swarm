# Windows container CI readiness

## What changed

Windows CI checks the local Docker engine before the test and packaging builds. It rejects non-default contexts. On GitHub-hosted runners it can start a stopped, enabled Docker service once.

Native and Windows container CI now record individual Bun test results. Windows tool preparation retries interrupted downloads and verifies the pinned digest before use. CI now runs the offline Bun evidence, PowerShell grant readback and pinned-download tests on pull requests, merge groups and pushes to main.

Both lanes record the checkout, workflow attempt and Bun runtime. Windows rejects test names changed by decoding or redaction. A collector checks job logs and artifact bindings before an offline comparison against an independent test inventory. Older receipts without this evidence cannot establish coverage. See [Offline Bun evidence comparison](../../ci/compare-bun.md).

Native unit and integration reports now bind the final Bun summary to the diagnostic report even when stderr exceeds the capture limit. Test labels distinguish cases that used to share a name. Regenerate both lanes on the same revision before comparing results.

Windows unit jobs now install the same pinned ripgrep executable on the runner and in the container. The collector requires a successful ripgrep installation after checkout and before dependency installation on native Windows unit shards. Directory containment tests use junctions on Windows and directory symlinks elsewhere.

PlanSyncWorker constructor tests now run on all platforms. Watcher timing tests retain their Linux-only scope.

On Windows, test history writes now treat a permission error during lock acquisition as contention when the lock path is a directory. If the lock has just gone, they try again for about a quarter of a second. Other permission errors still surface.

The unit job grants the container user Modify access only on its fresh scratch directory and verifies the saved rule before launch. After confirming container removal, it deletes read-only Git objects and unlinks directory junctions without following them. Cleanup cannot turn a failed container exit into a pass.

The Windows checks lane now reads the tracked Bun test paths in one Git call before running checks. Git failures report the operation, timing and exit metadata without printing command output. The denial-redaction test checks a synthetic profile path without writing to the user’s home directory.

The Bun comparator requires distinct workflow runs with matching attempt numbers. Unit comparisons require the full platform scope and direct passes for both pinned native Bun tests. Strict comparison is the default. A reviewed unit-only `osPairs` plan can account for specific platform skips with required passes elsewhere. Paired coverage is reported separately.

When package evaluation does not finish, the smoke test reports which executors ran and up to 32 Git operation names and exit codes instead of dumping the full run. The completion and replay checks are unchanged.

## Why

The first build can start before the Docker named pipe exists. Reruns and main pushes need the readiness check even when the cold-cache step does not run.

Totals alone cannot show which tests ran or were skipped. An interrupted download can also stop a lane before tests start.

## Migration and compatibility

No migration or breaking changes. The check does not retry builds or tests. It fails if the local Windows engine remains unavailable.
