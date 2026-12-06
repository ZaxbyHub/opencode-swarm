# Extract bounded retrospective evidence from Codex and ZCode

## What changed

The packaged `session-retrospective` skill includes a Python extractor for an explicitly selected Codex JSONL rollout or a read-only ZCode SQLite store. It verifies session identity and reports bounded structural observations, provenance, and coverage. Reports omit transcript text and tool payloads. OpenCode can use these reports for retrospective analysis of Codex and ZCode sessions.

## Why

Session closeouts need evidence tied to the intended session. The extractor reports ambiguity and incomplete coverage so reviewers can tell what evidence they have before drawing conclusions.
