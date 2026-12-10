## ADDED Requirements

### Requirement: Explorer dispatch reports and uses host capabilities accurately

Swarm SHALL distinguish an unavailable client from a connected host that lacks the requested async lane capability. A supported blocking explorer route SHALL return the result or identify the bounded lifecycle stage that failed. Recovery SHALL preserve the requested lane permissions and shall not silently substitute a blocking route for an async receipt.

#### Scenario: Connected host lacks async launch

- **WHEN** async dispatch targets a connected host without the required lane capability
- **THEN** no child is launched and the result identifies the missing capability without claiming the entire client is unavailable

#### Scenario: Supported blocking explorer completes after launch

- **WHEN** a configured read-only explorer returns a result on a supported host
- **THEN** the dispatcher returns that result and handles lane cleanup under the existing permissions

#### Scenario: A blocking lifecycle stage times out

- **WHEN** an accepted blocking request misses its deadline
- **THEN** the failure identifies the stalled stage without claiming a result or granting broader permissions
