# Redact credentials in issue-tracer receipts

### Security

- Redact credentials before writing issue-tracer review, reproduction, recurrence, merge-approval, and branch-freshness receipts to disk. Issue identifiers, commit identities, and structured gate decisions remain intact.

- The shared evidence redactor also recognizes credential assignments in colon-separated diagnostic text. Similar free-text status segments may be masked. Existing receipts are left as stored.
- Branch freshness receipts redact credentials in fetch-failure reasons and user overrides. Whitespace introduced while redacting a reason is replaced with underscores so the status keeps its existing format. The denial message uses the sanitized reason.
- Review existing issue-tracer receipts under `.swarm/` locally if they may contain credentials. Rotate any exposed credentials and remove stale receipts through your normal retention process.
