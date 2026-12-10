## ADDED Requirements

### Requirement: The guard handles verified read-only field extraction

Swarm SHALL keep the inline interpreter (`awk`, `python -c`, `node -e`) denial unchanged in force and SHALL make it actionable: the denial text SHALL name the host `grep` or `read` tool as the intended read-only route for field or record extraction. This is advisory only; the change adds no new tool or route and does not change the classifier. A scoped role MAY have an inline eval admitted when its working directory is in scope. Explorer, sme and scoped coder denials fall on other arms and carry no read-only advice. Existing independent shell and file-authority checks SHALL still apply.

#### Scenario: Inline eval is denied with a read-only pointer

- **WHEN** a role without write scope runs an inline `awk` field extraction that the blanket inline-eval denial rejects
- **THEN** the first sentence of the denial is unchanged and an appended advisory names the host `grep` or `read` tool as the read-only route, and `/swarm guardrail-explain` gives the same advice

#### Scenario: Scoped role with an in-scope working directory

- **WHEN** a scoped role runs an inline eval at an in-scope working directory
- **THEN** the existing cwd-routing policy admits it, the program body is not analysed and no read-only advice is added

#### Scenario: Roles on other denial arms

- **WHEN** an explorer, sme or scoped coder is denied on a different arm
- **THEN** no read-only advice is appended

#### Scenario: An otherwise safe extraction is composed with another operation

- **WHEN** a command contains both the supported extraction and an independently unauthorised operation
- **THEN** the overall command is not admitted on the strength of the extraction
