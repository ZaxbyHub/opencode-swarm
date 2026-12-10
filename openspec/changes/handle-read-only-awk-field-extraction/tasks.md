## 1. Establish the read-only route

- [x] 1.1 Pin the reported extraction and existing denial behaviour with red/green controls, document the trusted input boundary, and implement a bounded read-only route plus an actionable denial. [unit] [spec: The guard handles verified read-only field extraction]
- [x] 1.2 Exercise the supported route and the unchanged fail-closed cases through the real shell adapter and mixed-operation guard; verify no new authority is granted. [integration] [spec: The guard handles verified read-only field extraction]

## 2. Verify the installed workflow

- [x] 2.1 Build and install in isolation, run the extraction from outside the clone, and rerun the affected guard and adapter suites. [smoke] [spec: The guard handles verified read-only field extraction]
