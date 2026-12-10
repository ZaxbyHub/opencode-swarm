# openspec/

This tree is a historical record of OpenSpec change artifacts for work that landed in this repository. It is not an active spec source.

- Completed changes live under `changes/archive/<date>-<id>/`. Their deltas are intentionally not promoted into `specs/`, because any spec there, or any non-archived change under `changes/`, makes the repository root resolve as an active OpenSpec effective spec. That changes preflight requirement coverage, the drift gate and `/swarm sdd status` when run from the root.
- `tests/unit/sdd/repo-root-not-active-openspec.test.ts` enforces this.
- Because nothing is active, `/swarm sdd status` at the root reports that `openspec/` contains no specs or active changes. That is expected.
