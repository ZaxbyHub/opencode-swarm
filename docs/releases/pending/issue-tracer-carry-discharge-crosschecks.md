# fix(skills): issue-tracer CARRY discharge cross-checks 06-critic-review.md and fails closed on parse errors

`trace-check.sh phase 4.6` closes gaps in the `final-carry-discharged` and
`final-trace-record-discharged` rules, where a trace could pass with an item
left undischarged:

- **Fail closed on parse errors.** The ledger is now read under `pipefail`. If
  the parse fails, the rule fails with "could not parse
  06a-findings-ledger.md" instead of treating the result as "no rows".
- **One ID per discharge line.** Each line under `## CARRY discharge` or
  `## TRACE_RECORD discharge` must name exactly one `PC-<n>` ID. A line naming
  two IDs discharges neither.
- **CARRY findings in `06-critic-review.md` are checked against the ledger:**
  - A trace with no `06a-findings-ledger.md` fails when a `06` line names a
    `PC-<n>` ID together with CARRY. So a round-1 APPROVE whose findings are
    all CARRY still has to record the ledger.
  - Every such ID needs a ledger row.
  - An ID whose latest `06` finding is CARRY needs a CARRY ledger row, so a
    reclassification has to update the row's class.
- **How the latest `06` class is read:**
  - It comes from one of these shapes:
    - a `PC-<n> | class | claim` row, with any leading list marker ignored;
    - the row's third cell, when the second cell is not a class word;
    - a `#### PC-<n> [CLASS]` heading.
  - Prose lines without a `|` are not read.
  - A class that starts with other words (`Phase 4.5 CARRY`) takes its first
    class word.
  - Any other mention of CARRY counts as CARRY, which fails closed.
  - A `06` file the rule cannot read or parse fails closed.

The `.agents` `swarm-pr-feedback` shim now lists the full adjudicator fallback
order from `references/followup-dispositions.md`. In a harness that defines no
cross-family adjudicator, the order includes the swarm's critic agent in a
fresh call. issue-tracer is now v3.0.5.
