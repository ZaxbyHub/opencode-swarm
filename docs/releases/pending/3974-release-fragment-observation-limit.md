# `docs(release)`: correct the launch-observation limit in the mock-restore release notes

## Summary

- The release notes for release `7.205.19` (PR #3974, "state Bun's `mock.module`
  restore semantics in the test-authoring guidance") contain one sentence that
  overstates what the mutation batteries' file-binding control observes. The
  fragment behind those notes says:

  > "the child launches are counted at the subprocess boundary as well as through
  > the launch seam — so a runner that launched the pin for a rejected leg by
  > another route would still be seen."

  That is not what the control does. The control counts the child launches
  through the launch seam (`_internals.launch`) and at the seam below it
  (`_internals.spawn`), and those two seams are the only ones it can see. A
  runner that calls the imported `spawn` **directly** reaches the child without
  passing either counter, and is **not** observed — which is exactly what the
  control's own documentation says:

  > "A runner that calls the imported spawn DIRECTLY reaches the child without
  > passing either counter, and is NOT observed: that is the limit of this
  > observation, and it is stated rather than papered over."

  (`tests/helpers/mock-restore-file-binding.ts`.)

- **The corrected statement is the helper's own:** the launches are counted
  through the launch seam and at the seam below it, so a runner that reaches
  the child through either is seen; a runner that calls the imported `spawn`
  directly is not. The observable consequence of the limit is a wasted child
  in a temporary tree, never a wrong verdict: a rejected leg is rejected
  before it builds a scratch tree or launches the pin, whatever route a launch
  would have taken.

- This is an **erratum**, not a rewrite. The published notes of `7.205.19` and
  the fragment they were aggregated from are bound to each other by the
  release flow's own provenance binding, so neither is edited here: the
  correction ships as its own fragment, and readers of the `7.205.19` notes
  find it in the next release.

## Why

PR #3974's own feedback round closed the direct-spawn observation limit as a
disclosed item, and the pull request's body states the limit correctly. The
release fragment behind the notes did not: it asserted the opposite of the
limit. A reader of the release notes alone would have believed the rejected-leg
launch is always observed.

The same round found a second defect in the same area, fixed by this pull
request: the text pin that guards the guidance read its release fragment
straight out of `docs/releases/pending/`, so the pull request that materializes
release `7.205.19` deletes the file and the pin dies with `ENOENT` — which
made the `7.205.19` materialization pull request (#4003) red and the
`release-and-publish` pipeline red with it. The pin now resolves the fragment
consumption-aware: the pending file while it exists, and otherwise the release
manifest's claim of it.

## Migration steps

None. No behaviour, configuration or API changes.

## Breaking changes

None.

## Known caveats

- A test that reads a pending release fragment must resolve it
  consumption-aware. Issue #3855 charters the repository-wide
  consumption-aware resolver that every such suite should use; the narrow
  instance shipped here is the seam that resolver should absorb.
