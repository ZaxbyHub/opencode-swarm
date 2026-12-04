# Evidence Artifacts

Use these templates to keep the investigation auditable and resumable. In compact mode each template may be a clearly-headed in-thread block with the identical required content - the storage changes, the required content does not. Every heading shown here is what `trace-check.sh` looks for; do not rename or drop one.

## `state.md`

Seeded by `trace-init.sh`, updated by the agent at phase boundaries, validated (never mutated) by `trace-check.sh`. Thirteen fixed `key: value` lines in this exact order, then a `## Gates` table:

```markdown
# Trace State: <slug>
protocol: 3.0.0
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

## Gates
| gate | verdict | reviewed-commit | tree-id | artifact |
|---|---|---|---|---|
```

Gate rows (`plan-critic`, `implementation-review`, `final-critic`, `merge-approval`) are appended, never edited.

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

Use `references/critic-gate.md` (Plan Critic section). The `## Reviewed SHA / diff hash` section records exactly two lines - `reviewed-commit: <40-hex>` and `tree-id: <40-hex>` - and `trace-check.sh` requires both to equal the `plan-critic` row's `reviewed-commit`/`tree-id` cells in `## Gates`. The artifact also records a verdict, `## Round N` per revision cycle, and `## Check replay`. Optional `06b-critic-recheck.md` records a later recheck round in the same shape when the plan changes after initial approval.

## `06a-findings-ledger.md`

The plan-critic findings ledger (`references/critic-gate.md`, Revision Rules). One table row per finding, in this column order: `| ID | round opened | class | verbatim claim | response | status |`. The ID cell is the bare `PC-<n>`; the class cell holds the class the critic (or, on its classification, the consult) assigned, for example BLOCKING, BOOKKEEPING, or CARRY (a CARRY row may add its named Phase 4.2 or 4.5 discharge after the class word); status is OPEN, CLOSED, or REOPENED. Consult output goes under `## Consult (round N)`, and quoted owner answers are recorded here verbatim. `trace-check.sh phase 4.6` reads every line containing `|` in every section, `## Consult` included, because a consult's classes bind. Leading spaces or tabs and the leading pipe are optional. A row whose first cell is a `PC-<n>` ID is CARRY when its second cell starts with the word CARRY, or its third cell does and the second is not another class word such as BLOCKING (a row whose second cell is a class word and whose third cell starts with the word CARRY has two classes and fails closed, so record a critic finding whose claim begins with "carry" in this ledger shape, where the claim is the fourth cell; case-insensitive, Markdown emphasis and backticks ignored), so both this ledger shape and the critic's `PC-<n> | class | claim` findings shape are read. Record this ledger whenever the critic returned any finding, including a round-1 APPROVE whose findings are all CARRY, and add every round's findings, the approving round included; when a later round's critic gives an existing ID another class, update its class cell to the latest class (an ID whose latest `06` finding is CARRY must be a CARRY row here (the class is read from a `PC-<n> | class | claim` row, from the third cell when the second is not a class word, as in this ledger's `| PC-<n> | round | class |` shape, or from a `#### PC-<n> [CLASS]` heading; prose bullets and other heading shapes are not read); a class that starts with other words, such as `Phase 4.5 CARRY` or `Phase 4.5 BLOCKING`, takes its first class word, and any other mention of CARRY, `NOT CARRY` included, counts as CARRY) (a `PC-<n>` ID on a `06-critic-review.md` line naming CARRY must have a row here, or the rule fails); when it is absent, `trace-check.sh phase 4.6` fails if `06-critic-review.md` names a `PC-<n>` ID together with CARRY. A line that is not a table row (no `|`, or neither a leading `|` nor a bare `PC-<n>` first cell, such as a consult bullet whose quote contains `||`) that names a `PC-<n>` ID and CARRY fails closed, so record every class (consult output included) as a table row, and record quoted owner answers and the round-4 exception note as table rows with the text in the fourth cell (`| owner | <date> | answer | "<quote>" |`, `| round-4 | <date> | exception | "<note>" |`), because the second and third cells of every row are read as possible classes. It also fails closed on a `PC-<n>` row whose class cell (the second cell when it holds another class word such as BLOCKING or mentions CARRY, otherwise the third) mentions CARRY without starting with it (for example `CARRY_FORWARD`, `CARRYOVER`, `Phase 4.5 CARRY`, or `BLOCKING, CARRY`), in either shape; on a row whose second or third cell is exactly CARRY (or, for a piped row, whose third cell mentions CARRY) but whose ID is not a bare `PC-<n>`; and on a line that names a `PC-<n>` ID with a second or third cell starting with CARRY when the first cell is not the bare ID (`PC-2 (r2)`, `- PC-2`, `1. PC-2`).

## `07-approved-plan.md`

```markdown
# Reviewed Plan Awaiting Approval

[Copy final 05-fix-plan.md here.]

## User Approval
- [ ] User explicitly approved implementation on [date/time/session note]
```

## `08-test-results.md`

```markdown
# Test Results

## Regression Test
- Command:
- Before fix: FAIL / not run with reason
- After fix: PASS / FAIL

## Acceptance check results

(One `### Check <id>` block per executable row in the Acceptance checks table, from `repro-check.sh run` output.)

### Check C1 (DISCRIMINATING)
- base: <sha> exit=<n> result=RED log=repro/C1.base.log
- head: <reviewed-commit or tree-id> exit=<n> result=GREEN log=repro/C1.head.log
- argv: <argv>
- expect: <regex>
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

Use `references/critic-gate.md` (Implementation Review section). The `## Reviewed SHA / diff hash` section records exactly two lines - `reviewed-commit: <40-hex>` and `tree-id: <40-hex>` - and `trace-check.sh` requires both to equal the `implementation-review` row's `reviewed-commit`/`tree-id` cells in `## Gates`. The artifact also records a verdict, `## Independently re-run`, `## Check integrity`, and the `## Deferred / Scoped-Out / Unwired` finding.

## `09-final-critic.md`

Use `references/critic-gate.md` (Final Critic section). The `## Reviewed SHA / diff hash` section records exactly two lines - `reviewed-commit: <40-hex>` and `tree-id: <40-hex>` - confirmed equal to shipped HEAD, and `trace-check.sh` requires both to equal the `final-critic` row's `reviewed-commit`/`tree-id` cells in `## Gates`. The artifact also records a verdict, `## Acceptance criteria evidence`, `## CARRY discharge` (one line per CARRY ID of `06a-findings-ledger.md`, naming only that ID, with its discharging `path:line`; `trace-check.sh phase 4.6` rule `final-carry-discharged` requires it whenever the ledger has CARRY rows. The rule checks shape only; whether the cited `path:line` really discharges the item is the final critic's call), and the `## Deferred / Scoped-Out / Unwired` finding. Optional `09b-final-critic-delta.md` records a later delta review in the same shape after a post-approval edit.

## `10-pr-body.md`

Use `assets/pr-template.md`, including the `## Acceptance Criteria -> Evidence` map, the `## Waivers (or none)` section, and the `## Merge status` section with its `PR head: <40-hex>` line. `trace-check.sh phase 5` requires all three exact headings/lines plus a `state.md` `merge:` value of `AWAITING_USER_APPROVAL`, `APPROVED:<sha>`, or `MERGED`.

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

The git-excluded trace directory stores `checkpoint.manifest` and each executable check's `<check-id>.base.log` and `<check-id>.head.log`. The manifest is seeded by `trace-init.sh` with a v1 header declaring `rows=0`. A successful checkpoint publishes a v2 header and appends the new rows. A frozen `(path, check-id)` pair is superseded only by an `AMEND` row. Distinct check ids may share a path when they capture identical current bytes. Validation checks the header's recorded row count and `seq` continuity. Phase 4 verifies generated replay evidence for v2 manifests. See `references/acceptance-checks.md`.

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
