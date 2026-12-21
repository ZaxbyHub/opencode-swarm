# feat(skills): issue-tracer 3.2.0 makes the plan-critic loop converge

A forensic review of one issue-tracer trace (34 plan-critic rounds, 8 APPROVEs)
showed four gaps: no stated bar for "this check is good enough", an APPROVE
that an execution outcome could restart, an escalation ladder that nothing
enforced, and no cost picture for the owner. Protocol and skill version
`3.2.0` close them. The text lives in `references/critic-gate.md`,
`references/acceptance-checks.md`, `references/evidence-artifacts.md`,
`references/phase-0-setup.md` and `references/phase-1-intake.md`; the checks
live in `.opencode/skills/issue-tracer/scripts/trace-check.sh` and the new
`.opencode/skills/issue-tracer/scripts/record-round.sh`.

## What changed

- **Check-adequacy bar.** A finding on a check's adequacy is BLOCKING only
  when the check gives a wrong verdict on the tree under review or on a named
  control, or when a named single-edit mutant survives it. A suite or input
  built only to evade the check is CARRY, discharged by the Phase 4.5
  reviewer, who applies the named-mutation rule to it. The bar binds the plan
  critic and every check-amendment ruling, and is carried by the dispatch
  template and by new Required Critic Question 18.
- **APPROVE is final.** At owner approval the orchestrator stamps
  `plan-approved-round` and `plan-approved-sha256` in `state.md`; in phases
  4, 4.5 and 4.6, a `3.2.0` trace with `07-approved-plan.md` and a missing or
  malformed stamp fails `plan-frozen`. Execution
  outcomes and check amendments go to a new `07a-execution-log.md`
  (`## Amendment A<n>`, one `ruling:` line per ruling, a `consult:` line after
  three rulings without an APPROVE, then the owner decides). Rule
  `amendment-cycles` checks the ruling shape, distinct amendment headings,
  that the dispatch type is not general, general-purpose, explore or Explore,
  and the `consult:` line before a fourth ruling; the owner
  decision and that every amendment ends in an APPROVE are human-enforced.
  Only a recorded design amendment opens another plan round.
- **The ladder is enforced.** Each round's raw reply is kept as
  `06-critic-review-round<K>.md` (the live file holds the latest). The
  `progress:` line gains `blocking_checks=<list>`; the label is computed from
  each round's own reply. A check that holds BLOCKING findings three rounds
  running makes the round STALLED and the consult must answer `approach:` and
  `residual:`. Rounds past the round-12 breaker need an
  `owner-grant: rounds=<a>-<b> option=<a|b|c|d> ask=<id> quote="..."` line
  (at most four rounds each), and each grant quote must appear in the PR body
  under the new `## Owner grants` heading.
- **Owner page.** `trace-check.sh ladder --slug <slug> [--reply <path>]`
  prints the cost picture. The owner page starts with that output, lists all
  five options, and from the second breaker never recommends (d). An
  option-(d) answer states a number of rounds. The breaker re-arms at the last
  round covered by any recorded owner grant (options a-d). Option (e) grants
  no round: an (e) answer at the breaker leaves the next round unauthorized
  until the owner answers (a), (b), (c) or (d).
- **Runtime oracles and NEW-SURFACE rows.** A runtime oracle inside a check
  follows the attributed-kill rule, has a boundary control, and states its
  residual. A NEW-SURFACE row's revert probe is saved as
  `repro/<check>.revert.log` and recorded as `revert-probe: RED ...`.
- **Generated round records.** `bash
  .opencode/skills/issue-tracer/scripts/record-round.sh --slug <slug> --reply
  <path>` archives the previous reply, writes the new live file, and appends
  the progress line and computed label. It exits 2, writing nothing, when a
  consult, an approach answer or a grant is missing or the round history is
  incomplete. `05-fix-plan.md` is a current-state document (superseded text goes
  to `repro/plan-snapshots/`), and `trace-check.sh phase 3` warns when it
  passes 150000 bytes.
- **Intake scope rules.** One trace per PR; re-run Phase 1 when the live
  issue's acceptance contract changes; list wall-clock-dependent tests and
  their expiry dates at base selection; a committed check fixture has one
  owning commit.
- Every rule worded "protocol `3.1.0`" now reads "protocol `3.1.0` and
  later", in issue-tracer, `orchestrating-subagents` (both trees) and `swarm`.

## Compatibility and migration

The new FAIL rules (`plan-rounds-complete`, `plan-progress-state`,
`plan-consult-recorded`, `plan-breaker-grant`, `plan-consult-approach`,
`plan-frozen`, `plan-round-after-approval`, `amendment-cycles`,
`new-surface-revert-probe`, `pr-owner-grants`) apply only to traces that
carry `protocol: 3.2.0`, which
`.opencode/skills/issue-tracer/scripts/trace-init.sh` now stamps. On `3.1.0` and
`3.0.0` traces they print `WARN` or do not run, so no existing trace changes
from pass to fail. Upgrading a trace to `3.2.0` after Phase 3 is unsupported
(its earlier rounds have no archive files). A trace whose earlier rounds ran
under another slug records `rounds-carried: <n> from <slug>` (and
`consults-carried`) and starts a fresh findings ledger. `metadata.version` is
`3.2.0` in the canonical skill and both adapter shims.

Rollback: set `protocol: 3.1.0` in each `3.2.0` trace's `state.md`, record the
`rollback-downgrade:` line, then revert (`references/install.md`, "Rollback of
protocol 3.2.0").

## Owner actions after merge

The repository cannot change files outside it. After merge:

1. Apply the two lines in `references/install.md` ("Host plan-critic
   prompts") to the host-level plan-critic agent prompt. Until then, the plan
   critic gets the adequacy bar and the `blocking_checks=` field only from the
   dispatch template.
2. Reconcile each user-level `issue-tracer` copy to `3.2.0` with the
   reconcile procedure in `references/install.md`
   (`trace-check.sh handshake` reports a stale copy).

## Known caveats

- The validator cannot prove an owner-grant quote is the owner's; the PR-body
  heading makes each grant visible, not authenticated.
- `blocking_checks=` and the per-round finding lines are written by the plan
  critic; an omitted check id or finding line defeats the check-age rule or
  the open set. They are not cross-checked against prose.
- `plan-frozen` binds `07-approved-plan.md` to a hash the orchestrator can
  edit; it stops drift by habit, not a deliberate restamp.
- Enforcement is after the fact: `record-round.sh` refuses the next round on a
  missing consult or grant only when the orchestrator uses it.
- A downgrade from `3.2.0` to `3.1.0` in `state.md` is not detected; the
  plan-loop rules then only warn or do not run.
- `plan-approved-round` is checked only to be a positive number no higher than
  the highest plan-critic round, not to name an APPROVE round.
- The `open=<n>` count is written by the critic and is not reconciled with the
  open set computed from the finding lines.
- `progress:`, finding, `consult:` and `owner-grant:` lines are read without
  skipping fenced code blocks, so a line inside a fence counts.
- The consult rules check that a section or line is present; the date and the
  approach verdict are not judged.
- `rounds-carried` and `consults-carried` are declared by the orchestrator, the
  named earlier slug is not resolved, and a carried consult counts toward the
  round-6 consult.
- `record-round.sh` is not atomic. A kill between its steps can leave an
  archive without the new live round, or the new live round without its
  `## Progress` line; a rerun then refuses, and the missing step is finished
  by hand.
- `new-surface-revert-probe` checks the `revert-probe:` line and that the log
  exists, not that the log shows a RED run.
- Stray round archives above the live round, a very large `rounds-carried`
  value, and NUL or byte-order-mark bytes in trace files are not validated.
