# docs(skills): bounded plan-critic loop with a findings ledger, and cross-family item adjudication

The `issue-tracer` plan-critic loop (`references/critic-gate.md`, Revision
Rules) now keeps a findings ledger instead of a bare three-round cap (how the
loop escalates is described in `issue-tracer-escalation-ladder.md`):

- **Findings ledger.** `06a-findings-ledger.md` keeps one row per critic
  finding under a stable `PC-<n>` ID. Only BLOCKING and BOOKKEEPING findings
  block APPROVE. CARRY findings (real, but verifiable only against code) are
  discharged with a `path:line` in `08a`/`08b`, and the Phase 4.5 reviewer and
  Phase 4.6 final critic both receive and check the CARRY rows; an undischarged
  CARRY ID is NEEDS_REVISION.
- **Delta rounds.** Round 1 is a full review; later rounds judge whether each
  named ID closed and what the plan diff introduced.
- **Consult.** A consult-mode helper from a model family different from both
  the author and the plan critic classes open IDs (including `NOT_SHOWN`) from
  paths only, and never approves.
- The Phase 4.5/4.6 and post-approval loop bounds now consult a cross-family
  helper before escalating to the owner.

The final-critic template (`09-final-critic.md`) gains a `## CARRY discharge`
section: one line per CARRY ID with its discharging `path:line`, or NONE. The
`06a-findings-ledger.md` shape is documented in `references/evidence-artifacts.md`.
`trace-check.sh phase 4.6` gains the `final-carry-discharged` rule: every CARRY
row of the ledger (class cell starting with CARRY, case-insensitive; inside a
Consult section, a row with fewer than six cells whose status does not start
with the word OPEN, CLOSED or REOPENED is the helper's advisory output and is
skipped, while every other row is still read) needs a
line in that section naming its ID and a `path:line`, and a CARRY row without
a bare `PC-<n>` ID fails closed. Traces without a ledger, or with no CARRY
rows, are unaffected.

`swarm-pr-feedback` (`references/followup-dispositions.md`): ASK, follow-up,
Improvement, and enhancement items are adjudicated by an independent
cross-family adjudicator where the harness defines one; in that case the
ship-gate critic that gives the closeout verdict is never used for them.
