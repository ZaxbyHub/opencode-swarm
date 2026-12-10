## ADDED Requirements

### Requirement: Mode workflows are available before mode entry

Swarm SHALL make the requested bundled workflow readable in the selected workspace before emitting its mode signal, or report why that mode cannot proceed. Plugin initialisation SHALL remain bounded and fail-open, and native skill roots SHALL remain untouched. The `swarm-plan` mode SHALL never be gated by this readiness check, and modes the architect enters on its own outside a slash command are out of scope for it.

#### Scenario: A released package opens a mode in a fresh project

- **WHEN** the CLI or host enters a bundled mode with a complete installation and no runtime skills yet
- **THEN** its workflow is readable in the private runtime tree before the mode signal is presented

#### Scenario: A runtime workflow is removed after initialisation

- **WHEN** a running host next enters the affected mode and the installation still contains the workflow
- **THEN** it restores the requested workflow without trusting a stale readiness result

#### Scenario: The package lacks a required mode workflow

- **WHEN** the mode is requested and the required asset cannot be materialised within the readiness budget
- **THEN** the mode reports the unavailable workflow and a recovery direction rather than emitting an unusable signal
- **AND** unrelated host registration and commands remain available
