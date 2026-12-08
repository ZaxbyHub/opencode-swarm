# Independent Critic Gate

This reference drives three independent gates: the Phase 3 plan critic, the Phase 4.5 implementation review, and the Phase 4.6 final critic. Each is adversarial and independent - it does not improve wording; it tries to prove the work is not done. None of them writes production code.

Every verdict artifact records two identity lines, `reviewed-commit:` and `tree-id:`, under `## Reviewed SHA / diff hash`; under protocol `3.1.0`, the orchestrator adds its dispatch line in the Reviewed section (the validator requires exactly one valid record there, and placing it immediately after `tree-id:` is the convention), while protocol `3.0.0` keeps the two identity lines. `trace-check.sh` requires the identity values to equal the corresponding `## Gates` row's `reviewed-commit`/`tree-id` cells for that gate (plan-critic for `06-critic-review.md`, implementation-review for `08b-implementation-review.md`, final-critic for `09-final-critic.md`). Closure requires the final-approval identities to equal the shipped HEAD; a later edit invalidates the approval and re-runs the affected gate. Freshness is checked by comparing identities, never by recollection.

The invocation id is the dispatch tool's identifier returned at launch (on ZCode, the `Agent` launch result's `agentId`, form `agent_<uuid>`; other runners use their agent/task/session id, not verified here). If the runner returns no identifier, no record is written and the gate fails. Before any fallback pass, attempt delegation and record the verbatim tool-call error, or quote the user/session text forbidding subagents. If authorization is merely unclear and the session is interactive, ask the user. Under protocol `3.1.0`, a self-pass cannot carry a dispatch record and therefore cannot pass; it is available to `3.0.0` traces only. With no independent subagent available on `3.1.0`, stop the trace and record why in `state.md`. A failed `general-purpose` attempt is never recorded as the producer of an artifact it did not produce.

**Gate agent types.** Each gate dispatches the host's dedicated role type for it: the `plan-critic`, `implementation-review`, or `final-critic` value of the trace's optional `gate-types:` line in `state.md` (format in `references/phase-0-setup.md`), or, without that line, the defaults (in ZCode, `swarm-plan-critic`, `swarm-reviewer`, and `swarm-critic`). If that type is absent from the roster, or dispatch fails after the initial attempt and two retries, dispatch another fresh-context role type at the same tier and have the orchestrator record `## Delegation failure` with the verbatim tool error; `trace-check.sh` accepts a type other than the gate's own only with that non-empty disclosure. Under protocol `3.1.0`, `general`, `general-purpose`, `explore`, and `Explore` are never gate types, disclosed or not: with no other independent role type available, stop and record why in `state.md`. The `gate-types:` line is set in Phase 0, before the first gate dispatch, and never names the implementer's agent type. Under protocol `3.1.0`, the orchestrator binds it into `06-critic-review.md` at Phase 3 (one Reviewed-section line, `gate-types: <state.md value>` or `gate-types: absent`), and phases 3, 4.5, and 4.6 and `release-review` fail rule `gate-types-binding` when the current `state.md` value differs from that binding, so adding or editing the line after `06-critic-review.md` is saved with its binding fails every later gate (rule details, and the advisory `WARN gate-types-same-type`, in `references/phase-0-setup.md`). Where the harness routes models per subagent, a gate never runs on the implementer's model; where it cannot, every role shares the session model, and the orchestrator states that shared model in the gate artifact, outside `## Delegation failure`. When the implementation review and the final critic both carry a disclosed fallback record of the same substitute type (each differing from its gate's mapped type), `trace-check.sh phase 4.6` emits `WARN dispatch-same-type-fallback`; it is advisory and never fails the run, but the two gates then share a role type and the orchestrator should dispatch a different substitute where one exists.

## Plan Critic (Phase 3)

Use before presenting the plan to the user. The critic reviews only evidence and plan quality and tries to prove the plan would fail to fully close the issue and its defect class.

### Preferred Invocation

If subagent delegation is available, dispatch the plan-critic gate type; if it is unavailable, follow **Gate agent types** above.

```markdown
GATE: issue-tracer/plan-critic
subagent_type: <plan-critic gate type>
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
[The first round of this critic loop uses "## Round 1"; a second round appends "## Round 2", a third "## Round 3", and so on - one heading per round, never renumbered. `trace-check.sh` requires at least one heading matching `^## Round [0-9]+$`, optionally followed by trailing whitespace. Summarize what changed since the prior round, or state this is the first pass.]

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
[Round 2 onward, first line: `progress: closed=<IDs> narrowed=<IDs> widened=<IDs> reopened=<IDs> new=<IDs> new_on_unchanged=<IDs> open=<n>`, where `open` counts open BLOCKING and BOOKKEEPING IDs and NARROWED/WIDENED compare each still-open ID with the previous round: WIDENED means a still-open ID now shows a consequence it did not show last round (a newly failing AC or check, or a move from stale text to a false plan claim); new residuals inside revised text of the same mechanism, after at least one of its sub-claims closed, are NARROWED; when unsure, or when both fit, use NARROWED. Then one line per finding: `PC-<n>` | class (BLOCKING, BOOKKEEPING, TRACE_RECORD, or CARRY with its named Phase 4.2 or 4.5 discharge) | verbatim claim. Round 1 numbers its findings from PC-1; later rounds reuse the ledger's IDs for findings it already holds and number new ones after the highest existing ID. NONE if there are no findings. Last line, every round: `OWNER: <the one question only the owner can answer>`, or `OWNER: None`; `trace-check.sh phase 3` (rule `plan-owner-line`) fails a round without one.]

## Required Revisions
- [Required change or NONE]
```

### Fallback Invocation

Under protocol `3.1.0`, a self-pass cannot carry a dispatch record and cannot pass; this fallback is available to `3.0.0` traces only. On a `3.0.0` trace with no independent critic, write `06-critic-review.md` with the same headings in one clean adversarial pass, prefixed with "Fallback self-critic: independent critic unavailable." and record the reason under `## Delegation failure`. On a `3.1.0` trace with no independent subagent, stop and record why in `state.md`. Never record a failed `general-purpose` attempt as artifact producer.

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

If the critic returns `NEEDS_REVISION` or `BLOCKED`: revise `05-fix-plan.md`, record the response to every critic item, and re-run the critic, appending a new `## Round N` section for each cycle. Do not present the plan as ready until blockers are resolved or explicitly escalated. Never resolve a deadlock by rewording a blocker.

**Findings ledger.** Keep `06a-findings-ledger.md` with one row per finding: `| ID | round opened | class | verbatim claim | response | status |`, where status is OPEN, CLOSED, or REOPENED. IDs are the critic's `PC-<n>`, stable for the life of the trace; pass the ledger to every round after the first. Only the critic assigns or changes a class; neither the author nor a consult writes the class cell.

**What blocks.** Only BLOCKING findings (fails AC n, data loss, regression, an unsatisfiable frozen check, or a stated plan claim shown false) and BOOKKEEPING findings prevent APPROVE. CARRY findings (real, but verifiable only against code) do not block: each names its Phase 4.2 or 4.5 discharge, its ledger ID must appear with the discharging `path:line` in `08a-recurrence-sweep.md` or `08b-implementation-review.md`, and both the Phase 4.5 reviewer and the Phase 4.6 final critic receive the CARRY rows and check each one (their prompts below say so). An undischarged CARRY row is a NEEDS_REVISION item at 4.5/4.6, never silently closed. A static-guard, sweep-breadth, mutation or test-net finding blocks at plan time only if it shows a plan claim false or an AC uncovered. When a mechanism draws findings in two rounds, prototype it in a scratch worktree before revising the prose again, and have Phase 4 port the prototype by name. Narrowing a plan claim is allowed, but map each non-claim to its AC; losing AC coverage is a scope cut, which only the owner can make.

**Round 1 is full, later rounds are deltas.** Round 2 onward, send the ledger, the responses, the plan diff, and the files it references; the critic judges whether each named ID closed and whether the diff introduced new findings, and replays the frozen checks again. Every critic dispatch on a changed plan counts as a round, and the count is kept per issue number, not per slug.

**Consult.** The escalation ladder below says when to consult. The orchestrator computes that trigger from `06a-findings-ledger.md`; a critic's own consult hint, when its runner emits one, is advisory only.
- Helper: a consult-mode advisor from a model family different from both the author and the plan critic; the runner's own routing names it (in ZCode, `~/.zcode/AGENTS.md` "Second opinions and wedges"). If no such family is available, use the closest helper that differs from the plan critic and disclose the shared family in the escalation. Never the Phase 4.6 final critic: it reads `06` and must stay unanchored.
- Inputs are paths only, never a curated summary or a preferred outcome: `01`, the acceptance-check table, `05`, `06`, `06a-findings-ledger.md`, the contract, and both identities. The helper lists what it read.
- It returns a stall class, the smallest unblock, and one class per open ID (BLOCKING, CARRY, BOOKKEEPING, CONTRADICTS a closed ID, OWNER_DECISION, NEEDS_EXPERIMENT, NOT_SHOWN when the cited evidence shows no such consequence, TRACE_RECORD), each with `path:line` evidence and a falsifier. It never approves, closes a finding, waives anything, or patches; record its output in `06a-findings-ledger.md` under `## Consult (round N)`.
- It also returns `recommendation: <one line>`, shown to the owner only if the ladder reaches step 3. Its classes are routing input for the ladder and are recorded under `## Consult (round N)`, never in a row's class cell. No second-opinion shopping: never re-ask another helper on IDs already consulted.

**Trace-record findings.** A finding whose only subject is one of these is class TRACE_RECORD, even when it is stale prose: the draft PR body, `06a-findings-ledger.md`, `state.md`, the `## Round N` records in `06-critic-review.md`, and scripts written only to check those four. The list is complete. It never covers the acceptance-check table, the manifest, frozen check drivers, the published anchor comment, `repro/anchor-receipt.txt`, `verify-anchor` output, or any evidence a gate replays; findings on those keep their usual class. A receipt or anchor quoted in the PR body, the ledger or `state.md` is a copy, and a finding about the copy is TRACE_RECORD. TRACE_RECORD does not block plan APPROVE and does not count in the progress check. It must still be true before anything is published: the Phase 4.6 critic checks every TRACE_RECORD row (its `## TRACE_RECORD discharge` section), and the Phase 5 pre-publication check re-reads `10-pr-body.md` against the evidence. Do not build new verification tooling to answer a TRACE_RECORD finding. A trace-record error that hides a product defect is BLOCKING.

**Progress check.** The critic reports progress itself, in its `progress:` line (template above). Keep each round's raw critic reply in `06-critic-review.md` as returned; never rebuild a round from the ledger. The orchestrator copies the `progress:` line verbatim into `06a-findings-ledger.md` under `## Progress` and adds the result. Round 1 is never judged; the check starts with round 2. `trace-check.sh phase 3` (rule `plan-progress-recorded`) fails when a `## Round N` (N of 2 or more) in `06-critic-review.md` has no `progress:` line, or that line is not copied under `## Progress`.
- WIDENED means a still-open ID now shows a consequence it did not show last round: a newly failing AC or check, or a move from stale text to a false plan claim. New residuals inside revised text of the same mechanism, after at least one of its sub-claims closed, are NARROWED. When unsure, or when both fit, the critic uses NARROWED; the open count and the breaker still bound the loop.
- CONVERGING: nothing reopened or widened, nothing in `new_on_unchanged`, and either `open` is lower than the previous round's or it is equal with no new BLOCKING or BOOKKEEPING IDs and at least one ID narrowed.
- STALLED: anything else. A round that closes one ID and opens another on changed text is STALLED, so a one-in, one-out treadmill does not count as progress.

**Escalation ladder.** The loop climbs to other agents before it reaches the owner, and stops only when an agent cannot unblock it. Apply the first rule that matches.
0. The breaker: round 12, or the last round an option-(d) answer granted, whichever is later. Go to step 3 now, whatever the progress line says.
0a. The verdict is BLOCKED, or the critic lists an `OWNER:` item (other than `OWNER: None`): run the step-2 consult on it first, then use step 2's order. It reaches the owner only if the consult classes it OWNER_DECISION, or its unblock is ASK_USER or a DECIDE on a product or scope choice. A BLOCKED verdict whose findings the consult finds plan-fixable is handled as NEEDS_REVISION, and an owner question that picks between readings the AC already allows is answered by the plan, not the owner. A consult run here that classed at least one open ID counts as the step-2 consult for the round-6 condition in steps 1 and 2.
1. CONVERGING, unless this is round 6 or later and no step-2 consult has run yet in this trace: run the next round. No consult and no owner question.
2. STALLED, or round 6 or later with no step-2 consult yet in this trace (even when CONVERGING): run one consult on the open IDs no consult has classed. If every open ID was already consulted, apply step 3(b); if it does not hold yet, revise and run the next round. Act on the consult's recorded output in this order:
   - owner-only: an ID is OWNER_DECISION, or the smallest unblock is ASK_USER, or DECIDE on a product or scope choice: go to step 3.
   - disputed: an ID the consult classes NOT_SHOWN, TRACE_RECORD, or CONTRADICTS a closed ID: give the critic the consult's `path:line` evidence and falsifier as a required response for that ID in the next round. The critic must show the observation that proves the consult wrong, or reclassify or close the finding itself.
   - everything else: revise applying the smallest unblock and run the next round. A NEEDS_EXPERIMENT the orchestrator can run is run and recorded first; a DECIDE on a technical choice takes the consult's recommended option and the critic judges it.
3. Owner escalation, only when (a) a rule above sends it here, (b) two consecutive rounds after a consult are STALLED on the same consulted IDs, or (c) the critic holds a disputed finding and neither side's falsifier is executable. When both falsifiers are executable, the orchestrator runs both: if the critic's observation reproduces, the finding stands and is revised; if only the consult's does, the critic gets that output as a required response. Give the owner one page: both positions, the consult's classes, unblock and recommendation, and the options (a) redesign, (b) accept a quoted residual under the PR body's `## Waivers`, (c) cut scope, (d) continue, (e) answer the owner question asked. Quote the answer verbatim in `06a-findings-ledger.md`. Option (e) resumes the ladder and does not move the breaker. Option (d) grants up to four more rounds under the ladder; new IDs raised in them follow the ladder normally, and the breaker re-arms at the last of the four. A message that does not answer the escalation ("continue the work" after a restart, "keep going") is not an answer; with no answer, stop.

### Delegation failure

If delegation genuinely fails, the artifact must contain `## Delegation failure` with a fenced block holding the verbatim tool-call error. Under protocol `3.1.0`, a self-pass cannot carry a dispatch record and cannot pass; fallback self-pass is available to `3.0.0` traces only. With no independent subagent on `3.1.0`, stop and record why in `state.md`. A failed `general-purpose` attempt is never recorded as artifact producer. The validator checks only that the section and fenced block are present; distinguishing real tool-call output from invented prose is a reviewer/critic judgment, not something a grep can certify.

The orchestrator saves the returned document as `06-critic-review.md` and, while saving, inserts `dispatch: subagent_type=<type> invocation=<id>` in the Reviewed section (the validator requires exactly one valid record there; placing it immediately after `tree-id:` is the convention), copied verbatim from its own dispatch call. Under protocol `3.1.0` it also inserts the `gate-types:` binding line in the same section (**Gate agent types** above). The dispatched agent is given nothing to copy and never writes the record; the record is the orchestrator's account of its call, not proof of routing.

### Cross-CLI invocation

When dispatching a critic through a separate CLI process rather than an in-session subagent tool, use role/tier placeholders, never a fixed vendor or model name, and confirm every flag against that CLI's own `--help` before relying on it (flags drift across versions). Example shapes, with `<model>` as a placeholder for whatever tier/role your session routes to:

```sh
<critic-cli> -p --model <model> --effort high --permission-mode plan --allowedTools "Read,Grep,Glob,Bash(git *)" < prompt.md
<critic-cli> exec -s read-only -m <model> -c model_reasoning_effort=<level> -o <verdict-file> - < prompt.md
```

Treat these as illustrative shapes, not verified invocations for any specific runner - verify against the actual CLI in use before trusting the flags.

## Implementation Review (Phase 4.5)

Under protocol `3.1.0`, a self-pass cannot carry a dispatch record and therefore cannot pass; the fallback self-pass is available to `3.0.0` traces only. With no independent subagent on `3.1.0`, stop and record why in `state.md`. A failed `general-purpose` attempt is never recorded as artifact producer.

Use AFTER the fix is implemented and validated, to challenge the actual diff. It is independent of the Phase 3 plan critic: the plan critic challenges the plan; this reviewer challenges the real patch and its evidence. The context that wrote the patch must not be the only context that approves it.

### Reviewer Mission

Find a concrete case where the implemented patch is wrong, incomplete, overfits the regression test, leaves a runtime path unwired, misses a defect-class sibling, or regresses an existing contract. Verify claims against the real code and captured command output - do not trust the implementer's narrative.

### Reviewer Inputs (strict)

The reviewer receives ONLY: the full diff, `04-root-cause.md`, `07-approved-plan.md`, `08-test-results.md`, `08a-recurrence-sweep.md`, the CARRY rows of `06a-findings-ledger.md` (ID, verbatim claim, named discharge point; not the rest of the ledger), and the files the diff touches. It is NOT given the implementer's `05-fix-plan.md` reasoning or `06-critic-review.md` narrative - those can anchor the reviewer to the implementer's framing. Open the touched files; do not trust summaries.

### Preferred Invocation

If subagent delegation is available, dispatch the implementation-review gate type; if it is unavailable, follow **Gate agent types** above. Under protocol `3.1.0`, self-pass cannot carry a dispatch record and cannot pass; it is available to `3.0.0` traces only. With no independent subagent on `3.1.0`, stop and record why in `state.md`. Never record a failed `general-purpose` attempt as artifact producer.

```markdown
GATE: issue-tracer/implementation-review
subagent_type: <implementation-review gate type>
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
- if the fix depends on CLI/subprocess/flag semantics, independently verify the exact invocation and confirm the observed behavior matches the claim (for a pinned read-only reviewer, request the run from an authorized isolated executor and adjudicate the runner receipt per `../../swarm-pr-review/references/probe-provenance.md`, or report `BLOCKED` if no isolated runner or complete receipt exists — never execute reviewed code in the pinned read-only lane)
- if the fix scopes a destructive/broad-acting operation, independently re-check it against the real target's full blast radius
- independently re-run every acceptance check with `repro-check.sh run` on both the pre-fix and current trees; when running as a pinned read-only reviewer, never execute reviewed code in the lane — request the `repro-check.sh run` execution from an authorized isolated executor and cite the runner receipt (per `../../swarm-pr-review/references/probe-provenance.md`), or report `BLOCKED` if no isolated runner or complete receipt exists
- verify `repro-check.sh verify-checkpoint`, scan for tautological checks, and (at tier M/L, any risk trigger, or any NEW-SURFACE row) run the revert/mutation probe from `references/acceptance-checks.md` (via an authorized isolated executor when pinned read-only; `verify-checkpoint` only hashes the frozen checkpoint files and the tautology scan only reads check text, so neither executes reviewed code and both stay in-lane)

When a checkpoint anchor exists, independently compare the externally published receipt with `repro-check.sh verify-anchor --slug <slug> --receipt '<literal>'`; this verifies the local manifest/table/tree digests only, while publication and its timing remain a human gate that the validator cannot observe. Do not accept a receipt regenerated after implementation began.

Return exactly:

# Implementation Review

## Reviewed SHA / diff hash
reviewed-commit: <40-hex sha you examined>
tree-id: <40-hex tree-id from `trace-check.sh tree-id`>

## Verdict
APPROVE / NEEDS_REVISION / BLOCKED

## Independently re-run
[Your own repro-check.sh run output — or, for a pinned read-only reviewer, the runner-originated receipt from an authorized isolated executor (or BLOCKED if no isolated runner or complete receipt exists) — for every check, on pre-fix and current trees; not the implementer's recorded results.]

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

The orchestrator writes `08b-implementation-review.md` and inserts the dispatch line in the Reviewed section (the validator requires exactly one valid record there; placing it immediately after `tree-id:` is the convention) from its own call. The dispatched agent has nothing to copy and never writes the record; it is the orchestrator's account, not proof of routing. No returned identifier means no record and a failed gate.

### Fallback Invocation

Under protocol `3.1.0`, self-pass cannot carry a dispatch record and cannot pass; fallback self-pass is available to `3.0.0` traces only. On a `3.0.0` trace with no independent reviewer, write `08b-implementation-review.md` with the same headings in one clean adversarial pass, prefixed with "Fallback self-review: independent reviewer unavailable." and record the reason under `## Delegation failure`. With no independent subagent on `3.1.0`, stop and record why in `state.md`. Never record a failed `general-purpose` attempt as artifact producer.

### Verdict Semantics

- `APPROVE`: no blocker remains; closure may proceed.
- `NEEDS_REVISION`: one or more code or evidence changes are required before closure.
- `BLOCKED`: the patch does not address the root cause, overfits, or needs context/decision the reviewer lacks.

### Revision Rules

Resolve every `NEEDS_REVISION`/`BLOCKED` item by changing code or capturing real evidence, then re-review, except as below. Do not downgrade a blocker by rewording it. A `BLOCKED` for a missing approved executor or complete runner receipt is environmental and code edits cannot clear it: escalate it to the user instead of starting a revision cycle. Record the response to every reviewer item in `08b-implementation-review.md`. **Loop bound:** after three reviewer/critic revision cycles without convergence, consult first; then, unless the READ or EXPERIMENT exception below applies, stop and escalate to the user with both positions, the evidence and the consult. The helper is a consult-mode advisor from a model family different from both the author and the gate you are stuck against, as the runner's routing names it (in ZCode, `~/.zcode/AGENTS.md` "Second opinions and wedges"); give paths only, one consult per set of findings, and never treat the consult as an approval. When the consult's unblock is READ or EXPERIMENT and no finding needs an owner decision, apply it and run one more cycle without asking; escalate to the owner only if that cycle still does not converge, the consult needs an owner decision, or a dispute cannot be settled by running both sides' falsifiers. Each owner answer then authorizes up to two more cycles, and no answer means stop.

## Final Critic (Phase 4.6)

Use after the implementation reviewer has approved the current diff. This critic challenges the entire completion claim, including code, tests, docs, release notes, package metadata, validation evidence, and the reviewer artifact.

### Preferred Invocation

If subagent delegation is available, dispatch the final-critic gate type; if it is unavailable, follow **Gate agent types** above. Under protocol `3.1.0`, self-pass cannot carry a dispatch record and cannot pass; self-pass is available to `3.0.0` traces only. With no independent subagent on `3.1.0`, stop and record why in `state.md`. A failed `general-purpose` attempt is never recorded as artifact producer.

```markdown
GATE: issue-tracer/final-critic
subagent_type: <final-critic gate type>
You are the final critic for an issue-tracer implementation that already passed implementation review. Your job is to prove the completion claim is still wrong.

Inputs:
- the current full diff
- 01-issue-summary.md through 08b-implementation-review.md, including 08a-recurrence-sweep.md
- 10-pr-body.md, when it exists, and the TRACE_RECORD rows of 06a-findings-ledger.md
- 08-test-results.md with captured command output
- all changed files

Check:
- the reviewer approval is on the latest diff (matching SHA/hash), not an earlier state
- every NEEDS_REVISION/BLOCKED reviewer item was actually fixed and re-reviewed
- every CARRY ID in 06a-findings-ledger.md is discharged with a `path:line` in the diff, 08a, or 08b; an undischarged CARRY ID means NEEDS_REVISION
- every TRACE_RECORD ID in 06a-findings-ledger.md names a record that is now true; an open one means NEEDS_REVISION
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
[One line per CARRY ID in 06a-findings-ledger.md: the `PC-<n>` ID and the discharging `path:line` (in the diff, 08a, or 08b). NONE if the ledger has no CARRY rows. `trace-check.sh phase 4.6` (rule `final-carry-discharged`) fails when a CARRY ID has no line here carrying a `path:line`; each line names exactly one ID, and a line naming two discharges neither. It also fails when `06-critic-review.md` names a CARRY finding the ledger does not record as a CARRY row.]

## TRACE_RECORD discharge
[One line per TRACE_RECORD ID in 06a-findings-ledger.md: the `PC-<n>` ID and whether the record it names is now true (with `path:line`), or "open: <what is still wrong>". An open TRACE_RECORD ID means NEEDS_REVISION. NONE if the ledger has no TRACE_RECORD rows. `trace-check.sh phase 4.6` (rule `final-trace-record-discharged`) fails when a TRACE_RECORD ID has no line here carrying a `path:line`, or its line marks it open (`open:`, an `OPEN` cell, `still open`, or `not true`).]

## Deferred / Scoped-Out / Unwired
[Any work silently deferred, scoped out, or left unwired. State NONE only if truly none.]

## Evidence Integrity
[Any unbacked validation or correctness claim?]

## Required Revisions
- [Required change or NONE]
```

The orchestrator saves the returned document as `09-final-critic.md` and, while saving, inserts `dispatch: subagent_type=<type> invocation=<id>` in the Reviewed section (the validator requires exactly one valid record there; placing it immediately after `tree-id:` is the convention), copied verbatim from its call. The agent receives nothing to copy and never writes the record; it is the orchestrator's account, not proof of routing. No returned identifier means no record and a failed gate.

### Fallback Invocation

Under protocol `3.1.0`, self-pass cannot carry a record and cannot pass; fallback self-pass is available to `3.0.0` traces only. On a `3.0.0` trace with no independent critic, write `09-final-critic.md` with the same headings in one clean adversarial pass, prefixed with "Fallback final critic: independent critic unavailable." and record the reason under `## Delegation failure`. With no independent subagent on `3.1.0`, stop and record why in `state.md`. A failed `general-purpose` attempt is never recorded as artifact producer.

### Verdict Semantics

- `APPROVE`: no blocker remains; closure may proceed if no later edit happens.
- `NEEDS_REVISION`: one or more code, docs, tests, or evidence changes are required before closure.
- `BLOCKED`: the completion claim depends on missing context or an unresolved decision.

Any edit after final critic approval invalidates the approval. Re-run implementation review when the edit changes the diff, then re-run the final critic. **Loop bound:** after three reviewer/critic revision cycles without convergence, consult first; then, unless the READ or EXPERIMENT exception below applies, stop and escalate to the user with both positions, the evidence and the consult. The helper is a consult-mode advisor from a model family different from both the author and the gate you are stuck against, as the runner's routing names it (in ZCode, `~/.zcode/AGENTS.md` "Second opinions and wedges"); give paths only, one consult per set of findings, and never treat the consult as an approval. When the consult's unblock is READ or EXPERIMENT and no finding needs an owner decision, apply it and run one more cycle without asking; escalate to the owner only if that cycle still does not converge, the consult needs an owner decision, or a dispute cannot be settled by running both sides' falsifiers. Each owner answer then authorizes up to two more cycles, and no answer means stop.
