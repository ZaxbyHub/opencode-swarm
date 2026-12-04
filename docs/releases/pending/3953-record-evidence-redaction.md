# Redact credentials in issue-tracer receipts

### Security

- Redact credentials before writing issue-tracer review, reproduction, recurrence, merge-approval, and branch-freshness receipts to disk. Issue identifiers, commit identities, and structured gate decisions remain intact.

- The shared evidence redactor also recognizes credential assignments in colon-separated diagnostic text. Similar free-text status segments may be masked. Existing receipts are left as stored.
