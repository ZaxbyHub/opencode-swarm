# docs(skills): bounded plan-critic loop with a findings ledger, and cross-family item adjudication

The `issue-tracer` plan-critic loop (`references/critic-gate.md`, Revision
Rules) is now bounded by a findings ledger instead of a bare three-round cap:

- **Findings ledger.** `06a-findings-ledger.md` keeps one row per critic
  finding under a stable `PC-<n>` ID. Only BLOCKING and BOOKKEEPING findings
  block APPROVE. CARRY findings (real, but verifiable only against code) are
  discharged with a `path:line` in `08a`/`08b`, and the Phase 4.5 reviewer and
  Phase 4.6 final critic both receive and check the CARRY rows; an undischarged
  CARRY ID is NEEDS_REVISION.
- **Delta rounds.** Round 1 is a full review; later rounds judge whether each
  named ID closed and what the plan diff introduced.
- **Round-3 consult.** When round 3 is not APPROVE (or an ID stays open two
  rounds running), a consult-mode helper from a model family different from
  both the author and the plan critic classes every open ID (including
  `NOT_SHOWN`) from paths only, and never approves.
- **Owner escalation.** The owner picks (a) redesign, (b) a quoted waiver,
  (c) scope cut, or (d) one more round limited to named IDs. Each quoted answer
  authorizes one round; no answer means stop. A single round 4 may run under a
  bounded exception checked against the consult's recorded output. Round 6 is a
  hard stop.
- The Phase 4.5/4.6 and post-approval loop bounds now consult a cross-family
  helper before escalating, and each owner answer authorizes one more cycle.

The final-critic template (`09-final-critic.md`) gains a `## CARRY discharge`
section: one line per CARRY ID with its discharging `path:line`, or NONE. The
`06a-findings-ledger.md` shape is documented in `references/evidence-artifacts.md`.
`trace-check.sh phase 4.6` gains the `final-carry-discharged` rule: every CARRY
row of the ledger, in any section including `## Consult` (a consult's classes
bind), needs a line in that section naming its ID and a `path:line`. A
`PC-<n>` row is CARRY when its second cell starts with CARRY, or its third
cell does and the second is not another class word (case-insensitive; a class
word in the second cell with CARRY in the third fails closed), which covers the ledger shape and the critic's
`PC-<n> | class | claim` shape; rows may be indented with spaces or tabs and
may omit the leading pipe. A CARRY row without a bare `PC-<n>` ID (`PC-2 (r2)`,
a `-` or numbered bullet), or a class cell in either shape that mentions CARRY
but is not CARRY (`CARRY_FORWARD`, `CARRYOVER`, `BLOCKING, CARRY`), fails closed, as do a non-table line (a consult bullet, even one whose quote contains `|`) naming a `PC-<n>` ID and CARRY
(classes, consult output included, are recorded as table rows) and an
unreadable ledger; a discharge line must
name exactly one CARRY ID. The rule
checks shape only; the final critic judges whether the `path:line` discharges
the item. A trace with no ledger fails the rule when `06-critic-review.md`
names a `PC-<n>` ID together with CARRY, so a round-1 APPROVE whose findings
are all CARRY still records the ledger, and every `PC-<n>` ID on a `06` line
naming CARRY must have a ledger row, so the approving round's findings are
recorded too; an ID whose latest `06` finding is CARRY (the class is read
from a `PC-<n> | class | claim` row, from the third cell when the second is
not a class word, as in the ledger's `| PC-<n> | round | class |` shape, or
from a `#### PC-<n> [CLASS]` heading; prose bullets and other heading shapes
are not read; a class that starts
with other words, such as `Phase 4.5 CARRY` or `Phase 4.5 BLOCKING`, takes its first
class word, and any other mention of CARRY, `NOT CARRY` included, counts as CARRY) must be a CARRY row
of the ledger, so a later reclassification updates the row's class, and a
`06` file the rule cannot parse fails closed. issue-tracer is now v3.0.4. Traces with
no ledger and no CARRY finding, or with no CARRY rows, are unaffected.

`swarm-pr-feedback` (`references/followup-dispositions.md`): ASK, follow-up,
Improvement, and enhancement items are adjudicated by an independent
cross-family adjudicator where the harness defines one; in that case the
ship-gate critic that gives the closeout verdict is never used for them.
