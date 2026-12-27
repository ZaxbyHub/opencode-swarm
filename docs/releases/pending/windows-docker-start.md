# Windows container CI reports Docker service starts and readiness failures

## What changed

In the cold-cache step and the step before the main image build, the Windows container workflow now shows a warning when the check had to start the stopped `docker` service and the engine then became ready. On any `Wait-Docker.ps1` error on a GitHub-hosted runner it also shows the service state, then fails with the original error. Both cases list Docker service events since boot: time, event ID, level and provider name. With the warning, only events before the start are listed. Each diagnostic query waits at most 30 seconds. Removing a job can take about 60 more seconds, for example when its process hangs before it reports its ID: about 90 seconds per query, and about 3 minutes for a failing check where both removals are slow.

## Why

The service was seen stopped on a hosted VM, and why it stops is unknown.

## Migration and compatibility

No migration or breaking changes. When and how the service is started does not change.
