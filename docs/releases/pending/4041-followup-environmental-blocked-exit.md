# Route an environmental `BLOCKED` to the user, and harden skill-text test helpers

Follow-up to PR #4041 (issue #3960):

- **`swarm-pr-feedback`:** the `NEEDS_USER_DECISION` status definition now
  also covers an environmental Stage B `BLOCKED` (no approved executor or
  complete runner receipt), which code edits cannot clear. Before this, Stage B
  sent that case to `NEEDS_USER_DECISION` while the definition only named
  product, UX, compatibility, or scope choices. The skill text forbids counting
  that reason toward the verified no-change terminal (the runtime gate does not
  check the reason; the controller's clean-intake-head requirement is what
  blocks a fixed item from taking that path), and `references/followup-dispositions.md` now names
  it as the second way a fixed item reaches the disposition table: it gets an
  `ASK`, and the unverified fix is not published until the user answers.
- **`issue-tracer`:** the Phase 4.5 revision rules in
  `references/critic-gate.md` now escalate a `BLOCKED` for a missing approved
  executor or complete runner receipt to the user instead of starting a
  revision cycle that edits cannot satisfy, and the skill's escalation
  triggers list that exit. `metadata.version` is bumped to
  3.0.5 in the canonical skill and both shims.
- **Tests:** the Stage B exit sentence, the status definition, and the
  issue-tracer exit are pinned verbatim. The five #3960 skill-text tests share
  one helper (`tests/unit/skills/skill-text.ts`) that resolves files from the
  repository root with a clear missing-file error, and whose section slicer
  ignores heading-like lines inside backtick or tilde fenced code blocks.

## Migration / breaking changes

None. Sessions that hit a missing executor or receipt now stop and ask the user
instead of looping on revisions.
