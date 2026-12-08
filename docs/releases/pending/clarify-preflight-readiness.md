# Preflight readiness separates pre-plan state from execution readiness

## What

A preflight check with an effective spec but no Swarm plan (or with an
unreadable/invalid plan) could aggregate to an overall pass even though the
project was not ready for execution, and secret-scan candidate findings could
be reported from outside the selected checkout. Both cases are now scoped
correctly.

Changes:

- **Execution readiness reported, not aggregated to pass.** Preflight now
  distinguishes pre-plan readiness from execution readiness: an effective
  spec without a Swarm plan, or with an unreadable/invalid plan, reports an
  overall FAIL with `Execution not ready: no Swarm plan found` or
  `Execution not ready: Swarm plan is unreadable or invalid` instead of
  aggregating to pass. Planned-phase coverage behaviour is unchanged.
- **Secret-scan findings scoped to the selected checkout.** Candidate
  findings are now scoped to the selected checkout: nested linked checkouts
  (a direct regular-file or directory `.git`; symlinked `.git` markers are
  excluded from detection) are excluded from the selected scope and reported
  separately as `nested_checkouts` with a bounded count, so findings from an
  unrelated nested repository no longer attribute to the checked-out
  project. Standalone recursive scanning behaviour is unchanged.
