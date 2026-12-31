# Receipt history no longer locks the knowledge receipt ledger

## What

- The receipt archive can now grow into further files
  (`.swarm/knowledge-receipts-v2-archive.2.jsonl`, `.3.jsonl`, and so on). A full
  archive no longer keeps settled rows in the journal.
- Rows without a phase, and non-critical lane rows that carry a child session,
  now leave the journal too. Rows that can still block a phase or application
  gate stay. Critical rows with a phase stay until their own session closes it.
- Other non-critical rows of a phase that is still open leave the journal after 30
  days, or after 24 hours when the journal is larger than 3 MiB. A reviewer
  prompt lists only rows in the journal, so it can show fewer old directives.
- `repair_knowledge_receipt_ledger` now recovers a valid journal that is over
  its 32 MiB read limit. For any readable journal above 3 MiB it moves history
  to the archive files. When it moved receipts, it reports `recovered_oversized`
  and their number.
- The ledger refuses new receipts above 28 MiB. Answers and phase closes still
  have room, so a journal can no longer grow past its own read limit.
- An empty retrieval id (such as `none`) can be filed again after its first
  receipt was archived. Before, this made the store report itself as corrupt at
  the next compaction.
- `/swarm close` copies every archive file into the close bundle.

## Why

On a busy project the archive filled up. After that, no row could leave the
journal. The journal then passed its read limit, every receipt call failed, and
the documented repair failed at the same read (issue #4328).

## Upgrade notes

- No action is needed. The first compaction moves old rows.
- No receipt is dropped or summarized. Disk use grows with the number of
  receipts.
- Do not downgrade the plugin after this version has written to a project, and do
  not keep an older version open on the same project. Older versions can report
  the receipt store as corrupt.
- Never delete an archive file, including the numbered ones. Restore a missing or
  damaged one from a backup.
- A phase preflight that is in progress during the upgrade goes stale once. Run
  the phase-close check again.
- A damaged archive file now blocks every receipt write. Before, only compaction
  found the damage.
- Legacy receipts that would push the journal above 28 MiB are not imported and
  create no gate obligations. The same was already true for legacy files above
  32 MiB.

## Known limits

- The first receipt call of a process takes longer as the history grows. A test
  with 195,000 archived rows needed about 16 seconds.
- Receipts that can still block a gate never leave the journal. If they fill it
  to 28 MiB on their own, new receipts are refused and repair cannot free space.
  Above 32 MiB, repair refuses and changes nothing.
- A journal that is both corrupt and very large can still exceed the capture
  limit of the corrupt-journal repair.
