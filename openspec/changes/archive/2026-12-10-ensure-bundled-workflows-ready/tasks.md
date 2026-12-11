## 1. Package the workflows

- [x] 1.1 Add a red installed-layout test and correct any packaging gaps; verify the tap formula separately from the upstream npm pack. [integration] [spec: Mode workflows are available before mode entry]
  - Evidence: CI package-check run 48604975071 at e7053858b; no per-host record retained

## 2. Verify readiness at mode entry

- [x] 2.1 Add red tests for partial/missing assets, retry after destination removal, and bounded failure; then fix readiness and guidance through each affected entry point. [unit] [integration] [spec: Mode workflows are available before mode entry]
- [x] 2.2 Build and install into isolated locations, run live mode entry and recovery checks outside the clone, and rerun affected tests and startup invariants. [smoke] [spec: Mode workflows are available before mode entry]
  - Evidence: CI package-check run 48604975071 at e7053858b; no per-host record retained
