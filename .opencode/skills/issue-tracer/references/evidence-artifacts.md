# Evidence Artifacts

Use these templates to keep the investigation auditable and resumable. In compact mode each template may be a clearly-headed in-thread block with the identical required content - the storage changes, the required content does not. Every heading shown here is what `trace-check.sh` looks for; do not rename or drop one.

## `state.md`

Seeded by `trace-init.sh`, updated by the agent at phase boundaries, validated (never mutated) by `trace-check.sh`. Thirteen fixed `key: value` lines in this exact order, then the optional `gate-types:` line (seeded as a comment), then a `## Gates` table:

```markdown
# Trace State: <slug>
protocol: 3.2.0
phase: <0|1|2|2.5|3|4|4.2|4.5|4.6|5|5.1|closed>
tier: <S|M|L|unset>
classification: <unset|VALID|AMBIGUOUS|ALREADY_FIXED|NOT_A_BUG|FEATURE>
base-ref: <origin/main or other upstream ref, or unset>
base-sha: <40-hex or unset>
freshness: <synced|behind:<n>|fetch-failed:<reason>|user-override:"<quoted user text>"|unset>
phase0-tree-id: <40-hex or unset>
checkpoint-tree-id: <40-hex or unset>
handshake: <MATCH|SHIM|STALE:<path>|ABSENT|unset>
tools: <comma list, e.g. graphify,zvec_grep,gh,subagents,claude-cli,codex-cli or none; plus exactly one claim entry: session=<token> or claim: not_applicable (<reason, no commas>)>
merge: <AWAITING_USER_APPROVAL|APPROVED:<pr-head-sha>|MERGED|not-applicable>
next-action: <free text, one line>
<!-- gate-types: plan-critic=<type> implementation-review=<type> final-critic=<type> -->

## Gates
| gate | verdict | reviewed-commit | tree-id | artifact |
|---|---|---|---|---|
```

Gate rows (`plan-critic`, `implementation-review`, `final-critic`, `merge-approval`) are appended, never edited. For `06-critic-review.md`, `08b-implementation-review.md`, and `09-final-critic.md`, the `## Reviewed SHA / diff hash` section records `reviewed-commit: <40-hex>` and `tree-id: <40-hex>`; identity rebinding is scoped to this section, preserving earlier review-round records. `10-pr-body.md` has no Reviewed section, so its unique `PR head:` line is rebound in the whole file; under protocol `3.1.0` and later, the orchestrator adds exactly one `dispatch: subagent_type=<type> invocation=<id>` line in the Reviewed section (the validator requires exactly one valid record there; placing it immediately after `tree-id:` is the convention). The dispatched agent never writes this line. A gate under protocol `3.1.0` and later requires exactly one valid record whose type is not deny-listed AND (the gate's mapped type OR any other type with a valid `## Delegation failure` disclosure). The mapped types come from the optional `gate-types: plan-critic=<type> implementation-review=<type> final-critic=<type>` line (format and rule `state-gate-types` in `references/phase-0-setup.md`) or, without it, the defaults (in ZCode, `swarm-plan-critic`, `swarm-reviewer`, `swarm-critic`); `general`, `general-purpose`, `explore`, and `Explore` are never gate types, disclosed or not. The `08b` and `09` invocation ids must differ (rule `dispatch-distinct`). Under `3.1.0` and later, the Reviewed section of `06-critic-review.md` also carries exactly one orchestrator-written `gate-types:` binding line, the `state.md` value verbatim or `absent`; phases 3, 4.5, and 4.6 and `release-review` compare it with `state.md` (rule `gate-types-binding`, **Tamper rule** in `references/phase-0-setup.md`). Protocol `3.0.0` emits `WARN dispatch-record: not enforced (protocol 3.0.0)` and enforces no dispatch record; self-pass is available only to `3.0.0` traces.

Four optional lines follow the `next-action:` line when they apply. `plan-approved-round: <N>` and `plan-approved-sha256: <64 lowercase hex>` are written by the orchestrator at owner approval of the plan: N is the round that approved, and the hash is the sha256 of `07-approved-plan.md` (rules `plan-frozen` and `plan-round-after-approval`, protocol `3.2.0`; see `references/critic-gate.md`, **After APPROVE**). On a `3.2.0` trace both stamps are required in phases 4, 4.5 and 4.6 once `07-approved-plan.md` exists. `rounds-carried: <n> from <slug>` records that n plan-critic rounds ran under an earlier slug for the same issue number, and `consults-carried: <comma list of round numbers> from <slug>` records the consult rounds that ran there; the round archive and the consult conditions then count from those values. A trace with `rounds-carried` starts a fresh findings ledger: finding IDs restart at PC-1 in the new trace.

### Rebind rows (post-approval head drift)

When a gate's approval row binds a head that has since moved (typically the `plan-critic` row, approved at the pre-implementation head before implementation commits land), `trace-check.sh rebind --gate <plan-critic|implementation-review|final-critic> --reason <text> --slug <slug>` validates the drift and **prints** the rebind row (the validator stays read-only - the caller appends it to the `## Gates` table verbatim):

```text
| plan-critic | APPROVE | <new-head> | <new-tree> | 06-critic-review.md rebind(<reason>) |
```

Rebind rows are append-only like every gate row; the original approval row is never edited or removed, and the printed row is the only sanctioned shape (an `APPROVE` verdict with a `rebind(<reason>)` marker appended to the original artifact cell). A rebind is bookkeeping for head drift, **not a re-approval**: it is valid only while the artifact the critic reviewed (the plan) is unchanged. If the plan, its assumptions, or the reviewed artifact changed, do not rebind - run a fresh critic round and record it in `06b-critic-recheck.md` (or the 09b delta artifact for the implementation/final gates) instead; phase 3's `artifact_identity_matches_gate_or_rebind` accepts the chain (historical APPROVE row matching the artifact's identity pair + a rebind-marked row binding the current head) and phases 4.5/4.6 keep the strict check, so those gates still require a fresh delta artifact when they drift.

The rebind row is the explicit, recorded form of what used to be disclosed as prose next to the two known FAILs (`gate-plan-critic` + `artifact-identity-plan-critic`) that a post-implementation phase-3 re-sweep produced.

## `01-issue-summary.md`

```markdown
# Issue Summary

## Source
- Issue: [URL or user-provided text]
- Repo: [owner/repo or local path]
- Labels: [labels]
- State: [open/closed/unknown]

## Observed Behavior
[What actually happens. Include exact errors and stack traces.]

## Expected Behavior
[What should happen.]

## Reproduction Steps
1. [Step]
2. [Step]

## Environment
- Runtime:
- OS/platform:
- Browser/device:
- Feature flags/config:
- External services:

## Acceptance Criteria
- [ ] AC1: [Measurable behavior]
- [ ] AC2: [Measurable behavior]

## Classification
[One of VALID, AMBIGUOUS, ALREADY_FIXED, NOT_A_BUG, FEATURE, with evidence. Must match state.md's `classification:` field.]

## Related Issues
- [Sibling issue/PR - title terms, error strings, or touched paths that connect it]

## Ambiguities
- [Question or missing input]
```

## `02-reproduction.md`

```markdown
# Reproduction Evidence

## Commands Tried

### Attempt 1
- Command:
- Exit code: [N]
- Result: CONFIRMED / NOT REPRODUCED / BLOCKED

```text
[Exact output]
```

## Minimal Reproduction
- Test/script/checklist:
- Why it matches the reported issue:

## Reproduction Verdict
[Confirmed, blocked, or non-reproducible with reason.]

## Fixing Change
[ALREADY_FIXED classification only: the specific commit/PR that fixed it, identified via the timeline API, `git log -S`/`-G`, or `git bisect`.]

## Acceptance checks

(Appended at Phase 2.5, after localization.)

| AC | class | check | argv | expect | pre-fix | post-fix | notes |
|---|---|---|---|---|---|---|---|
| AC1 | DISCRIMINATING / PRESERVING / NEW-SURFACE / NON-EXECUTABLE | C1 or DOCS_ONLY/HOST_ONLY/PRODUCT_DECISION/EXTERNAL_SERVICE_UNAVAILABLE | `<command>` or `-` | `<regex>` or `-` | RED / GREEN / ERROR / `-` | GREEN or `pending` | [substitute evidence path or free text] |

The table splits each row on `|`, so the `argv` cell must never contain a literal `|` (for example a shell pipeline). If a check needs a pipeline, write it as a small script under `repro/` and put the script's path/invocation in `argv` instead of the raw pipeline. Rows must have exactly ten pipe-separated fields, including the leading and trailing delimiters; missing a final delimiter is malformed just like an extra delimiter. The parser accepts LF and CRLF line endings by stripping only each record's terminal CR, while embedded C0/DEL control bytes in any cell are rejected before diagnostics. `trace-check.sh` reports the row shape/control failure without interpolating the untrusted cell.

## Red checkpoint
manifest: repro/checkpoint.manifest
checkpoint-tree-id: <40-hex>
```

## External checkpoint anchor

After the final Phase-2.5 checkpoint and before production edits, the implementation owner runs `repro-check.sh anchor --slug <slug>` and publishes the exact one-line receipt in an external, reviewer-visible issue or PR conversation. This publication and its timing are a human-enforced gate; the local validator cannot attest to either. The receipt has no secrets or source content:

```text
issue-tracer-checkpoint-v1 slug=<slug> manifest=<40-hex manifest blob> semantics=<40-hex acceptance-table digest> tree=<40-hex checkpoint-tree-id>
```

Record the publication URL or conversation identifier and a verbatim discovery copy in the trace, but never treat that local copy as authority. The owner must not regenerate the receipt after implementation begins. Independent reviewers verify the externally copied literal with `repro-check.sh verify-anchor --slug <slug> --receipt '<literal>'`; verification uses the no-filter manifest digest, the ordered acceptance-table semantic digest, and the `checkpoint-tree-id` recorded in `state.md`, not the live working-tree tree. Any malformed, stale, in-place-edited, semantic-table-edited, or delete-and-refrozen manifest fails closed. A byte-identical refreeze is intentionally accepted.

Receipts emitted before the `semantics=` field was introduced are not
compatible with this schema and are rejected as malformed. No migration is
provided: an old receipt cannot prove that the acceptance table was frozen,
so a pre-implementation trace must be rechecked and re-anchored, while a
trace already under implementation must not silently regenerate its anchor.

## `03-localization-log.md`

```markdown
# Localization Log

## Active Hypotheses

### H1: [Hypothesis]
- Status: active / confirmed / ruled_out / inconclusive
- Suspected file/symbol:
- Evidence for:
- Evidence against:
- Commands/tests:
- Verdict:

## Files Read
- `path/file.ext:lines` - [why read] - [what was learned]

## Searches Run
- `<search pattern>` - [result]

## Tests/Commands Run
- `command` - PASS/FAIL/BLOCKED - [meaning]

## Ruled-Out Paths
- [Path] - [why ruled out]
```

## `04-root-cause.md`

```markdown
# Root Cause

## Summary
[What failed, where, and why.]

## Exact Location
- File:
- Symbol:
- Lines:

## Broken Contract
[Invariant or behavioral contract violated.]

## Triggering Conditions
[Inputs/state/environment required.]

## Evidence Chain
1. [Symptom]
2. [Code evidence]
3. [Command/test evidence]
4. [Ruled-out alternatives]

## Confidence
[0-100% with reason. Below 90%, return to localization with a NAMED missing-evidence target instead of guessing. If two hypotheses remain equally supported after a second pass, escalate to the user.]
```

## `05-fix-plan.md`

```markdown
# Fix Plan

## Issue
[Short summary.]

## Root Cause
[From 04-root-cause.md.]

## Candidate Fixes
| Candidate | Approach | Files | Pros | Cons | Verdict |
|---|---|---|---|---|---|
| A | [Minimal guard/logic/config/state/API fix] | [files] | [pros] | [cons] | selected/rejected |

## Selected Fix
[Exact behavioral change and why it is necessary and sufficient.]

## Files Expected to Change
- `path/file.ext` - [exact reason]

## Impact Analysis
- Callers/importers:
- Tests/fixtures:
- Config/docs:
- API/UI/CLI:
- Persistence/migrations:
- Security/privacy:
- Concurrency/idempotency:

## Anticipated Defect-Class Sweep (Phase 4.2)
- Pattern statement (draft):
- Search predicates (draft):
- Guardrail rung intended:

## Edge Cases
- [edge] - covered by [test/check]

## Test Plan
1. [Failing regression test]
2. [Impacted suite]
3. [Lint/type/build/security checks]

## Unwired Functionality Checklist
- [ ] Entry point reaches new/changed logic.
- [ ] All callers use the updated contract correctly.
- [ ] Error path is observable and handled.
- [ ] No new branch lacks tests or manual verification.
- [ ] Documentation/comments match actual behavior.

## Risk and Rollback
- Risk:
- Rollback:

## Critic Status
- Critic verdict:
- Required revisions:
```

## `06-critic-review.md`

Use `references/critic-gate.md` (Plan Critic section). The `## Reviewed SHA / diff hash` section records `reviewed-commit: <40-hex>` and `tree-id: <40-hex>`; under protocol `3.1.0` and later, the orchestrator writes the dispatch record from its own dispatch call and the `gate-types:` binding line from `state.md` in the Reviewed section (rules: see the gate-row paragraph above). The artifact also records a verdict and `## Acceptance criteria evidence`; every criterion ID must appear as a whole token in that section, ending at the next `## ` heading. A longer criterion ID or a match in a later section does not count. It also records `## Round N` per revision cycle, and `## Check replay`. Under protocol `3.2.0`, the live `06-critic-review.md` holds the latest round's raw reply, and each earlier round's raw reply is kept as `06-critic-review-round<K>.md`, one `## Round K` heading per file (rule `plan-rounds-complete`; `scripts/record-round.sh` writes both, see `references/critic-gate.md`, **Progress check**). Optional `06b-critic-recheck.md` records a later recheck round in the same shape when the plan changes after initial approval.

## `06a-findings-ledger.md`

The plan-critic findings ledger (`references/critic-gate.md`, Revision Rules). One table row per finding, in this column order: `| ID | round opened | class | verbatim claim | response | status |`. The ID cell is the bare `PC-<n>`; the class cell holds the class the critic assigned (never a consult's class), for example BLOCKING, BOOKKEEPING, TRACE_RECORD, or CARRY (a CARRY row may add its named Phase 4.2 or 4.5 discharge after the class word); status is OPEN, CLOSED, or REOPENED. Consult output goes under `## Consult (round N)`, the critic's copied `progress:` lines with their CONVERGING/STALLED result go under `## Progress`, and quoted owner answers are recorded here verbatim. `trace-check.sh phase 3` (rule `plan-progress-recorded`) requires each `## Round N` from round 2 on in `06-critic-review.md` to carry a `progress:` line that is copied verbatim under `## Progress` here (the ledger line must start with the copied text, after an optional list or blockquote marker, and may end only with a result word, CONVERGING or STALLED, after an optional separator or inside one pair of parentheses); a trace with rounds 2+ but no ledger predates the ledger and only gets a WARN. The same phase (rule `plan-owner-line`) requires every `## Round N`, round 1 included, to carry a non-empty `OWNER:` line; round headings may carry trailing whitespace (in this rule, `plan-progress-recorded` and `heading-round` alike); lines inside code fences do not count (a fence opens on ```` ``` ```` or `~~~` indented at most three spaces, a backtick opener whose info string holds a backtick is inline code, and a fence closes only on the same character, at least as long as its opener, with nothing after it but whitespace); an unclosed fence, or a `## Round N` heading inside a fence, fails the rule; nor do lines under a `## Round N <suffix>` heading that is not a round (such as `## Round 1 responses`) up to the next `## ` heading; an `OWNER:` line quoted in prose or under any other heading still counts (best effort). A trace with no ledger only gets a WARN; this includes a new trace whose plan was approved in round 1 with no findings, which cannot be told apart from a legacy trace. `trace-check.sh phase 4.6` reads every ledger row whose class cell starts with CARRY (case-insensitive, Markdown emphasis and backticks ignored), and fails closed when such a row has no parseable `PC-<n>` ID; it reads TRACE_RECORD rows the same way. Rows are told apart by shape: a row with six or more cells, or whose last cell (the status) starts with OPEN, CLOSED or REOPENED, is a ledger row and is read wherever it sits, indented or not, code fences included (the check that a CARRY ID named in `06-critic-review.md` has a ledger row does not count rows inside a code fence, and fails on an unclosed fence); inside a section whose heading (any level, case-insensitive) begins with the whole word `Consult` (so `## Consult (round 3)` but not `## Consulted IDs` or `## Consultation`), shorter rows without a status are the consult's advisory output and are not read. Every ledger row must therefore start with `|` and keep all six cells; a row without a leading `|`, or a short row with no status inside a Consult section, is not read. The section ends at the next heading outside a code fence.

Under protocol `3.2.0` the ledger also carries these sections (exact heading prefixes; the rules are in `references/critic-gate.md`): `## Progress` (one `progress:` line per round from round 2 on, with the computed label), `## Consult (round K` (a heading that may continue, for example `## Consult (round 9, approach)`), `## Owner grants` (one `owner-grant: rounds=<a>-<b> option=<a|b|c|d> ask=<id> quote="<verbatim owner words>"` line per owner answer after which rounds run), and `## Design amendment (round M)` (the reason a plan-critic round M ran after owner approval). Rules `plan-progress-state`, `plan-consult-recorded`, `plan-consult-approach`, `plan-breaker-grant`, `plan-round-after-approval` and phase 5 `pr-owner-grants` read them.

## `07-approved-plan.md`

```markdown
# Reviewed Plan Awaiting Approval

[Copy final 05-fix-plan.md here.]

## User Approval
- [ ] User explicitly approved implementation on [date/time/session note]
```

After owner approval this file changes only through a recorded design amendment with re-approval (rule `plan-frozen`, protocol `3.2.0`): the orchestrator rewrites it and restamps both `plan-approved-*` lines in `state.md`.

## `07a-execution-log.md`

Created at the first execution outcome after owner approval; the plan critic reads it in later rounds and the implementation reviewer receives it. Execution outcomes (tool fault, environment fault, clock wall, re-bind, reviewer finding) are one dated entry each. A check amendment is a section:

```markdown
## Amendment A<n>
- what: <the check and the change>
- reason: <CHECK_WRONG|AC_CHANGED_BY_USER>
- new blob id: <40-hex>
- replay: <RED and GREEN replay log paths>
- owning commit: <sha>
ruling: <APPROVE|NEEDS_REVISION> gate=<plan-critic|implementation-review> dispatch: subagent_type=<type> invocation=<id>
```

Each ruling is one `ruling:` line in the section, never a `## Round`. Bold, quote and list marks around a ruling line are ignored, but any other line in the section whose first word is `ruling` followed by a colon (`Ruling:`, `__ruling:__`, `### ruling:`) fails as a malformed ruling, so prose there must not start that way. After three `ruling:` lines without an APPROVE the next line is `consult: <path>`, and after that consult the owner decides. Rule `amendment-cycles` (protocol `3.2.0`) checks ruling shape, distinct amendment headings, that the dispatch type is not general, general-purpose, explore or Explore, and that a `consult:` line follows the third ruling without an APPROVE before any fourth ruling; the owner decision after the consult, and that every amendment ends in an APPROVE, are human-enforced. See `references/acceptance-checks.md` and `references/critic-gate.md`, **After APPROVE**.

## `08-test-results.md`

```markdown
# Test Results

## Regression Test
- Command:
- Before fix: FAIL / not run with reason
- After fix: PASS / FAIL

## Acceptance check results

(One `### Check <id>` block per executable row in the Acceptance checks table, from `repro-check.sh run` output. An interrupted `repro-check.sh run` or checkpoint-artifact generation exits non-zero with an `INTERRUPTED` line on stderr; partial output from that run is not evidence. A NEW-SURFACE block also carries exactly one line `revert-probe: RED repro/<check>.revert.log`, written as shown for C2, and that log file must exist; rule `new-surface-revert-probe`, protocol `3.2.0`.)

### Check C1 (DISCRIMINATING)
- base: <sha> exit=<n> result=RED log=repro/C1.base.log
- head: <reviewed-commit or tree-id> exit=<n> result=GREEN log=repro/C1.head.log
- argv: <argv>
- expect: <regex>
- verdict: PASS

### Check C2 (NEW-SURFACE)
- base: <sha> exit=<n> result=ERROR log=repro/C2.base.log
- head: <reviewed-commit or tree-id> exit=<n> result=GREEN log=repro/C2.head.log
- argv: <argv>
- expect: <regex>
- revert-probe: RED repro/C2.revert.log
- verdict: PASS

## Quality Checks
- Lint:
- Typecheck:
- Build:
- Format:
- Security/static checks:

## Deferred-Work Scan
- Command: `.opencode/skills/issue-tracer/scripts/scan-deferred.sh`
- Result: [clean, or each hit + disposition]

## Verification Reasoning
[Why the fix is correct beyond merely making tests pass.]

## Checkpoint verification
- Command: `repro-check.sh verify-checkpoint --slug <slug>`
- Result: [OK for every path, or CHANGED entries reconciled via a manifest amendment]

## Test Drift Review
[Any stale tests found and how they were handled.]
```

## `08a-recurrence-sweep.md`

Full-sweep variant (default; required whenever the change corrects any incorrect behavior, data, or docs):

```markdown
# Recurrence Sweep and Guardrail

## Defect Class
[One-sentence pattern statement: the shape of the mistake - API misused, guard omitted, contract assumed, encoding confused - not the site of it.]

## Predicates and Results
- Predicate 1: `<rg/AST/type query>`

```text
[Full result set. An empty result is evidence only if the predicate is shown.]
```

## Dispositions
| Hit (file:line) | Disposition | Justification |
|---|---|---|
| path:line | FIX / FALSE_POSITIVE / OUT_OF_CLASS / DEFERRED_WITH_USER_APPROVAL | [why; for DEFERRED: tracked issue link + quoted user acknowledgment] |

## Guardrail
- Rung chosen: [lint/static rule > type constraint > runtime/trust-boundary assertion > CI check > documented invariant + regression family]
- Infeasibility reasons (required if landing on either of the two weakest rungs): [why each stronger rung is infeasible for this class - "faster" is not a reason]
- Demonstration: [revert-check / mutation / synthetic instance] - captured output showing it FAILS on the original defect and PASSES on the fixed code.
```

Fast path (only when the change corrects zero incorrect behavior/data/docs - pure style/naming): mark the artifact with the exact line `no-defect-class: true` and fill in `## Justification`. `trace-check.sh phase 4.2` looks for that marker line anywhere in the file; when present it requires `## Justification` to hold real (non-bracketed) text and skips the full-sweep headings entirely.

```markdown
# Recurrence Sweep and Guardrail

no-defect-class: true

## Justification
[Reason this change has zero behavioral surface - one line.]
```

## Mutation battery honesty (when the guardrail demonstration is a mutant suite)

When a guardrail demonstration (or any evidence claim) is backed by a mutation battery - a script that flips one guarded condition per probe and expects the mapped test family to fail - the battery itself is evidence and must be honest:

- **One cwd change.** Run every probe from a single shell state. A `cd` that compounds per probe (for example a second `cd backend` inside the loop) can leave pytest pointed at the wrong directory so no tests run at all; every probe then "passes" vacuously - the PR #1093 failure mode, where a first battery reported 8/8 KILLED while pytest had never run.
- **Per-probe verdicts from the pytest summary.** KILLED only when the probe's own test id appears in the pytest summary as failed, SURVIVED only when it passes, and PROBE-ERROR when pytest produced no summary line (collection error, harness crash). Never classify PROBE-ERROR as KILLED, and never infer a verdict from a probe script's own exit code alone.
- **Per-probe logs.** Keep each probe's full output in a file (for example `repro/mutants/<probe>.log`) and cite the directory; a bare "16/16 KILLED" with no logs is not evidence.
- **Repo-relative capture paths.** Generate probes and logs with paths relative to the repo root so they resolve from the single shell state, and copy repro scripts with repo-relative `--copy` arguments.
- **Re-anchor after edits.** Any post-battery edit that moves lines (lint `--fix`, formatting, later commits on top) can shift what the probes mutate; re-run the battery and re-record verdicts after such edits, the same way a line-keyed SAST baseline must be re-anchored before the gate re-runs.
- **Exemplar:** ragappv3 PR #1093's `repro/mutation-battery.sh` (16 probes with per-probe logs under `repro/mutants/`, rebuilt after the original double-`cd` battery was found vacuous).

## `08b-implementation-review.md`

Use `references/critic-gate.md` (Implementation Review section). The `## Reviewed SHA / diff hash` section records `reviewed-commit: <40-hex>` and `tree-id: <40-hex>`; under protocol `3.1.0` and later, the orchestrator writes the dispatch record in the Reviewed section from its own dispatch call (record rules: see the gate-row paragraph above). The artifact also records a verdict, `## Independently re-run`, `## Check integrity`, and the `## Deferred / Scoped-Out / Unwired` finding.

## `09-final-critic.md`

Use `references/critic-gate.md` (Final Critic section). The `## Reviewed SHA / diff hash` section records `reviewed-commit: <40-hex>` and `tree-id: <40-hex>` confirmed equal to shipped HEAD, and `trace-check.sh` requires both to equal the `final-critic` row's `reviewed-commit`/`tree-id` cells in `## Gates`. Under protocol `3.1.0` and later, the orchestrator also writes the dispatch record in that section from its own dispatch call (record rules: see the gate-row paragraph above). The artifact also records a verdict, `## Acceptance criteria evidence`, `## CARRY discharge` (one line per CARRY ID of `06a-findings-ledger.md` with its discharging `path:line`; `trace-check.sh phase 4.6` rule `final-carry-discharged` requires it whenever the ledger has CARRY rows), `## TRACE_RECORD discharge` (one line per TRACE_RECORD ID with the `path:line` showing the record is now true; rule `final-trace-record-discharged` fails a missing line or one marked `open:`), and the `## Deferred / Scoped-Out / Unwired` finding. Optional `09b-final-critic-delta.md` records a later delta review in the same shape after a post-approval edit.

## `10-pr-body.md`

Use `assets/pr-template.md`, including the `## Acceptance Criteria -> Evidence` map, the `## Waivers (or none)` section, the `## Owner grants` section (each `owner-grant:` quote from the findings ledger, verbatim; rule `pr-owner-grants`, protocol `3.2.0`), and the `## Merge status` section with its `PR head: <40-hex>` line. `trace-check.sh phase 5` requires all three exact headings/lines plus a `state.md` `merge:` value of `AWAITING_USER_APPROVAL`, `APPROVED:<sha>`, or `MERGED`.

## `10-ci-feedback.md`

Written when CI rounds occur after publication: one entry per round with the failing check name, the exact failure output, the diagnosis, and the fix commit. Absent when no CI round required a response.

## `10b-merge-approval.md`

```markdown
# Merge Approval

## User approval (verbatim)
[The interactive user's exact approval text, quoted.]

## PR head SHA
[40-hex]

## Final critic reviewed-commit
[40-hex - must equal PR head SHA]
```

`trace-check.sh merge` checks presence and that the two SHAs are equal 40-hex, and prints "NOTE: human-enforced gate; this validator checks presence and binding only" - it can never certify that a real interactive approval occurred, only that one is recorded and bound to the right commit.

## `repro/` layout

The git-excluded trace directory stores `checkpoint.manifest` and each executable check's `<check-id>.base.log` and `<check-id>.head.log`. The manifest is seeded by `trace-init.sh` with a v1 header declaring `rows=0`. A successful checkpoint publishes a v2 or v3 header and appends the new rows. A frozen `(path, check-id)` pair is superseded only by an `AMEND` row. Generated base replay copies a frozen path only when that path is absent at the check's base or its exact `(check-id, path)` pair is listed in `repro/checkpoint.copies`; otherwise the base bytes stay intact and the generated driver records a `# NOTE:` line. Distinct check ids may share a path when they capture identical current bytes. Validation checks the header's recorded row count and `seq` continuity. Phase 4 verifies generated replay evidence for v2 and v3 manifests. See `references/acceptance-checks.md`. A NEW-SURFACE row's revert probe output is saved as `repro/<check>.revert.log`, and the check's `08-test-results.md` block carries `revert-probe: RED repro/<check>.revert.log` (rule `new-surface-revert-probe`, protocol `3.2.0`). Superseded plan text is kept under `repro/plan-snapshots/`; `05-fix-plan.md` is a current-state document.

## OBE subset

`ALREADY_FIXED` classification runs Phases 0-2 only. `trace-check.sh phase 2.5` through `phase 5` accept the subset and report `OK obe-subset` once `02-reproduction.md` contains the `## Fixing Change` heading.

## Test Validation and Drift Review

See `references/full-resolution-contract.md` for this section - kept there as the single copy; this reference only points to it so the requirement is not duplicated and cannot drift.

## Native release review

Record the published `PR URL:` and exact `PR head:` in `10-pr-body.md` before merge admission. This applies to ordinary PRs too, since the merge check reads release applicability from the same GitHub response used to verify PR identity. Mark release-bound PRs with the GitHub `release-bound` label and record `release-bound: yes` in the trace. GitHub's release label and release-please branch identity require review even when a trace omits the marker or says `no`. A positive trace marker can also require review.

Run `bash .opencode/skills/issue-tracer/scripts/trace-check.sh release-review --slug <slug>` from the repository root before seeking merge approval. The `release-review-action-v1` command includes the PR URL and exact head. For `swarm_command`, pass `command: "pr-review"` and `args: [<PR URL>, "--release-head", <exact head>]`. A matching active review resumes. After an APPROVE with complete coverage, call `pr_review_submission` for the completed run. Record `review-id:` and `run-id:` in `10c-broad-review.md` when `native_release_receipt` is true. Rerun the release check. An incomplete or blocking review keeps merge admission closed. After a squash merge, retain this evidence so reconciliation can verify the recorded PR head and the live GitHub merge identity.

## Trace evidence integrity

### Causal-oracle evidence rule

Name the target assertion and its expected failure. Run a pristine control under the same conditions and verify the expected differential.

### Falsifier-first rule

Execute the falsifier first after changing a negative-evidence probe.

### Guard-discrimination rule

Reject skips, crashes, producer-side guard failures, and unrelated assertions as witnesses.

### Disposition-audit rule

Audit disposition severity and reachability before applying an issue-count ceiling.

### Checkout-exclusion rule

Keep mutation probes and concurrent checkout replays in separate worktrees.

### Session-ledger abort criterion

Stop the affected trace when the session ledger loses the owning run, reviewed head, or evidence location. Restore those links before recording another verdict.

### Generator-only authorship and banner rule

Use the checkpoint generator for the replay runner and test inventory. Preserve its GENERATED banners.

### Vendored-copy manifest-pin guidance

Pin vendored copies with a manifest of upstream revision, paths, and content hashes. Verify the manifest when refreshing the copy.

### Trace validation commands
- Attach committed output or edit evidence to an `- Evidence:` or `- Disposition:` assertion using `[receipt <commit>:<path> blob=<blob>]`. Run `trace-check.sh receipts --slug <slug>` to verify the bindings.
- For an edit that relies on an exact literal, use `node .opencode/skills/issue-tracer/scripts/apply-edit.mjs --file PATH --find TEXT --replace TEXT --count N` with the expected number of matches. Record the resulting edit evidence after committing it.
- For a same-tree metadata commit, use `bash .opencode/skills/issue-tracer/scripts/rebind-identities.sh --slug <slug> --reason <reason>` to update the active identities, then run it with `--check`. A changed tree requires fresh review.
- After a squash merge, capture the output of `trace-check.sh merge-identity <base-sha> <reviewed-head-sha> <squash-sha>` in the trace. The command verifies the squash parent and stable patch ID.
