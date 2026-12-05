# fix(issue-tracer): "not still open" exempts only the whole words in phase 4.6

`trace-check.sh phase 4.6` rule `final-trace-record-discharged` exempts a
TRACE_RECORD discharge line that says "not still open". The exemption did not
check for a word boundary, so a line such as `PC-3 cannot still open: a.ts:4`
was rewritten to "canresolved" and passed as discharged. The exemption now
applies only when "not" is a whole word, and that line fails as open again.

The pending notes for the open-marker and CARRY ledger rules are corrected.
The open-marker note no longer claims a skill version bump, because the 3.0.4
stamp was already on main. It now says that a true line mentioning "still
open" as history fails. The CARRY ledger note states which short Consult rows
are skipped.
