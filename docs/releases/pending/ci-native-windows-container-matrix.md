# CI: Add a native Windows container matrix

Windows-applicable OpenCode Swarm test suites now have a dedicated workflow that builds and runs them in pinned Windows Server Core containers on standard GitHub-hosted Windows VMs. The workflow covers pull requests, merge groups, and pushes to main, including a provable cold-image path. Existing platform jobs and Linux-only test assertions are unchanged. No migration or public API changes are required.
