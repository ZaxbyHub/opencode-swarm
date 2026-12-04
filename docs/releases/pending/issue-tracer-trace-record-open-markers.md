# fix(issue-tracer): read "still open" and a trailing OPEN cell as open in phase 4.6

`trace-check.sh phase 4.6` rule `final-trace-record-discharged` fails a
TRACE_RECORD discharge line that marks its record open. Before this fix, "still
open" counted only when a `:`, `|` or `- ` followed it, and an `OPEN` cell
counted only when a closing `|` followed it. So `PC-3 still open, see
10-pr-body.md:12` and a row ending in `| OPEN` passed, although
`references/critic-gate.md` lists both as open markers. Both now fail, as do
`still open at` and `(still open):`. Lines that only mention an open count, a
reopened item, an `open-` path or prose ending in "no longer open" still pass.

The issue-tracer `metadata.version` moves from 3.0.3 to 3.0.4 in the canonical
`SKILL.md` and both adapter shims. The maintainer rule in
`references/install.md` requires this bump for any canonical content edit, and
the escalation-ladder change did not make it. A user-level copy at 3.0.3 now
reports as stale in the version handshake.

The pending release note for the CARRY ledger rule now describes the Consult
section the way the shared parser reads it. Short rows with no status under a
Consult heading are the helper's advisory output and are skipped. Ledger-shaped
rows there are still read.
