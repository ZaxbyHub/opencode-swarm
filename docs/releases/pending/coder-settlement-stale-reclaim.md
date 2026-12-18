# Coder settlement stale-reclaim + pending-completion entry reap

## What changed

- The `.swarm/pending-completions/` capacity branch now reaps entry-locally dead entries (corrupt, attempt-exhausted, or older than 24 h, `PENDING_COMPLETION_MAX_ENTRY_AGE_MS`) before refusing new captures, each reap audited as a `stale-reaped` event in `.swarm/events.jsonl`. A saturated store no longer permanently refuses captures with `reason=capacity`.
- In-process coder-dispatch claims whose settlement WAL is older than a derived stale TTL can be reclaimed without `--force`. The TTL is no longer a fixed bound: it is `max(2 h floor, longest coder guardrails max_duration_minutes + 30 min margin)` (`CODER_DISPATCH_STALE_TTL_FLOOR_MS` / `CODER_DISPATCH_STALE_TTL_MARGIN_MS`), derived from the same parsed guardrails config that enforces the coder duration limit. Automatic reclaim is disabled when guardrails are off, or when any coder profile has an unlimited (`0`) duration — in those cases only an operator `--force` releases the claim. The `CODER_DISPATCH_IN_PROGRESS` guard releases the stale claim and the WAL falls through to the normal DISPATCHED recovery path; `/swarm recover` reclaims them with audit `mode: "stale-ttl"`. A foreign live pid is never auto-released, fresh in-process claims still require `--force`, and a live coder session vetoes the reclaim (liveness guard).

## Why

Field incident (ZaxbyHub/opencode-swarm#4199): a background coder completion lost to pending-completions capacity saturation left the settlement WAL DISPATCHED and the in-process dispatch key held, so every later dispatch on the task failed `CODER_DISPATCH_IN_PROGRESS` until a human ran `/swarm recover <task> --force`. The TTL is derived from the coder duration limit plus an overrun margin (with a 2 h floor) so the age heuristic does not bound a live coder whose configured duration limit exceeds the floor.

## Migration steps

None. Existing wedged WALs older than the derived stale TTL (at least the 2 h floor; longer when the configured coder duration limit plus the 30 min margin exceeds it) become recoverable without `--force` in any process that loads this build.

## Breaking changes

None.

## Known caveats

- Stale-TTL reclaims are audited in `.swarm/events.jsonl` (`coder_settlement` action `recovered`, extras `mode: "stale-ttl"`).
- The TTL is derived from the guardrails config parsed at plugin init (longest coder `max_duration_minutes` across every coder profile, plus a 30 min margin, floored at 2 h). Recovery never re-reads the config file, so a config edit made mid-session cannot shorten the TTL below what the running guardrails hooks actually enforce.
- Cross-root: the reclaim uses the longest TTL across every project root and worktree lane registered in the process; if any registration is disabled (guardrails off, unlimited coder duration, or the claim's root was never registered), automatic reclaim is off for every claim in the process.