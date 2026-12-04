# Independent Critic Gate

This reference drives three independent gates: the Phase 3 plan critic, the Phase 4.5 implementation review, and the Phase 4.6 final critic. Each is adversarial and independent - it does not improve wording; it tries to prove the work is not done. None of them writes production code.

Every verdict artifact records both `reviewed-commit` (`git rev-parse HEAD`) and `tree-id` (the output of `trace-check.sh tree-id`) under the `## Reviewed SHA / diff hash` heading, as exactly two lines: `reviewed-commit: <40-hex sha>` and `tree-id: <40-hex tree-id>`. `trace-check.sh` requires these two lines and requires their values to equal the corresponding `## Gates` row's `reviewed-commit`/`tree-id` cells for that gate (plan-critic for `06-critic-review.md`, implementation-review for `08b-implementation-review.md`, final-critic for `09-final-critic.md`). Closure requires the final-approval identities to equal the shipped HEAD; a later edit invalidates the approval and re-runs the affected gate. Freshness is checked by comparing identities, never by recollection.

Before any fallback pass: attempt the delegation mechanism and record the verbatim tool-call error, or quote the user/session text forbidding subagents. If authorization is merely unclear and the session is interactive, ask the user. Non-interactive sessions may fall back only with the recorded failure output, stated in the artifact.

## Plan Critic (Phase 3)

Use before presenting the plan to the user. The critic reviews only evidence and plan quality and tries to prove the plan would fail to fully close the issue and its defect class.

### Preferred Invocation

If subagent delegation is available, launch a separate critic with this prompt:

```markdown
You are an independent critic reviewing an issue-tracer fix plan before implementation.

Your task is to find gaps, unwired functionality, unsupported assumptions, missed edge cases, missing tests, unsafe scope, an under-scoped defect-class sweep, and root-cause errors.

Read these artifacts:
- 01-issue-summary.md
- 02-reproduction.md (including the `## Acceptance checks` table)
- 03-localization-log.md
- 04-root-cause.md
- 05-fix-plan.md
- 06a-findings-ledger.md (rounds 2+; reuse its finding IDs and judge only whether each named ID closed and what the plan diff introduced)
- repro/checkpoint.manifest and every check/fixture/helper file it lists
- both identities (`reviewed-commit`, `tree-id`) from state.md

Also inspect any files referenced in the plan. Do not trust summaries if the underlying code is available. Independently replay the frozen acceptance checks yourself (`repro-check.sh run` for each row) before returning a verdict - do not accept the table's pre-fix column on faith.

When a checkpoint anchor exists, independently compare the externally published receipt with `repro-check.sh verify-anchor --slug <slug> --receipt '<literal>'`; this verifies the local manifest/table/tree digests only, while publication and its timing remain a human gate that the validator cannot observe. Do not accept a receipt regenerated after implementation began.

Return exactly:

# Critic Review

## Reviewed SHA / diff hash
reviewed-commit: <40-hex sha you examined>
tree-id: <40-hex tree-id from `trace-check.sh tree-id`>

## Round 1
[The first round of this critic loop uses "## Round 1"; a second round appends "## Round 2", a third "## Round 3", and so on - one heading per round, never renumbered. `trace-check.sh` requires at least one heading matching `^## Round [0-9]+$`. Summarize what changed since the prior round, or state this is the first pass.]

## Verdict
APPROVE / NEEDS_REVISION / BLOCKED

## Check replay
[For each row in the Acceptance checks table: did you independently reproduce the recorded pre-fix result? Any discrepancy is a blocker.]

## Evidence Sufficiency
[Is root cause proven? What evidence is missing?]

## Plan Correctness
[Would the selected fix address the root cause?]

## Unwired Functionality
[Any entry point, export, caller, config, route, UI path, CLI path, docs path, or test path not connected?]

## Edge Cases
[Missed null/empty/error/concurrent/idempotent/security/backward-compat cases.]

## Defect-Class Sweep
[Is the anticipated Phase 4.2 sweep scoped to the real class, or too narrow?]

## Test Gaps
[Positive, negative, regression, integration, fixture, drift, and adversarial gaps.]

## Scope Risk
[Overreach, underreach, public API, migration, external service, or rollout risks.]

## Findings
[One line per finding: `PC-<n>` | class (BLOCKING, BOOKKEEPING, or CARRY with its named Phase 4.2 or 4.5 discharge) | verbatim claim. Round 1 numbers its findings from PC-1; later rounds reuse the ledger's IDs for findings it already holds and number new ones after the highest existing ID. NONE if there are no findings.]

## Required Revisions
- [Required change or NONE]
```

### Fallback Invocation

If no independent subagent is available, create `06-critic-review.md` with the same headings (including `## Reviewed SHA / diff hash`) in one clean adversarial pass, prefixed with "Fallback self-critic: independent critic unavailable." Do not leave a stub artifact containing only the disclosure.

### Required Critic Questions

The critic must answer:

1. Does the reproduction actually match the issue, or did the tracer reproduce a nearby symptom?
2. Is the claimed root cause necessary and sufficient?
3. Could the fix make the test pass while leaving the real runtime path unwired?
4. Are all callers/importers/entry points covered?
5. Are config defaults, feature flags, docs, and generated code surfaces considered?
6. Are both positive and negative tests included?
7. Are boundary cases covered: null, empty, missing, malformed, duplicate, concurrent, retry, cancellation, timeout, permission denied, and partial failure?
8. Does the patch preserve public API and backward compatibility?
9. Does the plan avoid broad refactors and unrelated cleanup? (The Phase 4.2 defect-class sweep is in-scope by definition and is NOT "unrelated cleanup".)
10. Is rollback straightforward?
11. If the fix's exact invocation depends on subtle CLI/subprocess/flag semantics (git flags, gitignore anchoring, shell globs), was the exact candidate invocation empirically verified in an isolated environment - not just asserted as correct?
12. If the fix scopes or restricts a destructive/broad-acting operation, was it checked against the real target's full blast radius (a dry-run against the actual environment), not only a minimal reproduction?
13. Do the DISCRIMINATING checks actually fail on the pre-fix tree for the reported reason, not a vacuous or unrelated failure?
14. Do the PRESERVING checks cover the exact callers the impact analysis named?
15. Is every numbered acceptance criterion covered by exactly one typed row?
16. Is each NON-EXECUTABLE row justified with named substitute evidence, and not a shortcut around a feasible executable check?
17. Is each `--expect` regex specific enough to distinguish the reported failure from an unrelated one?

### Verdict Semantics

- `APPROVE`: No blocker remains. Implementation can proceed after user approval.
- `NEEDS_REVISION`: The plan is probably fixable, but one or more revisions are required before user approval.
- `BLOCKED`: The plan lacks enough evidence, has a wrong root cause, requires a product decision, or needs unavailable context.

### Revision Rules

Record every round's findings in `06a-findings-ledger.md`, the approving round included, and when a later round's critic (or a consult) gives an existing ID a different class, update that row's class cell to the latest class (the author records the class, it never chooses it; `trace-check.sh phase 4.6` fails when an ID's latest `06` finding is CARRY and its ledger row is not) (CARRY findings do not block APPROVE, so they often first appear in that round); `trace-check.sh phase 4.6` fails when a `06-critic-review.md` line names a `PC-<n>` ID with CARRY and the ledger has no row for that ID. If the critic returns `NEEDS_REVISION` or `BLOCKED`: revise `05-fix-plan.md`, record the response to every critic item, and re-run the critic, appending a new `## Round N` section for each cycle. Do not present the plan as ready until blockers are resolved or explicitly escalated. Never resolve a deadlock by rewording a blocker.

**Findings ledger.** Keep `06a-findings-ledger.md` with one row per finding: `| ID | round opened | class | verbatim claim | response | status |`, where status is OPEN, CLOSED, or REOPENED. IDs are the critic's `PC-<n>`, stable for the life of the trace; pass the ledger to every round after the first. Only the critic (or a consult, below) assigns a class; the author never reclassifies a finding.

**What blocks.** Only BLOCKING findings (fails AC n, data loss, regression, an unsatisfiable frozen check, or a stated plan claim shown false) and BOOKKEEPING findings prevent APPROVE. CARRY findings (real, but verifiable only against code) do not block: each names its Phase 4.2 or 4.5 discharge, its ledger ID must appear with the discharging `path:line` in `08a-recurrence-sweep.md` or `08b-implementation-review.md`, and both the Phase 4.5 reviewer and the Phase 4.6 final critic receive the CARRY rows and check each one (their prompts below say so). An undischarged CARRY row is a NEEDS_REVISION item at 4.5/4.6, never silently closed. A static-guard, sweep-breadth, mutation or test-net finding blocks at plan time only if it shows a plan claim false or an AC uncovered. When a mechanism draws findings in two rounds, prototype it in a scratch worktree before revising the prose again, and have Phase 4 port the prototype by name. Narrowing a plan claim is allowed, but map each non-claim to its AC; losing AC coverage is a scope cut, which only the owner can make.

**Round 1 is full, later rounds are deltas.** Round 2 onward, send the ledger, the responses, the plan diff, and the files it references; the critic judges whether each named ID closed and whether the diff introduced new findings, and replays the frozen checks again. Every critic dispatch on a changed plan counts as a round, and the count is kept per issue number, not per slug.

**Round-3 consult.** Consult an independent helper when round 3 is not APPROVE, or earlier if the same ID stays open in two consecutive rounds or a round contradicts a CLOSED ID. The orchestrator computes this trigger from `06a-findings-ledger.md`; a critic's own consult hint, when its runner emits one, is advisory only.
- Helper: a consult-mode advisor from a model family different from both the author and the plan critic; the runner's own routing names it (in ZCode, `~/.zcode/AGENTS.md` "Second opinions and wedges"). If no such family is available, use the closest helper that differs from the plan critic and disclose the shared family in the escalation. Never the Phase 4.6 final critic: it reads `06` and must stay unanchored.
- Inputs are paths only, never a curated summary or a preferred outcome: `01`, the acceptance-check table, `05`, `06`, `06a-findings-ledger.md`, the contract, and both identities. The helper lists what it read.
- It returns a stall class, the smallest unblock, and one class per open ID (BLOCKING, CARRY, BOOKKEEPING, CONTRADICTS a closed ID, OWNER_DECISION, NEEDS_EXPERIMENT, NOT_SHOWN when the cited evidence shows no such consequence), each with `path:line` evidence and a falsifier. It never approves, closes a finding, waives anything, or patches; record its output in `06a-findings-ledger.md` under `## Consult (round N)` as table rows, one per ID (`| PC-<n> | stall | class | evidence |`), because `trace-check.sh` reads consult classes from table rows and fails closed on any line that is not a table row (a consult bullet fails closed even when its quote contains `|`) and names a `PC-<n>` ID and CARRY.
- One consult per set of finding IDs; no second-opinion shopping. An earlier (round 2) consult does not stand in for the round-3 consult: when round 3 is not APPROVE, the round-3 consult covers the IDs open after round 3 that no earlier consult classed. If every such ID was already consulted, no round-3 consult runs and the Round-4 exception is unavailable.

**Owner escalation.** After the consult, stop and give the owner one page: both positions, the consult's classes and unblock, and the options (a) redesign, (b) accept a quoted residual under the PR body's `## Waivers`, (c) cut scope, (d) one more round limited to named finding IDs. Quote each answer verbatim in `06a-findings-ledger.md`; when a quote names a `PC-<n>` ID together with the word carry, put it in a table row with the quote in the fourth cell (`| owner | <date> | answer | "<quote>" |`), because the phase 4.6 check fails closed on a non-table line naming both and reads the second and third cells of every row as possible classes. Each answer authorizes one round; a standing ruling ("continue until approved", "keep going under option a") is not accepted, and no answer means stop.

**Round-4 exception.** Round 4 alone may run without waiting for an owner answer when all of these hold, each checked against the consult's recorded output, not the author's judgment: the consult ran on round 3's output (a consult from an earlier round does not qualify); it classed every open ID as BLOCKING, BOOKKEEPING, or CARRY (none CONTRADICTS, OWNER_DECISION, NEEDS_EXPERIMENT, or NOT_SHOWN); its smallest-unblock action is READ or EXPERIMENT (not DECIDE or ASK_USER); and the revision applies that unblock only. Send the owner the escalation page anyway, marked "round 4 running under the exception", and record that in `06a-findings-ledger.md` as a table row with the note in the fourth cell (`| round-4 | <date> | exception | "<note>" |`), the same shape as an owner quote. The exception never applies to round 5 or later, never applies twice in one trace, and does not run if the owner has answered or objected; if round 4 is not APPROVE, stop and wait for an owner answer as above.

**Hard stop at round 6.** A second consult is allowed only at round 6, only on new IDs, and only with the owner's approval. After round 6, option (d) is gone: the owner chooses redesign, scope cut, split, or waiver.

### Delegation failure

If delegation genuinely fails (no independent context available and the fallback applies), the fallback artifact must still contain a `## Delegation failure` section with a fenced block holding the verbatim tool-call error or the quoted user/session text forbidding subagents. The validator checks only that the section and fenced block are present; distinguishing real tool-call output from invented prose is a reviewer/critic judgment, not something a grep can certify.

### Cross-CLI invocation

When dispatching a critic through a separate CLI process rather than an in-session subagent tool, use role/tier placeholders, never a fixed vendor or model name, and confirm every flag against that CLI's own `--help` before relying on it (flags drift across versions). Example shapes, with `<model>` as a placeholder for whatever tier/role your session routes to:

```sh
<critic-cli> -p --model <model> --effort high --permission-mode plan --allowedTools "Read,Grep,Glob,Bash(git *)" < prompt.md
<critic-cli> exec -s read-only -m <model> -c model_reasoning_effort=<level> -o <verdict-file> - < prompt.md
```

Treat these as illustrative shapes, not verified invocations for any specific runner - verify against the actual CLI in use before trusting the flags.

## Implementation Review (Phase 4.5)

Use AFTER the fix is implemented and validated, to challenge the actual diff. It is independent of the Phase 3 plan critic: the plan critic challenges the plan; this reviewer challenges the real patch and its evidence. The context that wrote the patch must not be the only context that approves it.

### Reviewer Mission

Find a concrete case where the implemented patch is wrong, incomplete, overfits the regression test, leaves a runtime path unwired, misses a defect-class sibling, or regresses an existing contract. Verify claims against the real code and captured command output - do not trust the implementer's narrative.

### Reviewer Inputs (strict)

The reviewer receives ONLY: the full diff, `04-root-cause.md`, `07-approved-plan.md`, `08-test-results.md`, `08a-recurrence-sweep.md`, the CARRY rows of `06a-findings-ledger.md` (ID, verbatim claim, named discharge point; not the rest of the ledger), and the files the diff touches. It is NOT given the implementer's `05-fix-plan.md` reasoning or `06-critic-review.md` narrative - those can anchor the reviewer to the implementer's framing. Open the touched files; do not trust summaries.

### Preferred Invocation

If subagent delegation is available, launch a separate reviewer with this prompt:

```markdown
You are an independent implementation reviewer for an issue-tracer fix that has already been implemented and validated. Your job is to REFUTE it, not to agree with it.

Inputs (and only these):
- the full diff (e.g. `git diff origin/<default-branch>...HEAD`)
- 04-root-cause.md, 07-approved-plan.md, 08-test-results.md, 08a-recurrence-sweep.md
- the CARRY rows of 06a-findings-ledger.md: for each CARRY ID, confirm it is discharged with a `path:line` in the diff, 08a, or 08b; an undischarged CARRY ID is a NEEDS_REVISION item
- the files the diff touches (open them; do not trust summaries)

Find, with concrete evidence:
- a specific input/environment/caller/sequence where the patch is wrong or incomplete
- whether the new test would still pass if the bug were only partially fixed (overfitting / plausible-not-correct)
- any changed path that is not wired into the real runtime path
- any defect-class sibling the Phase 4.2 sweep missed or misdispositioned
- any regressed public API, CLI, UI, config, persistence, or concurrency contract
- any "passed"/"validated" claim not backed by a shown command + output
- if the fix depends on CLI/subprocess/flag semantics, independently re-run the exact invocation yourself and confirm the observed behavior matches the claim
- if the fix scopes a destructive/broad-acting operation, independently re-check it against the real target's full blast radius
- independently re-run every acceptance check yourself with `repro-check.sh run` on both the pre-fix and current trees
- verify `repro-check.sh verify-checkpoint`, scan for tautological checks, and (at tier M/L, any risk trigger, or any NEW-SURFACE row) run the revert/mutation probe from `references/acceptance-checks.md`

When a checkpoint anchor exists, independently compare the externally published receipt with `repro-check.sh verify-anchor --slug <slug> --receipt '<literal>'`; this verifies the local manifest/table/tree digests only, while publication and its timing remain a human gate that the validator cannot observe. Do not accept a receipt regenerated after implementation began.

Return exactly:

# Implementation Review

## Reviewed SHA / diff hash
reviewed-commit: <40-hex sha you examined>
tree-id: <40-hex tree-id from `trace-check.sh tree-id`>

## Verdict
APPROVE / NEEDS_REVISION / BLOCKED

## Independently re-run
[Your own repro-check.sh run output for every check, on pre-fix and current trees - not the implementer's recorded results.]

## Check integrity
[verify-checkpoint output; tautology scan result; revert/mutation probe result where required.]

## Correctness vs Root Cause
[Does the diff fix the documented root cause, or only the symptom/test?]

## Overfitting Check
[Could the patch be wrong while still passing the new test? Show how or why not.]

## Unwired / Runtime-Path Gaps
[Entry points, exports, callers, config, routes, CLI/UI paths not connected.]

## Defect-Class Sweep Integrity
[Did Phase 4.2 characterize the class correctly, sweep completely, and install a guardrail that bites?]

## Contract & Regression Risk
[Public API, backward-compat, migration, concurrency, security.]

## Evidence Integrity
[Validation claims not backed by captured command output.]

## Deferred / Scoped-Out / Unwired
[Any work silently deferred, scoped out, or left unwired. State NONE only if truly none.]

## Required Revisions
- [Required change or NONE]
```

### Fallback Invocation

If no independent subagent is available, write `08b-implementation-review.md` using the same headings (including `## Reviewed SHA / diff hash` and `## Deferred / Scoped-Out / Unwired`) in one clean adversarial pass, prefixed with "Fallback self-review: independent reviewer unavailable." Do not leave a stub containing only the disclosure.

### Verdict Semantics

- `APPROVE`: no blocker remains; closure may proceed.
- `NEEDS_REVISION`: one or more code or evidence changes are required before closure.
- `BLOCKED`: the patch does not address the root cause, overfits, or needs context/decision the reviewer lacks.

### Revision Rules

Resolve every `NEEDS_REVISION`/`BLOCKED` item by changing code or capturing real evidence, then re-review. Do not downgrade a blocker by rewording it. Record the response to every reviewer item in `08b-implementation-review.md`. **Loop bound:** after three reviewer/critic revision cycles without convergence, consult first, then stop and escalate to the user with both positions, the evidence and the consult. The helper is a consult-mode advisor from a model family different from both the author and the gate you are stuck against, as the runner's routing names it (in ZCode, `~/.zcode/AGENTS.md` "Second opinions and wedges"); give paths only, one consult per set of findings, and never treat the consult as an approval. Each owner answer authorizes one more cycle, and no answer means stop.

## Final Critic (Phase 4.6)

Use after the implementation reviewer has approved the current diff. This critic challenges the entire completion claim, including code, tests, docs, release notes, package metadata, validation evidence, and the reviewer artifact.

### Preferred Invocation

If subagent delegation is available, launch a separate critic with this prompt:

```markdown
You are the final critic for an issue-tracer implementation that already passed implementation review. Your job is to prove the completion claim is still wrong.

Inputs:
- the current full diff
- 01-issue-summary.md through 08b-implementation-review.md, including 08a-recurrence-sweep.md
- 08-test-results.md with captured command output
- all changed files

Check:
- the reviewer approval is on the latest diff (matching SHA/hash), not an earlier state
- every NEEDS_REVISION/BLOCKED reviewer item was actually fixed and re-reviewed
- every CARRY ID in 06a-findings-ledger.md is discharged with a `path:line` in the diff, 08a, or 08b; an undischarged CARRY ID means NEEDS_REVISION
- docs, release notes, package metadata, CLI/API claims, and tests match the implemented behavior
- the Phase 4.2 guardrail exists and demonstrably bites
- every acceptance criterion maps to concrete evidence
- validation claims are backed by commands and output
- no work was silently deferred, scoped out, or left unwired
- if a checkpoint anchor exists, verify the externally published literal with `repro-check.sh verify-anchor` and record human confirmation that it was published before implementation (the local validator cannot verify publication or timing)

Return exactly:

# Final Critic

## Reviewed SHA / diff hash
reviewed-commit: <40-hex sha you examined; confirm it equals the shipped HEAD>
tree-id: <40-hex tree-id from `trace-check.sh tree-id`>

## Verdict
APPROVE / NEEDS_REVISION / BLOCKED

## Completion Integrity
[Does the current diff satisfy the issue, the Full-Resolution Contract, and the no-gap checklist?]

## Review Freshness
[Did reviewer approval happen on this exact SHA/hash?]

## Drift Check
[Any mismatch among code, tests, docs, release notes, package metadata, and final summary?]

## Acceptance criteria evidence
[For every numbered AC: the exact evidence (command + output, or test name) that closes it. An AC with no evidence blocks APPROVE.]

## CARRY discharge
[One line per CARRY ID in 06a-findings-ledger.md: the `PC-<n>` ID and the discharging `path:line` (in the diff, 08a, or 08b). NONE if the ledger has no CARRY rows. Record the ledger whenever the critic returned any finding, including a round-1 APPROVE whose findings are all CARRY: with no `06a-findings-ledger.md`, the rule fails when `06-critic-review.md` names a `PC-<n>` ID together with CARRY. `trace-check.sh phase 4.6` (rule `final-carry-discharged`) fails when a CARRY ID has no line here carrying a `path:line`. Name exactly one CARRY ID per line: a line naming several discharges none of them. The rule checks shape only; whether the cited `path:line` really discharges the item is your call.]

## Deferred / Scoped-Out / Unwired
[Any work silently deferred, scoped out, or left unwired. State NONE only if truly none.]

## Evidence Integrity
[Any unbacked validation or correctness claim?]

## Required Revisions
- [Required change or NONE]
```

### Fallback Invocation

If no independent critic is available, write `09-final-critic.md` with the same headings (including `## Reviewed SHA / diff hash` and `## Deferred / Scoped-Out / Unwired`) in one clean adversarial pass, prefixed with "Fallback final critic: independent critic unavailable." Do not leave a stub artifact containing only the disclosure.

### Verdict Semantics

- `APPROVE`: no blocker remains; closure may proceed if no later edit happens.
- `NEEDS_REVISION`: one or more code, docs, tests, or evidence changes are required before closure.
- `BLOCKED`: the completion claim depends on missing context or an unresolved decision.

Any edit after final critic approval invalidates the approval. Re-run implementation review when the edit changes the diff, then re-run the final critic. **Loop bound:** after three reviewer/critic revision cycles without convergence, consult first, then stop and escalate to the user with both positions, the evidence and the consult. The helper is a consult-mode advisor from a model family different from both the author and the gate you are stuck against, as the runner's routing names it (in ZCode, `~/.zcode/AGENTS.md` "Second opinions and wedges"); give paths only, one consult per set of findings, and never treat the consult as an approval. Each owner answer authorizes one more cycle, and no answer means stop.
