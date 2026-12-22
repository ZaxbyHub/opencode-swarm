# Windows container CI readiness

## What changed

Windows CI checks the local Docker engine before the test and packaging builds. It rejects non-default contexts. On GitHub-hosted runners it can start a stopped, enabled Docker service once.

## Why

The first build can start before the Docker named pipe exists. Reruns and main pushes need the readiness check even when the cold-cache step does not run.

## Migration and compatibility

No migration or breaking changes. The check does not retry builds or tests. It fails if the local Windows engine remains unavailable.
