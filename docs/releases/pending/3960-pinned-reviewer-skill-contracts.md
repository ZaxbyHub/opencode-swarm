# Align canonical swarm skills with pinned read-only reviewers and runner-mediated probes

Addresses the five canonical skill contract mismatches reported in issue #3960:

- **Pinned read-only probe routing (`issue-tracer`, `swarm-pr-feedback`, `probe-provenance`):**
  `.opencode/skills/issue-tracer/SKILL.md` (Phase 4.5),
  `.opencode/skills/issue-tracer/references/critic-gate.md` (Phase 4.5 prompt
  and `## Independently re-run`), and `.opencode/skills/swarm-pr-feedback/SKILL.md`
  (Stage B reviewer and `test_engineer` lanes) now route execution probes from
  pinned read-only lanes through an authorized isolated executor and require
  adjudicating the resulting runner receipt by reference to
  `.opencode/skills/swarm-pr-review/references/probe-provenance.md`, marking the
  claim `BLOCKED` when no approved executor or no complete receipt exists.
- **Runner-originated probe receipt contract (`probe-provenance`):**
  `.opencode/skills/swarm-pr-review/references/probe-provenance.md` adds the
  `Runner-mediated probe receipt (pinned read-only lanes)` contract requiring
  `revision`, `command`, `cwd`, `inputs`, `interpreter and environment identity`,
  `exit status`, `separate stdout and stderr` carrying the decisive output,
  `timeout/truncation state`, `redaction status`, and `complete attempt inventory`,
  and refusing to certify incomplete receipts or producer-controlled captures
  supplied in answer to a Probe request (without altering class `(b)` default
  packet-supplied transcripts). The receipt's `revision`, `command`, `cwd`, and
  `inputs` must match the Probe request, the executor must not be the
  implementer or producer of the change under review, and the lane takes the
  receipt from the runner directly rather than through the producer's packet.
- **Host-neutral pinned reviewer selection (`orchestrating-subagents`):**
  `.opencode/skills/orchestrating-subagents/SKILL.md` and its byte-identical
  mirror `.claude/skills/orchestrating-subagents/SKILL.md` update the Reviewer
  role mapping to select a host-provided pinned reviewer agent type instead of
  bare `general-purpose`, preserving strongest-model, high-effort, and fresh
  context requirements, and explicitly specifying the fallback (disclosed
  fresh-context `general-purpose` reviewer or `BLOCKED`) when the pinned type is
  missing or below tier.
- **Scope fallback without `declare_scope` (`swarm-implement`):**
  `.opencode/skills/swarm-implement/SKILL.md` (Phase 3) gates `declare_scope` on
  runtime availability and adds the host-native / explicit allowed-files +
  non-goals + mechanical diff verification fallback matching `swarm-pr-feedback`.
- **Independent strongest-tier check author (`issue-tracer`):**
  `.opencode/skills/issue-tracer/SKILL.md` (Phase 2.5) and
  `.opencode/skills/issue-tracer/references/acceptance-checks.md` reconcile
  check-author selection to require an independent author off the implementer's
  model at the strongest tier available to the session (a stated rule, not a
  cost default), record the author's agent type and model in
  `02-reproduction.md`, and use a disclosed same-model fresh-context author or
  `BLOCKED` when only the implementer's model is routable, without changing
  Phase 2 explorer tiering.

## Migration / breaking changes

No migration step and no configuration change. Two behavior changes are
visible in skill-driven sessions:

- A pinned read-only reviewer or test-engineer lane no longer runs a probe
  itself. It asks an authorized isolated executor for a runner receipt and
  reports `BLOCKED` when no executor or complete receipt exists. In
  `swarm-pr-feedback` Stage B that `BLOCKED` is surfaced to the user as
  `NEEDS_USER_DECISION` instead of restarting the Stage A/B loop.
- `swarm-implement` no longer stalls when the runtime lacks `declare_scope`:
  it uses the host's native scope mechanism, or exact allowed files and
  non-goals in the delegation prompt plus a mechanical diff check.

Existing skill mirror contracts and progressive-disclosure line-count ratchets
remain satisfied.
