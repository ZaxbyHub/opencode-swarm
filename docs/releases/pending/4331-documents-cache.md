# The documents cache can be pruned at any size

## What

- With `evidence.cache_max_bytes` or `evidence.cache_max_records` set,
  `/swarm archive` and `/swarm finalize` now prune
  `.swarm/evidence-cache/documents.jsonl` at any file size. Before, a file above
  100 MiB was never pruned.
- The prune no longer loads the rows into memory. It keeps a small index entry
  per row, and then copies the rows that survive.
- One size limit is left: with only a byte cap, the prune stops without a change
  when more than 500,000 records fit it. Set `evidence.cache_max_records` to
  resolve this.
- `/swarm finalize` now shows a warning when the prune stopped this way or failed.
  `/swarm archive` now shows both, also when no evidence bundle was archived. It no
  longer advises a tighter cap, and no longer reports 0 records after a failure.
  It also reports when only corrupt rows were dropped.

## Why

A cache that grew above 100 MiB could not recover. The prune refused it every
time, `/swarm finalize` did not say so, and the advice in `/swarm archive` could
not help (issue #4331).

## Migration

None. Without a cap, the cache still only grows.

## Breaking changes

None.

## Limits

- Surviving rows now stay in file order. Before, the prune sorted them by time.
- A line above 16 MiB is dropped as corrupt.
- For records with the same time, the prune now compares only the first 64 bytes,
  which hold the record id. Two copies of one record that differ only in metadata
  can therefore resolve differently than before.
- Rows that are added during the prune are kept, so the file can be a little above
  the cap until the next prune. A row that is added in the short time before the
  file is replaced can still be lost, as before.
- The prune needs free disk space for the rows that survive.
