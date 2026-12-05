# fix(issue-tracer): "not still open" exemption requires "not" to start a word in phase 4.6

`trace-check.sh phase 4.6` rule `final-trace-record-discharged` exempts a
TRACE_RECORD discharge line that says "not still open". The exemption did not
check for a word boundary, so a line such as `PC-3 cannot still open: a.ts:4`
was rewritten to "canresolved" and passed as discharged. The exemption now
applies only when "not" starts a word: a "not" after a letter, digit or hyphen
(`cannot`, `1not`, `do-not`) or after "can" (`can not`, `can-not`) does not
exempt the line, and those lines fail as open.

The pending notes for the open-marker and CARRY ledger rules are corrected.
The open-marker note no longer claims a skill version bump, because the 3.0.4
stamp was already on main. It now says that a true line mentioning "still
open" as history fails. The CARRY ledger note states which short Consult rows
are skipped.
