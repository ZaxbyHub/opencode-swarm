# docs(skills): issue-tracer plan-critic escalation ladder, TRACE_RECORD findings, and mechanical progress checks

The `issue-tracer` plan-critic loop (`references/critic-gate.md`, Revision
Rules) no longer stops for the owner every round after a round-3 consult.
The round-3 consult, the round-4 exception, and the round-6 hard stop are
replaced by an escalation ladder that tries other agents first:

- **Progress check.** From round 2 on, the plan critic starts its findings
  with a `progress:` line (closed, narrowed, widened, reopened, new,
  new-on-unchanged IDs and the open count). The orchestrator copies it under
  `## Progress` in `06a-findings-ledger.md`. A round is CONVERGING or
  STALLED; a one-in, one-out treadmill is STALLED.
- **Escalation ladder.** A CONVERGING loop keeps running with no owner
  question. A STALLED loop (or round 6 with no consult yet) gets one consult
  from a model family different from the author and the plan critic. Its
  evidence on disputed IDs goes back to the critic as a required response.
  The owner is asked only for a decision the consult confirms is the owner's,
  two stalls in a row on consulted IDs, a dispute neither side can settle by
  experiment, or the round-12 breaker. The owner options are (a) redesign,
  (b) waiver, (c) scope cut, (d) up to four more rounds, (e) answer the
  question asked.
- **Class ownership.** Only the critic writes a ledger row's class; consult
  classes are routing input recorded under `## Consult (round N)`.
- **TRACE_RECORD findings.** A finding whose only subject is the trace's own
  records (the draft PR body, the ledger, `state.md`, the round records, or a
  script that only checks those) is TRACE_RECORD. It does not block plan
  APPROVE or count as progress, but the Phase 4.6 final critic checks each one
  under a new `## TRACE_RECORD discharge` section. Phase 5 re-reads
  `10-pr-body.md` against those rows before publishing.
- The Phase 4.5/4.6 loop bounds now apply a READ or EXPERIMENT consult unblock
  for one more cycle before asking the owner; each owner answer then
  authorizes up to two more cycles.

`trace-check.sh` enforces three of these rules:

- `phase 3`, rule `plan-owner-line`: every `## Round N` in
  `06-critic-review.md` needs a non-empty `OWNER:` line: a question for the
  owner, or `OWNER: None`. Step 0a of the ladder routes only a real question
  (never `OWNER: None`), and only to a consult first.
- `phase 3`, rule `plan-progress-recorded`: every `## Round N` (N of 2 or
  more) in `06-critic-review.md` needs a `progress:` line, copied verbatim
  under `## Progress` in `06a-findings-ledger.md`.
- `phase 4.6`, rule `final-trace-record-discharged`: every TRACE_RECORD row
  of the ledger needs a line in `## TRACE_RECORD discharge` naming its ID and
  a `path:line`, and the line must not mark it open (`open:`, an `OPEN`
  cell, `still open`, or `not true`; emphasis is ignored). It reads the ledger
  the same way as `final-carry-discharged`.

Both ledger rules now tell ledger rows from consult output by shape: a row
with six or more cells, or a status cell (OPEN, CLOSED or REOPENED), is
always read, and only shorter rows without a status inside a `Consult`
section are skipped. Before, every row from a
`## Consult` heading to the next `## ` heading was skipped, so ledger rows
appended after a consult under a `###` heading or no heading, and indented
rows, were never read and an undischarged CARRY row could pass phase 4.6.

`plan-progress-recorded` does not affect traces whose plan critic approved
in round 1, and `final-trace-record-discharged` does not affect ledgers with
no TRACE_RECORD rows. `plan-owner-line` checks every round, round 1
included. A trace with no `06a-findings-ledger.md` predates the ledger, so
both phase 3 rules only WARN for it. Once a trace has a ledger, phase 3
fails for any round with no `OWNER:` line, and for any round 2+ whose
`progress:` line was not copied. That includes a round-1 approval that kept
a ledger, and a trace that was already mid-loop when this change landed.
A new trace approved in round 1 with no findings has no ledger either, so a
missing `OWNER:` line there only gets the WARN. `plan-owner-line` ignores
lines inside code fences, and lines under a `## Round N <suffix>` heading
that is not a round, such as `## Round 1 responses`, up to the next `## `
heading. An `OWNER:` line under any other heading still counts. A fence
opens on ```` ``` ```` or `~~~` indented at most three spaces (a backtick
opener whose info string holds a backtick is inline code, not a fence) and
closes only on the same character, at least as long, with nothing after it
but whitespace. An
unclosed fence, or a `## Round N` heading inside a fence, fails the rule.
All phase 3 round rules accept a round heading with trailing whitespace.
