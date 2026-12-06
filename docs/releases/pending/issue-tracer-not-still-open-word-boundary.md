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

Corrections to the v7.205.28 notes: the open-marker fix did not move the
issue-tracer `metadata.version` from 3.0.3 to 3.0.4, because the 3.0.4 stamp
was already on main. A true discharge line that mentions "still open" as
history, such as `true at a.ts:4 (was still open in round 2)`, has failed since the v7.205.28 open-marker fix (not new in this change), but those notes did not say so; write it
as `true (path:line)`. In the CARRY ledger rule, a row under a Consult heading
is skipped only when it has fewer than six cells and its status cell does not
start with the word OPEN, CLOSED or REOPENED; every other row there is read as
a ledger row.
