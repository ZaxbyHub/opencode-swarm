# Background delegation store: compaction no longer gives up when the records do not fit

## What

- Compaction of the background delegation store now completes also when the
  records that it must keep do not fit in one 2 MiB checkpoint (#4204). It then
  cleans the database rows without a checkpoint: it removes the old checkpoint
  and manifest, and writes `.swarm/background-delegations.jsonl` as a full copy of
  the rows. Between two passes a write changes only the database; the next read,
  the next pass, or `/swarm close` brings the file up to date. When the records
  fit again, the next pass publishes a normal checkpoint. A store without a
  database still skips, as before.
- What a pass keeps first: live records, closed records with a closeout step that
  can still be replayed (up to 14 days, with their bodies), closed records
  younger than 72 h and messages that are out for delivery, then closed records
  with an unread closeout message younger than 14 days, then closed lanes of a PR
  review or PR feedback workflow younger than 14 days. Other closed records use
  the space that is left. The clean-up above 2,048 closed rows uses the same
  order.
- `/swarm status` shows an over-budget store, and a clean-up that failed. The
  next normal checkpoint removes the over-budget text only. A failure text of
  another kind stays.
- Each compaction pass that removes records appends one
  `background_delegations_removed` event with the counts to
  `.swarm/events.jsonl`.
- A clean-up on a full disk removes nothing: the new ledger is complete on disk
  before the old checkpoint goes. An ordinary read also replaces the ledger in
  one step, and a write that stores only a part of the bytes is continued. It no
  longer replaces the ledger with older records when `/swarm close` in another
  process has just written it and removed the database.
- Strict recovery without a database now reads a ledger of up to 64 MiB when the
  plugin wrote it as a copy of the database rows. The empty file
  `.swarm/background-delegations.jsonl.sqlite-projection` marks such a ledger. For
  any other ledger, and for one with a manifest beside it, the limit stays 4 MiB.
  A refusal now comes with a repair hint.
- `/swarm close` writes the delegation ledger from the database before it removes
  `.swarm/swarm.db`, and removes an old checkpoint and manifest. Before, the last
  writes could be lost, and a ledger over 4 MiB stopped all delegation writes
  after the close. If the ledger cannot be written, needs more than 64 MiB, or
  the delegation store stays locked for more than 30 seconds, close keeps
  `swarm.db` and prints a warning. It then removes the closed plan and the state
  of the closed sessions from the kept database, and leaves the delegations. The
  next `/swarm close` tries again to remove the file. Close removes only what the
  archive also has. If another session changed the plan after the archive was
  made, the plan and the session state stay in the kept database, and close
  prints a warning. A session-state record that changed after the archive also
  stays, and close prints how many there are.
- A process that dies while `/swarm reset` or `/swarm close` clears the plan
  ledger no longer blocks the plan. Before, the file
  `.swarm/plan-ledger.resetting` stayed, later saves were not in the ledger, and
  `/swarm close` stopped with "Plan ledger is empty". Now the next plan load, plan
  save or `/swarm close` removes that file, but never while a reset is running.
  A save and a close wait up to 60 seconds for that, and then stop with an error.
  The old plan can still be there; run the command again.
- Taking or returning a closeout message for delivery no longer restarts the
  72 h window of an old closed record. A settlement refresh with nothing to
  change writes nothing.
- When a manifest is present and its checkpoint file is missing, the repair hint
  no longer tells you to delete the ledger. The ledger can be the only complete
  copy.
- A forced compaction no longer empties a store whose files are not imported
  into the database yet.
- The row clean-up stops, and deletes nothing, when a row changed after the pass
  read it.
- At the row limit of 4,096 delegations, updates of recorded delegations are now
  accepted, so a full store can close rows and recover. Only new delegations are
  refused. A refusal starts the clean-up, so the next new delegation can be
  accepted. Refusals start at most one clean-up in 10 minutes, unless the ledger
  changed by 256 KiB or more.
- An automatic sweep of overdue delegations starts no new row after 15 seconds,
  and the sweep before a new delegation closes at most 32 rows. The next run
  continues. The clean-up of expired messages and of coder settlements that
  nobody can claim has the same time limit. `/swarm abort-pr-workflow` has it too
  for overdue lanes. Only lanes that a liveness check had kept open, and that the
  operator override names, are closed without a time limit.
- Every abort and every completion of a PR workflow now reads the database again
  after the workflow is cleared. If lanes are still open, the tool result, the
  command output and a `pr_workflow_lanes_still_open` event name them. Run
  `/swarm status`, more than once if needed, to close overdue lanes. This works
  while background tracking is on: `hooks.background_subagents` is `true`, or it
  is omitted and the host is OpenCode 2.3 or a later 2.x version. On other hosts
  the default is off. The clean-up before a new background delegation also closes
  them.
- The settlement of a PR workflow now closes only its own overdue lanes. The next
  maintenance closes those of other sessions.
- A creation or completion time of one record that is fractional, negative, or
  too large no longer stops the checkpoint.

## Why

A checkpoint has a fixed size limit. When live and recent records were larger
than that limit, every pass skipped, so the rows and the ledger grew without end
and nothing was ever cleaned. At 4,096 rows the store then refused every write,
also the updates that close delegations, so it could not recover.

## Migration

No action is necessary. File formats and settings are the same. The only size
limit that changes is the 64 MiB above.

An older version can read the store while `.swarm/swarm.db` exists. It keeps the
over-budget text in `/swarm status`. After `/swarm close` with a ledger over
4 MiB, an older version refuses the ledger and all new delegations. Use this
version again, or restore `swarm.db` from the newest `.swarm/archive/swarm-*`
folder that contains one.

## Known caveats

- The first pass that succeeds on a stuck store permanently removes closed
  records that are older than 72 h, unless they have a closeout step that can
  still be replayed or an unread closeout message younger than 14 days, or are
  lanes of a PR workflow younger than 14 days. If that pass publishes a normal
  checkpoint, it also removes a record with such an unread message, or such a
  lane, when the record does not fit. The 72 h rule was always the
  documented one, but such stores kept these records until now. A revert does
  not bring them back.
- While a store is over budget it has no checkpoint. If both the database and
  the ledger are lost, the store reads as empty. If only the database is lost and
  the ledger is over 64 MiB, strict recovery from the ledger refuses.
  `/swarm status` says so.
- After a close, the large ledger is imported once into the new database. The
  first write does this, or the first read after something else has created the
  database. With background tracking on, the maintenance at start-up does it.
  The import is one step: the process does nothing else, and the time limits of
  the start-up tasks cannot interrupt it. Measured on one Windows machine near 64
  MiB: 3 to 8 seconds and 1 to 2 GB of memory. While there is no database, a
  strict read takes 0.1 to 0.3 seconds.
- When `/swarm close` cannot remove `swarm.db` for a reason other than the
  delegations (the file is in use, it could not be archived, the time limit), the
  kept database still has the closed plan and the state of agent sessions, and the
  next session restores them, as before. Run `/swarm close` again when the file is
  free.
- When close keeps `swarm.db` for the delegations, it can take longer than its
  time limit for the clean-up. It waits up to 60 seconds more when another process
  uses the plan ledger, and up to 5 seconds for each database step when another
  process writes to the database. Close prints nothing while it waits, and plan
  saves of other sessions are refused with "Plan write blocked: file is locked".
  If the wait ends without success, or if a plan save is running, close prints
  that the kept `swarm.db` still has the closed plan and session state. Then run
  `/swarm close` again.
- The checkpoint number and the lifetime counters start again after an
  over-budget period, and after `/swarm close`.
- An unread closeout message younger than 14 days is a priority, not a
  guarantee. In a normal pass its record is removed when it does not fit beside
  the live, step-held, young and newer unread records. A smaller ordinary closed
  record can then still use the gap. An over-budget store keeps all of these
  messages for up to 14 days.
- A closeout message that nobody read for 14 days can be removed, also between
  its preparation and its acknowledgement; it is lost only if the injection then
  fails. If a project was idle for more than 14 days, this can happen at its
  first maintenance, before the message is shown.
- A message that is out for delivery and does not fit (about 16 KB for each
  record) can stop a normal checkpoint. The next one comes after the delivery
  lease, at most 10 minutes later. This can repeat until the message is 14 days
  old.
- After a restart, a store whose ledger is already below 1 MiB keeps the old
  status text, and has no checkpoint, until the ledger passes 1 MiB again.
- At the row limit there is no instant recovery. A new delegation stays refused
  while the live rows and the closed rows that the clean-up keeps are 4,096 or
  more together. A row that just closed is young and counts until the 72 h
  window ends or more than 2,048 rows are closed. If 4,096 or more live rows never
  get another update, the refusal is permanent, as before.
- A refusal means that 2,048 or more delegations are live. The clean-up after it
  removes the checkpoint, also when exactly 2,048 are live. A later pass
  publishes one again when they fit.
- A store at the row limit with many overdue rows recovers slowly, and the
  process does nothing else while a sweep runs. Measured on one Windows machine
  with 4,200 rows:
  - a new delegation waited 5 to 15 seconds with small records and 17 to 31
    seconds with prompts of 17 KB, for 7 to 32 closed rows;
  - one maintenance closed 62 to 79 overdue rows with small records in 16 to 21
    seconds, and 10 to 17 with prompts of 17 KB in 19 to 22 seconds. With work in
    all three clean-up steps it took about 47 seconds in three separate steps;
  - so 4,200 overdue rows need about 55 to 85 maintenances with small records, and
    about 250 to 600 with prompts of 17 KB (estimated).
- A background coder dispatch waits for one maintenance before it starts, as
  before.
- The time limit is checked between rows, so a step can take longer than 15
  seconds. Below the row limit, a store with more overdue rows than one run can
  close now keeps the others open until the next run.
- The part of an operator force override that closes the named, liveness-kept
  lanes has no time limit. At the row limit with prompts of 17 KB, about 16 to 45
  such lanes can hold the store for more than 60 seconds (estimated), and other
  writers give up after 60 seconds.
- An audit time that was fractional, negative, or too large is stored as the
  nearest accepted value until the counters start again. No command prints it.
- The writer that kept refreshing the record in the report is not proven. Taking
  and returning closeout messages, and the settlement refresh, are the only
  unbounded refresh writers that were found.
