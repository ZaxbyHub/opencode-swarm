# Background delegation store: compaction no longer gives up when the records do not fit

## What

- Compaction of the background delegation store now completes also when the
  records that it must keep do not fit in one 2 MiB checkpoint (#4204). It then
  cleans the database rows without a checkpoint: it removes the old checkpoint
  and manifest, and `.swarm/background-delegations.jsonl` stays as the full copy
  of the rows. When the records fit again, the next pass publishes a normal
  checkpoint. A store without a database still skips, as before.
- What a pass keeps first: live records, closed records with a closeout step that
  can still be replayed (up to 14 days, with their bodies), closed records
  younger than 72 h and messages that are out for delivery, then closed records
  with an unread closeout message younger than 14 days. Other closed records use
  the space that is left. The clean-up above 2,048 closed rows uses the same
  order.
- `/swarm status` shows an over-budget store, and a clean-up that failed. The
  text goes away with the next normal checkpoint.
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
  accepted.
- An automatic sweep of overdue delegations starts no new row after 15 seconds,
  and the sweep before a new delegation closes at most 32 rows. The next run
  continues. The clean-up of expired messages and of coder settlements that
  nobody can claim has the same time limit. An operator force override
  (`/swarm abort-pr-workflow`) has no time limit, because it must reach all the
  lanes that it names.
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

No action is necessary. File formats, size limits, and settings are the same. An
older version can read the store after a clean-up.

## Known caveats

- The first pass that succeeds on a stuck store permanently removes closed
  records that are older than 72 h, unless they have a closeout step that can
  still be replayed or an unread closeout message younger than 14 days. If that
  pass publishes a normal checkpoint, it also removes a record with such an
  unread message when the record does not fit. The 72 h rule was always the
  documented one, but such stores kept these records until now. A revert does
  not bring them back.
- While a store is over budget it has no checkpoint. If both the database and
  the ledger are lost, the store reads as empty. If only the database is lost and
  the ledger is over 4 MiB, strict recovery from the ledger refuses.
  `/swarm status` says so.
- The checkpoint number and the lifetime counters start again after an
  over-budget period.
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
- The time limit is checked between rows, so a step can take longer than 15
  seconds. Below the row limit, a store with more overdue rows than one run can
  close now keeps the others open until the next run.
- The operator force override has no time limit. At the row limit with prompts of
  17 KB, about 16 to 45 lanes can hold the store for more than 60 seconds
  (estimated), and other writers give up after 60 seconds.
- An audit time that was fractional, negative, or too large is stored as the
  nearest accepted value until the counters start again. No command prints it.
- The writer that kept refreshing the record in the report is not proven. Taking
  and returning closeout messages, and the settlement refresh, are the only
  unbounded refresh writers that were found.
