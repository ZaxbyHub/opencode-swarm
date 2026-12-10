# Preflight readiness separates pre-plan state from execution readiness

## What

A preflight check with an effective spec but no Swarm plan could aggregate
to an overall pass even though the project was not ready for execution, an
unreadable or invalid plan store could likewise pass, and secret-scan
candidate findings could be reported from outside the selected checkout.
These cases are now scoped and reported correctly.

Changes:

- **Execution readiness reported, not aggregated to pass.** Preflight now
  distinguishes pre-plan readiness from execution readiness:
  - An effective spec without a Swarm plan reports an overall FAIL with
    `Execution not ready: no Swarm plan found`.
  - An unreadable or invalid plan store (a plan artifact is present but no
    plan loads, or the plan load throws) reports an overall FAIL with
    `Execution not ready: Swarm plan is unreadable or invalid`. This fails
    **with or without** an effective spec.
  - If the readiness probes themselves fail unexpectedly, preflight reports
    an overall FAIL with
    `Execution not ready: plan/spec readiness could not be resolved` and an
    error row, instead of rejecting.
  - Planned-phase coverage behaviour is unchanged.
- **Behaviour change for OpenSpec and SpecKit repositories.** A repository
  whose effective spec comes from OpenSpec or SpecKit but which has no
  `.swarm` plan yet now **fails** preflight (`Execution not ready: no Swarm
  plan found`) where it could previously pass. This applies to
  `/swarm preflight`, `opencode-swarm run preflight`, and the automation
  `phase_preflight` status, which now records a `failure` outcome with the
  same summary. Create a Swarm plan to clear it.
- **`/swarm preflight` loads the plan once.** The command reuses its own
  plan load for readiness and the evidence check, and a `.swarm` plan store
  is not loaded at all when nothing consumes it.
- **Secret-scan scope excludes real nested checkouts and discloses them.**
  The directory secret scan (the `secretscan` tool and preflight's secrets
  check) no longer descends into nested independent checkouts, so findings
  from an unrelated nested repository no longer attribute to the selected
  checkout. This **changes the scope of
  standalone recursive directory scans**. Only a real marker excludes a
  subtree: a regular `.git` file starting with `gitdir:` (linked worktree or
  submodule) or a `.git` directory containing a regular `HEAD`. An empty or
  arbitrary `.git` file, a `.git` directory without `HEAD`, and symlinked
  markers do not exclude anything. A well-formed marker excludes its subtree
  and is always disclosed; anyone able to write the working tree can forge a
  well-formed marker to hide a subtree, so the disclosure is the mitigation
  (git refuses to track `.git` path components, so such a marker cannot
  arrive through a commit). Every exclusion is disclosed: the result carries
  `nested_checkouts` (bounded relative paths), `nested_checkouts_count` (the
  real, uncapped count) and `nested_checkouts_truncated`, and the preflight
  secrets message states the count and paths (control characters in paths
  are escaped as `\xNN` (or `\uNNNN` for U+2028/U+2029)). `pre_check_batch` scans an explicit changed-file
  list, which is unchanged; when called with no files it still falls back to
  a directory scan (`runSecretscan(directory)`), and on that path its
  secretscan summary and persisted evidence (new optional `nested_checkouts*`
  fields) disclose the exclusion too.
