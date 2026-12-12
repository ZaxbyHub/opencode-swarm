## ADDED Requirements

### Requirement: Preflight separates planning and execution readiness

Preflight SHALL identify plan-dependent checks that cannot be evaluated before a plan exists and SHALL NOT report execution readiness in that state. An unreadable or invalid plan SHALL NOT count as a clean pre-plan state. Existing evidence and coverage requirements SHALL continue to apply at the execution gate.

#### Scenario: Effective OpenSpec projection exists before the plan

- **WHEN** preflight sees the projection and no plan exists
- **THEN** it identifies coverage as not yet evaluable, explains the prerequisite and does not report execution readiness

#### Scenario: A planned phase lacks valid coverage

- **WHEN** execution readiness is evaluated for a phase that requires coverage
- **THEN** missing, malformed or incomplete coverage still prevents execution readiness

### Requirement: Preflight reports the selected checkout’s secret matches

Preflight SHALL identify its scan scope and report candidate matches without exposing matched values. Standalone recursive directory scans (the `secretscan` tool and preflight) SHALL NOT descend into nested independent checkouts, and each such exclusion SHALL be disclosed. Duplicate occurrences in nested linked checkouts therefore SHALL NOT inflate the selected checkout’s count. Findings and incomplete coverage within the selected scope SHALL retain their blocking semantics; comments SHALL NOT be exempt as a class.

#### Scenario: Checkout contains linked worktree copies

- **WHEN** a selected checkout contains two candidate matches also present in nested linked worktrees
- **THEN** preflight does not count the nested occurrences as separate candidates in the selected checkout
- **AND** directly selecting a nested worktree scans that worktree in its own right

#### Scenario: A comment contains a genuine credential match

- **WHEN** a genuine credential is detected in a comment within the selected scope
- **THEN** preflight still fails and does not display the credential value
