## 1. Advise the read-only route

- [x] 1.1 Pin the reported extraction and existing denial behaviour with red/green controls, document the trusted input boundary, and add an actionable denial that names the host grep/read tools as the read-only route (no new tool or route is added). [unit] [spec: The guard handles verified read-only field extraction]
- [x] 1.2 Exercise the advisory denial and the existing denial cases (scoped roles still admit an in-scope inline eval) through the real shell adapter and mixed-operation guard; verify no new authority is granted. [integration] [spec: The guard handles verified read-only field extraction]

## 2. Verify the installed workflow

- [x] 2.1 Build and install in isolation, run the extraction from outside the clone, and rerun the affected guard and adapter suites. [smoke] [spec: The guard handles verified read-only field extraction]
  - Evidence recorded before the review fixes (on top of 9280a4aa2); not re-run at shipped head 679adeb0b
