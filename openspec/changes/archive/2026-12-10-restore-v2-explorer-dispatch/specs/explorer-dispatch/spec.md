## ADDED Requirements

### Requirement: Explorer dispatch reports and uses host capabilities accurately

For `dispatch_lanes_async`, Swarm SHALL distinguish an unavailable client (`no_client`) from a connected host that lacks a callable `promptAsync` (`async_unsupported`, `dispatched: 0`, no child created). This distinction is scoped to async dispatch: `collect_lane_results` still reports `no_client` on a host lacking `messages`, and `cancel_lane_batch` is unchanged. A refusal SHALL NOT silently substitute a blocking route for an async receipt. The blocking-lane timeout is unresolved and is not addressed by this change.

#### Scenario: Connected host lacks async launch

- **WHEN** async dispatch targets a connected host without the required lane capability
- **THEN** no child is launched and the result identifies the missing capability without claiming the entire client is unavailable

#### Scenario: Supported blocking explorer completes after launch

- **WHEN** a configured read-only explorer returns a result on a supported host
- **THEN** the dispatcher returns that result and handles lane cleanup under the existing permissions

#### Scenario: A blocking lifecycle stage times out

- **WHEN** an accepted blocking request misses its deadline
- **THEN** this change does not alter that behaviour: the timeout was not reproduced, its cause is unresolved, and identifying the stalled stage is NOT delivered by this change
