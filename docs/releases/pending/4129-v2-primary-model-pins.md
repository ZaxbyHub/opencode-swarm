# v2: explicit agent model pins now reach host agent registration

## What

An explicit `agents.<role>.model` pin (or `swarms.<id>.agents.<role>.model`) in
`opencode-swarm.json` is the configured model for that role. On a v2 host it
never reached agent registration for **primary** roles: `getAgentConfigs`
deletes `model` for every primary agent because the v1 host lets the UI choose
the primary session model, and the v2 registration path consumes that same
table. Subagent pins worked, so only the parent session fell back to a
host-chosen model — which is what made a "faithful config" verification run
impossible to perform.

The registration transform now applies explicit pins from the per-owner
registration snapshot:

- initialization exposes `agentModelPins` (explicit pins only — never a role
  default, so an unpinned role keeps host-controlled selection);
- the rebuild source re-derives the pins, and the refresh compares them, so a
  config edit that changes only a pin (which leaves the agent table
  byte-identical) reloads the agent domain and applies the new pin;
- removing a pin converges on the newly mapped value: a primary loses the
  model the plugin applied, a subagent falls back to its table default, and a
  model the plugin never wrote is never cleared.

`config.variant` (explicit `agents.*.variant`, or a legacy embedded
`provider/model/high` pin, which the factory auto-splits) now also maps to
`Agent.Info.model.variant`, so configured reasoning effort survives the v1→v2
boundary.

## When a pin edit takes effect
The registration refresh is the same one the v2 adapter already uses: it runs
through the `config doctor --fix` dispatch path, and the v1 tool policy
currently refuses that command from the dispatcher (the #2910 limitation), so a
hand-edited `opencode-swarm.json` normally takes effect on host restart. The
pin map is carried by that refresh so a future permitted trigger — or a
restart — applies the configured value; it is not a claim of live hot-reload.

## Compatibility

- v1 hosts are unchanged: `getAgentConfigs` still strips primary models, and the
  extra hooks field is ignored.
- v2 agents without an explicit pin register exactly as before (no model).
- An explicit `agents.*.variant` that has no mappable model has no v2 carrier
  either (`variant` lives only inside `Agent.Info.model`), so it emits its own
  bounded `unmappable-variant` warning rather than disappearing.
- Existing explicit primary pins (including the architect's) that OpenCode 1 users were told the UI would override now TAKE EFFECT on OpenCode 2 hosts. This is the intended fix, but it is a visible change for configurations that already set `agents.<role>.model` on a primary; an unpinned primary is still UI-controlled on both hosts.
- A model-only pin without a provider (`"gpt-4o"`, or an empty half such as
  `/gpt-4o`) cannot be represented in `Agent.Info.model`, which requires a
  non-empty `providerID` and id; it stays unmapped rather than inventing a
  provider. Instead of dropping it silently the adapter emits one bounded
  operator warning per owner, agent and value, naming the configured value and
  the required `provider/model` form. The documented form is `provider/model`.

## Verification

- New unit family split across `tests/unit/host/v2/agent-model-pin-4129.test.ts` and `tests/unit/host/v2/agent-model-pin-transitions-4129.test.ts` (17 tests, each file under the 500-line cap):
  pinned primary, unpinned primary, subagent pin, explicit and embedded
  variants, explicit-only pin resolution (blank/multi-swarm), pin removal for
  primary and subagent, unmappable-value transitions, host-owned and
  host-rebuilt model preservation, pin-only refresh with reload idempotence,
  the unmappable-pin warning with its owner/value dedupe, the model-less-variant
  warning, and the pin-less-rebuild guard that keeps live pins from being
  erased.
- Acceptance checks (frozen before the fix) exercised the real plugin
  `server()` boot, the real `buildV2RegistrationTables` rebuild source, and a
  real config-file edit.
