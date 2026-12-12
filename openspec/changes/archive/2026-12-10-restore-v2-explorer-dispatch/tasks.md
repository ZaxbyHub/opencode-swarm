## 1. Distinguish capabilities

- [x] 1.1 Add a red test for a connected v2 shim without async launch, then distinguish the result from total client absence without breaking existing consumers. [unit] [spec: Explorer dispatch reports and uses host capabilities accurately]

## 2. Localise blocking dispatch

- [x] 2.1 Capture an isolated live reproducer with a deterministic read-only explorer; use lifecycle evidence to write a red regression before correcting a confirmed cause. If the incident cannot be reproduced, record the limitation and do not claim the timeout is fixed. [integration] [spec: Explorer dispatch reports and uses host capabilities accurately]
- [ ] 2.2 Build and install in isolation, exercise both routes on supported hosts outside the clone, and rerun affected dispatch, host adapter and cancellation tests. [smoke] [spec: Explorer dispatch reports and uses host capabilities accurately]
  - Not recorded; the PR shipped on unit-test evidence
