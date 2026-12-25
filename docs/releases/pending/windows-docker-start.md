# Windows container CI reports Docker service starts and readiness failures

## What changed

In the cold-cache step and the step before the main image build, the Windows container workflow now shows a warning with the service events since boot when it had to start the `docker` service. When the engine stays unavailable there, it shows the service state and those events, then fails with the original error.

## Why

The service was seen stopped on a hosted VM, and why it stops is unknown.

## Migration and compatibility

No migration or breaking changes. When and how the service is started does not change.
