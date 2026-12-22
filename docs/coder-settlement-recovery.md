# Recovering interrupted coder settlements

> This guide documents the operator recovery surface for coder settlements:
> the `/swarm recover` entry point, retained backup refs under
> `refs/swarm/coder-settlements/`, the historical `RECOVERABLE_ORPHAN_COMMIT`
> advisory and its exits, and the
> [operator-visible error codes](#operator-visible-error-codes).

Run `/swarm recover <task-id>` after an interrupted isolated coder dispatch.
The settlement write-ahead log remains authoritative. Do not remove its JSON
file to unblock a task: it contains the source commit and dispatch identity
needed to distinguish recoverable work from an empty, abandoned lane.

Recovery verifies the recorded source object before deciding that a missing
checkout is unrecoverable. When that object survives, recovery retains it at
`refs/swarm/coder-settlements/<source-oid>`. An absent original lane branch can
be restored only if its name is still unoccupied. A different or symbolic ref
is preserved and recovery refuses to overwrite it.

For merge settlements, recovery can land the exact recorded source on a
primary branch that has advanced from the recorded target. It verifies target
ancestry and checks dirty overlap again before applying the immutable merge.
Conflicts, source drift, inaccessible objects and uncertain state remain
recoverable failures. Pending settlement records also protect their checkout
and branch from ordinary cleanup; dispatch publication and deletion share a
bounded admission lock.

When a foreground coder dispatch completes through background execution, the
background record saves its merge provenance before retiring the exact
foreground settlement owner. A failed handoff retains the lane for replay.
If physical cleanup fails after settlement, replay checks the saved identity
and cleans up without applying the merge again. Dirty or changed lanes remain
available for manual recovery, and cleanup of older settled records retains
their source branch.

For a landed lane, cleanup first inspects the checkout for tracked changes and
for untracked or ignored files that are not disposable, so a refused lane keeps
its `.swarm` directory. It then moves that directory to
`<project>/.swarm/landed-lane-state/<identity-hash>/state` before removing the
Git worktree, copying and verifying it instead when `worktree.worktree_dir` is
on another filesystem. The adjacent `manifest.json` records the verified
project, worktree, branch, tip and dispatch identity. Keep them together for
recovery. An existing state directory is never overwritten: a later `.swarm`
for the same identity goes to `state-2` through `state-20`, after which cleanup
refuses. The newest 20 identity slots are kept and older ones are pruned, so
copy out anything you need to keep longer. A missing or truncated manifest from
an interrupted move is rewritten; any other mismatching manifest needs operator
inspection. A lock in the lane's `.swarm/locks` directory blocks the move while
its owner is alive or cannot be ruled out; locks whose owner is dead or expired
do not.

Cleanup deletes only Git-ignored content that can be regenerated, including
dependency and cache trees such as `node_modules`, `.venv`, `__pycache__`,
`target` and `.next`, plus root `dist/`, `build/`, `coverage/` and `.turbo/`
(a directory with those names that also holds tracked files is treated as
source). Credential-like files, nested repositories,
submodules initialised in the lane and non-ignored untracked files are
refused; save their work and remove such a lane with
`git worktree remove --force`. Inside a
dependency tree the credential check is limited to conventional secret file
names (`.env*`, `.netrc`, SSH keys, `secrets`/`credentials`/`token` data files
and key or certificate extensions), so package files such as `tokenize.js` do
not block removal. Empty directories are removed. The one non-ignored exception
is a root `node_modules` link to the project's own. If removal leaves a
`.swarm-landed-*` directory beside the lane, inspect and delete it yourself;
cleanup refuses once 20 accumulate in one session directory.

A settlement that committed without being accepted counts as landed only when
its recorded merge can be verified (an empty verified landing does). Otherwise,
for example for a denied lane, uncommitted work is preserved, and a lane tip
that `HEAD` does not contain is tagged `swarm-preserved-<call-id>-<sha>` before
the branch is removed. Git-ignored files in such a lane are removed with it, and
its recovery authority is not retired.

Tracked-file cleanup compares filesystem identity and change metadata. A writer
holding an open file can still write between the final check and unlink. An
interrupted cleanup can leave a `.swarm-landed-files-*`,
`.swarm-landed-stage-*` or `.swarm-landed-cleanup-*` sibling. Orphan recovery
and reset leave these alone; preserve them while reconciling the checkout with
Git.

An older release may already have marked a settlement `ABORTED` with the reason
`CODER_SETTLEMENT_SELF_HEALED_MISSING_WORKTREE`. Recovery of that specific state
preserves a surviving source and reports `RECOVERABLE_ORPHAN_COMMIT`, including
the exact object ID and backup ref. It keeps the historical task terminal and
does not automatically apply work from its old workflow generation. Review the
current task before explicitly applying that commit.

The `RECOVERABLE_ORPHAN_COMMIT` report for such a historical record is
advisory and non-blocking. It is printed as a critical warning and buffered
for `/swarm diagnose`, at most once per ten minutes for the same source in one
process. Recovery still completes: task status updates, re-dispatch and
`/swarm close` are not blocked by it, and the settlement log stays `ABORTED`
and unchanged. Recovery only fails closed when it cannot establish the facts,
for example `CODER_SETTLEMENT_SOURCE_UNCERTAIN` when Git cannot say whether the
source object exists. It also refuses, and does block until the ref is fixed,
when it cannot secure or release the backup: if
`refs/swarm/coder-settlements/<source-oid>` is symbolic, unreadable or points
at a different object, the error starts with
`RECOVERABLE_ORPHAN_COMMIT: <source-oid>; occupied ref` or
`CODER_SETTLEMENT_REF_UNCERTAIN`.

The report repeats until the preserved source counts as landed. For a
historical record with the default `merge` strategy, only a Git merge that
makes the preserved source commit an ancestor of `HEAD` clears it. That
includes `git merge -s ours <source-oid>`, which records the commit as handled
without taking its changes. Recovery then releases the backup ref and stops
reporting. A squash merge, a cherry-pick or a rebased copy of the changes does
not make the original commit an ancestor, so the record keeps reporting.
Deleting the backup ref does not clear the report either. It only removes the
protection that keeps the preserved commit from Git garbage collection: while
the object still exists, the next recovery re-creates the ref and reports
again, and once garbage collection prunes the object, the work is gone.

List retained backups with:

```sh
git for-each-ref --format='%(refname) %(objectname)' refs/swarm/coder-settlements/
```

A proven committed recovery releases its matching backup automatically, and so
does recovery of a historical aborted settlement whose source is already an
ancestor of `HEAD`. Squash-unstaged landings, failed recovery and historical
aborted settlements whose source has not landed by ancestry retain backups,
because working-tree bytes alone are not a committed copy. After explicitly
landing and verifying such work, remove its exact backup using the displayed
ref and expected source object ID:

```sh
git update-ref --no-deref -d refs/swarm/coder-settlements/<source-oid> <source-oid>
```

The expected object ID prevents deleting a ref that changed after inspection.
Retained refs keep their source commits reachable to Git garbage collection;
they do not replace the settlement log or authorize reopening an old task.

## Stale in-process ownership (issue #4199)

A coder dispatch registers an in-process ownership claim next to its
`DISPATCHED` WAL. If its completion is lost (for example a background
completion whose pending-completion capture was refused), nothing releases
that claim, and every retry used to fail `CODER_DISPATCH_IN_PROGRESS` until an
operator ran `/swarm recover <task-id> --force`.

The claim is now reclaimed without `--force` when two checks pass:

- **Age heuristic:** the WAL's `recordedAt` (written once, at dispatch) is
  older than the stale-claim TTL: the longest TTL registered by any project
  or worktree lane loaded in this process (see below).
- **Liveness guard:** no coder session in this OpenCode process has a tool
  call in flight younger than that TTL, or any activity (a tool call
  starting, a tool call completing with an outcome guardrails does not
  count as a failure, or an agent message) within the liveness quiet
  period: the longest
  coder `idle_timeout_minutes` (60 minutes by default) of every project and
  worktree lane loaded in this process, at least 30 minutes. A worktree
  lane is its own plugin instance and its coders run under the lane's
  config, so a lane's longer idle timeout counts even when the claim's
  project sets a shorter one. A coder that guardrails still treats as live
  (quiet for less than its idle timeout, for example during a provider
  backoff or a long generation) is therefore not reclaimed, except a single
  tool call older than that TTL, which guardrails cannot trip until that
  call returns (see below). A coder that resumes after more than 2 hours
  of complete silence is no longer recognised as a coder until its next
  agent message, so it does not keep the claim (the process has dropped
  its session, and unless the host names the agent on each tool call, its
  next tool call is recorded as the architect's). `idle_timeout_minutes`
  has no disabled value (the schema requires 5 to 240); a coder idle
  timeout that is not a positive finite number, which only a
  programmatically built config can carry, turns automatic reclaim off,
  and so does one above 120 minutes (see below). The WAL names the
  dispatching session, not the coder's own session, so any live coder
  session keeps the claim, whatever project it is registered under: a
  worktree-lane coder is registered under its lane path. A kept claim fails
  with `CODER_DISPATCH_IN_PROGRESS` as before, and the message names the
  coder session that kept it, which is not necessarily this task's coder.

Nothing runs on a timer. The reclaim happens at the next recovery of that
task: any tool call that names the task (a dispatch retry,
`update_task_status`, `declare_scope`), the `/swarm close` preflight, or
`/swarm recover`.

- TTL = max(2 hours, longest coder guardrails `max_duration_minutes` + 30
  minutes). The longest value is taken over the canonical `coder` profile and
  every `guardrails.profiles` entry whose role is `coder` (for example
  `mega_coder`). With the default 45-minute coder limit the TTL is 2 hours.
- The TTL is a heuristic, not a bound on how long a live coder runs. The
  duration limit applies per invocation window, and a window restarts on
  every agent message, when a session is restored from a snapshot, and
  whenever none exists. The limit is also checked only at the coder's next
  tool call, so one long shell or MCP call overruns it. The liveness guard
  covers these cases.
- Automatic reclaim is **off**, and only `--force` releases the claim, when
  any of the following holds for ANY project or worktree lane loaded in this
  process, not only the claim's own project (the guard watches every coder
  session in the process, so one registration that turned reclaim off turns
  it off for every claim), or when the claim's project has no registration:
  - any coder profile's `max_duration_minutes` is `0` (unlimited);
  - `guardrails.enabled` is `false`;
  - `hooks.agent_activity` is `false`, because the liveness guard then
    cannot see a tool call in flight;
  - any coder profile's `idle_timeout_minutes` is above 120: the process
    drops a session after 2 hours without activity (a session with a tool
    call in flight is kept for up to 510 minutes), so the guard could not
    honour a longer quiet period.
- A tool call in flight counts as a coder's when the session was a coder at
  the call's start (the agent-activity hook records the agent then), so a
  session that is swept and restarted under another agent mid-call still
  counts. It also counts when its session ever ran a coder: an agent-less
  message can hand a coder's session back to the architect, and its later
  calls are then recorded as the architect's. A call recorded as another
  agent's, on a session that never ran a coder, does not count.
- A tool call in flight keeps the claim for at most the stale-claim TTL, the
  longest one registered in this process, so a lane coder whose own
  `max_duration_minutes` is longer keeps the claim for that lane's TTL. Only
  the call's completion clears it, and a killed or aborted coder may never
  complete, so an unbounded in-flight check would bring the wedge back. The
  trade-off: a single tool call that runs longer than that TTL is treated as
  dead.
  See the next point for what happens if it finishes after all.
- A completion that arrives after its claim was reclaimed (or released with
  `--force`) records nothing. The settlement is already recovered and its
  WAL is not changed. Depending on the path, the completion:
  - silently replays the recovered settlement (shared root, same outcome);
  - fails with `CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT` (shared root,
    different outcome) or `CODER_SETTLEMENT_WAL_REPLACED` (the task was
    dispatched again);
  - fails with `CODER_SETTLEMENT_ATTRIBUTION_UNCERTAIN` (a worktree lane,
    whose checkout recovery already merged and removed).

  A failed late completion gets the `CODER_SETTLEMENT_ALREADY_SETTLED`
  advisory instead of `CODER_SETTLEMENT_DURABILITY_FAILURE`, because nothing
  is fenced; a replay gets no advisory. If the recovery aborted the
  settlement instead (for example a launch baseline that was dirty or had no
  git history, or a self-healed missing lane worktree), the completion gets `CODER_SETTLEMENT_ABORTED`, as any
  completion of an aborted settlement does. Changes the coder made after the
  recovery are not attributed to the task; if the task was dispatched again,
  they may instead be attributed to that new dispatch. Review the working
  tree before continuing.
- An activity timestamp that is not a finite number is ignored, so it can
  neither keep a claim forever nor hide a valid recent timestamp.
- The guard can keep a claim longer than needed. The main case is
  parallelization: a sibling task's lane coder in the same project keeps
  this task's claim, because the guard cannot tell whose coder a session is.
  The claim is then reclaimed only once every coder session in the process
  has been quiet for the quiet period (and no coder tool call younger than
  the stale-claim TTL is in flight). That window grows with
  `idle_timeout_minutes` (at most 120 minutes while reclaim is on). A coder of an unrelated project, or a restored snapshot
  (which counts every restored session as just active), does the same. When
  the session the message names belongs to another task, `/swarm recover
  <task-id> --force` is the correct release.
- For recent activity, a session counts as a coder session when its current
  agent is a coder, or when it ran a coder before (its invocation history),
  but the history counts only while the session has been active within
  the quiet period. For a tool call in flight, the history counts however quiet
  the session is, because the stale-claim TTL already bounds the call. A session that
  once ran a coder therefore keeps a claim while any of its tool calls is in
  flight, and `--force` is the release when that session is not this task's
  coder.
- The TTL and the quiet period are computed once, at plugin startup, from
  the same parsed guardrails config the duration and idle limits are
  enforced with. Editing the config file mid-session changes neither until
  OpenCode restarts. A re-initialised plugin in the same process keeps the
  longer TTL and the longer quiet period (or no reclaim at all, if either
  registration turned it off).
- Each project and each worktree-lane dispatch registers its own TTL and
  quiet period at plugin startup (a lane is its own plugin instance), and its
  settings keep counting until OpenCode restarts, even after that project or
  lane is closed (see the 256-registration cap below). A lane whose plugin init never registered has no hooks, so
  its coder is invisible to both the guard and the reclaim policy. A
  registration that fails turns automatic reclaim off for every claim until
  OpenCode restarts.
- The process keeps at most 256 project and lane registrations. When one
  more registers, the oldest registration whose project holds no live claim
  is dropped (a project also becomes the newest registration whenever it
  claims a coder dispatch); a dropped project's own claims then have no
  automatic reclaim. Its TTL, its quiet period and any "off" setting carry
  over to the newcomer's registration, so dropping it never loosens the
  reclaim for the others. If every registration holds a claim, the oldest
  is dropped anyway and its claims fall back to `--force`.
- If any config file, project or user-level, exists but cannot be loaded
  (unreadable, not a regular file, over 100 KB, invalid JSON, or not a JSON
  object), the loader resets the whole `guardrails` block to the defaults
  with guardrails enabled. Valid guardrails in the other file are ignored in
  that case. The duration limit and the TTL then both use the defaults: a
  45-minute coder limit and a 2-hour TTL. A file that is valid JSON but fails
  schema validation is handled differently: the loader drops the invalid
  keys or falls back to the user-level config, and the TTL follows whichever
  guardrails values survive. A broken config does **not** by itself disable
  reclaim.
- A process that never started the plugin for the project (the
  `bunx opencode-swarm run recover` CLI) holds no in-process claims and never
  stale-reclaims; the dispatching OpenCode process does.
- Every recovery caller shares the reclaim and the guard. Each reclaim
  appends one `coder_settlement` `recovered` event with
  `stage: "ownership-release"`, `mode: "stale-ttl"`, `ageMs` and `ttlMs` to
  `.swarm/events.jsonl`; an operator `--force` release records
  `mode: "operator-force"`.
- A claim owned by another live process is never reclaimed.

If a reclaimed coder was in fact still running (for example, silent for
longer than the quiet period with tool-call tracking unable to see it), its
late completion records nothing (see the outcomes above), exactly as after
`--force`. Raise the coder `max_duration_minutes`, or set it to `0`, if your
coders legitimately run longer than the TTL.

## Preserved worktree authority after committed settlement (issue #4239)

After a verified landing and removal of its lane, recovery retires the
matching preserved authority under the authority-store lock. If the store is
legacy, unreadable, busy, mismatched, ambiguous, or actively claimed, cleanup
remains pending and the WAL stays retryable. The advisory names the task and
transition; inspect `/swarm lanes` and the settlement WAL and authority
evidence, then inspect the lane and Git refs before any manual action.

For a legacy or corrupt authority store, preserve the current store and WAL
evidence and seek maintainer-led reconciliation. A verified v2 backup may be
restored only while OpenCode is stopped and after comparing the entire current
store to prove the restore cannot erase newer authority records. If that
comparison cannot be completed, no whole-store restore is safe.

For an identity mismatch or ambiguous authority, preserve every record and
ask a maintainer to reconcile the durable identities. For an active claim,
wait for its lease path to complete or explicitly release it through the
existing claim lease workflow. Do not bypass recovery, delete records, or
hand-edit the authority store.

## Operator-visible error codes

These codes are new with this recovery surface. Each one refuses an operation
instead of guessing, and none of them discards a recorded settlement, lane or
source. Resolve the stated condition, then retry the operation or run
`/swarm recover <task-id>` again.

- `CODER_SETTLEMENT_ARTIFACT_PROTECTED`: a cleanup tried to remove a lane
  worktree or branch that a `DISPATCHED` or `PREPARED` settlement still
  records, so the artifact was kept.
- `CODER_SETTLEMENT_ARTIFACT_UNCERTAIN`: the settlement inventory could not be
  read completely (for example a symbolic or non-regular record, or more than
  200 entries), so a removal was refused rather than guessed.
- `CODER_SETTLEMENT_ARTIFACT_REMOVAL_REFUSED`: worktree removal was refused
  because settlement artifact admission or its protection check failed; the
  message carries the underlying error.
- `CODER_SETTLEMENT_DISPATCH_ARTIFACT_CHANGED`: at dispatch publication the
  lane checkout, branch or `HEAD` no longer matched the captured baseline, so
  the dispatch was not recorded.
- `CODER_SETTLEMENT_REF_UNCERTAIN`: a lane branch or backup ref under
  `refs/swarm/coder-settlements/` was symbolic, unreadable, malformed or held
  a different object, so recovery would not overwrite or delete it.
- `CODER_SETTLEMENT_SOURCE_UNCERTAIN`: Git could not determine whether the
  recorded source object exists (for example an unreadable object store or a
  malformed object ID), so the source is never treated as absent.
- `LANDED_WORKTREE_REMOVAL_REFUSED`: strict cleanup of an already-landed lane
  kept the checkout. The message names the cause, such as a file that must be
  preserved, a live lock, a claimed or moved branch, a full preservation slot
  or too many retained cleanup directories.
- `STANDARD_WORKTREE_LANDED_CLEANUP_PENDING`: a standard dispatch landed but
  strict cleanup refused. Do not merge the lane again. Resolve the reported
  cause and retry the committed settlement.
- `LANDED_CLEANUP_PENDING`: the Lean Turbo recovery record for a landed lane
  awaiting cleanup. Every phase run retries it before provisioning. While any
  record exists for a lane's branch or path, or any record is unreadable, that
  lane is not provisioned. Provisioning also refuses an existing lane checkout
  or branch of the same name, even one whose tip already landed: recover any
  work, then remove both.

Lean Turbo never reprovisions a lane name whose branch or checkout still
exists, even when no recovery record was written (for example after the process
was killed mid-phase). Inspect the checkout, recover any work, remove the
worktree and branch (`git worktree prune` first if the directory is gone), then
run the phase again.

