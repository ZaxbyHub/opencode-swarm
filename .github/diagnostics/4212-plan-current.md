# Proposed correction — #4212

The independently authored checks are replayed on base 9441b238ace65125b8ce9a2fb7fc45ebf4823619. Checkpoint freeze and independent plan critique precede production edits.

## Selected Fix

1. Use the existing existing any-root atomic writer for the activity flush. Capture a synchronous stat baseline before the first async stamp and recompare that synchronous baseline in validateBeforeRename, after the temp file is synced and before each rename attempt. A changed destination sends the operation through the existing bounded re-read and rerender path. An unreadable destination or observed truncation skips the flush and preserves pending events. The previously supported stable empty file remains writable.
2. Keep the current async before/read/after checks as early conflict detection. Preserve the distinction between missing, uninspectable, and existing. Reuse stable stat fields and document the known same-size/same-timestamp limit and the remaining external-process interval between metadata observation and rename. No claim of cross-process compare-and-swap.
3. Keep explicit flush calls serialized by clearing the tail only from its owner. Suppress redundant automatic submissions while a flush is in flight. A skipped automatic attempt waits for a further event batch and keeps its pending events. Track consecutive skips with bounded hook-local state. After repeated skips, issue one cause-specific critical warning per failure episode and clear the episode on a success.
4. Preserve debug diagnostics, test the actual Available Skills writer interleaving, and preserve existing missing/empty/unreadable behavior. Update the existing synthetic-stamp fixture to use the stable stat of its actual file without weakening its one-field discriminating assertion. Refresh any moved source anchors that CI checks.

## Candidate Fixes

Alternative: serialize all writers behind a shared lock. This would cross multiple project hooks and still could not coordinate host editors that do not take the lock. Alternative: read the entire destination synchronously before rename. That adds unbounded read cost to the hot path and cannot close the syscall interval.

## Concrete bounds

Automatic flushes consume a fresh batch of 20 completed events between submissions. In-flight automatic work suppresses further automatic submissions. Explicit flush calls preserve queued semantics and only clear the shared promise when they still own its tail. Per-hook skip accounting caps at three skipped attempts. The third emits a criticalWarn naming the skip reason. A 60-second warning cooldown bounds repeated output, and success resets the failure episode. Hook closures own this state so no new process-wide unbounded map is introduced.

Late publication uses atomicWriteFileAnyRoot with validateBeforeRename. The sync stat call is exposed through the existing _internals seam as statSync. Async synthetic stamps remain confined to the existing async early guard, so they are never compared against real synchronous metadata. A conflict throws a private typed signal caught within the attempt loop. A stamp that became zero bytes causes a skip for the whole flush, preserving the host open-handle edit. Stable empty files keep their existing supported behavior. Stat failure skips without replacing the existing body. The writer retains temp cleanup and cache invalidation.

All frozen existing tests remain byte-identical. Capture the real synchronous baseline before the async before/read/after sequence on each attempt. The async guard still detects its own synthetic one-field change, and the late guard compares two real sync observations.

## Verification

C1-C6 are discriminating, C7 preserving. AC8 uses the issue-authorized documentation choice for same-size, same-tick and external syscall timing limits. The regression check author was fresh Terra High. The primary implementation model is GPT-6.1 Sol after a host model change. Run mutation controls that remove the pre-rename validation, tail-ownership guard, and batching condition. Each must fail its attributed check. Full unit, typecheck, lint and required CI remain applicable at publication.

## Test inventory

<!-- GENERATED from checkpoint.manifest -->

- C1 — bun test --isolate --timeout 20000 -t 'event-loop yield' tests/unit/hooks/agent-activity-flush-hardening.test.ts
  - tests/unit/hooks/agent-activity-flush-hardening.test.ts (9c6c446c9e6ec65888276c075e387ff3994dd67a)
- C2 — bun test --isolate --timeout 20000 -t 'after temp-file fsync' tests/unit/hooks/agent-activity-flush-hardening.test.ts
  - tests/unit/hooks/agent-activity-flush-hardening.test.ts (9c6c446c9e6ec65888276c075e387ff3994dd67a)
- C3 — bun test --isolate --timeout 20000 -t 'Available Skills writer' tests/unit/hooks/agent-activity-flush-hardening.test.ts
  - tests/unit/hooks/agent-activity-flush-hardening.test.ts (9c6c446c9e6ec65888276c075e387ff3994dd67a)
- C4 — bun test --isolate --timeout 20000 -t 'three flush triggers' tests/unit/hooks/agent-activity-flush-hardening.test.ts
  - tests/unit/hooks/agent-activity-flush-hardening.test.ts (9c6c446c9e6ec65888276c075e387ff3994dd67a)
- C5 — bun test --isolate --timeout 20000 -t 'file truncated during an edit' tests/unit/hooks/agent-activity-flush-hardening.test.ts
  - tests/unit/hooks/agent-activity-flush-hardening.test.ts (9c6c446c9e6ec65888276c075e387ff3994dd67a)
- C6 — bun test --isolate --timeout 20000 -t 'persistent skips are bounded' tests/unit/hooks/agent-activity-flush-hardening.test.ts
  - tests/unit/hooks/agent-activity-flush-hardening.test.ts (9c6c446c9e6ec65888276c075e387ff3994dd67a)
- C7 — bun test --isolate --timeout 20000 tests/unit/hooks/agent-activity.test.ts tests/unit/hooks/agent-activity-lost-update-regression.test.ts tests/unit/hooks/agent-activity-lost-update-guard-states.test.ts tests/unit/hooks/agent-activity-atomic-write.test.ts
  - tests/unit/hooks/agent-activity.test.ts (456d4f05b05562e6bb3eca131e9ca0b58f0d10ac)
  - tests/unit/hooks/agent-activity-lost-update-regression.test.ts (21e025c52215d9664cb863d64544d0b51773e636)
  - tests/unit/hooks/agent-activity-lost-update-guard-states.test.ts (f89b4599aa4ed055028bcc12aa941a46aa7b8c0e)
  - tests/unit/hooks/agent-activity-atomic-write.test.ts (0dfeaff99ca3f64ac05cd8fe17b64d27c36c1a6c)
- C8 — bun test --isolate --timeout 20000 tests/unit/hooks/agent-activity-deferred-batch.test.ts
  - tests/unit/hooks/agent-activity-deferred-batch.test.ts (dae4c5538a3e52353b035547b5b8835995098aa7)
- C9 — bun test --isolate --timeout 20000 tests/unit/hooks/agent-activity-async-truncation.test.ts
  - tests/unit/hooks/agent-activity-async-truncation.test.ts (473b1f17103021d4f3de8542e3c01f4668dfd2c9)

## Round 1 revisions

PC-1 addressed by independent synchronous baseline, leaving frozen C7 unchanged. Each iteration starts with real sync metadata, then preserves the current async guard, then validates the same sync metadata at publication. A concurrent change in either observation domain uses the existing attempt counter. A nonzero-to-zero size transition at either async compare or late compare terminates the whole flush and retains pending events.

PC-2 uses the numbered acceptance table as canonical. Update 01 to AC1 yield, AC2 fsync, AC3 actual skills writer, AC4 serialization, AC5 truncation, AC6 bounded skips and warning, AC7 preservation, AC8 docs.

PC-3 documentation paths are docs/releases/pending/4212-context-flush.md and docs/engineering-invariants.md, plus rewrite src/hooks/agent-activity.ts residual comment near lines 357-363. Document (a) same-size writes inside one filesystem timestamp tick, (b) changes by an external process after the final metadata check and before rename, and (c) a file already empty throughout all observations, which remains a supported stable empty file.

PC-7 retain existing atomicWriteFileAnyRoot behavior, directly supplying validateBeforeRename. No additional containment policy change. PC-8 doFlush returns a bounded skip outcome or success through owner and queued branches. Hook failure counter observes the resolved outcome. PC-9 recurrence sweep covers all context.md writers, stamp-then-atomic-write callers, and promise-tail finally clears. PC-10 inode changes remain documented within current stat semantics, avoiding an unrelated metadata contract extension.

## Impact Analysis

Activity hooks, the existing task-file atomic wrapper, pending-event accounting, and context.md publication are affected. Existing callers retain their optional arguments and behavior. Compatibility tests C7 are frozen.

## Anticipated Defect-Class Sweep (Phase 4.2)

Trace all context.md writers, stamp-then-write callers and promise tail clears. Bounded census and classification are in 08a-recurrence-sweep.md.
