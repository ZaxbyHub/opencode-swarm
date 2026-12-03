# Stage B Gate Receipts: identical-content release-commit adoption

## What

A Stage B gate verdict (reviewer/test_engineer) is no longer silently lost when
the parent session commits the verified work between the gate's completion and
its settlement, and a genuinely dropped verdict is now parent-visible with its
reason and remedy.

## Why (field incident 2026-12-01)

The chronologically last gate — the test_engineer — races the architect's
release commit by construction: the architect waits for both gates and then
commits the exact uncommitted/untracked files the gates just verified. The
Stage B workspace freshness check compared the dispatch-time baseline against
the LIVE tree at settlement time, so the release commit's in-scope files read
as "in-scope committed change": the gate record flipped stale, the bounded
ingestion retries burned deterministically, and the gate receipt never landed.
Two consumer tasks (3.16.4, 3.16.5) each lost their TE receipt this way; the
architect learned of the loss only from `check_gate_status` missing_gates
(the pending closeout advisories never reached the session). The reviewer
never loses because it settles before the release commit exists; earlier
instances of the same mechanism (parallel Stage B dispatches losing verdict
bindings) match the same root cause.

## Fix

- `compareStageBWorkspace` now proves identical-content adoption per committed
  in-scope file: the file must have left the dirty set (a clean working-tree
  file IS the committed blob) and re-hashing it with the dispatch-time bounded
  scoped-dirty hasher must reproduce the dispatch-time changed-file identity
  byte-for-byte. A verbatim adoption moves the content's commit state only, so
  the verdict stays bound to the same bytes. Mixed or differing content,
  re-dirtied files, reverts, deletions, and unprovable identities keep the
  fail-closed stale verdict exactly as before.
- `captureScopedDirtyHashesSync` is exported for that replay and documented.
- The observer's pre-ingestion stale flip now publishes the freshness REASON
  and the re-dispatch remedy in the parent advisory instead of a bare
  `stale` outcome (one advisory per terminal event, eventId-keyed dedupe). The
  retryable ingestion arm persists its failure reason durably and ends in the
  visible `ingestion_commit`-failed give-up closeout; a second advisory there
  would be unwired — `putPendingBackgroundAdvisory` only persists an advisory
  whose eventId exactly matches the record's terminal eventId.

## Verification

- New suites: `stage-b-gate-adoption.test.ts` (7 unit scenarios: verbatim
  adoption, differing content, clean-file change, revert, empty untracked
  file, mixed commit, deletion) and `stage-b-gate-adoption-observer.test.ts`
  (end-to-end observer race: reviewer settles → release commit → TE settles —
  both gates record and the workflow reaches `tests_run`; a foreign-content
  commit still drops the TE verdict AND the parent session sees the advisory).
- Falsification proof: with the adoption arm disabled, exactly the four
  adoption assertions fail while every fail-closed assertion stays green.
