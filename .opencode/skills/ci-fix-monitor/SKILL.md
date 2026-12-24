---
name: ci-fix-monitor
description: >
  Monitor CI on a PR, diagnose failures, fix them, and re-push until green.
  Covers reading CI logs, classifying failure types (check-title, package-check,
  test failures, lint), determining the correct fix, and re-pushing.
metadata:
  audience: swarm-plugin
---

# CI Fix & Monitor Protocol

Activates when the user asks to monitor CI, fix CI failures, or resolve red
checks on a PR.

## Environment note — tool availability

This skill was originally written for desktop Claude Code (Windows) with `gh`
CLI. In the **remote execution / GitHub MCP** environment, use the equivalent
MCP tools instead:

| Capability needed | `gh` CLI | Example remote-MCP shape (resolve the real names via ToolSearch) |
|---|---|
| `gh pr checks <number>` | `mcp__github__pull_request_read` method `get_check_runs` |
| `gh pr view <number> --json checks` | `mcp__github__pull_request_read` method `get_check_runs` |
| `gh run view <run-id> --job <job-id> --log` | `mcp__github__get_job_logs` with `job_id` and `return_content: true` |
| `gh pr edit --title` | `mcp__github__update_pull_request` with `title` |
| `gh pr view --json mergeable` | `mcp__github__pull_request_read` method `get` |

> MCP tool names are injected by the runtime harness and are NOT stable across
> environments. Treat the right-hand column as an example SHAPE only: resolve
> the actual tools by CAPABILITY (PR read with check-run support, job-log read,
> PR update) via `ToolSearch` before first use in a session — never assume a
> specific `mcp__github__*` name exists (issue #2131 finding 9).

## Step 1 — Fetch current status

Fetch all check runs for the PR head commit. If all green: report success
and stop.

## Step 2 — Classify each failure

| Failure type | Root cause pattern | Fix action |
|---|---|---|
| **check-title** | PR title lacks `<type>(<scope>):` prefix | Update title via PR edit |
| **package-check** | npm tarball validation failed (source/build/package-manifest problem) | Fix source/build/manifest — see section below. Not generated-file drift. |
| **branch behind main** | Branch is behind main; main had a release commit; CI uses merge-commit checkout | Rebase onto main, force-push — see section below |
| **lint/quality: format** | Code style violations (long lines, spacing) | `bunx biome format --write <files>` then commit |
| **lint/quality: lint** | Lint rule violations (noExplicitAny, etc.) | `bunx biome check --write <files>` or fix manually |
| **unit test** | Test failures | Read log, fix code, commit |
| **integration** | Integration failures | Read log, check if pre-existing on main |
| **macOS unit test** | Cross-platform file I/O race (atomic write-then-read returns null on macOS) | See "macOS file I/O fixes" below |
| **security** | SAST/secret findings | Read log, fix or suppress with justification |
| **smoke** | Smoke test failures | Read log, check if environment-specific |

## macOS file I/O fixes (cross-platform atomic write)

macOS/APFS has different filesystem timing than Linux ext4. `fs.renameSync` can
complete before the data is visible to subsequent reads. The most common
manifestation is `unit (macos-latest)` failing on tests that write-then-read
atomic files (e.g., `curator atomic write > writeCuratorSummary > after write,
readCuratorSummary reads file back successfully`), while the same tests pass
on `ubuntu-latest` and `windows-latest`.

**Canonical patterns:** See
`file:.opencode/skills/writing-tests/SKILL.md`
§ Cross-Platform Requirements → "macOS rename-visibility race" for the
full three-layer fix pattern (bunWrite + ENOENT retry + Node FileHandle.sync()
not fsync()). This skill is a triage pointer; the canonical technical
reference lives in `writing-tests` so it survives any regeneration of this
`generated/` file.

**Related security test pattern:** if the CI failure involves a long task ID
or path, the security test `ADVERSARIAL: Command Services Attack Vectors >
Attack Vector 1: Malformed Arguments > EVIDENCE: extremely long task ID
(buffer overflow) - ACCEPTED by regex but no crash` requires a path length
guard BEFORE `validateSwarmPath` in `src/evidence/manager.ts:loadEvidence`.
See `file:.opencode/skills/engineering-conventions/SKILL.md`
for the evidence file flow that this gate check triggers on macOS CI.

## Step 3 — Diagnose with logs

For every failed check, fetch the full log content. Fetch only the tail
(last 80–100 lines) unless the error is near the start.

Read the log carefully before concluding root cause. Distinguish between:
- a failure introduced by this PR,
- a pre-existing failure on `main` (verify by checking main's last CI run for
  the same check), and
- a failure caused by the CI environment or branch drift.

## Step 4 — Fix

### check-title
No commit needed. Update the PR title.

### package-check failure

`package-check` validates the npm tarball (`npm pack` + tarball contents). A
failure is a source/build/package-manifest problem, **not** generated-file
drift. `dist/` is generated and NOT committed — do not stage it. Run
`bun run build` locally only when you need the bundle to verify the failure:

```bash
bun run build
node --input-type=module -e "await import('./dist/index.js'); console.log('dist import OK')"
```

Fix the underlying source/build/`package.json` `files` manifest issue, then
commit the source fix (not `dist/`) and push.

### branch behind main (version drift)

**Identifying this case:** A version string differs (`version: "X.Y.Z"` changed
to a higher version) because main had a release commit after the branch was cut,
and GitHub Actions checks out the merge-commit for CI. Rebase onto main to pick
up the release commit.

**Fix:**

```bash
git fetch origin main
git rebase origin/main       # fast-forward the branch onto the release commit
# If the rebase halts with conflicts, run `git rebase --abort` and escalate
# to the user — do not attempt to resolve a conflicted rebase automatically.
git push --force-with-lease origin <branch>   # force-push is required after rebase
```

> `--force-with-lease` is safe here: it refuses to overwrite commits that
> appeared on the remote after your last fetch. After the rebase, the local
> branch has diverged from remote history — a regular push will be rejected.

- Do NOT stage or commit `dist/` — it is generated and NOT committed; there is no committed-dist drift check
- After a rebase, a force-push is required and expected — do not try a regular push

### lint/quality: format violations

Biome format violations (line too long, spacing, bracket style) — these can
appear when a code change introduces a line that exceeds Biome's print-width.
Auto-fix only the changed files to minimize noise:

```bash
bunx biome format --write src/path/to/changed-file.ts
bun test src/path/to/changed-file.test.ts   # verify tests still pass after format
git add <files>
git commit -m "style: apply Biome formatting"
git push origin <branch>
```

> Do NOT run `bunx biome format --write .` on the entire repo unless instructed
> — this can introduce formatting changes in unrelated files and bloat the diff.

### lint/quality: lint rule violations

```bash
bunx biome check --write <specific-file>
# or fix manually if --write does not handle the rule
```

### integration failures

Check whether the same check failed on `main`'s last CI run before treating
it as PR-introduced. If pre-existing: document the finding and skip. If
introduced by this PR: collect the full failure log, the test name, and the
first error line, then delegate to a coder with that evidence.

### security (SAST/secret findings)

Fetch the full log. If it is a secret/credential finding: confirm the file
and line, remove or rotate the credential, and commit the fix. If it is a
SAST code-quality finding: collect the rule ID, file, and line, then
delegate to a coder. Do NOT suppress findings without an explicit
justification comment approved by the user.

### unit test / smoke failures
Delegate to coder with specific failure details (test name, assertion, first
error line). See execute skill.

## Step 5 — Push and monitor

After pushing, subscribe to PR activity (if in webhook/MCP context) and wait
for the next CI event rather than polling. Do not push a second time until the
CI result from the first push is confirmed.

If no CI event arrives after a reasonable wait (e.g., checks are still queued
and stalled), re-fetch check status manually via `get_check_runs` and report
the stall state to the user rather than waiting indefinitely.

### Merge-queue entry stuck (orphaned entry)

When a PR has been queue-eligible for longer than the threshold (default 150
minutes; override with `--threshold <minutes>`) with no
`gh-readonly-queue/main/pr-<n>-*` build in a non-terminal state (`queued`
counts as active — run-level status stays `queued` under runner contention
while the group's jobs execute), run the detector (issue #3265):

```
node scripts/check-merge-queue-progress.mjs --pr <n>
```

The detector prints `<VERDICT> pr=<n> age=<minutes> state=<state>`; exit 2
only for `ORPHANED`, 0 otherwise, 1 for usage/gh errors. On `ORPHANED` with
`state=OPEN`, apply the printed recovery:
`gh pr close <n> --comment "orphaned queue entry" && gh pr reopen <n> && gh pr merge <n>`.
The detector itself suppresses the recovery when the PR is not OPEN. Never
cancel runs that do not PREDATE the current entry — blanket-cancelling
non-completed runs is harmful (ghost-concurrency zombies hold the workflow's
concurrency group and a re-enqueued entry queues behind them). A removed
entry (`UNKNOWN` over `removed_from_merge_queue`) is cross-checked against
PR state: `MERGED` consumed it legitimately; an `OPEN` PR is the
bot-eviction class whose recovery is a plain re-enqueue (`gh pr merge
--auto`). Verify the check rollup manually — the detector does not fetch it.
The `reviewDecision` rollup reads EMPTY even with live approvals; use the
reviews API.

### Failed merge-group batch classification

For a failed `merge_group` batch, classify it before diagnosing
(issue #3487):

```
bun scripts/ci/merge-group-stale-runner-classifier.ts --run <run-id>
```

The classifier reads per-job step evidence. For a job that ended neither in
success nor skipped, whose runner it cannot place from the workflow's routing,
and whose id is usable and unique in the run, it requests that job from the REST job endpoint and keeps the
labels only when the response is bound to the exact job and run; the labels
count only for that run, and only on the CLI's own copy of the job. It then
requests a log by job id from the REST job-logs endpoint for every failing
job of pool provenance whose id is usable and denotes exactly one job in the
run; a hosted or unverified cell gets no log request. That log is
confirmation only, and it is read only on the way to a
`runner-stale-clone` verdict: every other verdict is decided without reading
a log, whether or not one was requested, and none quotes one (the evidence-gap
reason says the logs were not consulted). It exits 0 for every verdict and 1
only for a usage error or when the run's job list cannot be read; a list longer
than its 4096-row bound is read as empty, so the verdict is `unknown` (`no
failures to classify`). A failed
job-detail request leaves the cell unverified and prints its cause to stderr;
the dedicated diagnostic
(`checkout death with unknown runner`) names checkout deaths only. Accepted
labels set a cell's provenance whatever it failed at — a conditional work
failure with pool labels and a usable, unique id is named under
`pool legs not green` and gets a log request — but only a pool checkout
death can support `runner-stale-clone`.
The verdict follows the run's failing jobs, in a fixed order. With no failing
job it is `unknown` (`no failures to classify`). With a real work failure —
checkout succeeded and a step outside the cascade whitelist failed — it is
`test-failure`. Otherwise, with a failing job that has no steps, no checkout
step, or no failed step recorded, it is `unknown` (`evidence gap`). Otherwise
`runner-stale-clone` needs at least one pool checkout death and no failing job
that is anything else than a pool checkout death or a `unit-passed` cascade;
every other batch here is `unknown` — `unexplained failure in …` when a
failing job is a checkout death of another provenance or a failure the payload
does not recognise, and `no pool job failed at checkout` when the only
failures are cascades. Two kinds of clause are appended to a reason when they
have entries: one names each job whose conclusion is neither success nor
skipped and that is neither a checkout death nor a `unit-passed` cascade, by
its provenance; the other names each unverified checkout death. Cancelled and
timed-out cells are not failing jobs: the runner detail of a
switch-conditional one is requested only to name its runner, and none gets a
log request. A log is requested for a failing job of pool provenance with a usable, unique id
whatever it failed at, so a pool-labelled cell that failed with no failed
step recorded gets one too; the request does not make it a work failure. A
failed log request loses only the
confirmation, which only a `runner-stale-clone` reason then shows, as
`step evidence only` for a pool checkout death.

- `runner-stale-clone`: jobs with pool runner provenance died at their
  `actions/checkout` step and every other failing job is explained. Read the
  reason before acting. `confirmed by …` means the stale-clone signature was
  found in that job's own log: repair is out-of-band, then re-enqueue
  idempotently; do NOT `gh run rerun --failed` an evicted batch. `a suspected
  pool checkout failure, not a confirmed stale clone` means a non-blank log
  was fetched and did not carry the signature — read the job log before
  repairing. `step evidence only` means no log, or a blank one, could be had,
  or two jobs share the id so the log could not be bound to one of them.
- Every verdict's reason names each job whose conclusion is neither success
  nor skipped and that is neither a checkout death nor a `unit-passed`
  cascade — whatever its conclusion: cancelled, timed out, a work failure, an
  evidence gap or an unrecognised failure — under `hosted legs not green`,
  `runner unknown, not green` or `pool legs not green` by its provenance.
  Only `runner-stale-clone` adds a green claim, and only when a hosted leg
  succeeded and no job is so named; skipped jobs are counted, not claimed
  green.
- `unit (macos-latest, 1..3)` and every `coverage-shard (N)` are
  switch-conditional: on `merge_group`, the unit cells run on the pool only
  while the effective value of `vars.UNIT_MAC_POOL` is `on`, and the coverage
  shards run on the pool unless the effective value of `vars.COVERAGE_HOSTED`
  is `on`. The effective value is the repository variable, or the
  organization's variable of that name when the repository has none. A
  checkout death in one of these cells is pool-side only when
  its accepted runner labels say so, and an id that more than one job in the
  run carries gets no request (a payload row that degrades keeps its id), so
  such a death is unverified. With no accepted labels it is unverified
  (`checkout death with unknown runner`); with accepted hosted labels it is a
  known-hosted death, and no pool hint is given. Either way the verdict is
  `unknown`, unless a real work failure outranks it and makes the verdict
  `test-failure`. When another failing job has no steps, no checkout step, or
  no failed step recorded, the verdict is still `unknown` and only the reason
  differs: `evidence gap`, which does not name a known-hosted death, instead
  of `unexplained failure in …`, which does.
- `test-failure` outranks a coexisting checkout death: a real failing job is
  named in the reason, and checkout deaths are split into pool-provenance and
  other; read the failing job's log. `unknown`: no failing job, an evidence
  gap, an unexplained failure, or a batch whose only failures are cascades —
  inspect the run manually. Real work failures can never be excused
  as runner-side, even with no logs.

These steps shell out to `gh` and repo-local scripts; in the remote/MCP
environment where `gh` is unavailable, report the queue or batch state to
the user instead of attempting the recovery.

## Step 6 — Verify all green

Do NOT declare victory until ALL required checks pass. A check in `skipped`
state is acceptable only if the same check was skipped on the base branch
(i.e. the workflow gates on a path filter). Confirm this explicitly.

## Standalone retry bound

When this skill is invoked directly (not composed via `swarm-ci-monitor`'s
own 5-iteration counter), cap fix-push cycles at 5 iterations. If the PR is
still not green after 5 fix-push cycles, stop and escalate to the user with
the last failing check and a short log excerpt rather than looping
indefinitely.
