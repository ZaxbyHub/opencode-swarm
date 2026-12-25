# Windows container CI reports Docker service starts and readiness failures

## What changed

In the cold-cache step and the step before the main image build, the Windows container workflow now shows a warning when the `docker` service was stopped before the check and is running after it. On any `Wait-Docker.ps1` error on a GitHub-hosted runner it also shows the service state, then fails with the original error. Both cases list Docker service events since boot: time, event ID, level and provider name. Each diagnostic query is limited to 30 seconds.

## Why

The service was seen stopped on a hosted VM, and why it stops is unknown.

## Migration and compatibility

No migration or breaking changes. When and how the service is started does not change.
