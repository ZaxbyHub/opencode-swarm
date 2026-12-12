## Hypothesis

The checkout scan and phase-coverage check are independent. One counts raw filesystem findings across nested worktrees; the other treats the presence of an effective spec as sufficient to require a phase report.

## Evidence

The [preflight scanner](../../../../src/services/preflight-service.ts#L521-L608) scans by directory and turns any non-zero finding count into a failure; `.worktrees` and `.claude/worktrees` are not in the scanner’s [default excluded-directory set](../../../../src/tools/secretscan.ts#L157-L180). The incident’s separate scan reported two paths repeated across three checkouts. This is not a finding about Markdown requirement parsing.

The [evidence check](../../../../src/services/preflight-service.ts#L658-L690) skips when `loadPlan` returns no plan. The [coverage check](../../../../src/services/preflight-service.ts#L781-L810) instead checks for an effective spec and requires the selected phase’s coverage file. [Command documentation](../../../../docs/installation.md#L918) describes preflight as checking the current plan before starting a phase. It does not establish that that check should certify readiness for execution with no plan.

## Root Cause

The scan summary conflates candidate matches and their duplicate checkout locations. The phase-coverage check lacks the plan-readiness distinction used by its neighbouring evidence check. The proposed pre-plan behaviour is a product contract change; the existing execution gate is not itself a defect.

## Blast Radius

Behaviour impact: **yes** — `Preflight separates planning and execution readiness` and `Preflight reports the selected checkout’s secret matches`. Cover CLI and command-tool output (which derive the current phase), service callers that supply a phase, native and projected specs, no plan versus unreadable plan, clean versus incomplete scans, and direct scans of selected worktrees. Do not exempt comments wholesale, suppress true findings in the selected checkout, report a scan as complete when it is not, or weaken existing phase execution/closure gates.
