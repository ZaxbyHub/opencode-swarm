# Receipt repair covers large, full and damaged stores

## What changed

- **Corrupt journals above 4 MiB**: `repair_knowledge_receipt_ledger` now repairs
  a corrupt receipt journal of up to 128 MiB. It first copies the exact bytes to
  `.swarm/knowledge-receipts-v2-quarantine.<sha256>.jsonl`. Before this change a
  corrupt journal above 4 MiB could not be repaired. A repair that stopped halfway
  can be run again and continues with the same copy.
- **Open directives of other sessions after a repair**: open critical directives of
  other sessions on or after the damaged line no longer block their phase close.
  Above 4 MiB the store previously stayed blocked for all sessions, so for these
  sizes this is new. The result of the repair says it and lists, as far as it can
  read them, the sessions and phases of the dropped critical receipts. Some of those
  may already be answered or closed.
- **Recall after a repair**: the `knowledge_recall` that ends a repair now also works
  when critical receipts keep the journal above the limit for new receipts, and for
  a phase that the session already closed. Its receipts belong to the whole phase:
  answer them without `task_id`. The critical ones need an answer before
  `phase_complete` can succeed for that phase again, unless an earlier receipt of the
  same directive in this phase already has an answer that the gate accepts.
- **Repair block after the last task**: the block that a repair sets until its recall
  now stays when the last task of the phase ends. Before this change the new status in
  the phase label hid the block, and `phase_complete` passed without the recall.
- **The repair needs the phase number**: give `repair_knowledge_receipt_ledger` the
  number, or a label that starts with `Phase` and the number, for example `2` or
  `Phase 2`. It refuses other text and changes no receipt file. The one exception is
  the exact label (up to 256 characters) of an older repair block without a number,
  in a readable journal: the repair then returns its `repair_id`.
- **Recall for a closed phase with an old label**: a phase that was closed under
  another status label is now found as closed, so such a recall adds no new receipt.
- **Journals full of critical receipts**: the refusal and the repair result now
  name the session and the phase whose close frees space. When a refused call cannot
  tell which session closes the phase, it asks for one repair run, which names the
  step or says that none exists. At the 32 MiB limit, `phase_complete` no longer tells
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
  the journal, with later critical receipts of the same child. So do receipts of a
  child whose parent is unknown or contradictory, of a grandchild until its own
  direct parent closes the phase, of a session that has gates of its own, and of a
  child that gives a directive to a delegate of its own.
- Receipts of a child stay when its architect session does not finish the phase
  itself, for example because a new architect session took over. Receipts that a
  child gets after the last close of the phase stay too.
- After a parent closed the phase, its children's critical receipts also leave the
  reviewer lists of other architects in that phase.
- After a parent closed the phase, the old receipts of the child no longer block a
  gate, also when that session becomes an architect session after the close. The same
  holds when it became one before the close, if it has no architect receipt and gave no
  directive to a delegate after its parent was known. Receipts that it gets after the
  close do block.
- The quarantine holds eight different journals. At that limit the repair refuses
  and tells you to move the index and its capture files together.
- When the first journal record is corrupt and archive files exist, the repair
  refuses. Restore the journal from a backup.
- Receipts in the corrupt part of a journal are kept only in the quarantine copy,
  also those of other sessions. If the process is killed after the journal was
  replaced, nobody gets the warning about them. Look in the newest quarantine copy.
- When a repair is for a phase that was closed in whole, the critical receipts of
  its recall stay in the journal, also after the answer. These are at most 20 small
  receipts for each repair.
- The repair of a large corrupt journal takes time and memory: about 5.5 seconds and
  0.6 GB for 17.5 MiB, and about 41 seconds and 2.5 GB for 127 MiB. Other receipt
  calls time out meanwhile.
- Do not downgrade the plugin after this version has written to a project, also
  when no repair ran. Older versions can report the receipt store as corrupt or
  refuse new receipts of a child whose parent closed the phase. Do not keep an
  older version open on the same project.
