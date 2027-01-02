# Receipt repair keeps other sessions blocked (#4386)

## What changed

- **Open directives of other sessions**: a repair of a corrupt receipt journal drops
  every record from the damaged line on. It now blocks each phase of each session whose
  open critical directives were in the dropped records that it can still read. That
  phase can close only after its session ran `repair_knowledge_receipt_ledger` for the
  phase and made the `knowledge_recall` that the tool names, and its critical directives
  are answered. This replaces the statement in the notes of #4364 that these directives
  no longer block.
- **Dropped violations**: a dropped critical receipt with the answer `violated` or
  `contradicted` and no later `applied` stays in the new journal, with the time of its
  answer. So an older `applied` of the same directive does not close the phase. It needs
  a later `applied` or an authorized override, also in the session that ran the repair.
  This does not include receipts of lane children with a known parent, receipts without
  a phase number, and old copies of receipts that have a newer answer or are archived.
- **Older repair blocks**: a block whose record was in the dropped lines now stays, with
  the same `repair_id`.
- **The result of the repair**: `dropped_scopes` now lists only phases that the repair
  blocked, at most 20, and `dropped_scopes_total` counts all of them. `other_blocks`
  lists other blocks of your own session. `unblocked_scopes` lists sessions whose
  dropped open critical directives name no phase number, at most 20, and
  `unblocked_scopes_total` counts all of them. They get no block, because no phase close
  waits for them. Delegate receipts with no phase at all are not listed, because no gate
  reads them.
- **Reviewer lists**: the block of one session no longer hides the open directives of
  other sessions from the reviewer of a phase with the same label.
- **Work in a blocked session**: the session gets its directives without a new receipt in
  each turn. Markers of the architect and answers in the text of a delegate are recorded
  too. Before, each turn added the same receipts again and these answers were lost, also
  after the session's own repair.
- **Refusals that name the way out**: `phase_complete`, the knowledge application gate in
  `enforce` mode and `/swarm reset-session` now name the blocked session, the phase, and
  the repair and recall that end the block. The application gate never refuses these two
  tools because of a block.
- **Release of an ended session**: `operation: release_ended_session` of the repair tool
  ends the block of a session that can make no recall any more. It needs a substantive
  reason. The journal keeps the newest 200 releases, each with at most 500 characters of
  the reason, the releasing session and the time. A `task_id` is refused, because the
  operation ends each block of the phase and session.

## Why

Issue #4386: after a repair, the phase of another session could close although its
critical directives had no answer.

## Migration

No migration is required. The blocks use the existing record type. Version 7.209.2 reads
them in a journal without archive files, and refuses the blocked sessions too. It also
accepts a release as the end of the block, but it drops the audit text when it rewrites
the journal. The advice of #4364 stays: do not downgrade the plugin after this version
has written to a project.

## Known limits

- What a line held that is unreadable or has no valid hash of its own stays unknown. An
  open critical directive that was only there no longer blocks a phase close.
- A repair made by an older version set no such blocks, and this version does not add
  them later.
- One repair sets at most 5,000 such blocks. If it needs more, it refuses and changes no
  receipt file. Every receipt gate then stays shut until an operator restores a backup,
  and every receipt that was recorded after that backup is lost. Without a backup, no
  supported step opens the gates.
- No gate asks any more for a dropped directive that names no phase number, also not the
  knowledge application gate. The repair only reports it.
- A session counts as ended only after 7 days without activity. Receipts in the archive
  files count as activity, and a damaged archive file refuses the release. For a session that
  OpenCode does not know, the 7 days start at the block, at a newer receipt, or at a
  later repair of a corrupt journal. If OpenCode gives no clear answer, the release is
  refused.
- After a release nobody checks the dropped directives of that phase and session, also
  not if the session is opened again. Only a violation that the repair kept in the
  journal still stops the phase close of that session.
- A dropped violation whose phase number and label name different phases stays for both
  phases. If a dropped `applied` had already answered it in one of them, that phase needs
  a new `applied`.
- A delegated child session whose parent is unknown or contradictory also gets a block.
  The block stops only the gates of that child session.
- A later repair also keeps the releases that it can read in dropped lines. But if it
  keeps the record of a block and drops the record of its release, the block comes back
  and needs a new release. The result of that repair does not list it.
