## 1. Separate readiness states

- [x] 1.1 Add red tests for absent and unreadable plans with effective specs; implement clear pre-plan diagnostics and preserve planned-phase enforcement. [integration] [spec: Preflight separates planning and execution readiness]

## 2. Make checkout scan output actionable

- [x] 2.1 Add red tests with real linked-worktree fixtures and safe credential-shaped test data; report selected-scope candidates and retain fail-closed incomplete/positive controls. [integration] [spec: Preflight reports the selected checkout’s secret matches]

## 3. Verify public entry points

- [ ] 3.1 Build and install in isolation, verify CLI and command-tool readiness outside the clone, and rerun the affected preflight and scanner tests. [smoke] [spec: Preflight separates planning and execution readiness] [spec: Preflight reports the selected checkout’s secret matches]
  - Not recorded; the PR shipped on unit-test evidence
