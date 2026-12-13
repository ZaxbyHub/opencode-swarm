# Self-hosted CI keeps node_modules and skips the Mac cache hang

## What

Merge-queue jobs that can land on a persistent runner no longer let `actions/checkout` delete `node_modules`. Each of those jobs runs `git clean -ffdx -e node_modules` instead. Self-hosted macOS jobs skip `actions/cache`, which was restoring into a per-job temp directory and hanging.

## Why

A default checkout clean deletes the install on every job. On a self-hosted Mac that measured about 55 seconds, and a cache restore on a laptop runner hung for 8 minutes because the disk already holds the files.
