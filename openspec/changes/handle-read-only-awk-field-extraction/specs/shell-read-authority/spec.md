## ADDED Requirements

### Requirement: The guard handles verified read-only field extraction

Swarm SHALL provide a read-authorised way to perform the reported literal-delimiter, record-filter and field-selection operation. The inline interpreter path SHALL keep its current fail-closed behaviour unless the complete invocation and its executable provenance can be positively verified as read-only. Existing independent shell and file-authority checks SHALL still apply.

#### Scenario: Read-authorised extraction of a literal field

- **WHEN** a read-capable session requests the supported extraction on authorised input
- **THEN** it receives the matching field without needing write authority or mutating the input

#### Scenario: Inline safety proof is unavailable

- **WHEN** an inline request cannot be positively verified as read-only
- **THEN** it follows existing interpreter authority policy, and a denial identifies the supported read-only alternative

#### Scenario: An otherwise safe extraction is composed with another operation

- **WHEN** a command contains both the supported extraction and an independently unauthorised operation
- **THEN** the overall command is not admitted on the strength of the extraction
