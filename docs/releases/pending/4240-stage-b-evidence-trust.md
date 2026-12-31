### Fixed (#4240)

- Background Stage-B completion now honors `review_routing.enforce_receipts: false` throughout route admission and recovery. Disabled mode no longer stamps incomplete route state that blocks gate advancement.
- Task evidence and its requirements chain use an external authenticated pair head. Forged, replayed, truncated, mixed, and cross-project bytes cannot authorize gates or exemptions. Legacy unsigned members are quarantined and require a fresh current-plan coder `accepted_mutation` before authority returns.
- Council, lean-turbo, settlement, and background recovery evidence now require authenticated heads at their authoritative read and write boundaries.

The HMAC key and heads stay in user-scoped hive application data, outside project workspaces. Same-OS-user processes remain outside this trust boundary.
