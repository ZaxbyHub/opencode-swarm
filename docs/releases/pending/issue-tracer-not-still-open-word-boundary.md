# fix(issue-tracer): "not still open" exemption requires "not" to start a word in phase 4.6

`trace-check.sh phase 4.6` rule `final-trace-record-discharged` exempts a
TRACE_RECORD discharge line that says "not still open". The exemption did not
check for a word boundary, so a line such as `PC-3 cannot still open: a.ts:4`
was rewritten to "canresolved" and passed as discharged. The exemption now
applies only when "not" starts a word: a "not" after a letter, digit or hyphen
(`cannot`, `1not`, `do-not`) or after "can" (`can not`, `can-not`) does not
exempt the line, and those lines fail as open.

The same rule now also reads two more shapes as open: a status field that says
open in any case (`Status: OPEN`, `status: open`), and the upper-case word
`OPEN` anywhere in the line (`OPEN, see a.ts:4`, `OPEN (see a.ts:4)`). Before
this, both passed when the line also cited a `path:line`. Lower-case prose such
as "no longer open" or "reopened", and words such as `REOPENED`, `OPEN-SOURCE`
or `status: opened`, still pass, as do tokens where a digit touches the word
(`OPEN3`, `ID1OPEN`, `status: open123`). Any other upper-case `OPEN` in a true line,
such as `Status: CLOSED (was OPEN)` or an enum name, now fails too; write the
discharge as `true (path:line)` without it.

The v7.205.28 release notes for the open-marker and CARRY ledger rules are
corrected. The open-marker note no longer claims a skill version bump, because the 3.0.4
stamp was already on main. It now says that a true line mentioning "still
open" as history fails. The CARRY ledger note states which short Consult rows
are skipped.
