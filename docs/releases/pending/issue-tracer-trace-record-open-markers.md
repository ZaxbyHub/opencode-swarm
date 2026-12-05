# fix(issue-tracer): read "still open" and a trailing OPEN cell as open in phase 4.6

`trace-check.sh phase 4.6` rule `final-trace-record-discharged` fails a
TRACE_RECORD discharge line that marks its record open. Before this fix, "still
open" counted only when a `:`, `|` or `- ` followed it, and an `OPEN` cell
counted only when a closing `|` followed it. So `PC-3 still open, see
10-pr-body.md:12` and a row ending in `| OPEN` passed, although
`references/critic-gate.md` lists both as open markers. Both now fail, as do
`still open at` and `(still open):`. Lines that only mention an open count, a
reopened item, an `open-` path, prose ending in "no longer open", or the whole
words "not still open" still pass. A word that only ends in "not", as in
`cannot still open:`, does not exempt the line. A true line that mentions
"still open" as history, such as `true at a.ts:4 (was still open in round 2)`,
now fails; write the discharge as `true (path:line)`.

The pending release note for the CARRY ledger rule now describes the Consult
section the way the shared parser reads it. Under a Consult heading, a row with
fewer than six cells whose status cell does not start with the word OPEN,
CLOSED or REOPENED is the helper's advisory output and is skipped. Every other
row there is read as a ledger row.
