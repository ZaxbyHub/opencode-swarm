# Merge-queue CI policy — Stage D and Stage A decision record (#2552)

## Status and scope

**Record date:** 2026-09-06
**Evidence:** post-#2551 baseline, 2026-09-03T21:55:18Z through
2026-09-05T23:27:21Z; current Stage-A window, 2026-09-03T21:57:31Z through
2026-09-06T22:14:18Z.

This document accompanies the Stage-D recursive integration and gate-hygiene
changes for issue #2552. It records what the observed data supports and what
remains deliberately unchanged. The Stage-D workflow change makes integration
test discovery recursive; this record does not change branch protection,
merge-queue settings, or runner implementation.

The retained policy is:

- event-scoped cancellation: `merge_group` runs may cancel a superseded run
  sharing the same queue ref, while `pull_request` and manual runs remain
  non-cancelling;
- a `timeout=90m` status-check timeout;
- `build_concurrency=5`; and
- `ALLGREEN` / only-non-failing merge eligibility.

The exact required-context contract is maintained in
`scripts/required-check-contract.json` and reconciled with the captured
GitHub evidence in `docs/ci/required-check-evidence.json`. The capture is
freshness-bound and the `required-check-contract` detector fails closed for
missing, stale, mismatched, renamed, or event-skipped required contexts. The
`drift` workflow now has a `merge_group: [checks_requested]` trigger, but
`drift` remains an intended-required notice until an authorized operator has
observed its merge-group runs and promotes it in active ruleset `17809658`.
The current capture deliberately separates facts: `captureSha` pins the
external workflow/event observation to base `012c4e40db4a63dd9b771cb99d57c565949d2931`,
where the pinned Contents blob for `drift-check.yml` already declares the
`merge_group` trigger, yet the run map records no successful drift merge-group
run at that capture. The capture includes concrete CI and PR Standards
merge-group run receipts `38204222229` and `38204222210`. Therefore the
missing external drift run is a visible nonblocking promotion divergence;
missing events for any already-required context remain blocking, and the local
proposed workflow must still carry the trigger.

The merge-group release-please ride-along is intentional: the guard uses the
anchored head commit's release predicate, not the user who queued the group.
Pull-request owner-file edits additionally require the exact trusted actor
`github-actions[bot]`. The guard does not derive versioned release-note paths;
normal `docs/releases/pending/*.md` fragments remain valid.

The Stage-A retain-six decision is landed by this record for the current
evidence window. No Windows-ten implementation is landed; only a future
Windows-ten experiment remains unlanded and gated by the reopening criteria.
Superseded on 2026-12-21: the record "Unit shard count — six to ten
(2026-12-21)" under "Explicit decisions" raised the unit matrix to ten shards
on every OS without meeting that gate's queue branch.

## Post-#2551 baseline

The baseline window is **2026-09-03T21:55:18Z through
2026-09-05T23:27:21Z**. The outcome sample contains 48 samples from 50 attempts;
the attempt count is retained separately so that retries and duplicate
references are not silently folded into the outcome denominator.

| Measure | Observed value |
| --- | --- |
| Sample outcomes | success 33; failure 15; cancelled 0 |
| Attempts | 50 |
| Duplicate references | 5 |
| Same-reference overlaps | 0 |
| Windows marker | `last22/33` |
| Account concurrency | unknown |

Baseline shorthand: `sample48 success33 failure15 cancelled0 attempts50 duplicate-ref5 same-ref overlaps0`.

Durations below are in minutes unless a field explicitly says otherwise.

| Duration | Average | P50 | P95 | Maximum |
| --- | ---: | ---: | ---: | ---: |
| `run_duration` | 26.97m | 32.55m | 46.65m | 53.05m |
| `created - updated` | 28.43m | not reported | 51.42m | 61.45m |

The total billable duration was `total_ms=0`.
For audit tooling, the compact duration records are `run_duration avg26.97m p5032.55 p9546.65 max53.05` and `created-updated avg28.43 p9551.42 max61.45`.
The compact Windows records are `Windows last22/33 tail avg8.29 p509.05 p9513.97 max17.12` and `first Windows start proxy avg2.77 p501.78 p959.98 max12.35`.

The Windows tail was **average 8.29m, P50 9.05m, P95 13.97m, maximum
17.12m**. The first Windows start proxy was **average 2.77m, P50 1.78m,
P95 9.98m, maximum 12.35m**.

Failure classes were `rust=7`, `windows-unit=1`, and `coverage=7`. These
classes account for all 15 observed failures; the account-level concurrency
limit was not available, so the data cannot establish a provider throttle.

## Explicit decisions

### Status check timeout

**Decision:** retain the 90-minute timeout.

The observed maximum `run_duration` was 53.05 minutes and the maximum
`created - updated` interval was 61.45 minutes. The existing 90-minute value
therefore leaves operational margin without treating the measured tail as a
reason to relax a required check.

**Expected benefit.** Preserve enough headroom for a slow merge-group run while
avoiding an open-ended wait in the queue.

**Preserved gates.** Required checks still have to report a passing result, and
the host check-name gate remains authoritative for the exact names emitted by
the host, including matrix-leg names where applicable.

**Validation.** Recompute the timeout comparison over the next post-land
window: record the maximum `run_duration` and `created - updated` values, then
check that every required check settled before 90 minutes. Attach the C9
receipts described below rather than treating a dashboard view as proof.

**Rollback.** If a later, approved baseline shows that 90 minutes is
insufficient, change the policy through a new decision record after reviewing
the host check-name evidence. Do not widen the timeout as an unrecorded
workaround for a single run.

### Coverage shard job ceiling (self-hosted pool)

**Decision:** raise `coverage-shard`'s job-level `timeout-minutes` from 30 to 45
(PR #3404). The self-hosted VM's 8 concurrent runner slots ran coverage shards
past the old 30-minute ceiling (4 of 6 killed at exactly 30m in the first
fully-routed merge-group batch, 2026-10-23; the physical host's instances and
GitHub-hosted runners measure ~24m per shard), and the cancelled matrix
fail-closed the `coverage` aggregator, evicting the group. The 90-minute
status-check timeout above leaves worst-case shard (45m) + aggregator (10m)
comfortably inside.

**Reopening gate:** if a future batch still kills shards at 45m, the fix is
fewer concurrent VM slots per host (host-side), not a higher ceiling.

### Coverage shard job ceiling — second raise (2026-11-29)

**Decision: raise `coverage-shard`'s job-level `timeout-minutes` from 45 to 60**,
superseding the reopening gate above. This is the new decision record that
the "Status check timeout" section requires for a change to a recorded
setting; it stands with the repository owner's approval, given on
2026-11-29 and recorded on the pull request that carries it.

**Evidence.** The premise of the reopening gate — that a kill at 45m is slot
contention on a ~24-minute shard — no longer holds. In every code-PR
merge-group build between 02:00Z and 13:48Z on 2026-11-29 each shard measured
29–45 minutes (started → completed, minutes; "killed" = cancelled with
"exceeded the maximum execution time of 45m0s"):

| run | PR | 1 | 2 | 3 | 4 | 5 | 6 |
|---|---|---|---|---|---|---|---|
| 46213975074 | #3968 | 29.6 | 44.2 | 26.4 | 41.0 (failed) | 26.7 | 38.5 |
| 46217690474 | #3968 | killed | killed | 40.4 | 43.7 | 39.2 | 40.5 |
| 46222386073 | #3968 | killed | killed | 40.6 | 42.1 | 39.4 | 41.1 |
| 46226323887 | #3968 | 30.5 | killed | 39.6 | 41.3 | 38.8 | 40.2 |
| 46230449231 | #3968 | 44.7 | 29.9 | 38.6 | 39.8 | 38.1 | 39.2 |
| 46244727374 | #3976 | killed | killed | 30.2 | 42.9 | 39.7 | 41.9 |
| 46249988563 | #3971 | 31.1 | 41.6 | 42.4 | killed | killed | 41.5 |
| 46259350318 | #3978 | 40.0 | killed | killed | 39.5 | 42.2 | 39.3 |
| 46264963890 | #3978 | 40.9 | killed | 30.1 | 40.5 | 29.0 | 40.0 |

Seven of the nine builds lost at least one shard to the ceiling and the entry
was evicted; in one more a shard failed on a test; one succeeded, with a
longest shard of 44.7 minutes. A killed shard's true duration is not known —
it is cut at the ceiling — so the completed shards are a lower bound on how
long the slowest shard needs. Each test file runs in its own process under
coverage (`scripts/ci/run-coverage-gate.sh`), about three seconds a file on
the pool.

**Sizing.** 60 minutes clears the longest shard that has completed (44.7m)
with about a third in hand. The merge queue's status-check timeout is 180
minutes (ruleset 17809658, read on 2026-11-29) — not the 90 minutes the two
sections above record, which describe the earlier setting — so worst-case
shard (60m) + aggregator (10m) stays inside it. A higher ceiling was not
taken: fifteen more minutes of pool occupancy per shard is not supported by a
measurement yet.

**Validation.** The fix's own merge-group build is the canary, since a
merge-group run executes the workflow as merged: every shard must complete and
every required check must be green. Record each shard's duration from that
build here. The first code-PR builds after it are the second reading.

**Readings (2026-11-29).** Three merge-group builds carried this change before
it merged. Started → completed, minutes; "—" = still running when the run was
cancelled.

| run | enqueued | other group on the pool | 1 | 2 | 3 | 4 | 5 | 6 | outcome |
|---|---|---|---|---|---|---|---|---|---|
| 46281929217 | 16:04Z | one, from 16:06Z | 43.7 | 30.0 | 38.6 | 39.8 | 37.9 | 28.2 | every shard completed; the entry was removed for a unit failure that is not a ceiling item (a Windows test teardown, #3983) |
| 46287582436 | 17:04Z | #3979's own group, until 17:44Z | 27.6 | — | 42.3 | — | — | 41.9 | removed for a unit failure that is not a ceiling item (a macOS test teardown, #3852); the run was then cancelled |
| 46293575932 | 18:08Z | one, from 18:14Z to 18:23Z | 40.6 | 39.7 | 45.3 | 47.1 | 28.8 | 41.1 | success; merged 19:11Z |

In the last build two shards ran longer than the 45m this raise replaced. For
comparison, #3979's own group (run 46286231225) was built under the 45m
ceiling while #3982's group also used the pool from 17:16Z, and completed at
29.2–43.4 minutes. The code-PR builds enrolled at 19:12Z (#3978, #3983) are
the next reading.

**Stop rule.** If a shard is killed at 60m, do not requeue on the same
ceiling and do not raise it again on this record: classify the failure first,
measure per-shard timing with no other build on the pool, and bring a new
decision record. A test that fails on its own time budget is a flake-class
item with its own record, not a ceiling item.

**Rollback.** Revert the raise. The 45m ceiling and the reopening gate above
stand again unchanged.

**Coverage-shard test class:** suites asserting child-process exit/buffering
semantics and wall-clock bounds skip under coverage shards (see the shared
rationale in the `bun-compat`/`*-subprocess-bounds`/`store-replay-bounds` test
headers, PR #3404): coverage instrumentation distorts those semantics on
shared self-hosted hosts, and the gate fails on any single test. The hosted
unit matrix keeps the class fully enforced. Re-attempting coverage-on-pool
validation for this class needs instrumentation-robust tests first.

### Unit job ceiling — first raise (2026-11-29)

**Decision: raise the `unit` job's `timeout-minutes` from 40 to 50.** This is
a new decision record under "Explicit decisions", the form this document uses
for changing a recorded setting: the comment above the value had asked for
this re-evaluation. The change takes effect only with the repository owner's
approval, recorded on the pull request that carries it; until that approval is
given the pull request stays a draft and is not enqueued.

**Evidence.** The comment above the 40m value (measured 2026-10-18) said
Windows unit cells took ~19–37 minutes and that the ceiling "leaves as little
as ~3 min of headroom there; re-evaluate the shard count or timeout before the
inventory grows much further". In merge-group run 46318850372 (2026-11-29,
jobs started 22:42:33Z) the six Windows unit cells measured (started →
completed, minutes; "killed" = cancelled with "exceeded the maximum execution
time of 40m0s"):

| run | 1 | 2 | 3 | 4 | 5 | 6 |
|---|---|---|---|---|---|---|
| 46318850372 | 35.5 | 36.5 | 31.4 | 36.7 | killed (40.2) | 30.8 |

The killed cell failed `unit-passed` and the entry was removed from the queue.
One of that day's ten merge-group builds lost a unit cell this way. Why that
cell was the slowest was not traced, and one day's sample does not show a
trend (issue #3987).

**Sizing.** 50 minutes clears the longest cell that completed in that run
(36.7m) with about a third in hand, the rule the coverage record above uses.
The killed cell's own need is unknown — its time is cut at the 40.2-minute
kill — so 36.7 minutes is a lower bound on what the slowest cell needs; the
canary and stop rule below are the check on that.
45 would leave about a fifth in hand; 60 is more than the unit measurements
support. The release workflow's wait for a dispatched `ci.yml` moves with the
ceiling (`wait_for_dispatched_run ci.yml 600 5`), and the timeout ratchet test
pins the two together. The release job that performs those waits,
`cleanup-release-fragments`, moves from 80 to 90 minutes: the workflow-timeout
checker requires a job's ceiling to cover the sum of its wait budgets, which
the larger wait raises to 89 minutes.

**Validation.** The pull request's own merge-group build is the canary, since a
merge-group run executes the workflow as merged: every unit cell must complete
under 50 minutes. Record the cells' durations from that build here.

**Self-hosted pool cells.** The ceiling also applies to macOS shards routed
to the self-hosted pool (`UNIT_MAC_POOL`), so a hung pool cell can now hold a
Mac slot for 50 minutes rather than 40. At the worst case of three entries x
three shards on four slots, three rounds at the ceiling is 150 minutes of the
queue's 180-minute status-check timeout, before the `quality` job ahead of
`unit` and other pool-routed jobs are counted. That pool's own stop rule (any
merge group older than 60 minutes with a pool cell unassigned or running)
prompts the operator to turn the pool off and dequeue in-flight groups well
before that bound; switching it off alone does not re-route a group already
built.

**Stop rule.** If a cell is killed at 50m, classify the failure first and do
not answer it with a higher number on this record; bring a new one. More unit
shards — the comment's other alternative — are the follow-up if the next
sample still presses the ceiling.

**Rollback.** Revert the raise. The 40m ceiling, the release wait budget of
480 polls and the release job's 80 minutes stand again unchanged.

### Unit shard count — six to ten (2026-12-21)

**Decision: raise the `unit` matrix from six shards to ten on every OS.**
`shard: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]`, `num_shards=10`, and the
`unit-passed` completeness check's `--shards 10` move together. The 50-minute
ceiling above does not change. `coverage-shard` stays at six shards and its
six-file loops: its pool has its own ceiling record, and coverage shard N is
no longer the file set of `unit (ubuntu-latest, N)`; each coverage shard
writes its own manifest of the files it measured. The Windows container
workflow (`windows-container-ci.yml`, lanes `unit-1` to `unit-6`) keeps its own
six-way partition and is not a required context; this record does not align
it. The change takes effect only with the repository owner's approval,
recorded on the pull request that carries it; until then the pull request
stays a draft and is not enqueued.

**This record supersedes the Stage A decision** "Retain six Windows unit
shards" below. Its reopening gate is not claimed: the median branch is met
(40.0m against >=18m), but the queue branch of that gate is **not met**
(P95 Windows runner queue 19.15m against <=5m), and no staged A/B was run.
The grounds for superseding it anyway:

1. The stop rule of the unit-ceiling record above names more unit shards as
   the follow-up once a 50m kill is classified. The kills are classified:
   they are slow cells, not hung tests. In run 50764951129 the
   `unit (windows-latest, 4)` cell's "Run unit tests" step ended `success` at
   09:50:02Z with every reported test file passing, and the ceiling then
   cancelled the job in its post-test steps.
2. Stage A weighed about eight minutes of wall time while cells had
   headroom. Now required cells are cancelled and entries are evicted, which
   is an availability failure, not a speed question.
3. `timeout-minutes` counts from job start, so runner queue time cannot cause
   a ceiling kill. Queue growth lengthens a group's wall time against the
   queue's 180-minute status-check timeout instead.
4. The live ruleset builds at most three entries together
   (`max_entries_to_build: 3`, read 2026-12-21), not the five Stage A
   assumed. Ten shards make 3 x 10 = 30 Windows unit cells per build window,
   the same count as Stage A's six-shard baseline of 6 x 5 = 30. The
   "Build concurrency" record below still reads "retain build concurrency
   at 5"; the live ruleset is at 3, and this sizing assumes 3. If the ruleset
   goes back to 5 entries, ten shards ask for 50 Windows unit cells per build
   window, and queue time against the 180-minute status-check timeout must be
   re-measured before that change lands.

**Evidence.** The 20 most recent completed `merge_group` runs of `ci.yml`
(jobs created 2026-12-19T17:10Z to 2026-12-21T09:00Z), less three runs where
the release short-circuit skipped the matrix (50721516887, 50566659717,
50544077779) and one run cancelled after five minutes (50560221240), leave 16
qualifying runs and 96 Windows unit cells:

| set | runs | test step median / P95 | job P95 / max | runner queue P95 | cells killed at 50m | runs with a cell >= 48m |
|---|---|---|---|---|---|---|
| all qualifying | 16 | 40.0 / 47.8 m | 49.8 / 50.3 m | 19.15 m | 5 | 7 |
| without PR 4250's three builds | 13 | 39.3 / 45.9 m | 47.8 / 50.2 m | 19.36 m | 1 | 4 |

Four of the five kills were in builds of PR 4250, whose changes add about one
to three minutes to some Windows cells; the window without them still has a
kill and four runs with a cell at 48m or more. The runner-queue tail comes
from one burst, 2026-12-19 17:07Z to 18:06Z, when three merge-group runs were
created within three seconds; Ubuntu unit cells queued in that burst too
(median 14.6m, maximum 20.2m), which points at an account-wide runner cap. The burst is kept in the figures.
Windows cell medians were 20.4–22.7m in the Stage A window (2026-09) and
30.8–36.7m on 2026-11-29: the per-cell time roughly doubled in three months.

**Sizing.** Using this document's "about a third in hand" rule, a cell must
need at most 37.5 minutes under the 50-minute ceiling. With about 1.8 minutes
of fixed per-cell overhead, the job P95 of 49.8m projects to
(49.8 - 1.8) x 6/8 + 1.8 = 37.8m at eight shards, which fails the rule
before any growth, and to (49.8 - 1.8) x 6/10 + 1.8 = 30.6m at ten. The
projection assumes the round-robin split spreads slow files evenly; killed
cells are cut at 50m, so the true tail is a lower bound.

**Costs.** Every OS gains four cells per entry, each about two minutes of
fixed overhead rather than new test work. Hosted macOS cells per build window
rise from 9 to 21 with the Mac pool on (shards 1-3 stay on the pool) and from
18 to 30 with it off; in the four burst runs at most five hosted macOS unit
cells ran at once, so these add queue rounds and wall time, not ceiling risk. Ordinary pull
requests start ten Ubuntu unit cells instead of six. The Windows container
workflow adds nine hosted `windows-2022` jobs per merge-group entry that the
cell counts above leave out.

**Validation.** The pull request's own merge-group build is the canary: all
30 unit cells must complete under 50 minutes and the group must finish inside
the 180-minute status-check timeout. Record its Windows cell durations here.

Canary result (merge-group run 50827080122, merge commit 755c3b034,
2026-12-21): all 30 unit cells passed. Windows cells, shards 1 to 10, took
27.7, 21.9, 27.8, 27.6, 25.1, 19.3, 25.1, 28.4, 28.2 and 24.2 minutes
(median 26.4, max 28.4). That is about 22 minutes below the 50-minute
ceiling, against a projection of 30.6 minutes. Ubuntu cells took 6.1 to 11.4
minutes and macOS cells 8.8 to 19.6 minutes. The run took 72.7 minutes from
creation to completion, inside the 180-minute timeout.

If hosted macOS or overall queue growth pushes group wall time toward 180
minutes, bring a new record that raises Windows only.

**Rollback.** Revert this change. The six-shard matrix, `num_shards=6` and
`--shards 6` stand again together.

### Coverage shard runner switch — off by default (2026-12-22)

**Decision: put the runner of `coverage-shard` behind the repository variable
`COVERAGE_HOSTED`, and leave it unset.** On `merge_group` the shards run on
the self-hosted Linux pool, as before, for every effective value other than
`on`. With `on` they run on `ubuntu-latest`. The effective value is the
repository variable, or the organization's variable of that name when the
repository has none; letter case does not matter. No other event reaches the
pool under any value. The shard count (6), the job ceiling (60 minutes), the
coverage script and the 65% threshold do not change.

This record permits a trial of hosted coverage shards. It does not move them:
the routing that PR #4175 kept (the Linux pool serves the coverage shards)
stands until the repository owner turns the switch on, and the switch alone
does not make the move permanent. A permanent move needs a new record with the
trial's readings.

**Evidence.** Successful `coverage-shard` jobs of `merge_group` runs, started →
completed, before and after the shards moved to the pool on 2026-10-22/23:

| day | runners | shards | median | max |
|---|---|---|---|---|
| 2026-10-20 | GitHub-hosted | 472 | 14.3 m | 20.0 m |
| 2026-10-21 | GitHub-hosted | 174 | 14.2 m | 19.0 m |
| 2026-10-22 | GitHub-hosted | 18 | 13.9 m | 17.2 m |
| 2026-10-23 | pool, faster machine | 7 | 23.4 m | 25.0 m |
| 2026-10-23 | pool, slower machine | 14 | 33.6 m | 36.4 m |
| 2026-10-27 | pool, faster machine | 32 | 21.9 m | 27.8 m |
| 2026-10-27 | pool, slower machine | 83 | 38.0 m | 44.3 m |

(The first coverage-ceiling record above says that hosted runners measure
about 24 minutes per shard. These job records do not support that figure.)

The first 18 successful full merge-group runs with ten unit shards are runs
50827080122 to 51405084773 (2026-12-21 to 2026-12-23). In 11 of them the
`coverage` check was the last to finish, 2.1 to 47.6 minutes after the last
other job. In the other seven another job finished last. The slowest coverage
shard took 40 to 49 minutes in all 18.

**Expected result, an estimate and not a measurement:** the slowest hosted
shard takes about 22 to 26 minutes (range 18 to 30). It comes from the October
ratio of coverage time to Ubuntu unit time and today's Ubuntu unit time. If
coverage leaves the critical path and nothing else changes, nine of the 18
runs above end 10.7 to 47.6 minutes earlier, two end 2.1 and 2.5 minutes
earlier, and seven do not change. Those are upper limits. The hosted coverage
shards must wait for a hosted runner too: in runs 51191541500 and 51191750575
an Ubuntu unit cell waited 51 and 61 minutes. In such a period the gain can be
smaller, and a run can even end later than on the pool. The six extra hosted
jobs per entry can also make other hosted cells wait longer.

**Cost.** Six more GitHub-hosted jobs per merge-group entry, about 90 to 130
hosted job-minutes. They count against the organization's limit of concurrent
hosted jobs, so other hosted cells can wait longer in busy periods.

**Trial.**

1. Set `UNIT_MAC_POOL` and the number of Mac runners to the values you want to
   keep. Do not change them during the trial.
2. With no merge group in progress, run
   `gh variable set COVERAGE_HOSTED --body on`. A group that is already built
   can keep its runners. The runner labels in each job record show where a
   shard ran.
3. Read five full merge-group runs. Runs for a release or for
   documentation only skip the coverage steps and do not count. Runs that the
   queue cancelled do not count either, nor does a run in which the runner
   labels of any of the six shard jobs are not `ubuntu-latest`. Check a run in
   which a shard fails against the Stop rule first. If that rule does not
   apply, the run does not count, because it has no merged coverage percentage.
4. Decide after the fifth run that counts: pass, or switch off.

**Pass.** In every one of those runs the slowest coverage shard runs for less
than 30 minutes (started to completed), no shard is cancelled, and the merged
coverage percentage differs by at most 0.1 percentage point from the last
successful full pool run before the trial, not a release or a documentation
run. (In the 18 pool runs above it was 77.95%
to 77.99%.) These three
points decide the trial. They show that hosted runners can do the work, not
that groups end earlier.

**Record.** For each run, record here the group time, the last check to finish,
each shard's duration and runner wait, the coverage percentage, and the runner
waits of the Ubuntu, Windows and macOS unit cells. Compare the group times and
the runner waits with pool runs that had a similar load (the number of merge
groups and pull-request runs active at the same time). Do not match on the
waits, because the switch can change them. The record for a permanent move must
show from these readings that groups end earlier. After a pass the switch can
stay on only while that record is prepared. If the readings do not show that
groups end earlier, turn the switch off.

**Stop.** Turn the switch off at once if a hosted shard runs for more than 35
minutes (started to completed), or if a hosted shard fails for anything other than
test files that also fail in an Ubuntu unit cell of the same run. This rule is
strict on purpose: it can also stop the trial for a failure that the pool has.
If the trial ends without a pass, for example with a slowest shard between 30
and 35 minutes, turn the switch off too.

**Rollback.** `gh variable set COVERAGE_HOSTED --body off`. No pull request is
needed. Deleting the repository variable also turns it off, unless the
organization has a variable of that name with the value `on`. Groups that are
already built can keep their runners.

**Not covered before the trial.** The coverage steps run only on
`merge_group`, so a pull request cannot exercise the hosted route. The first
merge group with the switch on is its first real run.

### Coverage shard runner trial — passed, switch off (2026-12-31)

**Decision: turn `COVERAGE_HOSTED` off and keep the coverage shards on the
self-hosted Linux pool.** The trial of the record above passed: hosted runners
can do the work. The readings do not show that merge groups end earlier, so
that record's rule for the time after a pass turns the switch off.

The switch was on from 2026-12-31 05:13 UTC to 19:18 UTC. `UNIT_MAC_POOL`
and the number of Mac runners (four) did not change.
Baseline: pool run 52898905398, 58.7 minutes, slowest shard 54.1 minutes,
merged coverage 78.32%.

**Runs that count.** Minutes, all six shards on `ubuntu-latest`, no shard
failed or was cancelled. "Coverage" and "other" are the minutes from the run's
creation to the end of the `coverage` check and of the last job that is not a
coverage job or `unit-passed`.

| run | group | coverage | other | shards 1–6 | coverage % |
|---|---|---|---|---|---|
| 52980604519 | 60.0, cancelled | 29.7 | 59.0 | 17.5 20.5 23.5 19.5 19.6 24.9 | 78.35 |
| 52990924605 | 69.1 | 48.9 | 66.9 | 24.6 27.9 23.9 17.2 20.1 19.7 | 78.36 |
| 52998314555 | 77.7 | 66.9 | 76.4 | 18.0 28.4 24.5 16.7 23.4 25.3 | 78.35 |
| 53000828262 | 75.3 | 75.3 | 73.0 | 17.6 27.5 16.4 15.4 17.3 20.9 | 78.35 |
| 53017138938 | 42.4 | 33.3 | 41.6 | 23.2 21.8 22.7 19.3 17.2 27.9 | 78.37 |

Runner wait of coverage shards 1–6, minutes:

| run | waits |
|---|---|
| 52980604519 | 0.1 0.1 0.1 0.1 0.1 0.1 |
| 52990924605 | 0.0 0.7 0.3 0.3 0.0 0.1 |
| 52998314555 | 7.4 9.2 32.2 9.1 6.2 8.1 |
| 53000828262 | 24.7 21.0 23.2 2.4 24.6 22.7 |
| 53017138938 | 0.1 0.0 0.1 0.0 0.1 0.0 |

Longest runner wait of the unit cells, minutes:

| run | Ubuntu units | Windows units | macOS units | last job to finish, without `unit-passed` |
|---|---|---|---|---|
| 52980604519 | 0.3 | 0.1 | 12.1 | `unit (windows-latest, 5)` |
| 52990924605 | 28.6 | 26.9 | 13.9 | `unit (windows-latest, 1)` |
| 52998314555 | 58.6 | 27.8 | 57.5 | `unit (ubuntu-latest, 8)` |
| 53000828262 | 34.5 | 15.9 | 35.6 | `coverage` |
| 53017138938 | 0.4 | 0.1 | 11.1 | `unit (windows-latest, 1)` |

- Run 52980604519 counts. The queue did not cancel it: `unit
  (windows-latest, 5)` reached its 50-minute limit after all shards and the
  `coverage` job had finished.
- Run 53017138938 counts. Its pull request left the queue at 18:54 UTC, but the
  run was not cancelled and every job succeeded.
- Runs 52998314555 and 53000828262 are release-notes archive pull requests.
  Their own files are all under `docs/releases/`, but both groups also
  contained the code change of PR 4363, which had not merged yet. They were not
  documentation-only groups and ran every coverage step, so they count. Without
  them only three runs
  count and the trial has no pass yet; the switch would be off all the same
  once the trial ended.
- Two runs do not count. Run 52971572052 was a release and skipped the
  coverage steps. Run 53009138479 was cancelled when its pull request was
  queued again after `smoke (windows-latest)` had failed. All its shards had
  passed (slowest 28.2 minutes, 78.37%).

**Do groups end earlier?** The comparison uses the 67 successful full pool
runs created from 2026-12-21 to 2026-12-31 and the four successful hosted
runs. Load is the average number of other CI merge-group and pull-request runs
active during the run. A run that was rerun hours or days later counts only
while its jobs ran. Group times and waits are minutes. Each wait is the median
of the longest unit-cell wait per run. The loads of the four hosted runs, in
the order of the tables above, are 3.0, 2.7, 2.4 and 0.0. One pool run,
50709169423, still had six unit shards per operating system; without it the
first row is 11 runs with a median of 57.

| load | runners | runs | group median | group range | other jobs, median | wait Ubuntu / Windows / macOS |
|---|---|---|---|---|---|---|
| below 0.75 | pool | 12 | 55 | 51–62 | 39 | 0.3 / 0.1 / 11.0 |
| below 0.75 | hosted | 1 | 42 | 42 | 42 | 0.4 / 0.1 / 11.1 |
| 0.75 to 2 | pool | 25 | 68 | 48–100 | 46 | 4.1 / 6.1 / 22.1 |
| 2 to 4 | pool | 16 | 77 | 46–116 | 68 | 12.2 / 12.1 / 47.6 |
| 2 to 4 | hosted | 3 | 75 | 69–78 | 73 | 34.5 / 26.9 / 35.6 |
| 4 or more | pool | 14 | 98 | 60–168 | 88 | 31.6 / 32.6 / 60.6 |

- With little load the one successful hosted run ended about 12 minutes earlier
  than the pool median, and earlier than all 12 pool runs. Run 52980604519 also
  had little load. It is not in the table because a Windows unit cell reached
  its time limit and the group took 60.0 minutes; its coverage ended at 29.7
  minutes. This is not enough to decide.
- At load 2 to 4 the medians are 75 and 77 minutes. That difference is far
  inside the pool's range.
- At that load the Ubuntu and Windows unit cells waited longer in the hosted
  runs. Three runs do not show whether the six extra hosted jobs caused it.

The load measure does not count other workflows. The readings do not show that
groups end earlier, and that is what a permanent move needs.

**When to try again.** When fewer hosted jobs run per merge group, when most
groups run with little load, or when the organization's limit of concurrent
hosted jobs is higher. Use the same trial rules.

**Rollback.** None is needed. The switch is off, which is the state before the
trial.

### Whole-tree cache-scan test allowance — raise (2026-12-01)

**Decision: raise `WHOLE_TREE_SCAN_TIMEOUT_MS` from 30 s to 120 s.** The
allowance is the hang guard of `tests/unit/build/swarm-write-cache-invalidation-scan.test.ts`
("every rename/direct-write/transactFile over a cached artifact invalidates
it"). It is declared once, in `tests/helpers/swarm-write-cache-scan.ts`,
and shared by every whole-tree scan suite. This is a new decision record
under "Explicit decisions": "Do not widen the timeout as an unrecorded
workaround for a single run." This was not a single run. The repository
owner approved the number and this record on 2026-12-01, recorded on the
pull request that carries it (#4005).

**Evidence.** The timeouts happened in the merge queue's `coverage` job,
whose shards run on the self-hosted Linux pool. The same file also runs in
the hosted `unit` job of every pull request. On 2026-11-30 five merge-group
builds were removed from the queue when the test ran out of its 30 s
allowance on all three attempts in `coverage-shard (2)`. Each time is cut
at the allowance, so these are lower bounds on what the test needed:

| run (2026-11-30) | reading | pull request | runner |
|---|---|---|---|
| 46405775807 (11:08Z) | 31.25 s | not recorded | not recorded |
| 46491221762 (19:09Z) | 30.68 s | #3985 | `r640-linux-5` |
| 46500926771 (20:49Z) | 31.10 s | #3985 | `r640-linux` |
| 46513717022 (21:14Z) | 30.73 s | #3985 | `r640-linux-7` |
| 46535504241 (23:23Z) | 31.07 s | #4004 | `r640-linux` |

The day's other merge-group builds passed the same shard, so the test lands
either side of 30 s with the slot and the load. Neither of the recorded
pull requests, #3985 and #4004, touched the scan or the cache. The pull
request behind the first build was not recorded.

A completed reading exists, although the coverage runner prints only failing
attempts: probe run 46511634716 (2026-11-30 20:57Z, Bun 1.3.13, tree
`f8fa935cc` with the allowance temporarily raised) timed the file three
times each way.

| runner | without coverage | with coverage (the coverage job's own invocation) |
|---|---|---|
| `ubuntu-latest`, quiet | 9.20, 9.43, 9.62 s | 9.39, 9.54, 9.55 s |
| pool `r640-linux-2`, idle (load 1.1 on 8 cores) | 30.12, 30.57, 30.63 s | 30.69, 31.41, 32.01 s |

The scan costs about 3.2 times more on the pool than on a hosted runner
whether or not coverage is on, so the 30 s allowance was spent on an idle
pool slot. What a slot needs while six shards share the host was not
measured.

**Sizing.** 120 s is about 3.7 times the slowest completed reading
(32.01 s). The rule the two records above use — the slowest completed time
plus about a third — gives about 43 s (32.01 s x 4/3). That reading was
taken on an idle slot, while a coverage shard shares its host with five
others and one slot (`r640-linux-7`) has been slower than the rest. How
much six busy shards add was not measured, so 43 s could land on the
edge again. 120 s is chosen over the rule's figure to cover that unmeasured
contention once, with the stop rule below preventing any further raise
without a profile. What the margin costs: a
constant-factor slowdown of up to about 3.7x now passes unnoticed. An
algorithmic regression such as round 6's quadratic `lineOf` still overruns
the allowance, as the helper's own note says, and the test's verdict is
unchanged: it still fails on any cached-artifact write without an
invalidation.

**Rejected alternative.** Skipping the test under coverage shards only,
where it is redundant with the hosted `unit` job, would extend the recorded
coverage-shard test class from tests that assert wall-clock bounds to a
static-analysis guard with a hang allowance. That is a policy amendment
rather than a timeout change, and it is left for its own record.

**Validation.** This change's own merge-group build is the canary:
`coverage-shard (2)` must complete. The next completed reading needs a probe
like run 46511634716, since the coverage runner prints only failing
attempts.

**Stop rule.** A timeout at 120 s is not answered with a higher number on
this record. Profile the scan first — harvest against scan, and the slowest
files — and bring a new record. The follow-ups it names are a cheaper scan
or the coverage-only skip above.

**Rollback.** Revert the raise. The allowance stands again at 30 s.

### Slow Windows test limits — raise (2026-12-25, approved 2027-01-01)

**Decision: raise test limits in three test files.** In
`delegation-gate-claim-partial-commit` the git child limit goes from 5 s to
15 s, the eight 30 s timeout declarations (ten test cases, because one is a
`test.each`) go to 90 s, and "a claimant overtaken by the winner of another
process" goes from 60 s to 110 s. In
`pr-feedback-transition`, "mismatched handoff content is rejected fail-closed"
goes from 15 s to 60 s. In `pr-subscriptions-checkpoint`, "hundreds of poll
updates keep the store inside documented bounds" goes from 30 s to 90 s. The
new limits apply on every OS. The repository owner approved 15 s, 60 s, 90 s and
110 s on 2027-01-01; the approval is recorded on the pull request that carries
the change.

**Not raised.** The git child limits of `retry-sounding-board-manual` and
`doc-only-evidence` (5 s) and of `tests/helpers/execute-journey-driver.ts`
(10 s) stay. That time killed these children is only inferred, because the
error text is empty. For the two delegation-gate helpers the test line before
the failed hook reads at least the limit (read in run 50842129107). The journey
driver's children can also fail inside a test body: in run 50243750414
`git add` failed with empty text in the only test of its file, and that test's
own line reads 14.86 s. Neither sign proves a slow child: under Bun a
`spawnSync` `ETIMEDOUT` can be spurious after earlier work in the same test
process (`tests/helpers/win-short-path.ts`). The same change makes these
helpers print `status`, `signal`, `error` and `elapsed`. An `elapsed` well
under the limit on the next failure would show that the child did not get its
full limit.

**Evidence.** Failed attempts of the hosted Windows `unit` job, from its
validation reports (field `attempts`). Of the 16 runs below, 10 ended in
success, because a retry passed. The durations of passing tests come from the
same reports.

| test or child | limit | runs with a failed attempt | passing: median / p99 / max | change |
|---|---|---|---|---|
| `claim-partial-commit` git child | 5 s | 51121835513, 51511325435, 51195319339, 51165814433 (`spawnSync git ETIMEDOUT`) | whole test: 0.4–0.9 / 1.2–4.2 / 3.2–5.3 s | 15 s |
| `retry-sounding-board-manual` git child | 5 s | 50842129107, 51200868020, 51191750575, 51144480341 | whole test: 0.5–1.7 / 1.3–5.0 / 3.0–12.2 s | none |
| `doc-only-evidence` git child | 5 s | 50842129107, 51165814433, 50887324859 | whole test: 0.6–1.6 / 2.4–4.1 / 4.0–4.4 s | none |
| journey driver git child | 10 s | 51666173871, 51138671914, 50243750414 | whole test, median / max: 2.3–3.6 / 10.5–11.0 s | none |
| "mismatched handoff" test | 15 s | 51143489127 (15.16 s), 50511646002 (15.11 s) | 3.9 / 6.4 / 11.5 s | 60 s |
| "hundreds of poll updates" test | 30 s | 50521356602 (35.81 s), 50117310082 (49.49 s) | 8.5 / 14.5 / 18.0 s | 90 s |

The two 15.1 s readings are cut at their limit, so they are lower bounds. The
two poll readings are above their 30 s limit, so the limit did not cut them
there; whether they are complete run times was not established.

**Sizing.** 15 s is three times the 5 s limit. It is not sized from a reading:
the time of one git step in a passing run is not recorded. A
`claim-partial-commit` fixture runs five git children: 5 x 15 s = 75 s, inside
the 90 s test limit. That covers the fixture children only. Tests that publish a
coder dispatch also run production git snapshots, with an unchanged limit of
3 s per git call (`GIT_SNAPSHOT_TIMEOUT_MS` in
`src/background/workspace-snapshot.ts`), inside the same 90 s. So does the
fixture cleanup, which retries a held file for about 15 s before it fails
(`safeRmRecursive`). 90 s is about 1.8 times the slowest failed reading of the
poll test. 60 s is about 5 times the slowest passing reading of the handoff
test.

**The 110 s limit.** "A claimant overtaken by the winner of another process"
runs the same five fixture children and then one claim worker, a Bun child with
its own unchanged 20 s limit (`commitInGap` in
`tests/helpers/scope-torn-read.ts`). The sum of these child limits was
5 x 5 s + 20 s = 45 s under a 60 s test limit; it is now 5 x 15 s + 20 s = 95 s,
which 60 s no longer holds. 110 s keeps the margin of 15 s, the same margin that
90 s leaves over 75 s. That margin also has to hold the production git snapshots
and the fixture cleanup named above, so it does not cover every worst case at
once. No failed attempt is cited for this test. Checked later, before the
approval and not part of the 2026-12-25 sizing: in the seven full merge-group
runs created from 2026-12-31 21:03 to 2027-01-01 13:12 UTC (53037931356,
53056163820, 53072447942, 53090147277, 53103553697, 53108672498, 53143343772),
at the old limits, the whole file took 6.8 to 11.3 s on hosted Windows, from the
job log timestamps, and passed with no timed-out attempt. The raise does not
slow a passing run. It only lets a stalled one take longer before it fails.

**The file limit still applies.** The hosted `unit` job stops the test process
of each file after 180 s (`--kill-timeout 180000` in
`.github/workflows/ci.yml`). Two tests that each use their 90 s or 110 s reach
it. The attempt then ends as `timed_out`, the job tries the file up to two more
times, and after that the file fails the shard. The raise still helps: a passing test
of these files takes seconds (see the table), so one slow test now has room
under the file limit, where its own limit failed it before. A runner that is
slow for several tests of one file still fails. The Windows container lane
(`windows-container-ci.yml`, not a required context) applies the same 180 s
file limit with no retry, so one timed-out attempt fails that lane.

**Why only these limits.** The handoff and poll raises rest on failed attempts
that reached their own limit. The `claim-partial-commit` child raise rests on
`spawnSync git ETIMEDOUT` in four runs; as above, that text does not prove a
slow child. The eight 90 s limits have no failed attempt of their own: this
record cites none in which those tests reached 30 s. They are sized to hold
five 15 s fixture children, and the 110 s limit follows from the same raise.
Over 100 other test files also combine git children with 5 s or 10 s limits.
Their failure history was not searched.

**Rejected alternatives.** A faster fixture: where the time goes inside git on
a slow Windows runner was not profiled. One retry when a git child dies far
below its limit: in local runs (Windows, Bun 1.3.14) with a 6 s gap injected
before each `retry-sounding-board-manual` setup, only 2 and 3 of 8 tests
passed, and the git kills reported an `elapsed` near 10 ms. With one retry when
`elapsed` was under half the limit, 8 of 8 passed at the unchanged 5 s limit.
That shows the remedy only for an injected stall, and the cause of the CI
failures is not established. Consider the retry if the next failure shows a
small `elapsed`.

**Validation.** This change's own merge-group build is the canary: the Windows
`unit` cells that hold these three test files must pass with no timed-out
attempt at the raised limits. Read the `attempts` field of their validation
reports.

**Stop rule.** A timeout at these values is not answered with a higher number
on this record. Profile the step first and bring a new record.

**Rollback.** Restore the git child limit to 5 s, the eight declarations
(ten test cases) to 30 s, the claimant test to 60 s, the handoff test to 15 s and
the poll test to 30 s. Keep the diagnostics and the probe fix.

### Build concurrency

**Decision:** retain build concurrency at 5.

The observed peak was 3. Reducing the configured value to 1 or 2 would have
throttled observed demand without proven relief, while the account concurrency
limit is unknown. The evidence supports retaining 5 until a bounded experiment
can separate queue pressure from provider-side throttling.

**Expected benefit.** Keep the current throughput envelope and avoid adding
avoidable queue delay while preserving a conservative cap.

**Preserved gates.** Concurrency is only a scheduling limit; it never weakens
the required-check, `ALLGREEN`, or cross-contamination gates. A queued run
remains subject to the same timeout and failure handling.

**Validation.** On the next evidence window, capture observed peak concurrency,
queue wait, eviction, and the host/account limit if it becomes available. A
change is supportable only when those measurements show both the pressure and
the relief from a different cap.

**Rollback.** If a future bounded experiment at another cap increases queue
wait, evictions, or failure rate, restore concurrency 5 and retain the existing
required-check policy.

### Only merge non-failing

**Decision:** retain `ALLGREEN` / only-non-failing merge eligibility.

Fifteen of the 48 sampled outcomes failed. That failure rate is sufficient
evidence to keep a failing required check blocking the queue; it is not a basis
for a green-by-retry or partial-success exception.

**Expected benefit.** Prevent a merge-group candidate with a known failing
required check from being treated as safe merely because another check passed.

**Preserved gates.** Every required host check must pass, exact check names must
be matched by the host check-name gate, and cross-contamination regressions stay
blocking. A known, separately recorded warning is not permission to ignore a
new regression.

**Validation.** For each post-land window, reconcile the outcome count with the
required-check conclusions and record any failure class. The decision remains
valid while failures are visible and non-failing candidates alone are eligible
to merge.

**Rollback.** Do not relax this decision through an emergency queue setting. If
the failure evidence is later shown to be a measurement defect, amend this
record with the corrected evidence and an explicit gate review before changing
eligibility.

### Cancellation

**Decision:** use `cancel-in-progress: ${{ github.event_name == 'merge_group' }}`.
Pull-request and manual runs evaluate to false; merge-group runs evaluate to
true when a newer head supersedes the same queue ref.

**Expected benefit.** Let a stale merge-group candidate release its shared queue
ref while preserving the pull-request check status behavior that motivated the
original non-cancelling safeguard.

**Preserved gates.** Cancellation remains independent from the required-check
and `ALLGREEN` decisions; a cancelled or evicted run cannot be reclassified as
passing.

**Validation.** Continue recording cancellations and same-reference overlaps in
each evidence window. A cancelled merge-group run must be paired with its newer
head and must not be counted as a passing required check. Pull-request and manual
runs must remain non-cancelling.

**Rollback.** If a cancelled merge-group candidate removes a live queue item or
leaves a stale required status, use a unique per-run concurrency group key
through a follow-up decision record with attributable receipts. Do not restore
unconditional cancellation settings without that scoped rollback decision.

## Host check-name gate and Stage A decision

The host check-name gate is a prerequisite for any merge-queue or branch-
protection decision: inspect the names emitted by the host for the exact commit
and compare them with the required-check configuration. Matrix jobs must be
matched by their emitted leg names; an assumed aggregate name is not evidence.
Record the host/version, event, commit, and observed names with the decision.

### Stage A decision window

The current Stage A evidence window contains **56 `merge_group` runs** from
2026-09-03T21:57:31Z through 2026-09-06T22:14:18Z: **39 successful and 17 failed**.
The merge-group run-duration tail was **P50 `30m36s`, P95 `51m25s`,
and maximum `58m47s`**. Retries and duplicate merge-group attempts remain
separately accounted for rather than being folded into the outcome count. The
Actions timing records report `total_ms=0` for the Ubuntu, Windows, and macOS
jobs; account-level concurrency capacity remains unknown, not zero.

Runner queue time is the interval waiting for a runner before a job starts.
The separately observed **39m41s** figure is end-to-end merge-group queue and
group/`ALLGREEN` serialization, not runner queue time and not a quantity that
Windows re-sharding can directly change. The sampled Windows runner queue
delay reached 6.7–14.7 minutes.

**Decision:** Retain six Windows unit shards for this evidence window as a
capacity/risk decision. The workflow remains six shards on Ubuntu, macOS, and
Windows (`shard: [1, 2, 3, 4, 5, 6]` and `num_shards=6`), and Ubuntu coverage
continues to use the six-way partition. Two full post-Stage-D runs show
Windows shard-job medians of **20.4–22.7m**, with about **21m** of divisible
test work and about **1.6m** of fixed overhead. Ten shards project an
approximately **8m** service-time benefit when all ten can run concurrently,
but at `max_entries_to_build=5` the theoretical Windows-cell request grows
from **30 to 50**. The account cap is unknown, so this is capacity risk rather
than a claim that Windows service time is insignificant.

**Superseded (2026-12-21).** The unit matrix is now ten shards on every OS;
see "Unit shard count — six to ten (2026-12-21)" under "Explicit decisions".
Coverage keeps the six-way partition. The text of this section is kept as the
record of the earlier decision.

**Expected benefit.** Preserve the current six-way partition and avoid moving
the projected eight-minute service reduction into an unmeasured runner queue
or an unknown account-capacity boundary.

**Preserved gates.** Required Ubuntu unit cells 1 through 4, the `unit-passed`
aggregate, the six-way coverage matrix and six-file loops, the exact host
check-name gate, `ALLGREEN`, and cross-contamination blocking remain required.
No Windows-ten workflow or ruleset change is included in this decision.

**Validation.** Recompute a bounded 20-run window with Windows test-step
median, P95 runner queue, merge-group wall time, failures, retries, and the
host-emitted check names. A staged A/B must retain six Ubuntu coverage shards
and compare the same required gates before changing the denominator.

**Rollback.** Revert this documentation/test/release decision as a unit if
the evidence is corrected. If the reopening gate is met, update the Windows
matrix, per-cell denominator, coverage owners, and this record together;
otherwise leave the workflow at six.

**Reopening gate.** Reopen a Windows-ten experiment when a 20-run window shows
median Windows test-step duration **>=18m AND P95 runner queue <=5m**, **or** a
staged A/B shows **>=5m P95 merge-group wall-time gain without >5m marginal
runner-queue growth**. This gate separates divisible Windows test work from
runner and end-to-end queue serialization.

## C9 post-land receipt contract

C9 receipts are individual structured records, not synthetic summary rows. The
identifier form is `stage-{d,a}-post-land-N`; `N` identifies one receipt in
the stage's closure set. The exact fields are:

```text
identifier=stage-{d,a}-post-land-N
actions=URL
run_duration_ms=<integer>
queue_wait_ms=integer|unavailable
eviction=none
eviction_evidence=timeline:add→terminal-merge/remove-pair
timeline_added_at=ISO Z
timeline_merged_at=ISO Z
timeline_removed_at=ISO Z
unit_shards_executed=6
completed_at=ISO Z
terminal_pair_evidence=adjacent terminal merge/remove pair; no intervening re-add
```

For these receipts, `queue_wait_ms=unavailable` is honest: queue wait is a
per-job runner-wait measure, and no canonical run-level aggregation was defined
for these full-matrix receipts. Do not infer zero from the unavailable value.

Closure requires **3 receipts per stage**: three Stage-D receipts and three
Stage-A receipts. A stage is not closed by a partial set, a dashboard screenshot,
or a receipt that omits `queue_wait_ms` instead of using the literal
`unavailable` value.

For `eviction=none`, the receipt must show the initial timeline add followed by
the adjacent terminal `merged`/`removed_from_merge_queue` pair. The terminal
events may be timestamped in either order; `timeline_added_at`,
`timeline_merged_at`, and `timeline_removed_at` must all be retained, with no
intervening nonterminal removal/re-add. The Stage-D receipts below are full CI
matrix runs with all six Windows unit shards; matrix-skipped release runs and
the short PR-Standards sibling workflow do not qualify.

```text
identifier=stage-d-post-land-1
actions=https://github.com/ZaxbyHub/opencode-swarm/actions/runs/34051617672
run_duration_ms=1841000
queue_wait_ms=unavailable
eviction=none
eviction_evidence=timeline:add→terminal-merge/remove-pair
timeline_added_at=2026-09-06T18:24:18Z
timeline_merged_at=2026-09-06T18:55:43Z
timeline_removed_at=2026-09-06T18:55:43Z
unit_shards_executed=6
completed_at=2026-09-06T18:55:17Z
terminal_pair_evidence=adjacent terminal merge/remove pair; no intervening re-add
preserved_checks=unit-passed; recursive integration discovery; cross-contamination gate
```

```text
identifier=stage-d-post-land-2
actions=https://github.com/ZaxbyHub/opencode-swarm/actions/runs/34060659584
run_duration_ms=1781000
queue_wait_ms=unavailable
eviction=none
eviction_evidence=timeline:add→terminal-merge/remove-pair
timeline_added_at=2026-09-06T21:18:08Z
timeline_merged_at=2026-09-06T21:48:11Z
timeline_removed_at=2026-09-06T21:48:11Z
unit_shards_executed=6
completed_at=2026-09-06T21:48:07Z
terminal_pair_evidence=adjacent terminal merge/remove pair; no intervening re-add
preserved_checks=unit-passed; recursive integration discovery; cross-contamination gate
```

```text
identifier=stage-d-post-land-3
actions=https://github.com/ZaxbyHub/opencode-swarm/actions/runs/34061223031
run_duration_ms=2435000
queue_wait_ms=unavailable
eviction=none
eviction_evidence=timeline:add→terminal-merge/remove-pair
timeline_added_at=2026-09-06T21:29:16Z
timeline_merged_at=2026-09-06T22:10:31Z
timeline_removed_at=2026-09-06T22:10:30Z
unit_shards_executed=6
completed_at=2026-09-06T22:10:05Z
terminal_pair_evidence=adjacent terminal merge/remove pair; no intervening re-add
preserved_checks=unit-passed; recursive integration discovery; cross-contamination gate
```

### Stage-A post-land receipts

Three qualifying full-matrix runs below were created after PR #2624 merged at
`2026-09-07T06:07:23Z`. Each run completed successfully and its merge-queue
timeline shows the initial add followed by an adjacent terminal merge/remove
pair, with no intervening re-add. The receipts use `queue_wait_ms=unavailable`
because no canonical run-level runner-wait aggregation exists. The third, run
`34162959243`, was collected after the event-scoped cancellation change (PR
#2632) merged at `2026-09-07T16:39:21Z`, so the completed Stage-A set
includes a receipt post-dating every #2552 code change: receipts 1-2
post-date the Stage-A publication PR #2624, and receipt 3 also post-dates the
item-B cancellation PR #2632.

Run `34121635625` is explicitly excluded from the qualifying receipt set: its
release-please short-circuit skipped the CI matrix, so it is not a full-matrix
receipt despite its successful terminal timeline.

```text
identifier=stage-a-post-land-1
actions=https://github.com/ZaxbyHub/opencode-swarm/actions/runs/34091796997
run_duration_ms=4351000
queue_wait_ms=unavailable
eviction=none
eviction_evidence=timeline:add→terminal-merge/remove-pair
timeline_added_at=2026-09-07T06:38:55Z
timeline_merged_at=2026-09-07T07:52:10Z
timeline_removed_at=2026-09-07T07:52:10Z
unit_shards_executed=6
completed_at=2026-09-07T07:51:44Z
preserved_checks=unit-passed; recursive integration discovery; cross-contamination gate
terminal_pair_evidence=adjacent terminal merge/remove pair; no intervening re-add
```

```text
identifier=stage-a-post-land-2
actions=https://github.com/ZaxbyHub/opencode-swarm/actions/runs/34092376492
run_duration_ms=4251000
queue_wait_ms=unavailable
eviction=none
eviction_evidence=timeline:add→terminal-merge/remove-pair
timeline_added_at=2026-09-07T06:46:59Z
timeline_merged_at=2026-09-07T07:58:25Z
timeline_removed_at=2026-09-07T07:58:25Z
unit_shards_executed=6
completed_at=2026-09-07T07:57:59Z
preserved_checks=unit-passed; recursive integration discovery; cross-contamination gate
terminal_pair_evidence=adjacent terminal merge/remove pair; no intervening re-add
```

```text
identifier=stage-a-post-land-3
actions=https://github.com/ZaxbyHub/opencode-swarm/actions/runs/34162959243
run_duration_ms=2113000
queue_wait_ms=unavailable
eviction=none
eviction_evidence=timeline:add→terminal-merge/remove-pair
timeline_added_at=2026-09-07T21:23:12Z
timeline_merged_at=2026-09-07T21:59:07Z
timeline_removed_at=2026-09-07T21:59:07Z
unit_shards_executed=6
completed_at=2026-09-07T21:58:42Z
preserved_checks=unit-passed; recursive integration discovery; cross-contamination gate
terminal_pair_evidence=adjacent terminal merge/remove pair; no intervening re-add
```

## Cross-contamination warning language

The decision record uses two distinct outcomes: a newly introduced
cross-contamination regression is blocking, while a known pre-existing warning
is diagnostic and remains explicitly labeled with its known baseline. This
cleanup prevents a warning from being mistaken for either a clean run or a new
regression. The distinction does not waive the test gate or change the
underlying check.

## Caveats, migration, and breaking changes

### Caveats

- The outcome denominator is 48 samples while the attempt count is 50; this
  record does not infer why the two counts differ.
- Account concurrency is unknown, so the concurrency decision is intentionally
  conservative rather than a provider-capacity claim.
- The retain-six Windows decision is landed for this evidence window; a future
  Windows-ten experiment remains gated and unlanded. (Superseded 2026-12-21 by
  "Unit shard count — six to ten (2026-12-21)": ten unit shards on every OS.)
- The C9 contract requires three receipts per stage; all three Stage-D and
  all three Stage-A receipts are recorded as of 2026-09-07.

### Migration

No runtime or configuration migration is required. Stage D makes integration
discovery recursive and removes obsolete scanner notices; before applying any
future queue or branch-protection change, perform the host check-name gate and
collect the required C9 receipt closure set.

### Breaking changes

None. The documented timeout, concurrency, cancellation, and `ALLGREEN`
semantics are retained. Recursive integration discovery adds coverage without
changing those gates, and no Windows implementation is claimed here. The
later record "Unit shard count — six to ten (2026-12-21)" changes the unit
shard count; its own Rollback paragraph covers it.
