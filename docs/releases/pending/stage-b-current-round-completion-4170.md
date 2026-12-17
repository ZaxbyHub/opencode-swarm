# Current-round background coder completions settle immediately on Stage-A-passed tasks

## What

The background coder completion path no longer refuses the CURRENT round's
completion as "late" when the task already passed Stage A in a prior round.
`ingestBackgroundStageBCompletion`'s state check now admits a completion whose
call is the durable workflow's OPEN coder dispatch: a new optional
`workflow.openCoderDispatchId` field in the task evidence, set to
`coder:<callID>` by a coder `dispatch_attempted` and admitted only on an exact
match. Any settlement of the round (`dispatch_no_mutation` or
`accepted_mutation`, foreground or background), `repair_idle`, and the terminal
transitions clear it; an id-less coder dispatch clears it as well. Every other
event carries it unchanged: a non-coder dispatch such as a critic verifier, a
Stage A pass, and gate evidence. So a newer round's dispatch, or a settlement
of this same call (including one the foreground already recorded), keeps the
existing "late" refusal. A verifier dispatched while the round is still
running, or a Stage A pass recorded before the completion is ingested (for
example after a transient first ingestion failure), does not.

The open round is tracked explicitly rather than read off the workflow tail.
`lastTransitionId` is carried forward by events that have no id of their own,
so after the foreground settled `coder:<callID>`, an id-less verifier dispatch
rebuilt a `dispatch_attempted` tail that still named the settled call. A
late completion of that call would then have been admitted and charged to the
retry budget a second time.

A retry of a completion this record already settled (for example after a
crash between the evidence write and the completion acknowledgement) is now
answered as already applied before the late check, so a settlement admitted
on a Stage-A-passed task is not later refused as late, left unconsumed and
reported as abandoned although the work had settled. An accepted retry
answered this way resets the in-memory session state to `coder_delegated`;
no durable event can have landed in between.

## Why

A re-dispatch onto a task that already passed Stage A legitimately holds
`pre_check_passed` while the new round is in flight — `dispatch_attempted`
does not rotate the state — and the old state-only check misclassified the
new round's completion as late, deferring the settlement of real, clean,
in-scope work. In the field (2026-12-13, task 3.24 round 2) the deferred
settlement took twelve minutes while `pre_check_batch` failed against the
unsettled mutation: the content-classified failures filed `stage_a_failed`,
collapsed the task to `rework_required`, and exhausted the retry budget —
escalation ladder, a critic_sounding_board round, two manual persistence
tools, and finally a user-authorized audited repair (issue #3389) for a round
whose content was green and double-verified throughout. The deferred
settlement only landed because the wedge's own damage had collapsed the state
to `rework_required`, which the check admits.

Settling at DONE rotates the generation immediately and correctly invalidates
the prior generation's Stage-A proof (issue #3422 semantics) — the exact flow
the state machine intends for a re-dispatch.

## Caveats

- The admission applies to background coders dispatched through the native
  2.3 background path, which records the coder dispatch on the durable
  workflow. A background coder on the legacy dialect (opted in through
  `hooks.background_subagents`) records no dispatch, so its completion keeps
  the previous state-only rule and can still be refused as late on a
  Stage-A-passed task.

- Evidence written before this release has no `openCoderDispatchId`. A round
  that was already dispatched when the plugin is upgraded is therefore not
  recognised as open, and its completion follows the previous state-only rule.
  An older plugin reading newer evidence drops the field, with the same
  fallback.
- The already-applied answer still reads the workflow tail. If an id-less
  event (for example a verifier dispatch) lands between a settlement and its
  retry, the answer misses it. An accepted retry is then refused by the
  generation pin. A no-mutation retry on an idle, `coder_delegated` or
  `rework_required` task passes the state rule and is charged to the retry
  budget a second time; this was already possible before this change and is
  unchanged by it.

- Complementary to #4166/#4167 (stale/error terminals with real work settled
  as `dispatch_no_mutation`): here the terminal is CLEAN `completed`, the work
  is in-scope, and the defect is the timing misclassification.
- The verdict-persistence loss for background plan-critic and
  critic_sounding_board dispatches observed in the same incident (the
  #2012/#2703 family) is a separate defect and NOT addressed here.
- The retry-accounting facets (stage_a_failed filings and rejected dispatches
  consuming budget) were wedge symptoms; with the settlement admitted at DONE
  they do not occur.
