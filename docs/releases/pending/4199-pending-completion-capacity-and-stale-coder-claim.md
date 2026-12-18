# A full pending-completion store and a lost coder completion no longer wedge a project

## What

Fixes #4199. Two linked wedges are closed.

**The pending-completion store no longer stays full forever.**

- When the store (`.swarm/pending-completions/`, 64 entries) is full, a new
  capture first reaps two kinds of entry:
  - corrupt entries, audited as `corrupt-discarded` as before;
  - entries parked more than 24 hours away from the capture time, in either
    direction, so a future-dated entry from clock skew also counts. These are
    audited as `stale-reaped` with `reason: "max-age"`, the child and parent
    session ids, `receivedAt` and `attempts`.
- Below capacity, nothing is reaped by age. Entries whose apply attempts are
  exhausted are never reaped for being exhausted, because they may still be
  the only replay copy of a live completion; at capacity, one parked more
  than 24 hours away is reaped like any other.

**A lost coder completion no longer blocks its task until someone runs
`/swarm recover --force`.**

- A coder dispatch's in-process ownership claim is now reclaimed without
  `--force` by the next recovery of that task, once two checks pass:
  - its settlement WAL is older than the stale-claim TTL, an age heuristic:
    the larger of 2 hours and the longest coder `guardrails`
    `max_duration_minutes` of every project and worktree lane loaded in that
    process plus 30 minutes (2 hours with the default 45-minute coder
    limit);
  - no coder session in that OpenCode process, including a worktree-lane
    coder, has a tool call in flight younger than that TTL, or
    any activity within the liveness quiet period: the longest coder
    `guardrails` `idle_timeout_minutes` (60 minutes by default) of every
    project and worktree lane loaded in that process (a lane runs under its
    own config), at least 30 minutes. A coder that guardrails still treats
    as live is therefore not reclaimed, except a single tool call older than
    that TTL, which guardrails cannot trip until that call returns. A
    coder that resumes after more than 2 hours of complete silence is no
    longer recognised as a coder until its next agent message, so it does
    not keep the claim (the process has dropped its session, and unless
    the host names the agent on each tool call, its next tool call is
    recorded as the architect's). Activity is a tool call starting, a tool call completing with an outcome
    guardrails does not count as a failure, or an agent message. The process
    now keeps a session 2 hours after its newest activity, including a
    completion, rather than after its last call started, and keeps a session
    with a call in flight for up to 510 minutes. This
    liveness guard matters because
    the duration limit restarts with each invocation window and is checked
    only at the next tool call, so it does not bound a live coder. A claim
    the guard keeps still fails with `CODER_DISPATCH_IN_PROGRESS`, and the
    message names the active coder session, which may be another task's.
- A tool call in flight keeps the claim for at most the longest stale-claim
  TTL registered in that process, because a killed coder's call may never
  complete. A single tool call that runs longer than that TTL is therefore
  treated as dead.
- Each worktree-lane dispatch registers its own lane's guardrails, and its
  settings keep counting until OpenCode restarts, even after that project or
  lane is closed; at the 256-registration cap the oldest registration whose
  project holds no live claim is dropped and its settings carry over to a
  newer one (if every registration holds a claim, the oldest is dropped and
  its claims fall back to `--force`). A lane whose plugin init never registered has no hooks, so
  its coder is invisible to both the guard and the reclaim policy.
- A completion that arrives after the reclaim (or after `--force`) records
  nothing; the settlement stays as recovered. It silently replays, or fails
  with `CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT`,
  `CODER_SETTLEMENT_WAL_REPLACED` or `CODER_SETTLEMENT_ATTRIBUTION_UNCERTAIN`
  (a worktree lane's checkout is already removed). A failed late completion
  gets a new `CODER_SETTLEMENT_ALREADY_SETTLED` advisory instead of the
  misleading `CODER_SETTLEMENT_DURABILITY_FAILURE` "remains fenced" one; a
  replay gets none. If the recovery aborted the settlement (for example a dirty or
  non-git launch baseline, or a self-healed missing lane worktree), the completion gets `CODER_SETTLEMENT_ABORTED`,
  as any completion of an aborted settlement does. Changes made
  after the reclaim are not attributed to the task, or, if the task was
  dispatched again, may be attributed to that new dispatch.
- Automatic reclaim is **off** in these cases, and only `--force` releases
  the claim. Each case counts when the config of ANY project or worktree
  lane loaded in the same OpenCode process sets it, not only the claim's
  own project:
  - any coder profile sets `max_duration_minutes` to `0` (unlimited);
  - `guardrails.enabled` is `false`;
  - `hooks.agent_activity` is `false` (the guard cannot see tool calls in
    flight);
  - any coder profile sets `idle_timeout_minutes` above 120 (the process
    drops a session after 2 hours without activity, so the guard could not
    honour a longer quiet period);
  - a plugin instance in the process failed to register its settings (until
    OpenCode restarts).
- The TTL comes from the guardrails config the plugin loaded at startup, the
  same one the duration limit is enforced with, so a mid-session config edit
  changes neither until OpenCode restarts.
- If any config file, project or user-level, exists but cannot be loaded
  (unreadable, invalid JSON, or not a JSON object), the loader resets
  guardrails to the defaults and ignores valid guardrails in the other file.
  The duration limit and the TTL then both use the defaults (a 2-hour TTL).
  A file that is valid JSON but fails schema validation keeps whichever
  guardrails values survive the loader's repair. A broken config does not by
  itself disable the reclaim.
- Every recovery path reclaims a stale claim: any tool call that names the
  task (a dispatch retry, `update_task_status`, `declare_scope`), the
  `/swarm close` preflight, and `/swarm recover`. Each reclaim appends one `coder_settlement` `recovered`
  event to `.swarm/events.jsonl`, with `stage: "ownership-release"`,
  `mode: "stale-ttl"`, `ageMs` and `ttlMs`. An operator `--force` release is
  recorded with `mode: "operator-force"`.
- A claim held by another live OpenCode process is never reclaimed.

**Operator surfaces describe the new behaviour.**

- `/swarm recover` shows an automatic reclaim separately from a `--force`
  release.
- For a claim that is still fresh, it says when the claim will be reclaimed,
  or that automatic reclaim is disabled.
- `/swarm diagnose` classifies a stale in-process claim as `stale`, so it
  agrees with `/swarm recover`.
- Epic start and close treat a stale claim like a settlement whose owning
  process is gone.

## Why

In the incident that prompted this (2026-12-15), one subagent wave left 64
completions in the store. None of them was ever reconciled, so for days
every later background completion was refused with
`capture-refused reason=capacity`. One of the refused completions was a
coder's. Its settlement WAL and in-process claim were therefore never
released. Every later dispatch of that task then failed with
`CODER_DISPATCH_IN_PROGRESS`.

## Migration

- An automatic stale-ttl release writes `forced: true` together with
  `mode: stale-ttl` in its `coder_settlement` event (action `recovered`,
  stage `ownership-release`) in `.swarm/events.jsonl`. External consumers
  of that log should read `mode` (`stale-ttl` or `operator-force`) to tell
  an automatic release from an operator `--force`.
- The `owned_in_process` outcome of stale settlement recovery
  (`StaleSettlementRecoveryOutcome`) has a new required `staleTtlMs` field.
  This is a TypeScript-level change for external code that constructs it.

## Caveats

- If your coders legitimately run a single tool call longer than the TTL,
  raise the coder `max_duration_minutes`, or set it to `0` to turn automatic
  reclaim off. Otherwise, such a coder's claim can be reclaimed while it
  runs, and its completion records nothing, exactly as after `--force`.
- With parallelization, a sibling task's lane coder keeps this task's claim
  until every coder session in the process has been quiet for the quiet
  period (the largest `idle_timeout_minutes`, at most 120 minutes while
  reclaim is on).
  When the session the message names belongs to another task, `/swarm
  recover <task-id> --force` is the correct release.
- The 30-minute margin is a heuristic. The duration limit is checked only at
  the coder's next tool call, so a coder in the middle of one long call can
  overrun it.
- At capacity, an entry older than 24 hours is reaped even if its delegation
  row is still technically live. This is a deliberate trade-off: keeping the
  entry would refuse every newer completion instead.
- For up to 24 hours after a wave that fills every pending-completion slot,
  new captures are still refused with `capacity`, because age is the only
  capacity-pressure reap valve (the row-driven reconcile can still drain
  entries). When automatic reclaim is enabled, the coder claim wedge that a
  refused capture can cause is healed by the stale-TTL reclaim above.
