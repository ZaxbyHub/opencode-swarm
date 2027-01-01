# Receipt repair covers large, full and damaged stores

## What changed

- **Corrupt journals above 4 MiB**: `repair_knowledge_receipt_ledger` now repairs
  a corrupt receipt journal of up to 128 MiB. It first copies the exact bytes to
  `.swarm/knowledge-receipts-v2-quarantine.<sha256>.jsonl`. Before this change a
  corrupt journal above 4 MiB could not be repaired. A repair that stopped halfway
  can be run again and continues with the same copy.
- **Journals full of critical receipts**: the refusal and the repair result now
  name the session and the phase whose close frees space. They no longer advise a
  repair that moves nothing. At the 32 MiB limit, `phase_complete` no longer tells
  you to check the phase label.
- **Missing or damaged archive files**: the repair names the file, changes no
  receipt file, and tells you which copy to restore.
- **Lane children**: critical receipts of a delegated child session now leave the
  journal, after the grace time, when its parent session closes the phase. Before
  this change they stayed in the journal for ever, because a child never closes a
  phase.

## Why

Issue #4364: in these four cases the journal could fill up or break without a
repair step that works.

## Migration

No migration is required. Existing quarantine entries stay readable.

## Known limits

- Critical child receipts from before this release name no parent, so they stay in
  the journal. So do receipts of a child whose parent is unknown or contradictory,
  of a grandchild, and of a session that has gates of its own.
- After a parent closed the phase, the old receipts of the child no longer block a
  gate, also when that session becomes an architect session later. Receipts that it
  gets after the close do block.
- The quarantine holds eight different journals. At that limit the repair refuses
  and tells you to move the index and its capture files together.
- When the first journal record is corrupt and archive files exist, the repair
  refuses. Restore the journal from a backup.
- Receipts in the corrupt part of a journal are kept only in the quarantine copy,
  also those of other sessions.
- Do not downgrade after a repair: older versions do not read the new index
  entries.
