### Fixed

- **Empty-lane merge-back no longer discards unmerged work (#4217 follow-up to PR #4235).** A lane whose branch has no commits beyond its base was reported as merged, and its worktree was force-removed, even when it still held staged or tracked changes (for example after a rejected auto-commit), sat on a detached HEAD, or had its branch moved. That could happen on the first merge-back, during coder-settlement recovery, on the resume path, and on the recovery-claim arm, for every landing strategy. Each of those paths now probes the lane first. When the lane holds work the landing did not carry, the merge-back fails with `EMPTY_LANE_UNMERGED_WORK:`, the lane is preserved, and the message names how to continue.
- Stage-B refusal advisories now strip control characters from echoed task and slot ids, matching the foreground gate.
- When a historical settlement lane path is reused by a later dispatch, the `HISTORICAL_SETTLEMENT_LANE_PATH_IN_USE` advisory now states the actual refusal reason.

### Known limits

See "Known limits (#4217)" and "Known limits (#4229)" in `4229-4217-stage-b-settlement-wedges.md`. The remaining lane-loss cases and the stale recovery authority are tracked in #4239; Stage-B evidence trust and the `enforce_receipts` rollback are tracked in #4240.

### Migration

None.
