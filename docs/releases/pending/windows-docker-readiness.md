# Windows container CI readiness

## What changed

Windows CI checks the local Docker engine before the test and packaging builds. It rejects non-default contexts. On GitHub-hosted runners it can start a stopped, enabled Docker service once.

Native and Windows container CI now record individual Bun test results. Windows tool preparation retries interrupted downloads and verifies the pinned digest before use.

## Why

The first build can start before the Docker named pipe exists. Reruns and main pushes need the readiness check even when the cold-cache step does not run.

Totals alone cannot show which tests ran or were skipped. An interrupted download can also stop a lane before tests start.

## Migration and compatibility

No migration or breaking changes. The check does not retry builds or tests. It fails if the local Windows engine remains unavailable.
