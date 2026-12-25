# Windows container CI starts a stopped Docker service

## What changed

The advisory Windows container workflow checks the Docker engine in the cold-cache step and before the main image build. One of these is the first Docker use of every job. On a GitHub-hosted VM it starts a stopped, enabled `docker` service once, and the job then shows a warning with recent Docker service events. If the engine stays unavailable, the job prints the service state and those events, then fails with the original error. Later steps do not start the service.

## Why

Observed: jobs failed with `failed to connect to the docker API at npipe` at their first Docker use. The jobs that waited for it did not recover. In one job the `docker` service was stopped, and a start recovered it. Inferred: the other failures of this kind had the same cause. Unknown: why the service is stopped.

## Migration and compatibility

No migration or breaking changes. Builds and tests are not retried.
