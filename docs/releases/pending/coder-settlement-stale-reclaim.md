# Coder settlement stale-reclaim + pending-completion entry reap

## What changed

- The `.swarm/pending-completions/` capacity branch now reaps entry-locally
  dead entries (corrupt, attempt-exhausted, or older than 24 h,
  `PENDING_COMPLETION_MAX_ENTRY_AGE_MS`) before refusing new captures, each
  reap audited as a `stale-reaped` event in `.swarm/events.jsonl`. A saturated
  store no longer permanently refuses captures with `reason=capacity`.
- In-process coder-dispatch claims whose settlement WAL is older than 2 h
  (`CODER_DISPATCH_STALE_TTL_MS`) can be reclaimed without `--force`: the
  `CODER_DISPATCH_IN_PROGRESS` guard falls through to the DISPATCHED retry
  path and `/swarm recover` reclaims them with audit `mode: "stale-ttl"`. A
  foreign live pid is never auto-released, and fresh in-process claims still
  require `--force`.

## Why

Field incident (ZaxbyHub/opencode-swarm#4199): a background coder completion
lost to pending-completions capacity saturation left the settlement WAL
DISPATCHED and the in-process dispatch key held, so every later dispatch on
the task failed `CODER_DISPATCH_IN_PROGRESS` until a human ran
`/swarm recover <task> --force`.

## Migration steps

None. Existing wedged WALs older than 2 h become recoverable without
`--force` in any process that loads this build.

## Breaking changes

None.

## Known caveats

- Stale-TTL reclaims are audited in `.swarm/events.jsonl` (`coder_settlement`
  action `recovered`, extras `mode: "stale-ttl"`).
- The 2 h auto-reclaim bound is a fixed TTL; a future tightening to derive it
  from the coder's resolved `max_duration_minutes` (with a 2 h floor) is under
  discussion and may change the shipped behaviour.
