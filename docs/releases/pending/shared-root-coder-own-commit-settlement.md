# Shared-root coder settlements no longer dead-end when the coder's own declared work includes a Git commit

## What happened

A shared-root coder round whose task template required it to **commit its
work product** (a report file, in its declared scope) could never settle:
the completion observer's settle path treated ANY head movement between
dispatch and completion as external interference, marked the settlement
`preserved` with reason `shared-root HEAD changed before coder completion`,
and flipped the completed delegation record terminal→terminal to `stale`.
The settlement WAL stayed `DISPATCHED`, every follow-up dispatch for the
task failed with `CODER_DISPATCH_IN_PROGRESS`, `knowledge_receipt` was
rejected by the settlement gate, and the only escape was the human-only
`/swarm recover <task>` — for a commit the task itself had asked the coder
to make.

Field class: consumer project task wedges where a round's deliverable is a
commit (report/documentation rounds with a required commit step). Rounds
that only leave uncommitted changes settle unchanged.

## What changed

The shared-root settle path now distinguishes the coder's **own** head
movement from external interference: a head movement is attributable when
every file committed between the dispatch baseline head and the current head
(minus plugin-owned `.swarm` runtime paths, mirroring
`changedFilesSinceSnapshot`) lies inside the task's declared scope. Such
rounds settle through the normal path — observed files, evidence, and
advisories publish exactly as for uncommitted work. Mixed or fully external
commit ranges (any out-of-scope committed file), empty declared scopes, and
unprovable diffs keep the historical fail-closed `stale` disposition, so
genuine interference still dead-ends safely.

## Notes

- Attribution was already head-movement-aware
  (`changedFilesSinceSnapshot` unions the baseline..current committed
  diff); only the pre-attribution freshness guard rejected the moved head.
- The settle/admit census citation for `settleCoder` was re-pinned for the
  shifted line numbers (issue #2908 ratchet).
- Ownership is decided by the declared scope, not by the author: a commit
  inside the declared scope made by another process in the same working
  tree is admitted, and a change made and reverted within the range leaves
  nothing in the endpoint diff.
