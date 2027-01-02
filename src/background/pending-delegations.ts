/**
 * Durable pending background-delegation store (issue #1151, PR 2 Stage A;
 * bounded recovery via checkpoint/tail compaction — issue #2034).
 *
 * Append-only JSONL event log under project-root `.swarm/background-delegations.jsonl`.
 * Each line is a full record snapshot; readers fold to the latest snapshot per
 * `correlationId`. This tracks native background `Task` dispatches and deterministic
 * async advisory lanes so trusted completions can be correlated to a real dispatch.
 * The stale sweep bounds the number of permanently-running entries by transitioning
 * them to `stale`, so the folded in-memory view stays bounded by distinct correlationIds.
 *
 * Bounded recovery (issue #2034): the raw log alone is no longer the recovery
 * source once history grows. Compaction — run lazily under the store lock when the
 * ledger passes `DELEGATION_COMPACTION_HIGH_WATER_BYTES` — checkpoints the folded
 * authoritative state (active ownership, terminal results, coder settlement, pending
 * advisory inbox) plus compact closed-record summaries into
 * `.swarm/background-delegations.checkpoint.json`, publishes it via
 * `.swarm/background-delegations.manifest.json`, and rolls the ledger to the
 * post-cut transition tail. Recovery folds checkpoint + bounded tail with hard
 * byte/count bounds and preserves fail-closed uncertainty; the 4 MiB
 * `MAX_RECOVERY_LEDGER_BYTES` guard still applies to the tail and to legacy
 * uncheckpointed ledgers. A ledger that is marked as a projection of the SQLite
 * rows, with no manifest beside it, is no history: its bound is 64 MiB
 * (`MAX_RECOVERY_PROJECTION_BYTES`, issue #4204).
 *
 * When the records that must stay do not fit in one checkpoint and SQLite is the
 * authority, compaction still cleans the rows (issue #4204): it removes the
 * checkpoint and the manifest and writes the ledger as the full projection, until
 * the records fit again. Between two passes a write changes only the rows; the
 * next ordinary read, the next pass, or `/swarm close` writes the ledger again.
 *
 * Scope: dispatch records `pending`/`running` snapshots, collection or trusted synthetic
 * completions record terminal snapshots, and the stale sweep records `stale` snapshots.
 * This store itself has no gate-advancement side effect. Stage B gate ingestion is a
 * separate consumer of trusted terminal snapshots. Circuit-breaker and transient-retry
 * counters are invocation-owned and are NEVER serialized here (issue #2034 req 9).
 *
 * Concurrency: all writes (append, sweep, compaction) run under a single
 * project-scoped lock via `withEvidenceLock`, so concurrent dispatches/sweeps cannot
 * interleave appends. Reads are lock-free (line-oriented; partial trailing lines are
 * skipped defensively by the lenient reader; the strict recovery reader fails closed).
 *
 * Containment: every path is validated with `validateSwarmPath`, so it can never
 * escape `.swarm/` (Invariant 4).
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
	acquireCoordinationLease,
	countCoordinationStates,
	deleteCoordinationState,
	deleteCoordinationStateWithinTransaction,
	getCoordinationLease,
	getCoordinationState,
	getProjectDb,
	importCoordinationOnce,
	listCoordinationStates,
	MAX_COORDINATION_STATE_LIST_ROWS,
	projectDbExists,
	releaseCoordinationLease,
	transitionCoordinationState,
	withCoordinationTransaction,
} from '../db/index.js';
import { appendCoreEventSync } from '../events/core-events.js';
import {
	authenticatedHeadExists,
	authenticateRecordBytes,
	commitRecordHead,
	evidenceRecordBinding,
} from '../evidence/authenticated-file.js';
import {
	EvidenceLockTimeoutError,
	withEvidenceLock,
} from '../evidence/lock.js';
import { validateSwarmPath } from '../hooks/utils.js';
import { resolveHiveDataDir } from '../knowledge/hive-paths.js';
import {
	type PrWorkflowPersistedStateBase,
	readPrWorkflowGateStateFromDisk,
} from '../pr-review/persistence.js';
import { readVerdictSettlementReceipt } from '../pr-review/verdict-settlement.js';
import { flushRouteRetirementObligation } from '../review/route-invalidation-registry.js';
import { sanitizeDiagnosticText } from '../scope/path-identity.js';
import { DEFAULT_SCOPE_BINDING_TTL_MS } from '../scope/scope-binding.js';
import { renewClaimedScopeBindingForDelegation } from '../scope/scope-persistence.js';
import { telemetry } from '../telemetry.js';
import { bunWrite } from '../utils/bun-compat.js';
import {
	canonicalRootKeyFresh,
	sameProjectRoot,
} from '../utils/canonical-root.js';
import * as logger from '../utils/logger.js';
import { readCommittedSettlementForLaunch } from '../workflow/coder-settlement-launch-proof.js';
import { childActivityState, childBlocksStaleSweep } from './child-activity';
import {
	appendDelegationMaintenanceObservation,
	DelegationCheckpointAuditSchema,
	type DelegationCheckpointAuditSummary,
	type DelegationLedgerHealth,
	type DelegationMaintenanceFact,
	// The projection marker suffix is not imported: the cache-write scan folds no import.
	readDelegationHealthArtifact,
	recoveryLedgerLimitBytes,
	writeDelegationHealthArtifact,
} from './delegation-health.js';
import {
	hasLiveParkedCompletionSync,
	type PendingCompletionEntry,
	type ReconcilePendingCompletionsSummary,
	reconcilePendingCompletions,
} from './pending-completions.js';
import {
	encodePrReviewCollectionReceiptShedMarker,
	PR_REVIEW_COLLECTION_RECEIPT_PREFIX,
	PR_REVIEW_COLLECTION_RECEIPT_SHED_PREFIX,
	parsePrReviewCollectionReceiptFooter,
	parsePrReviewCollectionReceiptShedMarker,
} from './pr-review-collection-receipt.js';
import {
	decodePrReviewWorkflowBinding,
	type PrReviewResultReceipt,
	PrReviewResultReceiptSchema,
} from './pr-review-contract.js';

export const BACKGROUND_DELEGATIONS_FILE = 'background-delegations.jsonl';
export const BACKGROUND_DELEGATION_FALLBACK_DIR =
	'background-delegation-fallback';
export const BACKGROUND_CODER_RESERVATIONS_FILE =
	'background-coder-reservations.json';
export const BACKGROUND_DELEGATIONS_CHECKPOINT_FILE =
	'background-delegations.checkpoint.json';
export const BACKGROUND_DELEGATIONS_MANIFEST_FILE =
	'background-delegations.manifest.json';
export const MAX_LIVE_BACKGROUND_FALLBACKS = 256;
export const MAX_LIVE_BACKGROUND_CODER_RESERVATIONS = 256;
export const MAX_BACKGROUND_OBSERVED_FILES = 5_000;
export const MAX_BACKGROUND_ADVISORY_CHARS = 4_000;
export const LEGACY_CODER_SETTLEMENT_PENDING_ADVISORY_MARKER =
	'legacy coder settlement transfer is pending';
const MAX_BACKGROUND_DELEGATION_GENERATION = 1_000_000;
const DELEGATION_COORDINATION_NAMESPACE = 'background.pending-delegation';
const RESERVATION_COORDINATION_NAMESPACE = 'background.coder-reservation';
const RESERVATION_LEASE_NAMESPACE = 'background.coder-reservation.lease';

/** Strict recovery bounds: for a tail or a history, for a projection of the rows. */
export {
	MAX_RECOVERY_LEDGER_BYTES,
	MAX_RECOVERY_PROJECTION_BYTES,
} from './delegation-health.js';

import {
	MAX_RECOVERY_LEDGER_BYTES,
	MAX_RECOVERY_PROJECTION_BYTES,
} from './delegation-health.js';

const MAX_RECOVERY_FALLBACK_BYTES = 1024 * 1024;
const MAX_TRACKED_LENIENT_LEDGER_SIGNALS = 32;
const LENIENT_LEDGER_SIGNAL_SOURCE = 'lenient-read';

/**
 * Compaction watermarks (issue #2034). Auto-compaction fires above the high
 * water mark so the post-roll tail plus one in-flight append (~250 KiB worst
 * case) stays far below the 4 MiB strict recovery bound in normal operation.
 */
export const DELEGATION_COMPACTION_LOW_WATER_BYTES = 256 * 1024;
export const DELEGATION_COMPACTION_HIGH_WATER_BYTES = 1024 * 1024;
/** Hard validation bound for the checkpoint file on every read. */
export const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024;
/** Leave room for final audit/checksum growth beyond the selection estimate. */
const CHECKPOINT_SELECTION_RESERVE_BYTES = 64 * 1024;
/** Hard validation bound for live (non-summary) records in a checkpoint. */
export const MAX_CHECKPOINT_RECORDS = 2_048;
/** Hard ceiling for SQLite delegation rows (live set plus retained terminals). */
const MAX_COORDINATION_DELEGATION_ROWS = MAX_CHECKPOINT_RECORDS * 2;
/**
 * Issue #4204: after this time under the store lock, an automatic stale sweep or
 * give-up starts no further row write. Each write reads the whole namespace, so a
 * row count alone does not bound the time, and other writers wait at most 60 s
 * for the lock. No limit for an operator finalization, which must reach every
 * record that it names, or for a caller that gives its own `maxRecords`.
 */
const LOCKED_SWEEP_BUDGET_MS = 15_000;
/**
 * Issue #4204: overdue rows that the sweep before a new delegation closes. The
 * dispatch waits for it, so it gets less than a maintenance; the next one continues.
 */
const DISPATCH_SWEEP_BATCH = 32;
/** Retain a bounded terminal history for duplicate/replay diagnostics. */
const MAX_COORDINATION_TERMINAL_ROWS = MAX_CHECKPOINT_RECORDS;
/**
 * Closed-record summaries younger than this are never evicted to meet the
 * checkpoint byte budget — evicting them would let a replayed dispatch of a
 * recently closed session be recorded as fresh (double delivery). When they do
 * not fit, a store with a database compacts without a checkpoint
 * ({@link compactWithoutCheckpointLocked}); a store without one skips compaction
 * and surfaces the pressure.
 */
export const TOMBSTONE_MIN_AGE_MS = 72 * 60 * 60 * 1000;

export type RecoveryOwnershipScanResult<T> =
	| {
			status: 'ok';
			owners: T[];
			/** How the primary store was reconstructed (issue #2034); absent for pre-checkpoint scans. */
			source?: 'checkpoint+tail' | 'checkpoint+ledger-suffix' | 'legacy-ledger';
	  }
	| {
			status: 'uncertain';
			reason: string;
			/**
			 * Best-known interpretation mode at failure time; `'unknown'` when the
			 * manifest/checkpoint state itself was unreadable (issue #2034 — the
			 * durable recovery observation must not claim a wrong source).
			 */
			source?:
				| 'checkpoint+tail'
				| 'checkpoint+ledger-suffix'
				| 'legacy-ledger'
				| 'unknown';
			/** Operator remediation guidance, when the failure mode has one. */
			repairHint?: string;
	  };

/** Lock + diagnostics identity for the project-scoped store lock. */
const STORE_LOCK_AGENT = 'background';
const STORE_LOCK_TASK = 'background-delegations';
const FALLBACK_LOCK_TASK = 'background-delegation-fallback';
const RESERVATION_LOCK_TASK = 'background-coder-reservations';
const ADVISORY_PREPARE_LEASE_MS = 30_000;
/**
 * #4331: the text is already in the request when its offer is counted, so the
 * request must not wait long for the store. A missed count is safe: the notice
 * is offered again.
 */
const ADVISORY_OFFER_LOCK_TIMEOUT_MS = 2_000;
const INGESTION_CLAIM_LEASE_MS = 30_000;

/**
 * Layer 23 (F-002): upper bound on terminal-result ingestion claims for one
 * trusted terminal. Deterministic ingestion failures (stale workspace, missing
 * workflow generation, ...) can never commit, so the recovery re-drive must
 * terminate: after this many claims the observer marks the `ingestion_commit`
 * closeout step failed (visible reason, drops out of the recovery set) and the
 * stale sweep regains authority over the record.
 */
export const MAX_INGESTION_REDRIVE_ATTEMPTS = 5;

/**
 * Z43 (consumer coordination-event churn, 2026-11-28..12-09): upper bound on
 * terminal-closeout re-drive attempts for one closeout journal. A pending
 * closeout whose full-pipeline replay always ends in a terminal-status
 * sub-failure BEFORE any closeout step runs (a stale coder record fails the
 * settlement claim, a gate record fails workspace freshness or ingestion
 * not_ready) can never be closed by the re-drive — the record re-entered the
 * recovery set on every maintenance pass forever, and each pass appended a
 * fresh record-snapshot coordination event (field: 82 records, ~968 stale
 * events/day, 56% of the coordination-event table). After this many re-drive
 * attempts without closure the journal's pending steps are terminally failed
 * with a visible reason (F-002 / r14 P0-2 give-up semantics) and the record
 * drops out of the recovery set.
 */
export const MAX_CLOSEOUT_REDRIVE_ATTEMPTS = 5;

/**
 * Z43: wall-clock floor between two charged terminal-closeout re-drive
 * replays of one journal. Maintenance passes are event-driven and
 * unthrottled (admission, status, every trusted completion), so without a
 * floor the whole {@link MAX_CLOSEOUT_REDRIVE_ATTEMPTS} budget could burn in
 * seconds — a transient blocker (lock contention, a not-yet-writable WAL)
 * would then be given up almost immediately. A pass inside the floor skips
 * the replay without charging or appending; the first replay of a journal is
 * never delayed, so on a monotonic clock the budget spans at least
 * `(MAX_CLOSEOUT_REDRIVE_ATTEMPTS - 1) * CLOSEOUT_REDRIVE_MIN_INTERVAL_MS`.
 * The window is symmetric (`|now - lastRedriveAt| < floor`): passes capture
 * `now` when they start, so a concurrent pass may charge with an earlier
 * `now` than the stamp it finds. The stamp never moves backwards. A stamp
 * more than one floor in the future (a clock that jumped back) throttles
 * nothing until the clock is within one floor of it, and then for at most two
 * floors, so it can never wedge recovery; the budget still bounds it.
 */
export const CLOSEOUT_REDRIVE_MIN_INTERVAL_MS = 60_000;

/**
 * Z43: reason stamped on pending steps when the closeout re-drive budget is
 * exhausted (visible give-up — the recovery record, not a silent drop).
 */
export const CLOSEOUT_REDRIVE_EXHAUSTED_REASON = `closeout re-drive exhausted after ${MAX_CLOSEOUT_REDRIVE_ATTEMPTS} attempts; pending obligations retired (bounded give-up)`;

/**
 * The ONE parent-visible outcome for an abandoned ingestion. Both give-ups
 * that can abandon an un-consumed result publish it: the observer's F-002
 * ingestion re-drive bound ({@link MAX_INGESTION_REDRIVE_ATTEMPTS} failed
 * claims) and the store's closeout re-drive give-up
 * ({@link MAX_CLOSEOUT_REDRIVE_ATTEMPTS} failed replays). The parent's remedy
 * is the same either way, so the text is the same; only the spent budget is
 * a parameter (both budgets are 5 today, so the published strings are
 * byte-identical).
 */
export function formatIngestionAbandonedOutcome(attempts: number): string {
	return `ingestion abandoned after ${attempts} failed attempts; re-dispatch the task if its result is still needed`;
}

/**
 * Z43: parent-visible outcome published when the closeout re-drive give-up
 * abandons a pending legacy coder-settlement transfer and the
 * abandoned-ingestion outcome does not apply (the terminal is not a
 * completed, un-consumed result). It replaces the interim advisory, which
 * promised that durable reconciliation would retry — the bound ends that
 * promise.
 */
export const LEGACY_CODER_SETTLEMENT_ABANDONED_OUTCOME = `legacy coder settlement transfer abandoned after ${MAX_CLOSEOUT_REDRIVE_ATTEMPTS} failed attempts; it requires manual recovery: run /swarm recover for this task (or /swarm reset-session)`;

/**
 * #4128 (checkpoint compaction unblock): how long a TERMINAL record's pending
 * advisory-inbox slot may stay undelivered before the maintenance pass expires
 * it. The slot is the single delivery source `preparePendingBackgroundAdvisories`
 * leases; a parent that has not consumed the advisory for this whole window
 * (and holds no live delivery lease) is treated as gone. The advisory BODY is
 * rehomed into the bounded `closeoutAdvisories` list first (still deliverable,
 * deduped by eventId, capped at 4 like `putTerminalCloseoutAdvisory`), so the
 * expiry clears the liveness reason without silently dropping the message. The
 * rehomed entry keeps its `createdAt`: it has {@link CLOSEOUT_HOLD_MS} from
 * there, not from the expiry.
 *
 * Field (consumer project, 2026-12-10): 439 of 439 ledger records were
 * checkpoint-live, every single one through a pending advisory slot
 * (`isCheckpointLiveRecord`), holding the serialized checkpoint over its byte
 * budget so compaction skipped forever (`lastUncertainty` since 2026-11-30,
 * `closedSummaries: 0`); 334 of the slots were older than this TTL and none
 * held a live lease.
 */
export const STALE_TERMINAL_ADVISORY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * #4204: how long an obligation of a closed record (an unread closeout advisory,
 * an unfinished closeout step, a lane of a PR workflow) counts for its
 * retention, see
 * {@link closedRetentionClass}. Twice the advisory TTL, because an expired slot
 * enters `closeoutAdvisories` with its old `createdAt`: a shorter bound would
 * leave the message no time there. A store that ran no maintenance for this long
 * can lose such a message in the pass that moves it.
 */
const CLOSEOUT_HOLD_MS = 2 * STALE_TERMINAL_ADVISORY_TTL_MS;

/**
 * #4128: the maintenance-fact reason of the per-pass summary fact for the
 * advisory slots expired WITH a rehome. Bounded telemetry; the durable
 * per-record disposition is the cleared slot itself plus the rehomed
 * `closeoutAdvisories` entry.
 */
export const TERMINAL_ADVISORY_EXPIRED_REASON = `terminal advisory expired: pending beyond the ${Math.round(STALE_TERMINAL_ADVISORY_TTL_MS / 86_400_000)}-day stale-advisory TTL with no live delivery lease (bounded give-up; the advisory body was rehomed to the bounded closeout advisory list and stays deliverable until compaction evicts the closed summary, under byte-budget pressure or once the message is older than ${Math.round(CLOSEOUT_HOLD_MS / 86_400_000)} days)`;

/**
 * #4128 (review F-5): the maintenance-fact reason of the per-pass summary
 * fact for the advisory slots expired WITHOUT a rehome — the record's bounded
 * closeout advisory list was already full, so the body was dropped and no
 * durable copy survives the compaction of the ledger lines that carried it.
 * Distinct from {@link TERMINAL_ADVISORY_EXPIRED_REASON} so the loss is
 * never mistaken for a successful rehome.
 */
export const TERMINAL_ADVISORY_DROPPED_AT_CAP_REASON = `terminal advisory expired WITHOUT a rehome: pending beyond the ${Math.round(STALE_TERMINAL_ADVISORY_TTL_MS / 86_400_000)}-day stale-advisory TTL with no live delivery lease, and the bounded closeout advisory list was full (4 entries), so the advisory body was dropped (bounded give-up; the parent will not receive this advisory)`;

/**
 * #4128: how long a coder settlement on a record that left the live
 * completion pipeline may stay unsettled before the maintenance pass abandons
 * it. Settlement is not a terminal-closeout step (TERMINAL_CLOSEOUT_STEPS),
 * so once the record is no longer `completed` the only drivers left are the
 * legacy-transfer replay (guarded separately) and manual `/swarm recover`;
 * a settlement that has sat unsettled for this whole window on a
 * stale/error/cancelled/consumed record has no automatic driver left.
 */
export const CODER_SETTLEMENT_ABANDON_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * #4128: the maintenance-fact reason stamped for every abandoned settlement.
 * Mirrors {@link LEGACY_CODER_SETTLEMENT_ABANDONED_OUTCOME}: the give-up names
 * the manual recovery path instead of silently dropping the state.
 */
export const CODER_SETTLEMENT_ABANDONED_REASON = `coder settlement abandoned: the record left the live completion pipeline, so no automatic settle driver remains (bounded give-up; manual recovery: run /swarm recover for this task, or /swarm reset-session)`;

/**
 * #4128 (review F-4): the maintenance-fact reason of the per-pass summary
 * fact for settlements abandoned WITHOUT a durable announcement — the
 * record's bounded closeout advisory list was already full (cap 4), or the
 * announcement entry would not validate. The settlement is still abandoned
 * (it is the liveness blocker); this distinct reason keeps the missing
 * announcement visible instead of counting it as announced.
 */
export const CODER_SETTLEMENT_ABANDONED_UNANNOUNCED_REASON = `coder settlement abandoned WITHOUT an announcement: the record left the live completion pipeline, so no automatic settle driver remains, and the bounded closeout advisory list was full (4 entries) or the announcement would not validate, so the parent will not be told (bounded give-up; manual recovery: run /swarm recover for this task, or /swarm reset-session)`;

/**
 * The parent advisory text for one terminal event of a background delegation
 * (`[BACKGROUND COMPLETION <eventId>] <agent> task <label> <outcome>.`). The
 * single formatter shared by the completion observer and the store-side
 * closeout give-up, so both publish the same shape.
 */
export function formatBackgroundCompletionAdvisory(
	record: Pick<
		BackgroundDelegationRecord,
		'normalizedAgent' | 'evidenceTaskId' | 'planTaskId'
	>,
	eventId: string,
	outcome: string,
): string {
	return (
		`[BACKGROUND COMPLETION ${eventId}] ${record.normalizedAgent} task ` +
		`${record.evidenceTaskId ?? record.planTaskId ?? 'unknown'} ${outcome}.`
	);
}

/**
 * Z43: reason stamped on pending steps of an orphaned closeout journal — one
 * whose `terminalEventId` references a terminal event the record no longer
 * carries (superseded terminal). Such a journal can never be acked by the
 * replay: `initializeTerminalCloseout` refuses a different terminal, and the
 * replay's step runs are fenced against the journal's event. Retiring it is
 * the only terminus; the effects of the superseded event already ran (the
 * surviving step states are preserved verbatim).
 */
export const ORPHANED_CLOSEOUT_RETIREMENT_REASON =
	'closeout journal referenced a superseded terminal event; pending obligations retired (bounded give-up)';

/**
 * True when the durable ingestion has used its whole re-drive budget and no
 * live claim can still commit: a `retryable` ingestion, or a `claimed` one
 * whose lease has expired. A consumed (or absent) ingestion is never
 * exhausted.
 */
export function isIngestionRedriveExhausted(
	record: Pick<BackgroundDelegationRecord, 'ingestion'>,
	now: number = Date.now(),
): boolean {
	const ingestion = record.ingestion;
	if (!ingestion || ingestion.state === 'consumed') return false;
	if (ingestion.attempt < MAX_INGESTION_REDRIVE_ATTEMPTS) return false;
	if (ingestion.state === 'claimed') {
		return (ingestion.leaseExpiresAt ?? 0) <= now;
	}
	return true;
}

/**
 * Z43 (critic N-1): true when the terminal-closeout give-up has durably
 * abandoned the record's ingestion — `ingestion_commit` is `failed` on the
 * journal of the CURRENT terminal event — and no live claim can still commit
 * it. Nothing re-drives such a record any more (it left the recovery set), so
 * the stale sweep's Layer-23 immunity must end exactly as it does for an
 * exhausted ingestion budget ({@link isIngestionRedriveExhausted}).
 */
export function isIngestionCommitGivenUp(
	record: Pick<
		BackgroundDelegationRecord,
		'ingestion' | 'closeout' | 'terminalResult'
	>,
	now: number = Date.now(),
): boolean {
	const ingestion = record.ingestion;
	if (!ingestion || ingestion.state === 'consumed') return false;
	const closeout = record.closeout;
	const terminal = record.terminalResult;
	if (!closeout || !terminal || closeout.terminalEventId !== terminal.eventId) {
		return false;
	}
	if (closeout.steps.ingestion_commit?.state !== 'failed') return false;
	if (ingestion.state === 'claimed') {
		return (ingestion.leaseExpiresAt ?? 0) <= now;
	}
	return true;
}

/**
 * r14 audit repair (P1-4): default lease for one closeout-step execution
 * claim. The journal-gated effects are bounded file writes (advisories,
 * context map, approval ledger), so a short lease bounds crash recovery;
 * an abandoned lease is stolen after this interval.
 */
export const TERMINAL_CLOSEOUT_LEASE_MS = 30_000;

/** An abandoned ingestion lease may be reclaimed after this bounded interval. */
export const BACKGROUND_INGESTION_LEASE_MS = 30_000;

/**
 * Coder-reservation lease bounds (issue #2104). The lease is a liveness hint,
 * never release authority: expiry only triggers corroborated reconciliation.
 * `leaseMs` inputs are clamped into [MIN, MAX]. Documented default 15 min,
 * hard maximum 60 min, floor 60 s.
 */
export const BACKGROUND_CODER_RESERVATION_LEASE_MS = 15 * 60_000;
export const BACKGROUND_CODER_RESERVATION_LEASE_MAX_MS = 60 * 60_000;
export const BACKGROUND_CODER_RESERVATION_LEASE_MIN_MS = 60_000;

function clampReservationLeaseMs(leaseMs: number | undefined): number {
	if (leaseMs === undefined) return BACKGROUND_CODER_RESERVATION_LEASE_MS;
	if (!Number.isFinite(leaseMs)) return BACKGROUND_CODER_RESERVATION_LEASE_MS;
	return Math.min(
		Math.max(Math.round(leaseMs), BACKGROUND_CODER_RESERVATION_LEASE_MIN_MS),
		BACKGROUND_CODER_RESERVATION_LEASE_MAX_MS,
	);
}

function isValidReservationGeneration(generation: number | undefined): boolean {
	return (
		generation === undefined ||
		(Number.isInteger(generation) &&
			generation >= 1 &&
			generation <= MAX_BACKGROUND_DELEGATION_GENERATION)
	);
}

/**
 * Canonical default staleness horizon for a tracked background delegation: a
 * record whose `updatedAt` has not advanced in this long is treated as
 * abandoned (its backing process died without ever writing a terminal
 * snapshot) and may be swept to `stale`.
 *
 * 30 minutes is the value this subsystem already shipped — it was duplicated as
 * a module-local literal in `src/tools/dispatch-lanes.ts` and as the
 * `hooks.background_pending_timeout_minutes` schema default. It lives here so
 * every consumer agrees on one number: this module imports nothing from
 * `dispatch-lanes.ts` or `pr-workflow-gate.ts`, so both can reference it
 * without an import cycle.
 */
export const DEFAULT_STALE_DELEGATION_TIMEOUT_MS = 30 * 60_000;

export type BackgroundDelegationStatus =
	| 'pending'
	| 'running'
	| 'ingesting'
	| 'ingestion_error'
	| 'rejected'
	| 'completed'
	| 'error'
	| 'cancelled'
	| 'stale'
	| 'consumed';

/**
 * The status classes the stale sweep is allowed to finalize to `stale`.
 *
 * Deliberately a subset of {@link BackgroundDelegationStatus}: a caller may
 * *narrow* the sweep but can never widen it to a status the sweep was never
 * meant to touch (`completed`, `consumed`, `ingesting`, ...).
 */
export type SweepableDelegationStatus =
	| 'pending'
	| 'running'
	| 'ingestion_error';

/**
 * Default sweep scope — the exact set the sweep has always finalized.
 *
 * `ingestion_error` is included here because the pre-existing lazy-maintenance
 * caller (`recordPendingDelegation`) relies on it: an ingestion that never
 * retried within the horizon is genuinely abandoned from that caller's point of
 * view. Callers for whom `ingestion_error` is still *retryable* — the ingestion
 * claim gate admits `completed` and `ingestion_error` only, so the `stale` flip
 * is irreversible — must pass a narrowed set instead.
 */
export const DEFAULT_SWEEPABLE_DELEGATION_STATUSES: ReadonlySet<SweepableDelegationStatus> =
	new Set<SweepableDelegationStatus>(['pending', 'running', 'ingestion_error']);

export interface BackgroundDelegationRecord {
	schemaVersion: 1 | 2 | 3 | 4;
	/** Subagent session id from the dispatch envelope — the correlation key. */
	correlationId: string;
	/**
	 * Structured jobId from dispatch metadata when available, else null. Async
	 * PR-review base/micro lanes use a versioned workflow-instance binding here;
	 * they have no host job id and older strict schemas already retain this field.
	 */
	jobId: string | null;
	/** Subagent session id (== correlationId; kept explicit for clarity/forward-compat). */
	subagentSessionId: string;
	/** Parent (dispatching) session id. */
	parentSessionId: string;
	/** Tool callID of the dispatching Task call. */
	callID: string;
	/** Canonical swarm role (e.g. "reviewer", "test_engineer"). */
	normalizedAgent: string;
	/** Raw, possibly swarm-prefixed agent name (e.g. "mega_reviewer"). */
	swarmPrefixedAgent: string;
	/** Plan/evidence task id resolved at dispatch, or null. */
	planTaskId: string | null;
	evidenceTaskId: string | null;
	status: BackgroundDelegationStatus;
	createdAt: number;
	updatedAt: number;
	/** Async advisory lane batch id. Present for dispatch_lanes_async records. */
	batchId?: string;
	/** Stable lane id within batchId. */
	laneId?: string;
	/** Advisory workflow/mode that launched the lane. */
	mode?: string;
	/** Mechanical PR workflow obligation identifier, distinct from retry-safe laneId. */
	workflowLane?: string;
	/**
	 * Complete set of PR-review dimensions/risk families this lane covers when a
	 * depth tier consolidates dispatch. Always contains workflowLane. Absent for
	 * singleton lanes (legacy and tier-L dispatches).
	 */
	ownedWorkflowLanes?: string[];
	/** Dispatch-time snapshot; absent legacy records keep transcript compatibility. */
	prReviewLegacyTranscriptCompatibility?: boolean;
	/** Host-enforced discovery budget limit on this exact dispatch attempt. */
	prReviewBudgetExhausted?: 'tool_calls' | 'duration';
	/** Canonical hash of prompt/provenance inputs captured at dispatch time. */
	promptHash?: string;
	/** Project/root provenance captured at dispatch time. */
	workspace?: BackgroundWorkspaceSnapshot;
	/** Immutable pre-coder provenance for doc-only gate classification. */
	taskChangeContext?: BackgroundTaskChangeContext;
	/**
	 * Exact-task workflow generation captured before Stage B, or the immutable
	 * post-admission workflow revision for an async PR-review base/micro lane.
	 */
	workflowGeneration?: number;
	/** Complete isolated-worktree recovery coordinates captured before handoff. */
	worktree?: BackgroundWorktreeDescriptor;
	/** Stable pre-launch background-coder capacity reservation. */
	coderReservationId?: string;
	prompt?: BackgroundPromptSnapshot;
	/** Dispatch-time plan-critic binding; see {@link BackgroundPlanCriticDispatch}. */
	planCriticDispatch?: BackgroundPlanCriticDispatch;
	/**
	 * r13 audit repair (P1-3): the VALIDATED caller-owned sounding-board
	 * category captured at dispatch time (the explicit `category` field of
	 * the architect's Task call). Bound to the exact call/child identity this
	 * record carries; the async completion path feeds it to the SAME policy
	 * parser as the sync transport, so an architect-owned category can never
	 * be lost or overwritten by model free text.
	 */
	soundingBoardCategory?: string;
	generation?: number;
	/** Immutable trusted terminal event. Established exactly once. */
	terminalResult?: BackgroundTerminalResult;
	/** Durable coder settlement state. Settled outcomes are never recomputed. */
	coderSettlement?: BackgroundCoderSettlement;
	/** Durable parent advisory keyed by terminalResult.eventId. */
	advisoryInbox?: BackgroundAdvisoryInboxEntry;
	/**
	 * r13 audit repair (P2-2): durable closeout advisories (sounding-board
	 * verdict, pipeline continuation) that must NOT depend on the parent
	 * session being live in memory, and must NOT clobber the single
	 * {@link advisoryInbox} slot (one terminal can legitimately carry several
	 * distinct messages). Deduplicated by eventId; bounded.
	 */
	closeoutAdvisories?: BackgroundAdvisoryInboxEntry[];
	/**
	 * r13 audit repair (P0-3): versioned closeout journal for the terminal's
	 * business side effects. The immutable terminal claim
	 * ({@link terminalResult}) proves the terminal; this journal separately
	 * acks each closeout effect so a crash between claim and effect can never
	 * permanently lose it — recovery re-drives only the pending steps.
	 */
	closeout?: BackgroundDelegationCloseout;
	/** Exact legacy coder WAL transfer that still needs durable reconciliation. */
	legacyCoderSettlementTransfer?: {
		taskId: string;
		transitionId: string;
		updatedAt: number;
	};
	/** CAS marker for exactly one active ingestion attempt. */
	ingestion?: BackgroundDelegationIngestion;
	result?: BackgroundDelegationResult;
	completedAt?: number;
}

export interface BackgroundWorkspaceSnapshot {
	directory: string;
	gitHead: string | null;
	dirtyHash: string | null;
	changedFiles?: string[] | null;
	/** Content identities for changed files inside a declared scope, when captured. */
	changedFileHashes?: Record<string, string> | null;
	prHeadSha: string | null;
	scope: string | null;
}

export interface BackgroundTaskChangeContext {
	declaredFiles: string[] | null;
	baseline: BackgroundWorkspaceSnapshot;
	/** Exact-task workflow generation captured before coder dispatch. */
	workflowGeneration?: number;
}

export interface BackgroundWorktreeDescriptor {
	callID: string;
	parentSessionId: string;
	taskId: string;
	planTaskId: string | null;
	worktreePath: string;
	branchName: string;
	worktreeId: string;
	worktreeSessionId: string;
	mergeStrategy: 'merge' | 'rebase' | 'cherry-pick';
	/** #2508: settlement landed via squash-unstaged — cleanup must retain the lane branch. */
	landedUnstaged?: boolean;
	laneIndex: number;
	worktreeDir: string | null;
	reservationId?: string;
	generation?: number;
	/** Original dispatch coordinates used when publishing recovery authority. */
	canonicalBranch?: string;
	canonicalPath?: string;
	provisioningOwner?: {
		reservationId: string;
		generation: number;
		branchName: string;
	};
}

export interface BackgroundPromptSnapshot {
	text: string;
	chars: number;
	truncated: boolean;
	digest: string;
}

/**
 * Dispatch-time plan-critic binding (async lifecycle repair r11, finding F1).
 * Present ONLY on launches that were classified AT DISPATCH as a plan-critic
 * review (critic agent + `taskLooksLikePlanCritic` args). Carries the plan's
 * structural hash at dispatch time so a completion-time APPROVED verdict can
 * be verified against the plan the critic actually reviewed — a plan edited
 * after the dispatch must not be approvable by the old verdict.
 *
 * Deliberately NOT part of `pendingLaunchIdentity`: it is completion-path
 * provenance, not launch identity, and its absence on a replayed or
 * summary-compacted record must not turn a host replay into a conflict.
 */
export interface BackgroundPlanCriticDispatch {
	/** `computePlanStructureHash` of the plan at dispatch time (sha256 hex). */
	planStructureHash: string;
	/**
	 * Dispatch-time epoch (ms) — audit only. NOTE (audit P0-2): for records
	 * written since the r13 repair this is the epoch of the PRE-EXECUTION
	 * capture in the delegation gate's `tool.execute.before` hook, taken
	 * BEFORE the critic child started; legacy r11–r12 records captured it in
	 * the after-hook (after the child had already started) — those records
	 * still verify their hash at completion time, but the capture point is
	 * not provably pre-execution.
	 */
	recordedAt: number;
	/**
	 * `derivePlanId` of the plan bound at dispatch time (audit P0-2 binding:
	 * parent session, call id, child session, critic role live on the record
	 * itself; the plan identity lives here). Optional for r11–r12 record
	 * compatibility; its absence never weakens the hash fence.
	 */
	planId?: string;
	/**
	 * sha256 of the FULL dispatch prompt captured pre-execution (audit P0-2:
	 * the binding must describe what the critic was actually sent, not just
	 * what plan.json contained). Optional for r11–r12 record compatibility.
	 */
	promptContentDigest?: string;
}

/**
 * r13 audit repair (P0-3): the individually-acknowledged closeout effects of
 * a trusted terminal. Each entry is a durable idempotency slot keyed by
 * `${correlationId}:${terminalEventId}:${step}` — the step is only marked
 * completed AFTER its business effect was durably established, so a crash
 * at any point leaves the step re-drivable by recovery.
 */
export const TERMINAL_CLOSEOUT_STEPS = [
	'delegation_end',
	'context_map',
	'sounding_board',
	'pipeline_advisory',
	'parent_advisory',
	/**
	 * r14 audit repair (P0-3): the plan-critic approval snapshot is its own
	 * recoverable closeout step. A transient ledger/plan read failure used to
	 * log-and-lose a legitimate APPROVED verdict (restoring the original
	 * PLAN_CRITIC_GATE_VIOLATION wedge). Only a host-verified critic record
	 * with a dispatch-time plan binding (planCriticDispatch) may carry this
	 * step; every replay re-applies the same authorization checks inside the
	 * shared recorder.
	 */
	'plan_critic_approval',
	/**
	 * Layer 23 (the 2026-11-27 consumer 3.8 evening wedge): the durable
	 * terminal-result INGESTION is its own recoverable closeout step. A coder
	 * or gate-bearing round whose ingestion apply/commit failed once used to
	 * sit in `ingestion_error`/retryable with every closeout step completed —
	 * no pending step, so the r13 re-drive machinery never fired — until the
	 * stale sweep flipped the record and OVERWROTE the trusted terminal
	 * (claimDelegationIngestion then refuses 'not_ready' forever: it requires
	 * terminalResult.status === 'completed'). The round's result was stranded
	 * with a pending advisory and no in-band completion, the settlement WAL
	 * window blocked re-dispatches, and the only exit was out-of-band salvage
	 * plus a human /swarm recover. The step is required exactly for the
	 * ingestion-claim set (coder or gate-bearing, completed terminal); it is
	 * acked only when the ingestion commits durably (consumed — success or a
	 * terminal-negative outcome), and stays pending otherwise so every
	 * maintenance pass replays the trusted terminal and re-drives the
	 * ingestion.
	 */
	'ingestion_commit',
] as const;

export type TerminalCloseoutStep = (typeof TERMINAL_CLOSEOUT_STEPS)[number];

export interface BackgroundDelegationCloseoutStepState {
	state: 'pending' | 'completed' | 'failed';
	completedAt?: number;
	/**
	 * r14 audit repair (P1-4): durable execution lease for a pending step.
	 * A worker must CAS-claim the step (claimTerminalCloseoutStep) before
	 * running its effect; the ack must carry the lease token, so a stale
	 * worker whose lease expired (or was stolen) can never ack a step a live
	 * worker owns. Absent on completed/failed steps and on legacy steps.
	 */
	leaseClaimant?: string;
	leaseToken?: string;
	leaseExpiresAt?: number;
	/**
	 * r14 audit repair (P0-2): durable failure reason when
	 * `state === 'failed'` — a permanent effect failure is terminally visible
	 * in the journal instead of being silently re-driven forever.
	 */
	reason?: string;
	updatedAt: number;
}

export interface BackgroundDelegationCloseout {
	schemaVersion: 1;
	/** The exact terminal event this journal acks (event fence). */
	terminalEventId: string;
	steps: Partial<
		Record<TerminalCloseoutStep, BackgroundDelegationCloseoutStepState>
	>;
	/**
	 * Z43: bounded re-drive attempts against THIS journal. Incremented by
	 * `reconcileTerminalCloseouts` after each replay that actually ran and
	 * left the journal pending; clamped at
	 * {@link MAX_CLOSEOUT_REDRIVE_ATTEMPTS}, where the pending steps are
	 * terminally failed. A fresh journal (orphan-retirement re-initialization, a new
	 * terminal's first journal) starts without the field — the budget resets
	 * with the journal that owns it.
	 */
	redriveAttempts?: number;
	/**
	 * Z43: wall-clock time of the last charged re-drive attempt against THIS
	 * journal. A maintenance pass inside
	 * {@link CLOSEOUT_REDRIVE_MIN_INTERVAL_MS} of it skips the replay without
	 * charging. Resets with the journal, like `redriveAttempts`.
	 */
	lastRedriveAt?: number;
	updatedAt: number;
}

export type BackgroundDelegationRecoveryKind =
	| 'legacy-verdict-row-recovery'
	/**
	 * #3357: quarantined verdict rows — emitted by BOTH quarantine arms in
	 * `indexVerdictRows`: the #3310 post-parse-arity arm (any row whose
	 * post-parse arity differs from the legal count, including rows naming
	 * assigned ids) and the #3357 over-arrival arm (a tail-merged row whose
	 * id is unassigned).
	 */
	| 'legacy-verdict-row-quarantine'
	| 'parser-normalization'
	| 'parser-row-recovery'
	| 'truncated-preview-durable-artifact'
	| 'transcript-incomplete-terminal-candidate'
	/**
	 * A `[CLEAN]` attestation was discredited while the artifact's candidate rows
	 * were retained. Distinct from `parser-normalization` (a text-shape repair by
	 * `normalizeCandidateArtifact`) because nothing was repaired — an assertion
	 * was dropped (issue #2279).
	 */
	| 'clean-attestation-salvaged';

export interface BackgroundDelegationWorkflowLaneRecovery {
	workflowLane: string;
	kind: BackgroundDelegationRecoveryKind;
	reason: string;
}

// Issue #2615: the union is closed against declared-but-unproduced members by
// tests/unit/pr-review/lane-failure-class-parity.test.ts — every member must
// have a live producer. The 'deadline' member was removed in #2615; its last
// producer had already been deleted in #2381. 'liveness' covers
// host-accepted-then-abandoned and stale-swept lanes (producers: the
// collect-path stale sweep and the Task-side stale flip).
// Issue #2971: 'operator_cancelled' is the distinct class for an explicitly
// authorized operator cancellation (producer: cancel_lane_batch in
// src/tools/cancel-lane-batch.ts, plus the /swarm abort-pr-workflow force
// override's sweep stamping). Historical records whose cancellation was
// written as 'liveness' by pre-#2971 builds remain readable via the persisted
// union below — no migration; an operator-cancelled dimension is NOT
// auto-retryable and never consumes the automatic retry budget.
export type BackgroundDelegationWorkflowLaneFailureClass =
	| 'contract'
	| 'resource'
	| 'liveness'
	| 'operator_cancelled'
	// Issue #3311: verdict-lane (swarm-pr-review:reviewer|critic) contract
	// and transport-validation failures carry their OWN class so widened
	// N-of-M admission can type them as dead evidence without colliding with
	// the discovery-lane 'contract' guards keyed on that label (#2865).
	| 'verdict_contract';

/**
 * Legacy failure class retired from lane results by #2615 (its last producer
 * was deleted in #2381) but still present in durable records written by
 * pre-#2615 builds. Read-side only: mirrors the disclosure-side vocabulary
 * (`PrReviewDisclosureFailureClass`), which kept the member legible for the
 * same reason — durable rows outlive the producer that wrote them.
 */
export type BackgroundDelegationLegacyWorkflowLaneFailureClass = 'deadline';

/**
 * The failure-class vocabulary a PERSISTED delegation record may carry: the
 * live producer union plus the retired `'deadline'` member. Writers only emit
 * the live union (the parity test forbids a `'deadline'` producer); this type
 * exists so the strict readers accept historical rows instead of classifying
 * them as corruption and failing the whole namespace.
 */
export type BackgroundDelegationPersistedWorkflowLaneFailureClass =
	| BackgroundDelegationWorkflowLaneFailureClass
	| BackgroundDelegationLegacyWorkflowLaneFailureClass;

/**
 * Issue #2382: structured, bounded classification of the terminal error that
 * settled a lane, captured from `classifyLaneTerminalError` at settle time so
 * downstream consumers (the PR-review resilience circuit) can derive a typed
 * provider-terminal signal from durable evidence instead of parsing the
 * bounded display string in `error`.
 *
 * Deliberately carries NO message text: `error` remains the display surface.
 * `kind` mirrors the SDK discriminator semantics (authoritative for the
 * settled status); `category`/`statusCode`/`hostRetryable` are advisory
 * provenance from `classifyProviderFailure` / `ApiError.data`.
 */
export interface BackgroundDelegationTerminalErrorClass {
	kind: 'provider' | 'aborted' | 'output_length' | 'unknown';
	/** Canonical `classifyProviderFailure` category (e.g. `provider.rate_limit`). */
	category: string;
	statusCode?: number;
	/** `ApiError.data.isRetryable` — host-stated, not inferred. */
	hostRetryable?: boolean;
}

export interface BackgroundDelegationResult {
	text?: string;
	error?: string;
	chars: number;
	truncated: boolean;
	digest: string;
	outputRef?: string;
	outputPreviewChars?: number;
	outputDegraded?: boolean;
	outputArtifactError?: string;
	transcriptIncomplete?: boolean;
	messageCount?: number;
	/**
	 * Issue #2384: authoritative structured PR-review result receipt. Persisted
	 * separately from transcript text so compaction and preview truncation can
	 * never promote presentation-layer text into machine authority.
	 */
	prReviewResultReceipt?: import('./pr-review-contract.js').PrReviewResultReceipt;
	/**
	 * Durable failure provenance for a lane-atomic PR-workflow terminalization.
	 * Optional because successful lanes and legacy terminal results have none.
	 * Typed as the PERSISTED vocabulary: live writers only emit the producer
	 * union, but strict readers must also accept the retired `'deadline'`
	 * member carried by durable pre-#2615 rows (see the persisted-vocabulary
	 * type above — rejecting it wedges the whole delegation namespace).
	 */
	workflowLaneFailureClass?: BackgroundDelegationPersistedWorkflowLaneFailureClass;
	/**
	 * Issue #2382: typed terminal-error classification captured at settle time
	 * (see {@link BackgroundDelegationTerminalErrorClass}). Optional because only
	 * lanes settled from a real child run with a classified terminal error carry
	 * it; successful, cancelled, stale, and legacy records have none. Present in
	 * the `.strict()` ResultSchema below in the same edit — an undeclared field
	 * here would make whole records invisible to `readDelegations`.
	 */
	terminalErrorClass?: BackgroundDelegationTerminalErrorClass;
	/**
	 * Workflow lanes whose discovery artifact was accepted only after repair — a
	 * synthesized canonical header, or valid rows retained beside malformed ones.
	 * Recorded on the durable ledger so a repaired lane stays distinguishable from
	 * a well-formed one after the fact, which is where post-mortems actually look.
	 */
	salvagedWorkflowLanes?: string[];
	/**
	 * Per-workflow-lane recovery disclosures retained on the durable ledger.
	 * Unlike `salvagedWorkflowLanes`, which is the compatibility list surface,
	 * this captures the exact recovery class and human-readable reason so
	 * transport recovery is not collapsed into the same bucket as parser repair.
	 */
	salvagedWorkflowLaneRecoveries?: BackgroundDelegationWorkflowLaneRecovery[];
}

export interface BackgroundTerminalResult {
	/** Stable identity derived from trusted correlation + immutable result metadata. */
	eventId: string;
	/**
	 * `'stale'` (issue #2700) is the typed terminal the eventless settle paths
	 * (stale sweep, idle-host flip, parent-repair backfill) establish; the
	 * event's status always equals the durable record status it was written
	 * with, preserving the status-agreement invariants consumers rely on.
	 */
	status: 'completed' | 'error' | 'cancelled' | 'rejected' | 'stale';
	recordedAt: number;
	result: BackgroundDelegationResult;
}

export type BackgroundCoderSettlementState =
	| 'pending'
	| 'settling'
	| 'settled'
	| 'preserved';

export interface BackgroundCoderSettlementProvenance {
	correlationId: string;
	parentSessionId: string;
	callID: string;
	planTaskId: string | null;
	baseline: BackgroundWorkspaceSnapshot;
	worktree: BackgroundWorktreeDescriptor | null;
}

export interface BackgroundCoderSettlementOutcome {
	kind: 'shared-root' | 'standard-worktree';
	result: 'ready' | 'merged' | 'unchanged' | 'partial' | 'failed';
	reason?: string;
	sourceHeadAfterCommit?: string | null;
	targetHeadBeforeMerge?: string | null;
	targetHeadAfterMerge?: string | null;
}

export interface BackgroundCoderSettlement {
	state: BackgroundCoderSettlementState;
	provenance: BackgroundCoderSettlementProvenance;
	operationId?: string;
	sourceHeadAfterCommit?: string | null;
	targetHeadBeforeMerge?: string | null;
	observedFiles: string[] | null;
	outcome?: BackgroundCoderSettlementOutcome;
	updatedAt: number;
}

export interface BackgroundAdvisoryPreparation {
	id: string;
	preparedAt: number;
	leaseExpiresAt: number;
}

export interface BackgroundAdvisoryInboxEntry {
	eventId: string;
	parentSessionId: string;
	state: 'pending' | 'delivered';
	message: string;
	createdAt: number;
	preparation?: BackgroundAdvisoryPreparation;
	/**
	 * Delivered entry: when it was delivered. Pending entry: when its text was
	 * first inserted into a request, so the next insertion delivers it (#4331,
	 * maintainer decision "After two offers"). The host does not store inserted
	 * text, so a later request cannot prove that it was shown. Not a new field:
	 * the schema is strict, and older builds would reject the row.
	 */
	deliveredAt?: number;
}

/**
 * r14 audit repair (P0-1): the durable semantic outcome of a consumed
 * stage-B ingestion. `consumed` alone never proves success — a
 * terminal-negative drop (rejected/skipped verdict, stale workspace)
 * commits consumed too. The outcome is stored ATOMICALLY with the
 * `consumed` flip (same persistence boundary) so a replay can route on
 * the provable semantics instead of guessing from `consumed`.
 */
export type DurableIngestionOutcome =
	| 'accepted'
	| 'rejected'
	| 'skipped'
	| 'stale';

/**
 * The provable outcome of a consumed ingestion as read back from the
 * ledger. `unverifiable` = a legacy consumed record (pre-r14) without a
 * stored semantic outcome — fail-closed: it must NEVER be interpreted as
 * success (audit P0-1: "Legacy-Records ohne beweisbares Ergebnis dürfen
 * nicht als Erfolg interpretiert werden").
 */
export type PersistedIngestionOutcome =
	| { kind: 'accepted' }
	| { kind: 'rejected' }
	| { kind: 'skipped' }
	| { kind: 'stale' }
	| { kind: 'unverifiable' };

export interface BackgroundDelegationIngestion {
	state: 'claimed' | 'retryable' | 'consumed';
	attempt: number;
	updatedAt: number;
	claimToken: string;
	leaseExpiresAt?: number;
	/**
	 * r14 audit repair (P0-1): semantic outcome of the consumed ingestion.
	 * Only meaningful (and only allowed) when `state === 'consumed'`.
	 * Absent on legacy records written before r14.
	 */
	outcome?: DurableIngestionOutcome;
	/**
	 * Bounded human-readable reason of the LAST retryable commit (the
	 * Stage-B apply's `reason`, e.g. the scope-handoff reconstruction
	 * failure). Persisted so a deterministic ingestion failure is diagnosable
	 * from the durable record alone — the attempt counter alone cannot say
	 * WHY every attempt failed (observed live: a five-attempt burn whose
	 * per-attempt reasons existed only in process-local return values).
	 * Preserved across a later claim (the next commit either overwrites it or
	 * the claim's lease expires without one). A consumed commit persists a
	 * reason only for a TERMINAL-NEGATIVE outcome (rejected/stale/skipped),
	 * gated by _internals.persistTerminalIngestionReason (phase 2 shipped —
	 * the gate remains as the phase-1 rollback test seam); an accepted
	 * consumed commit never carries one.
	 */
	lastReason?: string;
}

/**
 * Read the provable semantic outcome of a consumed ingestion (r14 audit
 * repair P0-1). Anything other than `{ kind: 'accepted' }` — including a
 * legacy record without a stored outcome — is NOT success.
 */
export function readDurableIngestionOutcome(
	record: BackgroundDelegationRecord,
): PersistedIngestionOutcome {
	if (record.status !== 'consumed') return { kind: 'unverifiable' };
	const ingestion = record.ingestion;
	if (!ingestion || ingestion.state !== 'consumed') {
		return { kind: 'unverifiable' };
	}
	switch (ingestion.outcome) {
		case 'accepted':
		case 'rejected':
		case 'skipped':
		case 'stale':
			return { kind: ingestion.outcome };
		default:
			// Legacy consumed record without a provable semantic outcome.
			return { kind: 'unverifiable' };
	}
}

export interface BackgroundCoderReservation {
	reservationId: string;
	parentSessionId: string;
	planTaskId: string | null;
	callID: string;
	state: 'reserved' | 'bound';
	correlationId: string | null;
	/**
	 * Launch generation this reservation currently owns (issue #2104). New in
	 * this schema revision: absent on legacy records and read as 1. Bind
	 * couples the reservation to the delegation record's launch generation and
	 * may only move it forward. No current dispatch path advances a record
	 * past generation 1 (PR #2091 hydrates replays at the stored generation),
	 * so the generation fences in bind/release/maintenance are currently
	 * forward-looking defense-in-depth: they exist so a future
	 * generation-advancing relaunch caller cannot have its reservation
	 * released or rebound by an older attempt's terminal.
	 */
	generation?: number;
	/**
	 * Lease expiry (issue #2104): a liveness hint for maintenance, never
	 * release authority by itself. Absent on legacy records, which stay
	 * protected (only proven-terminal reconciliation may release them).
	 */
	leaseExpiresAt?: number;
	createdAt: number;
	updatedAt: number;
}

const WorkflowLaneRecoverySchema = z
	.object({
		workflowLane: z.string(),
		kind: z.enum([
			'legacy-verdict-row-recovery',
			'legacy-verdict-row-quarantine',
			'parser-normalization',
			'parser-row-recovery',
			'truncated-preview-durable-artifact',
			'transcript-incomplete-terminal-candidate',
			'clean-attestation-salvaged',
		]),
		reason: z.string(),
	})
	.strict();

const ResultSchema = z
	.object({
		text: z.string().optional(),
		error: z.string().optional(),
		chars: z.number(),
		truncated: z.boolean(),
		digest: z.string(),
		outputRef: z.string().optional(),
		outputPreviewChars: z.number().optional(),
		outputDegraded: z.boolean().optional(),
		outputArtifactError: z.string().optional(),
		transcriptIncomplete: z.boolean().optional(),
		messageCount: z.number().optional(),
		prReviewResultReceipt: PrReviewResultReceiptSchema.optional(),
		// The enum is the PERSISTED vocabulary: 'deadline' is retired from live
		// producers (#2615, parity-tested) but durable pre-#2615 rows carry it;
		// rejecting it here made the whole namespace read fail as uncertain.
		// Mirrors PrReviewDisclosureFailureClass on the disclosure side.
		workflowLaneFailureClass: z
			.enum([
				'contract',
				'resource',
				'liveness',
				'operator_cancelled',
				'deadline',
				// Issue #3311: verdict-lane producers stamp this; the persisted
				// enum must read it or the settle itself is refused.
				'verdict_contract',
			])
			.optional(),
		// Issue #2382: must be declared here (schema is .strict()) — see the
		// interface comment and the parity guard below this schema.
		terminalErrorClass: z
			.object({
				kind: z.enum(['provider', 'aborted', 'output_length', 'unknown']),
				category: z.string().min(1).max(128),
				statusCode: z.number().int().optional(),
				hostRetryable: z.boolean().optional(),
			})
			.strict()
			.optional(),
		// Must be declared here: this schema is .strict() and readDelegations
		// safeParse-skips any record it rejects, so an undeclared field would make
		// the entire terminal transition invisible to every reader — turning a
		// successfully salvaged lane into one that appears never to have completed.
		salvagedWorkflowLanes: z.array(z.string()).optional(),
		salvagedWorkflowLaneRecoveries: z
			.array(WorkflowLaneRecoverySchema)
			.optional(),
	})
	.strict();

/**
 * Compile-time parity guard between the TypeScript interface and the `.strict()`
 * schema above.
 *
 * `appendRecord` writes without validating while `readDelegations`
 * safeParse-skips anything the schema rejects, so a field declared on the
 * interface but missing from the schema is written to disk and then silently
 * invisible to every reader — dropping the whole record, not just the field.
 * That is not a hypothetical: it shipped once during this change and made
 * completed lanes read back as `pending`.
 *
 * Mutual assignability makes `tsc` reject the next occurrence for free, which is
 * a strictly stronger rung than another runtime test.
 */
// Compared by KEY, deliberately. Mutual assignability does not work here: an
// optional field present on one side and absent from the other still satisfies
// `extends` in both directions, so an assignability guard would silently pass on
// exactly the drift that caused the bug.
type FieldsMissingFromResultSchema = Exclude<
	keyof BackgroundDelegationResult,
	keyof z.infer<typeof ResultSchema>
>;
type FieldsMissingFromResultInterface = Exclude<
	keyof z.infer<typeof ResultSchema>,
	keyof BackgroundDelegationResult
>;
const _RESULT_SCHEMA_MATCHES_INTERFACE: [
	FieldsMissingFromResultSchema,
	FieldsMissingFromResultInterface,
] extends [never, never]
	? true
	: false = true;
void _RESULT_SCHEMA_MATCHES_INTERFACE;

const WorkspaceSchema = z
	.object({
		directory: z.string(),
		gitHead: z.string().nullable(),
		dirtyHash: z.string().nullable(),
		changedFiles: z.array(z.string()).nullable().optional(),
		changedFileHashes: z.record(z.string(), z.string()).nullable().optional(),
		prHeadSha: z.string().nullable(),
		scope: z.string().nullable(),
	})
	.strict();

const TaskChangeContextSchema = z
	.object({
		declaredFiles: z.array(z.string()).nullable(),
		baseline: WorkspaceSchema,
		workflowGeneration: z.number().int().nonnegative().optional(),
	})
	.strict();

const PlanCriticDispatchSchema = z
	.object({
		planStructureHash: z.string().regex(/^[0-9a-f]{64}$/),
		recordedAt: z.number().int().nonnegative(),
		planId: z.string().min(1).max(256).optional(),
		promptContentDigest: z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.optional(),
	})
	.strict();

const WorktreeDescriptorSchema = z
	.object({
		callID: z.string().min(1).max(256),
		parentSessionId: z.string().min(1).max(256),
		taskId: z.string().min(1).max(256),
		planTaskId: z.string().min(1).max(256).nullable(),
		worktreePath: z.string().min(1).max(4_096),
		branchName: z.string().min(1).max(1_024),
		worktreeId: z.string().min(1).max(256),
		worktreeSessionId: z.string().min(1).max(256),
		mergeStrategy: z.enum(['merge', 'rebase', 'cherry-pick']),
		landedUnstaged: z.boolean().optional(),
		laneIndex: z.number().int().nonnegative().max(255),
		worktreeDir: z.string().min(1).max(4_096).nullable(),
		reservationId: z.string().min(1).max(512).optional(),
		generation: z.number().int().min(1).optional(),
		canonicalBranch: z.string().min(1).max(1_024).optional(),
		canonicalPath: z.string().min(1).max(4_096).optional(),
		provisioningOwner: z
			.object({
				reservationId: z.string().min(1).max(512),
				generation: z.number().int().min(1),
				branchName: z.string().min(1).max(1_024),
			})
			.strict()
			.optional(),
	})
	.strict();

const TerminalResultSchema = z
	.object({
		eventId: z.string().min(1).max(256),
		status: z.enum(['completed', 'error', 'cancelled', 'rejected', 'stale']),
		recordedAt: z.number().int().nonnegative(),
		result: ResultSchema,
	})
	.strict();

const NormalizedObservedFileSchema = z
	.string()
	.min(1)
	.max(4_096)
	.refine((value) => normalizeObservedFile(value) === value);

const SettlementProvenanceSchema = z
	.object({
		correlationId: z.string().min(1).max(256),
		parentSessionId: z.string().min(1).max(256),
		callID: z.string().max(256),
		planTaskId: z.string().min(1).max(256).nullable(),
		baseline: WorkspaceSchema,
		worktree: WorktreeDescriptorSchema.nullable(),
	})
	.strict();

const SettlementOutcomeSchema = z
	.object({
		kind: z.enum(['shared-root', 'standard-worktree']),
		result: z.enum(['ready', 'merged', 'unchanged', 'partial', 'failed']),
		reason: z.string().min(1).max(2_000).optional(),
		sourceHeadAfterCommit: z.string().min(1).max(256).nullable().optional(),
		targetHeadBeforeMerge: z.string().min(1).max(256).nullable().optional(),
		targetHeadAfterMerge: z.string().min(1).max(256).nullable().optional(),
	})
	.strict();

const CoderSettlementSchema = z
	.object({
		state: z.enum(['pending', 'settling', 'settled', 'preserved']),
		provenance: SettlementProvenanceSchema,
		operationId: z.string().min(1).max(256).optional(),
		sourceHeadAfterCommit: z.string().min(1).max(256).nullable().optional(),
		targetHeadBeforeMerge: z.string().min(1).max(256).nullable().optional(),
		observedFiles: z
			.array(NormalizedObservedFileSchema)
			.max(MAX_BACKGROUND_OBSERVED_FILES)
			.nullable(),
		outcome: SettlementOutcomeSchema.optional(),
		updatedAt: z.number().int().nonnegative(),
	})
	.strict()
	.superRefine((value, context) => {
		if (value.state !== 'pending' && !value.operationId) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'settling, settled, and preserved states require operationId',
			});
		}
		if (
			(value.state === 'settled' || value.state === 'preserved') &&
			!value.outcome
		) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'terminal settlement state requires outcome',
			});
		}
	});

const AdvisoryPreparationSchema = z
	.object({
		id: z.string().min(1).max(256),
		preparedAt: z.number().int().nonnegative(),
		leaseExpiresAt: z.number().int().nonnegative(),
	})
	.strict();

const AdvisoryInboxSchema = z
	.object({
		eventId: z.string().min(1).max(256),
		parentSessionId: z.string().min(1).max(256),
		state: z.enum(['pending', 'delivered']),
		message: z.string().min(1).max(MAX_BACKGROUND_ADVISORY_CHARS),
		createdAt: z.number().int().nonnegative(),
		preparation: AdvisoryPreparationSchema.optional(),
		deliveredAt: z.number().int().nonnegative().optional(),
	})
	.strict()
	.superRefine((value, context) => {
		if (value.state === 'delivered' && value.deliveredAt === undefined) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'delivered advisory requires deliveredAt',
			});
		}
		if (value.state === 'delivered' && value.preparation !== undefined) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'delivered advisory cannot retain a preparation lease',
			});
		}
	});

const DelegationIngestionSchema = z
	.object({
		state: z.enum(['claimed', 'retryable', 'consumed']),
		attempt: z.number().int().positive(),
		updatedAt: z.number().int().nonnegative(),
		claimToken: z.string().min(1).max(256),
		leaseExpiresAt: z.number().int().nonnegative().optional(),
		outcome: z.enum(['accepted', 'rejected', 'skipped', 'stale']).optional(),
		// F3 observability: bounded reason of the last retryable commit or of
		// a consumed terminal-negative commit (the Stage-B apply's failure
		// reason), for durable diagnosability.
		lastReason: z.string().min(1).max(256).optional(),
	})
	.strict()
	.superRefine((value, context) => {
		if (value.state === 'claimed' && value.leaseExpiresAt === undefined) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'claimed ingestion requires a lease expiry',
			});
		}
		if (value.state !== 'claimed' && value.leaseExpiresAt !== undefined) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'completed ingestion cannot retain a claim lease',
			});
		}
		// r14 audit repair (P0-1): the semantic outcome is a property of the
		// CONSUMED commit only — a claim or a retryable error has no outcome.
		if (value.state !== 'consumed' && value.outcome !== undefined) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'ingestion outcome is only allowed on a consumed state',
			});
		}
		// F3 observability + 2026-12-05 field incident (3.9 Reviewer-Slot-2):
		// the last-failure reason belongs to the claimed/retryable states AND
		// to a consumed TERMINAL-NEGATIVE row (rejected/stale/skipped). This
		// reader shipped ahead of the writer in v7.206.2 (phase 1); the writer
		// now persists it too (phase 2, follow-up #4070). A consumed
		// ACCEPTED or outcome-less row never carries one (a success has no
		// failure reason).
		if (
			value.state === 'consumed' &&
			(value.outcome === undefined || value.outcome === 'accepted') &&
			value.lastReason !== undefined
		) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				message:
					'an accepted or outcome-less consumed ingestion cannot retain a last-failure reason',
			});
		}
	});

const BackgroundCoderReservationSchema = z
	.object({
		reservationId: z.string().min(1).max(256),
		parentSessionId: z.string().min(1).max(256),
		planTaskId: z.string().min(1).max(256).nullable(),
		callID: z.string().min(1).max(256),
		state: z.enum(['reserved', 'bound']),
		correlationId: z.string().min(1).max(256).nullable(),
		generation: z
			.number()
			.int()
			.min(1)
			.max(MAX_BACKGROUND_DELEGATION_GENERATION)
			.optional(),
		leaseExpiresAt: z.number().int().nonnegative().optional(),
		createdAt: z.number().int().nonnegative(),
		updatedAt: z.number().int().nonnegative(),
	})
	.strict()
	.superRefine((value, context) => {
		if (value.state === 'reserved' && value.correlationId !== null) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'unbound reservation cannot have a correlationId',
			});
		}
		if (value.state === 'bound' && value.correlationId === null) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'bound reservation requires a correlationId',
			});
		}
	});

const BackgroundCoderReservationStoreSchema = z
	.object({
		schemaVersion: z.literal(1),
		reservations: z
			.array(BackgroundCoderReservationSchema)
			.max(MAX_LIVE_BACKGROUND_CODER_RESERVATIONS),
	})
	.strict()
	.superRefine((value, context) => {
		const ids = new Set<string>();
		for (const reservation of value.reservations) {
			if (ids.has(reservation.reservationId)) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					message: 'duplicate reservationId',
				});
				return;
			}
			if (
				reservation.reservationId !==
				buildBackgroundCoderReservationId({
					parentSessionId: reservation.parentSessionId,
					planTaskId: reservation.planTaskId,
					callID: reservation.callID,
				})
			) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					message: 'reservationId does not match owner identity',
				});
				return;
			}
			ids.add(reservation.reservationId);
		}
	});

const PromptSchema = z
	.object({
		text: z.string(),
		chars: z.number(),
		truncated: z.boolean(),
		digest: z.string(),
	})
	.strict();

const RecordSchema = z
	.object({
		schemaVersion: z.union([
			z.literal(1),
			z.literal(2),
			z.literal(3),
			z.literal(4),
		]),
		correlationId: z.string().min(1),
		jobId: z.string().nullable(),
		subagentSessionId: z.string().min(1),
		parentSessionId: z.string().min(1),
		callID: z.string(),
		normalizedAgent: z.string(),
		swarmPrefixedAgent: z.string(),
		planTaskId: z.string().nullable(),
		evidenceTaskId: z.string().nullable(),
		status: z.enum([
			'pending',
			'running',
			'ingestion_error',
			'rejected',
			'completed',
			'error',
			'cancelled',
			'stale',
			'consumed',
		]),
		createdAt: z.number(),
		updatedAt: z.number(),
		batchId: z.string().optional(),
		laneId: z.string().optional(),
		mode: z.string().optional(),
		workflowLane: z.string().optional(),
		ownedWorkflowLanes: z
			.array(z.string().min(1).max(120))
			.min(1)
			.max(11)
			.optional(),
		prReviewLegacyTranscriptCompatibility: z.boolean().optional(),
		prReviewBudgetExhausted: z.enum(['tool_calls', 'duration']).optional(),
		promptHash: z.string().optional(),
		workspace: WorkspaceSchema.optional(),
		taskChangeContext: TaskChangeContextSchema.optional(),
		planCriticDispatch: PlanCriticDispatchSchema.optional(),
		soundingBoardCategory: z
			.string()
			.min(1)
			.max(64)
			.regex(/^[a-z0-9_]+$/)
			.optional(),
		workflowGeneration: z.number().int().nonnegative().optional(),
		worktree: WorktreeDescriptorSchema.optional(),
		coderReservationId: z.string().min(1).max(256).optional(),
		prompt: PromptSchema.optional(),
		generation: z
			.number()
			.int()
			.positive()
			.max(MAX_BACKGROUND_DELEGATION_GENERATION)
			.optional(),
		terminalResult: TerminalResultSchema.optional(),
		coderSettlement: CoderSettlementSchema.optional(),
		advisoryInbox: AdvisoryInboxSchema.optional(),
		closeoutAdvisories: z.array(AdvisoryInboxSchema).max(4).optional(),
		closeout: z
			.object({
				schemaVersion: z.literal(1),
				terminalEventId: z.string().min(1).max(256),
				// zod v4: z.record requires a COMPLETE key set; the journal is
				// intentionally partial (only the applicable steps), so use
				// partialRecord.
				steps: z.partialRecord(
					z.enum(TERMINAL_CLOSEOUT_STEPS),
					z
						.object({
							state: z.enum(['pending', 'completed', 'failed']),
							completedAt: z.number().int().nonnegative().optional(),
							leaseClaimant: z.string().min(1).max(256).optional(),
							leaseToken: z.string().min(1).max(256).optional(),
							leaseExpiresAt: z.number().int().nonnegative().optional(),
							reason: z.string().min(1).max(512).optional(),
							updatedAt: z.number().int().nonnegative(),
						})
						.strict()
						.superRefine((value, context) => {
							// r14 audit repair (P0-2): a failure reason belongs to a
							// failed step; a completed step never carries one.
							if (value.state === 'failed' && value.reason === undefined) {
								context.addIssue({
									code: z.ZodIssueCode.custom,
									message: 'failed closeout step requires a reason',
								});
							}
							if (value.state !== 'failed' && value.reason !== undefined) {
								context.addIssue({
									code: z.ZodIssueCode.custom,
									message:
										'closeout step reason is only allowed on a failed step',
								});
							}
							// r14 audit repair (P1-4): a lease belongs to a pending
							// step; terminal steps never carry one.
							if (
								value.state !== 'pending' &&
								(value.leaseClaimant !== undefined ||
									value.leaseToken !== undefined ||
									value.leaseExpiresAt !== undefined)
							) {
								context.addIssue({
									code: z.ZodIssueCode.custom,
									message:
										'closeout step lease is only allowed on a pending step',
								});
							}
						}),
				),
				// Z43: bounded re-drive budget for this journal (see
				// MAX_CLOSEOUT_REDRIVE_ATTEMPTS).
				redriveAttempts: z.number().int().nonnegative().max(9999).optional(),
				// Z43: time of the last charged re-drive (see
				// CLOSEOUT_REDRIVE_MIN_INTERVAL_MS).
				lastRedriveAt: z.number().int().nonnegative().optional(),
				updatedAt: z.number().int().nonnegative(),
			})
			.strict()
			.optional(),
		legacyCoderSettlementTransfer: z
			.object({
				taskId: z.string().min(1).max(256),
				transitionId: z.string().min(1).max(256),
				updatedAt: z.number().nonnegative(),
			})
			.strict()
			.optional(),
		ingestion: DelegationIngestionSchema.optional(),
		result: ResultSchema.optional(),
		completedAt: z.number().optional(),
	})
	.strict()
	.superRefine((value, context) => {
		// PR-review child identity is the durable correlation key. Keep legacy
		// non-review records readable, but never allow a review receipt to be
		// associated with a different authenticated child session.
		if (
			value.mode?.startsWith('swarm-pr-review:') &&
			value.correlationId !== value.subagentSessionId
		) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				message:
					'PR-review delegation identity requires correlationId to equal subagentSessionId',
			});
		}
	});

const FallbackArtifactSchema = z
	.object({
		schemaVersion: z.literal(1),
		correlationId: z.string().min(1).max(256),
		createdAt: z.number().int().nonnegative(),
		record: RecordSchema,
	})
	.strict()
	.superRefine((value, context) => {
		if (
			value.record.correlationId !== value.correlationId ||
			value.record.subagentSessionId !== value.correlationId ||
			value.record.status !== 'pending'
		) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'fallback identity/status does not match its pending record',
			});
		}
	});

function storePath(directory: string): string {
	return validateSwarmPath(directory, BACKGROUND_DELEGATIONS_FILE);
}

function checkpointPath(directory: string): string {
	return validateSwarmPath(directory, BACKGROUND_DELEGATIONS_CHECKPOINT_FILE);
}

function manifestPath(directory: string): string {
	return validateSwarmPath(directory, BACKGROUND_DELEGATIONS_MANIFEST_FILE);
}

function importedShadowPath(filePath: string): string {
	return `${filePath}.imported`;
}

function projectionMarkerPath(filePath: string): string {
	return `${filePath}.sqlite-projection`;
}

function coordinationReservationLeaseKey(
	reservation: Pick<BackgroundCoderReservation, 'reservationId' | 'generation'>,
): {
	namespace: string;
	entityKey: string;
	generation: number;
	ownerToken: string;
} {
	return {
		namespace: RESERVATION_LEASE_NAMESPACE,
		entityKey: reservation.reservationId,
		generation: reservation.generation ?? 1,
		ownerToken: reservation.reservationId,
	};
}

function releaseReservationLeaseIfPresent(
	directory: string,
	reservation: Pick<BackgroundCoderReservation, 'reservationId' | 'generation'>,
): void {
	const leaseKey = coordinationReservationLeaseKey(reservation);
	const existing = getCoordinationLease(
		directory,
		leaseKey.namespace,
		leaseKey.entityKey,
	);
	if (!existing) return;
	if (
		existing.generation !== leaseKey.generation ||
		existing.ownerToken !== leaseKey.ownerToken ||
		!releaseCoordinationLease(
			directory,
			leaseKey.namespace,
			leaseKey.entityKey,
			leaseKey.generation,
			leaseKey.ownerToken,
		)
	) {
		throw new Error(
			`reservation lease authority mismatch for ${reservation.reservationId}`,
		);
	}
}

/**
 * Result of reading the delegation coordination namespace: the parsed
 * records (null = the authoritative state is uncertain — callers must fail
 * closed) plus, in lenient mode, the bounded list of coordination rows whose
 * payload failed RecordSchema validation and was skipped. `revisions` holds the
 * revision of every row read, by entity key.
 */
interface CoordinationRowsRead {
	records: BackgroundDelegationRecord[] | null;
	skippedEntityKeys: string[];
	revisions: ReadonlyMap<string, number>;
}

/**
 * Lenient coordination reads skip at most this many schema-invalid rows. A
 * wider drift (a systematic writer/reader vocabulary regression poisoning
 * many rows at once) must stay visible as uncertainty instead of silently
 * hiding most of the namespace.
 */
const MAX_COORDINATION_SCHEMA_SKIP_ROWS = 8;

function recordCoordinationSkip(
	directory: string,
	skippedEntityKeys: string[],
): void {
	try {
		writeDelegationHealthArtifact(directory, {
			lastCoordinationSkip: {
				reason:
					'delegation coordination row failed schema validation (skipped by lenient read; writes and destructive cleanup stay fail-closed)',
				at: Date.now(),
				source: 'coordination-read-lenient',
				skippedEntityKeys: skippedEntityKeys.slice(0, 64),
				skippedCount: skippedEntityKeys.length,
			},
		});
	} catch {
		// The observation sink must never break the store.
	}
}

function coordinationRowsToDelegations(
	directory: string,
	options?: { lenientSchemaSkips?: boolean },
): CoordinationRowsRead {
	if (!projectDbExists(directory)) {
		return { records: null, skippedEntityKeys: [], revisions: new Map() };
	}
	const lenient = options?.lenientSchemaSkips === true;
	const skippedEntityKeys: string[] = [];
	try {
		const rows = listCoordinationStates(
			directory,
			DELEGATION_COORDINATION_NAMESPACE,
			MAX_COORDINATION_STATE_LIST_ROWS,
		);
		if (rows.length >= MAX_COORDINATION_STATE_LIST_ROWS) {
			throw new Error(
				`delegation coordination read reached its ${MAX_COORDINATION_STATE_LIST_ROWS}-row safety bound`,
			);
		}
		const records = rows
			.map((row) => {
				const parsed = RecordSchema.safeParse(
					JSON.parse(row.payload) as unknown,
				);
				// Distinct bounded diagnostics: a schema rejection (retired
				// vocabulary member, corrupt field) has a different repair
				// path than an authority-binding mismatch (row columns vs
				// payload identity), and the conflated message hid which one
				// fired.
				if (!parsed.success) {
					// Lenient reads (advisory/status) skip a bounded number of
					// schema-drifted rows instead of failing the whole
					// namespace as uncertain — one drifted row (a writer from
					// a newer plugin release whose vocabulary the current
					// reader lacks) must not poison every count and status
					// view. The skip is durably visible via the health
					// artifact; write and destructive-cleanup paths keep
					// reading strictly and refuse while any row is drifted.
					if (
						lenient &&
						skippedEntityKeys.length < MAX_COORDINATION_SCHEMA_SKIP_ROWS
					) {
						skippedEntityKeys.push(row.entityKey);
						logger.warn(
							`[background] coordination row ${row.entityKey} failed schema validation; skipped by lenient read (${skippedEntityKeys.length}/${MAX_COORDINATION_SCHEMA_SKIP_ROWS})`,
						);
						return null;
					}
					throw new Error(
						`delegation coordination row failed schema validation for ${row.entityKey}`,
					);
				}
				if (parsed.data.correlationId !== row.entityKey) {
					throw new Error(
						`delegation coordination row authority binding mismatch: payload correlationId does not equal entity key ${row.entityKey}`,
					);
				}
				if (Math.max(parsed.data.generation ?? 1, 1) !== row.generation) {
					throw new Error(
						`delegation coordination row authority binding mismatch: payload generation does not equal row generation for ${row.entityKey}`,
					);
				}
				if (parsed.data.status !== row.status) {
					throw new Error(
						`delegation coordination row authority binding mismatch: payload status does not equal row status for ${row.entityKey}`,
					);
				}
				return parsed.data as BackgroundDelegationRecord;
			})
			.filter((record): record is BackgroundDelegationRecord => record !== null)
			.sort((left, right) =>
				left.createdAt === right.createdAt
					? left.correlationId.localeCompare(right.correlationId)
					: left.createdAt - right.createdAt,
			);
		if (lenient && skippedEntityKeys.length > 0) {
			recordCoordinationSkip(directory, skippedEntityKeys);
		}
		return {
			records,
			skippedEntityKeys,
			revisions: new Map(rows.map((row) => [row.entityKey, row.revision])),
		};
	} catch (error) {
		recordLedgerUncertainty(
			directory,
			error instanceof Error ? error.message : String(error),
			'coordination-read',
		);
		return { records: null, skippedEntityKeys: [], revisions: new Map() };
	}
}

function archiveShadowFileBestEffort(filePath: string): void {
	if (!fs.existsSync(filePath)) return;
	const importedPath = importedShadowPath(filePath);
	try {
		if (fs.existsSync(importedPath)) return;
		fs.renameSync(filePath, importedPath);
	} catch (error) {
		logger.warn(
			`[background] shadow archive failed for ${path.basename(filePath)}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
}

/** The ledger as a full projection of the rows: one line for each record. */
function delegationProjectionText(
	records: readonly BackgroundDelegationRecord[],
): string {
	return records.map((record) => `${JSON.stringify(record)}\n`).join('');
}

/**
 * Replace the ledger with a full projection and mark it as one. The marker
 * raises the strict recovery bound, so it comes after the complete ledger.
 */
function writeDelegationShadowProjection(
	directory: string,
	text: string,
	beforeReplace?: () => void,
): void {
	ensureSwarmDir(directory);
	writeDurableFileSync(storePath(directory), text, beforeReplace);
	const marker = projectionMarkerPath(storePath(directory));
	if (!fs.existsSync(marker)) fs.writeFileSync(marker, '', 'utf-8');
}

/**
 * Make the ledger the only store file, as a full projection (callers hold the
 * store lock). Nothing is removed before the new ledger is on disk under its
 * temporary name. From the removal of the checkpoint to that of the manifest
 * every file reader refuses, so no crash can pair the old checkpoint with the
 * new ledger and bring an evicted record back as live.
 */
function replaceStoreFilesWithProjectionLocked(
	directory: string,
	text: string,
): void {
	writeDelegationShadowProjection(directory, text, () =>
		removeDurableFileSync(checkpointPath(directory)),
	);
	removeDurableFileSync(manifestPath(directory));
}

/**
 * Write the file projection again from the rows (lock-free, by ordinary reads).
 * The rows are the authority, so a failure must not fail the read; the next one
 * tries again.
 *
 * A manifest without a checkpoint is what an over-budget pass leaves when it
 * stops half-way. It is removed when the full ledger is in place, not archived:
 * the archive name can be taken, and then every read would write the ledger
 * again (issue #4204).
 */
function repairDelegationProjection(
	directory: string,
	records: readonly BackgroundDelegationRecord[],
): void {
	const manifest = manifestPath(directory);
	const withoutCheckpoint = () =>
		fs.existsSync(manifest) && !fs.existsSync(checkpointPath(directory));
	const halfUnpublished = withoutCheckpoint();
	try {
		const written = writeProjectionAfterRead(
			directory,
			records,
			halfUnpublished ? [] : [checkpointPath(directory), manifest],
		);
		// Not written: the database is gone, so these rows are the authority no
		// longer. The files stay as they are.
		if (!written) return;
		// One try: the next read is the retry.
		if (halfUnpublished && withoutCheckpoint()) {
			_checkpointInternals.removeOnce(manifest);
		}
	} catch (error) {
		logger.warn(
			`[background] the delegation ledger could not be written from the database rows, which stay the authority: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
}

function loadLegacyDelegationsStrict(
	directory: string,
	refusal?: { repairHint?: string },
): BackgroundDelegationRecord[] | null {
	const load = loadFoldedState(directory, { strict: true });
	if (load.status === 'uncertain') {
		if (refusal) refusal.repairHint = load.repairHint;
		recordLedgerUncertainty(
			directory,
			load.reason,
			'legacy-import',
			load.repairHint,
		);
		return null;
	}
	return [...load.records.values()];
}

function delegationShadowMatches(
	directory: string,
	records: readonly BackgroundDelegationRecord[],
): boolean {
	const load = loadFoldedState(directory, { strict: false });
	if (load.status === 'uncertain') return false;
	return isDeepStrictEqual(
		[...load.records.values()].sort((left, right) =>
			left.correlationId.localeCompare(right.correlationId),
		),
		[...records].sort((left, right) =>
			left.correlationId.localeCompare(right.correlationId),
		),
	);
}

function delegationShadowDigest(
	directory: string,
	records: readonly BackgroundDelegationRecord[],
): string {
	const hash = createHash('sha256');
	hash.update(JSON.stringify(records));
	for (const filePath of [
		storePath(directory),
		checkpointPath(directory),
		manifestPath(directory),
	]) {
		if (!fs.existsSync(filePath)) continue;
		hash.update(path.basename(filePath));
		hash.update(fs.readFileSync(filePath));
	}
	return hash.digest('hex');
}

type DelegationCoordinationImportState = 'ready' | 'absent' | 'uncertain';

function ensureDelegationCoordinationImported(
	directory: string,
	createIfNeeded: boolean,
	readOptions?: {
		lenientSchemaSkips?: boolean;
		/** Receives the repair hint when the store files refuse the import. */
		refusal?: { repairHint?: string };
	},
): DelegationCoordinationImportState {
	const dbExists = projectDbExists(directory);
	if (!createIfNeeded && !dbExists) return 'absent';
	const existing = dbExists
		? coordinationRowsToDelegations(directory, readOptions)
		: null;
	const existingRecords = existing?.records ?? null;
	if (dbExists && existingRecords === null) return 'uncertain';
	// Lenient read where every row drifted (or the namespace is empty): with
	// skipped rows present the legacy import must NOT run — it would try to
	// re-import the legacy ledger over drifted-but-authoritative rows. This
	// also keeps the shadow projection untouched (it must never be rewritten
	// from partial truth).
	if (
		readOptions?.lenientSchemaSkips === true &&
		existing?.skippedEntityKeys.length
	) {
		return 'ready';
	}
	if (existingRecords && existingRecords.length > 0) {
		// Mutation callers already hold the store lock and rewrite the compatibility
		// projection after a successful transition when it is absent. Avoid folding
		// the entire ledger on every append; ordinary readers retain the full shadow
		// reconciliation check below.
		if (createIfNeeded) return 'ready';
		const markerPresent = fs.existsSync(
			projectionMarkerPath(storePath(directory)),
		);
		const shadowMatches =
			markerPresent && delegationShadowMatches(directory, existingRecords);
		if (!shadowMatches) repairDelegationProjection(directory, existingRecords);
		return 'ready';
	}
	const legacyRecords = loadLegacyDelegationsStrict(
		directory,
		readOptions?.refusal,
	);
	if (legacyRecords === null) return 'uncertain';
	if (
		legacyRecords.length === 0 &&
		!fs.existsSync(storePath(directory)) &&
		!fs.existsSync(checkpointPath(directory)) &&
		!fs.existsSync(manifestPath(directory))
	) {
		if (!createIfNeeded) return 'absent';
		withCoordinationTransaction(directory, () => undefined);
		return 'ready';
	}
	const outcome = importCoordinationOnce(
		directory,
		{
			source: BACKGROUND_DELEGATIONS_FILE,
			sourceDigest: delegationShadowDigest(directory, legacyRecords),
			rowCount: legacyRecords.length,
			emptyNamespace: DELEGATION_COORDINATION_NAMESPACE,
		},
		() => {
			for (const record of legacyRecords) {
				const result = transitionCoordinationState(directory, {
					namespace: DELEGATION_COORDINATION_NAMESPACE,
					entityKey: record.correlationId,
					expectedRevision: null,
					generation: Math.max(record.generation ?? 1, 1),
					status: record.status,
					payload: JSON.stringify(record),
				});
				if (result.outcome !== 'applied') {
					throw new Error(
						`delegation import failed for ${record.correlationId}: ${result.outcome}`,
					);
				}
			}
		},
	);
	if (outcome === 'imported') {
		// A read imports without the store lock too, so the same check applies.
		writeProjectionAfterRead(directory, legacyRecords, [
			checkpointPath(directory),
			manifestPath(directory),
		]);
	}
	return 'ready';
}

/**
 * Bound the SQLite delegation namespace before appending another row.  Unlike
 * the legacy JSONL checkpoint, SQLite keeps one row per correlation forever;
 * without a reaper, high-volume terminal delegations would eventually exhaust
 * the paginated read ceiling.  Live rows are never removed.  Once the bounded
 * terminal history is full, the excess is hard-deleted: the least protected
 * retention class first, the oldest rows first inside a class.
 *
 * The row of `correlationId`, which the caller writes next, is never deleted,
 * nor is a row in `keepIds` (the other rows of a batch from one snapshot); the
 * next rows in the order go in their place, so the bound stays (issue #4204).
 *
 * At the row limit only a write without a row is refused. An update adds no row,
 * and the updates that close live rows are the way back under the limit. The
 * refusal also starts a compaction pass, one for each memo interval (a pass that
 * changes the ledger by 256 KiB or more allows one more): a store that gets only
 * new delegations would otherwise never remove its old closed rows.
 */
function pruneCoordinationDelegationRows(
	directory: string,
	correlationId: string,
	keepIds?: ReadonlySet<string>,
): void {
	const rows = listCoordinationStates(
		directory,
		DELEGATION_COORDINATION_NAMESPACE,
		MAX_COORDINATION_STATE_LIST_ROWS,
	);
	const now = Date.now();
	const terminals = rows
		.map((row) => ({
			row,
			record: JSON.parse(row.payload) as BackgroundDelegationRecord,
		}))
		.filter(({ record }) => !isCheckpointLiveRecord(record, now));
	const excessTerminals = Math.max(
		0,
		terminals.length - MAX_COORDINATION_TERMINAL_ROWS,
	);
	const deletionOrder =
		excessTerminals === 0
			? []
			: terminals
					.filter(
						({ row }) =>
							row.entityKey !== correlationId && !keepIds?.has(row.entityKey),
					)
					.map(({ row, record }) => ({
						row,
						rank: CLOSED_RETENTION_ORDER.indexOf(
							_internals.closedRetentionClass(record, now),
						),
					}))
					.sort(
						(left, right) =>
							right.rank - left.rank ||
							left.row.updatedAt.localeCompare(right.row.updatedAt),
					);
	for (const { row } of deletionOrder.slice(0, excessTerminals)) {
		deleteCoordinationState(
			directory,
			DELEGATION_COORDINATION_NAMESPACE,
			row.entityKey,
			row.revision,
		);
	}
	const remaining = listCoordinationStates(
		directory,
		DELEGATION_COORDINATION_NAMESPACE,
		MAX_COORDINATION_STATE_LIST_ROWS,
	);
	if (
		remaining.length >= MAX_COORDINATION_DELEGATION_ROWS &&
		!remaining.some((row) => row.entityKey === correlationId)
	) {
		maybeCompactDelegationsLocked(directory, true);
		throw new Error(
			`delegation coordination state reached its ${MAX_COORDINATION_DELEGATION_ROWS}-row safety bound (${remaining.length} rows): new delegation ${correlationId} refused; updates of recorded delegations are still accepted`,
		);
	}
}

// ---------------------------------------------------------------------------
// Checkpoint / compaction layer (issue #2034)
// ---------------------------------------------------------------------------

export interface BackgroundDelegationCheckpoint {
	schemaVersion: 1;
	/** Monotonic checkpoint sequence for this store. */
	sequence: number;
	/** Diagnostics-only identity of the writing process (never validated). */
	writerId: string;
	/** Resolved project root this checkpoint is bound to. */
	rootPath: string;
	createdAt: number;
	/** Byte length of the ledger at the cut. */
	cutLedgerBytes: number;
	/** sha256 of the ledger bytes [0..cutLedgerBytes) at the cut. */
	cutLedgerDigest: string;
	/** Live full records (bounded by MAX_CHECKPOINT_RECORDS). */
	records: BackgroundDelegationRecord[];
	/** Compact closed-record summaries, byte-budget governed. */
	closed: BackgroundDelegationRecord[];
	audit: DelegationCheckpointAuditSummary;
	payloadChecksum: string;
}

export interface BackgroundDelegationManifest {
	schemaVersion: 1;
	sequence: number;
	checkpointChecksum: string;
	writerId: string;
	rootPath: string;
	updatedAt: number;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

const CheckpointSchema = z
	.object({
		schemaVersion: z.literal(1),
		sequence: z.number().int().positive(),
		writerId: z.string().min(1).max(128),
		rootPath: z.string().min(1).max(4_096),
		createdAt: z.number().int().nonnegative(),
		cutLedgerBytes: z.number().int().nonnegative(),
		cutLedgerDigest: z.string().regex(SHA256_HEX),
		records: z.array(RecordSchema).max(MAX_CHECKPOINT_RECORDS),
		closed: z.array(RecordSchema),
		audit: DelegationCheckpointAuditSchema,
		payloadChecksum: z.string().regex(SHA256_HEX),
	})
	.strict();

const ManifestSchema = z
	.object({
		schemaVersion: z.literal(1),
		sequence: z.number().int().positive(),
		checkpointChecksum: z.string().regex(SHA256_HEX),
		writerId: z.string().min(1).max(128),
		rootPath: z.string().min(1).max(4_096),
		updatedAt: z.number().int().nonnegative(),
	})
	.strict();

/** Per-process diagnostic writer identity (issue #2034 requirement 2). */
const WRITER_ID = `w-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;

// Portable sleep (transient-retry.ts precedent): Atomics.wait throws on some
// platforms/threads (Electron renderer main threads, some worker contexts);
// fall back to a bounded busy-wait. Shared by the checkpoint rename retries
// and the advisory-read retry below.
function portableSyncSleep(ms: number): void {
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
	} catch {
		const start = Date.now();
		while (Date.now() - start < ms) {
			/* bounded busy-wait */
		}
	}
}

export const _checkpointInternals: {
	renameWithRetry: (from: string, to: string) => void;
	renameOnce: (from: string, to: string) => void;
	removeWithRetry: (target: string) => void;
	removeOnce: (target: string) => void;
	syncSleep: (ms: number) => void;
} = {
	renameWithRetry: (from, to) => {
		let lastError: unknown;
		for (let attempt = 0; attempt < 5; attempt++) {
			try {
				_checkpointInternals.renameOnce(from, to);
				return;
			} catch (err) {
				lastError = err;
				const code = (err as NodeJS.ErrnoException).code;
				// Windows can briefly hold a handle (AV/indexer) on the target.
				if (code !== 'EEXIST' && code !== 'EBUSY' && code !== 'EPERM') {
					throw err;
				}
				_checkpointInternals.syncSleep(15);
			}
		}
		throw lastError;
	},
	renameOnce: (from, to) => {
		fs.renameSync(from, to);
	},
	removeWithRetry: (target) => {
		let lastError: unknown;
		for (let attempt = 0; attempt < 5; attempt++) {
			try {
				_checkpointInternals.removeOnce(target);
				return;
			} catch (err) {
				lastError = err;
				const code = (err as NodeJS.ErrnoException).code;
				if (code === 'ENOENT') return;
				// Windows can briefly hold a handle (AV/indexer) on the target.
				if (code !== 'EBUSY' && code !== 'EPERM') throw err;
				_checkpointInternals.syncSleep(15);
			}
		}
		throw lastError;
	},
	removeOnce: (target) => {
		fs.unlinkSync(target);
	},
	syncSleep: portableSyncSleep,
};

/** Make a rename or a removal in `dirPath` durable before the next step. */
function fsyncDirectoryBestEffort(dirPath: string): void {
	try {
		const dfd = fs.openSync(dirPath, 'r');
		try {
			fs.fsyncSync(dfd);
		} finally {
			fs.closeSync(dfd);
		}
	} catch {
		// Directory fsync is unsupported on Windows; ordering covers durability.
	}
}

/**
 * Durable JSON write: temp file → fsync → rename (with Windows lock retries) →
 * best-effort directory fsync. Crash safety comes from the write ordering in
 * `compactDelegationsLocked` and `replaceStoreFilesWithProjectionLocked`, not
 * from any single fsync. `beforeReplace` runs when all bytes are on disk under
 * the temporary name; until then nothing else has changed.
 */
function writeDurableFileSync(
	target: string,
	contents: string | Buffer,
	beforeReplace?: () => void,
): void {
	const tmp = `${target}.tmp-${process.pid}-${Math.random()
		.toString(36)
		.slice(2, 10)}`;
	try {
		const fd = fs.openSync(tmp, 'w');
		try {
			// Descriptor write (an excluded write head for the evidence-cache
			// scanner): the path is named at this openSync, not at the write.
			// One call can write fewer bytes than it was given (issue #4204).
			const bytes =
				typeof contents === 'string' ? Buffer.from(contents) : contents;
			let offset = 0;
			while (offset < bytes.length) {
				const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
				if (written <= 0) {
					throw new Error(
						`only ${offset} of ${bytes.length} bytes of ${path.basename(target)} were written`,
					);
				}
				offset += written;
			}
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		beforeReplace?.();
		_checkpointInternals.renameWithRetry(tmp, target);
	} catch (err) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			// best-effort cleanup of the abandoned temp file
		}
		throw err;
	}
	fsyncDirectoryBestEffort(path.dirname(target));
}

function removeDurableFileSync(target: string): void {
	_checkpointInternals.removeWithRetry(target);
	fsyncDirectoryBestEffort(path.dirname(target));
}

type JsonFileRead =
	| { status: 'absent' }
	| { status: 'ok'; value: unknown }
	| { status: 'invalid'; reason: string };

/**
 * Single-attempt JSON read. A missing file is a legitimate steady state (most
 * repos never compact), so ENOENT must not sleep-retry — that would tax every
 * read on every repo. Transient read errors surface as `invalid` (strict
 * readers fail closed); parse failures are `invalid` regardless.
 */
function readJsonFileWithRetry(target: string): JsonFileRead {
	let raw: string;
	try {
		raw = fs.readFileSync(target, 'utf-8');
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'ENOENT') return { status: 'absent' };
		return {
			status: 'invalid',
			reason: `unreadable (${code ?? 'unknown error'})`,
		};
	}
	try {
		return { status: 'ok', value: JSON.parse(raw) };
	} catch (err) {
		return {
			status: 'invalid',
			reason: `malformed JSON (${err instanceof Error ? err.message : String(err)})`,
		};
	}
}

function readDelegationManifest(
	directory: string,
):
	| { kind: 'absent' }
	| { kind: 'ok'; manifest: BackgroundDelegationManifest }
	| { kind: 'invalid'; reason: string } {
	const read = readJsonFileWithRetry(manifestPath(directory));
	if (read.status === 'absent') return { kind: 'absent' };
	if (read.status === 'invalid')
		return { kind: 'invalid', reason: read.reason };
	const parsed = ManifestSchema.safeParse(read.value);
	if (!parsed.success) {
		return { kind: 'invalid', reason: 'manifest fails schema validation' };
	}
	return { kind: 'ok', manifest: parsed.data };
}

function readDelegationCheckpoint(
	directory: string,
):
	| { kind: 'absent' }
	| { kind: 'ok'; checkpoint: BackgroundDelegationCheckpoint; bytes: number }
	| { kind: 'invalid'; reason: string } {
	let bytes = 0;
	try {
		bytes = fs.statSync(checkpointPath(directory)).size;
	} catch {
		// fall through to the read below; ENOENT surfaces there
	}
	// Reject over-budget files BEFORE reading/parsing them into memory.
	if (bytes > MAX_CHECKPOINT_BYTES) {
		return {
			kind: 'invalid',
			reason: `checkpoint exceeds the ${MAX_CHECKPOINT_BYTES}-byte bound`,
		};
	}
	const read = readJsonFileWithRetry(checkpointPath(directory));
	if (read.status === 'absent') return { kind: 'absent' };
	if (read.status === 'invalid')
		return { kind: 'invalid', reason: read.reason };
	const parsed = CheckpointSchema.safeParse(read.value);
	if (!parsed.success) {
		return { kind: 'invalid', reason: 'checkpoint fails schema validation' };
	}
	return { kind: 'ok', checkpoint: parsed.data, bytes };
}

function sha256Hex(data: Buffer | string): string {
	return createHash('sha256').update(data).digest('hex');
}

function checkpointPayloadChecksum(
	checkpoint: Omit<BackgroundDelegationCheckpoint, 'payloadChecksum'>,
): string {
	return sha256Hex(
		JSON.stringify([
			checkpoint.schemaVersion,
			checkpoint.sequence,
			checkpoint.writerId,
			checkpoint.rootPath,
			checkpoint.createdAt,
			checkpoint.cutLedgerBytes,
			checkpoint.cutLedgerDigest,
			checkpoint.records,
			checkpoint.closed,
			checkpoint.audit,
		]),
	);
}

const CHECKPOINT_REBIND_HINT =
	'remove .swarm/background-delegations.manifest.json (manifest only) after verifying no in-flight background delegations; recovery then falls back to the full-ledger read. Only if you also want to discard pre-cut closed summaries and audit history — which for a compacted (rolled) ledger exist ONLY in .swarm/background-delegations.checkpoint.json — remove the checkpoint too or use the full reset below';
const CHECKPOINT_RESET_HINT =
	'the rolled tail no longer carries pre-checkpoint state: stop swarm processes, verify no in-flight background delegations, and remove .swarm/background-delegations.manifest.json, .swarm/background-delegations.checkpoint.json, and .swarm/background-delegations.jsonl to reset the store (or restore them from backup)';
/**
 * Manifest present, checkpoint file missing. An over-budget pass that stopped
 * half-way leaves this state, and then the ledger is the only complete copy. An
 * older checkpoint beside that ledger would revive the records it has dropped.
 */
const CHECKPOINT_MISSING_HINT =
	'keep .swarm/background-delegations.jsonl: it can be the only complete copy. Stop swarm processes and verify no in-flight background delegations, then use one of two ways. (1) Remove only .swarm/background-delegations.manifest.json: recovery then reads the full ledger, and records that were only in the lost checkpoint are missing. This works for a ledger of at most 4 MiB, or of at most 64 MiB when .swarm/background-delegations.jsonl.sqlite-projection exists. (2) Restore the ledger, the checkpoint and the manifest together from one backup. First keep a copy of the present ledger, because this way goes back to the time of the backup and loses all newer records. Do not put an old checkpoint beside the present ledger, because that brings closed or evicted records back as live';
/**
 * Ledger over its strict bound and no manifest. The way back is the database: an
 * ordinary read then writes the ledger again from the rows, so the ledger that
 * stands there now must be copied first.
 */
const LEDGER_OVER_BOUND_HINT =
	'keep .swarm/background-delegations.jsonl: it can be the only complete copy. Stop swarm processes, copy that file to a safe place, then restore .swarm/swarm.db from the newest .swarm/archive/swarm-* folder that contains one (/swarm close puts it there) or from a backup. The next read then writes the ledger again from the database, so records that are newer than that database are only in your copy';

type LedgerLoadMode = 'legacy' | 'checkpoint+tail' | 'checkpoint+ledger-suffix';

interface LenientLedgerSkipCounts {
	malformedJson: number;
	invalidRecord: number;
}

const lenientLedgerSignalByRoot = new Map<string, string>();
const lenientLedgerSignalOrder: string[] = [];

type LedgerLoad =
	| {
			status: 'ok';
			mode: LedgerLoadMode;
			records: Map<string, BackgroundDelegationRecord>;
			manifest: BackgroundDelegationManifest | null;
			checkpoint: BackgroundDelegationCheckpoint | null;
	  }
	| { status: 'uncertain'; reason: string; repairHint?: string };

/**
 * Read and fold the applicable ledger region. Shared by every reader; `strict`
 * fails closed on any malformed data in the applicable region (recovery
 * contract), `lenient` skips malformed lines (advisory reader contract).
 *
 * Publication model (issue #2034): a compaction writes checkpoint → manifest →
 * rolled tail, in that order, each an atomic durable rename. The manifest is the
 * publication point — a checkpoint without a manifest is an aborted compaction
 * that readers ignore (the ledger was not rolled yet). Recovery with a valid
 * manifest + checkpoint folds the checkpoint state and then applies only the
 * post-cut tail: when the ledger still holds the pre-cut history (crash between
 * manifest and roll), the verified cut prefix is skipped; when the prefix does
 * not verify (rolled tail that grew past the old cut, or rewritten bytes), a
 * bounded recent window folds under an update-time merge in which pre-cut
 * snapshots lose to the checkpoint entries derived from them. Both crash
 * interpretations converge on the same reconstructed state — recovery can only
 * fail closed on actual corruption (malformed data, checksum/sequence
 * mismatch), never on a legitimate crash window of a publication or tail growth.
 *
 * An over-budget pass (issue #4204) unpublishes instead: it stages the full
 * ledger, removes the checkpoint, puts the ledger in place, then removes the
 * manifest. A crash in between leaves a manifest without a checkpoint,
 * which fails closed here on purpose: the database still has every row, and
 * without the database no reader may pair an old checkpoint with the new ledger.
 */
function loadFoldedState(
	directory: string,
	options: { strict: boolean },
): LedgerLoad {
	const manifestRead = readDelegationManifest(directory);
	if (manifestRead.kind === 'invalid') {
		return {
			status: 'uncertain',
			reason: `background delegation manifest is invalid: ${manifestRead.reason}`,
			// A manifest that existed but cannot be parsed means the publication
			// state is unknown: the ledger may be a rolled tail. Never fall back
			// to the legacy fold here.
			repairHint: CHECKPOINT_RESET_HINT,
		};
	}
	if (manifestRead.kind === 'absent') {
		return loadLegacyLedger(directory, options.strict);
	}
	const manifest = manifestRead.manifest;

	if (!sameProjectRoot(manifest.rootPath, directory)) {
		// Bound to a different project root: whether the ledger is rolled is
		// unknowable from here, so fail closed with the rebind hint. (A copied
		// trio with an unrolled ledger still recovers only if the operator
		// removes the manifest — the conservative direction.)
		return {
			status: 'uncertain',
			reason:
				'background delegation checkpoint is bound to a different project root',
			repairHint: CHECKPOINT_REBIND_HINT,
		};
	}

	const checkpointRead = readDelegationCheckpoint(directory);
	if (checkpointRead.kind === 'invalid' || checkpointRead.kind === 'absent') {
		const detail =
			checkpointRead.kind === 'invalid'
				? `: ${checkpointRead.reason}`
				: ' (file missing)';
		return {
			status: 'uncertain',
			reason: `background delegation checkpoint is invalid${detail} while a manifest is published`,
			repairHint:
				checkpointRead.kind === 'absent'
					? CHECKPOINT_MISSING_HINT
					: CHECKPOINT_RESET_HINT,
		};
	}
	const checkpoint = checkpointRead.checkpoint;

	if (
		checkpoint.sequence !== manifest.sequence &&
		checkpoint.sequence !== manifest.sequence + 1
	) {
		return {
			status: 'uncertain',
			reason: `background delegation checkpoint/manifest sequence mismatch (checkpoint ${checkpoint.sequence}, manifest ${manifest.sequence})`,
			repairHint: CHECKPOINT_RESET_HINT,
		};
	}
	if (
		checkpoint.sequence === manifest.sequence &&
		manifest.checkpointChecksum !== checkpoint.payloadChecksum
	) {
		return {
			status: 'uncertain',
			reason:
				'background delegation manifest checksum does not match its checkpoint',
			repairHint: CHECKPOINT_RESET_HINT,
		};
	}
	if (checkpointPayloadChecksum(checkpoint) !== checkpoint.payloadChecksum) {
		return {
			status: 'uncertain',
			reason: 'background delegation checkpoint payload checksum mismatch',
			repairHint: CHECKPOINT_RESET_HINT,
		};
	}

	// Determine the post-cut tail region. The verified-cut prefix is a fast
	// path: when the ledger still holds the pre-cut history (crash between
	// manifest and roll), only the suffix beyond the cut is post-cut state.
	// When the prefix does not match (a rolled tail that grew past the old cut
	// size — normal for force-compacted small ledgers — or rewritten bytes),
	// fold a bounded recent window instead: older lines lose the update-time
	// merge against the checkpoint anyway, so both interpretations converge and
	// no legitimate state fails closed.
	let stat: fs.Stats;
	try {
		stat = fs.statSync(storePath(directory));
	} catch (error) {
		return {
			status: 'uncertain',
			reason: `background delegation ledger metadata is unreadable: ${
				error instanceof Error ? error.message : String(error)
			}`,
		};
	}
	let tail: Buffer;
	let mode: 'checkpoint+tail' | 'checkpoint+ledger-suffix';
	if (stat.size >= checkpoint.cutLedgerBytes && checkpoint.cutLedgerBytes > 0) {
		const prefix = readLedgerRegion(directory, 0, checkpoint.cutLedgerBytes);
		if (sha256Hex(prefix) === checkpoint.cutLedgerDigest) {
			const suffixBytes = stat.size - checkpoint.cutLedgerBytes;
			if (suffixBytes > MAX_RECOVERY_LEDGER_BYTES) {
				return {
					status: 'uncertain',
					reason: `background delegation ledger changed beyond the ${MAX_RECOVERY_LEDGER_BYTES}-byte recovery bound`,
				};
			}
			tail =
				suffixBytes === 0
					? Buffer.alloc(0)
					: readLedgerRegion(directory, checkpoint.cutLedgerBytes, suffixBytes);
			mode = 'checkpoint+ledger-suffix';
		} else {
			tail = readBoundedRecentLedgerWindow(directory, stat.size);
			mode = 'checkpoint+tail';
		}
	} else {
		tail = readBoundedRecentLedgerWindow(directory, stat.size);
		mode = 'checkpoint+tail';
	}

	const records = new Map<string, BackgroundDelegationRecord>();
	for (const record of checkpoint.records) {
		records.set(record.correlationId, record);
	}
	for (const summary of checkpoint.closed) {
		records.set(summary.correlationId, summary);
	}
	const lenientSkips = emptyLenientLedgerSkipCounts();
	const foldError = foldLedgerTail(
		records,
		tail,
		options.strict,
		checkpoint,
		lenientSkips,
	);
	if (foldError) return { status: 'uncertain', reason: foldError };
	if (!options.strict) {
		recordLenientLedgerSkips(directory, mode, lenientSkips);
	}
	return {
		status: 'ok',
		mode,
		records,
		manifest,
		checkpoint,
	};
}

function readLedgerRegion(
	directory: string,
	offset: number,
	length: number,
): Buffer {
	const fd = fs.openSync(storePath(directory), 'r');
	try {
		const buffer = Buffer.alloc(length);
		let read = 0;
		while (read < length) {
			const n = fs.readSync(fd, buffer, read, length - read, offset + read);
			if (n <= 0) break;
			read += n;
		}
		return read === length ? buffer : buffer.subarray(0, read);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Read at most the last MAX_RECOVERY_LEDGER_BYTES of the ledger, aligned to
 * the first complete line in that window (a truncated leading line belongs to
 * older state that loses the checkpoint merge anyway). Hard read bound for
 * checkpoint-based recovery (issue #2034 requirement 4).
 */
function readBoundedRecentLedgerWindow(
	directory: string,
	size: number,
): Buffer {
	if (size === 0) return Buffer.alloc(0);
	if (size <= MAX_RECOVERY_LEDGER_BYTES) {
		return readLedgerRegion(directory, 0, size);
	}
	const window = readLedgerRegion(
		directory,
		size - MAX_RECOVERY_LEDGER_BYTES,
		MAX_RECOVERY_LEDGER_BYTES,
	);
	const firstNewline = window.indexOf(0x0a);
	return firstNewline === -1
		? Buffer.alloc(0)
		: window.subarray(firstNewline + 1);
}

/**
 * Fold tail lines into the map; returns a strict failure reason or null.
 *
 * With a checkpoint baseline, a tail line replaces the baseline entry only when
 * it is genuinely newer: strictly newer `updatedAt`, or an equal timestamp that
 * post-dates the checkpoint cut. This makes both crash interpretations of the
 * publication sequence converge: pre-cut lines (visible when the ledger was not
 * yet rolled) lose to the checkpoint snapshots derived from them, while
 * post-cut appends always win.
 */
function foldLedgerTail(
	records: Map<string, BackgroundDelegationRecord>,
	tail: Buffer,
	strict: boolean,
	checkpoint?: BackgroundDelegationCheckpoint,
	lenientSkips?: LenientLedgerSkipCounts,
): string | null {
	let lineNumber = 0;
	for (const line of tail.toString('utf-8').split('\n')) {
		lineNumber += 1;
		const trimmed = line.trim();
		if (!trimmed) continue;
		let parsedJson: unknown;
		try {
			parsedJson = JSON.parse(trimmed);
		} catch {
			if (strict) {
				return `background delegation ledger has malformed JSON at line ${lineNumber}`;
			}
			if (lenientSkips) lenientSkips.malformedJson += 1;
			continue;
		}
		const parsed = RecordSchema.safeParse(parsedJson);
		if (!parsed.success) {
			if (strict) {
				return `background delegation ledger has an invalid record at line ${lineNumber}`;
			}
			if (lenientSkips) lenientSkips.invalidRecord += 1;
			continue;
		}
		const existing = checkpoint
			? records.get(parsed.data.correlationId)
			: undefined;
		if (
			checkpoint &&
			existing &&
			!(parsed.data.updatedAt > existing.updatedAt) &&
			!(
				parsed.data.updatedAt === existing.updatedAt &&
				parsed.data.updatedAt > checkpoint.createdAt
			)
		) {
			continue;
		}
		records.set(parsed.data.correlationId, parsed.data);
	}
	return null;
}

/**
 * Legacy (no manifest) fold: the historical behavior of readDelegations
 * (lenient) / scanDelegationsForRecovery (strict), including the reason strings
 * and the stat-before-read / recheck-after-read shape. The strict bound depends
 * on what the ledger is: {@link recoveryLedgerLimitBytes}.
 */
function loadLegacyLedger(directory: string, strict: boolean): LedgerLoad {
	if (!strict) {
		let raw: string;
		try {
			raw = fs.readFileSync(storePath(directory), 'utf-8');
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
				logger.warn(
					`[background] readDelegations failed: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			return {
				status: 'ok',
				mode: 'legacy',
				records: new Map(),
				manifest: null,
				checkpoint: null,
			};
		}
		const records = new Map<string, BackgroundDelegationRecord>();
		const lenientSkips = emptyLenientLedgerSkipCounts();
		const foldError = foldLedgerTail(
			records,
			Buffer.from(raw, 'utf-8'),
			false,
			undefined,
			lenientSkips,
		);
		void foldError; // lenient never fails
		recordLenientLedgerSkips(directory, 'legacy-ledger', lenientSkips);
		return {
			status: 'ok',
			mode: 'legacy',
			records,
			manifest: null,
			checkpoint: null,
		};
	}

	let absolutePath: string;
	let limitBytes: number;
	try {
		absolutePath = storePath(directory);
		limitBytes = recoveryLedgerLimitBytes(directory);
		const stat = fs.statSync(absolutePath);
		if (stat.size > limitBytes) {
			return {
				status: 'uncertain',
				reason: `background delegation ledger exceeds the ${limitBytes}-byte recovery bound`,
				repairHint: LEDGER_OVER_BOUND_HINT,
			};
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return {
				status: 'ok',
				mode: 'legacy',
				records: new Map(),
				manifest: null,
				checkpoint: null,
			};
		}
		return {
			status: 'uncertain',
			reason: `background delegation ledger metadata is unreadable: ${
				error instanceof Error ? error.message : String(error)
			}`,
		};
	}

	let raw: string;
	try {
		raw = fs.readFileSync(absolutePath, 'utf-8');
	} catch (error) {
		return {
			status: 'uncertain',
			reason: `background delegation ledger is unreadable: ${
				error instanceof Error ? error.message : String(error)
			}`,
		};
	}
	if (Buffer.byteLength(raw, 'utf8') > limitBytes) {
		return {
			status: 'uncertain',
			reason: `background delegation ledger changed beyond the ${limitBytes}-byte recovery bound`,
			repairHint: LEDGER_OVER_BOUND_HINT,
		};
	}
	const records = new Map<string, BackgroundDelegationRecord>();
	const foldError = foldLedgerTail(records, Buffer.from(raw, 'utf-8'), true);
	if (foldError) return { status: 'uncertain', reason: foldError };
	return {
		status: 'ok',
		mode: 'legacy',
		records,
		manifest: null,
		checkpoint: null,
	};
}

/**
 * Authoritative load for mutation paths (callers hold the store lock).
 * Returns null when the authoritative state is uncertain — the caller must
 * refuse the mutation (fail closed) rather than append state derived from
 * partial truth.
 */
function loadRecordsForWrite(
	directory: string,
): BackgroundDelegationRecord[] | null {
	const importState = ensureDelegationCoordinationImported(directory, true);
	if (importState === 'uncertain') return null;
	if (importState === 'ready') {
		// Strict by design: a mutation path refuses on ANY drifted row rather
		// than append state derived from partial truth.
		const coordination = coordinationRowsToDelegations(directory);
		if (coordination.records !== null) return coordination.records;
		return null;
	}
	const load = loadFoldedState(directory, { strict: false });
	if (load.status === 'uncertain') {
		recordLedgerUncertainty(
			directory,
			load.reason,
			'mutation',
			load.repairHint,
		);
		return null;
	}
	return [...load.records.values()];
}

function findRecordForWrite(
	records: BackgroundDelegationRecord[] | null,
	correlationId: string,
): BackgroundDelegationRecord | null {
	if (!records) return null;
	for (const record of records) {
		if (record.correlationId === correlationId) return record;
	}
	return null;
}

function recordLedgerUncertainty(
	directory: string,
	reason: string,
	source: string,
	repairHint?: string,
): void {
	try {
		writeDelegationHealthArtifact(directory, {
			uncertainty: {
				reason,
				at: Date.now(),
				source,
				...(repairHint ? { repairHint } : {}),
			},
		});
	} catch {
		// The observation sink must never break the store.
	}
}

function emptyLenientLedgerSkipCounts(): LenientLedgerSkipCounts {
	return { malformedJson: 0, invalidRecord: 0 };
}

function shouldEmitLenientLedgerSignal(
	directory: string,
	signature: string,
): boolean {
	const key = canonicalRootKeyFresh(directory);
	const existing = lenientLedgerSignalByRoot.get(key);
	if (existing === signature) return false;
	if (!existing) {
		if (lenientLedgerSignalOrder.length >= MAX_TRACKED_LENIENT_LEDGER_SIGNALS) {
			const evicted = lenientLedgerSignalOrder.shift();
			if (evicted) lenientLedgerSignalByRoot.delete(evicted);
		}
		lenientLedgerSignalOrder.push(key);
	}
	lenientLedgerSignalByRoot.set(key, signature);
	return true;
}

function recordLenientLedgerSkips(
	directory: string,
	source: LedgerLoadMode | 'legacy-ledger',
	counts: LenientLedgerSkipCounts,
): void {
	const skipped = counts.malformedJson + counts.invalidRecord;
	if (skipped <= 0) return;
	const reason =
		`background delegation ledger skipped ${skipped} malformed/invalid row${skipped === 1 ? '' : 's'} ` +
		`during lenient ${source} read (${counts.malformedJson} malformed JSON, ${counts.invalidRecord} invalid records)`;
	const signature = `${source}:${counts.malformedJson}:${counts.invalidRecord}`;
	if (shouldEmitLenientLedgerSignal(directory, signature)) {
		logger.criticalWarn(`[background] ${reason}`);
	}
	try {
		const current = readDelegationHealthArtifact(directory);
		if (
			current?.lastUncertainty &&
			current.lastUncertainty.source !== LENIENT_LEDGER_SIGNAL_SOURCE
		) {
			return;
		}
		writeDelegationHealthArtifact(directory, {
			lastUncertainty: {
				reason,
				at: Date.now(),
				source: LENIENT_LEDGER_SIGNAL_SOURCE,
			},
		});
	} catch {
		// The observation sink must never break the store.
	}
}

/**
 * True when a record still owns an unsettled worktree (mirrors
 * init-orphan-recovery's protection predicate — exported so both sites share
 * ONE definition; drift here changes which worktrees orphan cleanup protects).
 */
export function isUnsettledWorktreeOwner(
	record: BackgroundDelegationRecord,
): boolean {
	return (
		Boolean(record.worktree) &&
		!(
			record.coderSettlement?.state === 'settled' &&
			record.coderSettlement.outcome?.kind === 'standard-worktree' &&
			(record.coderSettlement.outcome.result === 'merged' ||
				record.coderSettlement.outcome.result === 'unchanged')
		)
	);
}

/**
 * #4331: two readers need a body that a closed summary drops, after the parent
 * notice was delivered. The proof of a manual retry approval reads the verdict
 * text of a sounding board; without the text it refuses the approval (#4379).
 * `pre_check_batch` reads the change context of a coder round that was settled
 * wrongly (never of a cancelled or rejected one). Bounded by the time that an
 * unread notice kept these records full before.
 */
function hasBodyReaderAfterDelivery(
	record: BackgroundDelegationRecord,
	now: number,
): boolean {
	const terminal = record.terminalResult;
	if (
		!terminal ||
		now - terminal.recordedAt >= STALE_TERMINAL_ADVISORY_TTL_MS
	) {
		return false;
	}
	if (record.normalizedAgent === 'critic_sounding_board') {
		return terminal.status === 'completed';
	}
	return (
		record.normalizedAgent === 'coder' &&
		record.taskChangeContext !== undefined &&
		terminal.status !== 'cancelled' &&
		terminal.status !== 'rejected'
	);
}

/**
 * A record stays FULL in the checkpoint while any consumer still derives
 * behavior from its bodies: non-terminal, pending advisory, unfinished coder
 * settlement, unsettled worktree ownership, or admission-active coder owner
 * (mirrors isActiveCoderOwner + init-orphan-recovery's unsettled-worktree
 * predicate so compaction never changes a consumer's view of live state),
 * or a drivable un-consumed ingestion ({@link hasDrivableUnconsumedIngestion}:
 * the re-drive ingests from the record's own result body, which a closed
 * summary drops), or a body that is still read after delivery
 * ({@link hasBodyReaderAfterDelivery}).
 */
function isCheckpointLiveRecord(
	record: BackgroundDelegationRecord,
	now: number = Date.now(),
): boolean {
	if (!isTerminal(record.status)) return true;
	if (record.advisoryInbox?.state === 'pending') return true;
	if (hasDrivableUnconsumedIngestion(record, now)) return true;
	// A pending legacy transfer still needs the terminal result body for the
	// observer's durable replay after the WAL becomes writable again.
	if (record.legacyCoderSettlementTransfer) return true;
	const settlement = record.coderSettlement;
	if (settlement && settlement.state !== 'settled') return true;
	if (settlement?.state === 'settled' && isUnsettledWorktreeOwner(record)) {
		return true;
	}
	if (isActiveCoderOwner(record)) return true;
	return hasBodyReaderAfterDelivery(record, now);
}

/** Most protected first: selection keeps in this order, pruning deletes in reverse. */
const CLOSED_RETENTION_ORDER = [
	'step-held',
	'young',
	'advisory-held',
	'workflow-held',
	'other',
] as const;
type ClosedRetentionClass = (typeof CLOSED_RETENTION_ORDER)[number];

/**
 * How strongly a CLOSED record of a store with a database is protected (issue
 * #4204). The only place that decides this: both compaction passes and the row
 * pruning use it. The first class that applies wins:
 *
 * - `step-held`: a closeout step can still be replayed. Before `young`, because
 *   the replay reads the bodies that a young summary drops.
 * - `young`: inside {@link TOMBSTONE_MIN_AGE_MS}, or a closeout advisory is out
 *   for delivery; its acknowledgement must still find the record. The age limit
 *   on the lease stops a session that prepares forever and never acknowledges.
 * - `advisory-held`: an unread closeout advisory. Goes before `other` when space
 *   is short but has no guarantee, so a burst of expired messages cannot block
 *   the checkpoint (#4128).
 * - `workflow-held`: a lane of a PR workflow, for {@link CLOSEOUT_HOLD_MS}. An
 *   open review settles its phases from these records and can outlive the 72 h
 *   window; without them it reads as a review that dispatched no lane. By age
 *   and not by an open gate, because an abandoned gate would keep them forever.
 *   No guarantee in a normal pass, like `advisory-held`.
 * - `other`: may be evicted.
 */
function closedRetentionClass(
	record: BackgroundDelegationRecord,
	now: number,
): ClosedRetentionClass {
	if (
		record.closeout &&
		record.terminalResult &&
		now - record.terminalResult.recordedAt < CLOSEOUT_HOLD_MS &&
		hasPendingTerminalCloseout(record)
	) {
		const gate = closeoutRedriveGate(record, now);
		if (gate === 'ready' || gate === 'throttled') return 'step-held';
	}
	const unread = (record.closeoutAdvisories ?? []).filter(
		(entry) =>
			entry.state === 'pending' && now - entry.createdAt < CLOSEOUT_HOLD_MS,
	);
	if (
		now - record.updatedAt < TOMBSTONE_MIN_AGE_MS ||
		unread.some((entry) => (entry.preparation?.leaseExpiresAt ?? 0) > now)
	) {
		return 'young';
	}
	if (unread.length > 0) return 'advisory-held';
	return record.batchId !== undefined &&
		record.mode?.startsWith('swarm-pr-') === true &&
		now - record.updatedAt < CLOSEOUT_HOLD_MS
		? 'workflow-held'
		: 'other';
}

/**
 * Build a closed-record summary: keep every small field consumers gate on
 * (identity, lane coordinates, workspace, worktree, result scalars) and drop
 * only the large bodies — prompt text, taskChangeContext, and the text/error
 * result bodies (their sha256 `digest` is retained and covers the dropped
 * content). An authenticated, bounded final-line PR-review collection receipt is retained
 * because collection projects accepted/rejected retry IDs from that durable
 * metadata after compaction. Structured PR-review result receipts remain
 * authoritative on `result.prReviewResultReceipt`; closed summaries strip the
 * duplicate `terminalResult.result.prReviewResultReceipt` copy to keep the
 * closed-set byte cost bounded, while live records retain the full terminal
 * payload and are already capped by `MAX_CHECKPOINT_RECORDS`.
 * `coderSettlement.observedFiles` is retained: only SETTLED settlements reach
 * summaries (see isCheckpointLiveRecord), and the settled observed-file list is
 * the executed-contract audit artifact — final and never recomputed. Returns
 * null when the summary would not validate; the caller then keeps the full
 * record instead (safety over size).
 */
function buildClosedSummary(
	record: BackgroundDelegationRecord,
): BackgroundDelegationRecord | null {
	const summary: BackgroundDelegationRecord = { ...record };
	delete summary.prompt;
	delete summary.taskChangeContext;
	if (summary.result) {
		summary.result = stripResultBody(record, summary.result);
	}
	if (summary.terminalResult) {
		summary.terminalResult = {
			...summary.terminalResult,
			// `record.result` is the collection projection source and the
			// structured-receipt authority. Retaining the same projection on the
			// nested terminal copy would double the closed-summary checkpoint cost.
			result: dropTerminalResultBody(summary.terminalResult.result),
		};
	}
	const parsed = RecordSchema.safeParse(summary);
	return parsed.success ? (parsed.data as BackgroundDelegationRecord) : null;
}

function stripResultBody(
	record: BackgroundDelegationRecord,
	result: BackgroundDelegationResult,
): BackgroundDelegationResult {
	const { text: _text, error: _error, ...rest } = result;
	const receipt = parsePrReviewCollectionReceiptFooter(record, result);
	const shedMarker = receipt
		? null
		: parsePrReviewCollectionReceiptShedMarker(record, result);
	const receiptText = receipt
		? `${PR_REVIEW_COLLECTION_RECEIPT_PREFIX}${JSON.stringify(receipt)}`
		: shedMarker
			? `${PR_REVIEW_COLLECTION_RECEIPT_SHED_PREFIX}${JSON.stringify(shedMarker)}`
			: undefined;
	return receiptText
		? { ...rest, text: receiptText, outputPreviewChars: receiptText.length }
		: rest;
}

function dropResultBody(
	result: BackgroundDelegationResult,
): BackgroundDelegationResult {
	const {
		text: _text,
		error: _error,
		outputPreviewChars: _preview,
		...rest
	} = result;
	return rest;
}

function dropTerminalResultBody(
	result: BackgroundDelegationResult,
): BackgroundDelegationResult {
	const { prReviewResultReceipt: _receipt, ...rest } = dropResultBody(result);
	return rest;
}

function dropRetainedPrReviewReceipt(
	record: BackgroundDelegationRecord,
): BackgroundDelegationRecord {
	const compact = (
		result: BackgroundDelegationResult,
	): BackgroundDelegationResult => {
		const payload = parsePrReviewCollectionReceiptFooter(record, result);
		if (!payload) {
			const marker = parsePrReviewCollectionReceiptShedMarker(record, result);
			if (!marker) return dropResultBody(result);
			const markerText = `${PR_REVIEW_COLLECTION_RECEIPT_SHED_PREFIX}${JSON.stringify(marker)}`;
			const { text: _text, error: _error, ...rest } = result;
			return {
				...rest,
				text: markerText,
				outputPreviewChars: markerText.length,
			};
		}
		const marker = encodePrReviewCollectionReceiptShedMarker(payload);
		const { text: _text, error: _error, ...rest } = result;
		return { ...rest, text: marker, outputPreviewChars: marker.length };
	};
	return {
		...record,
		...(record.result ? { result: compact(record.result) } : {}),
		...(record.terminalResult
			? {
					terminalResult: {
						...record.terminalResult,
						result: dropTerminalResultBody(record.terminalResult.result),
					},
				}
			: {}),
	};
}

function emptyAudit(): DelegationCheckpointAuditSummary {
	return {
		dispatchCount: 0,
		terminalsByStatus: { completed: 0, error: 0, cancelled: 0, stale: 0 },
		settledCount: 0,
		preservedCount: 0,
		lateTerminalCount: 0,
		compactedTransitionCount: 0,
		compactedRecordCount: 0,
		firstDispatchAt: null,
		lastTerminalAt: null,
		lastCompactionAt: 0,
	};
}

function terminalEventStatusOf(
	record: BackgroundDelegationRecord,
): 'completed' | 'error' | 'cancelled' | 'rejected' | 'stale' | null {
	if (record.terminalResult) {
		return record.terminalResult.status;
	}
	if (
		record.status === 'completed' ||
		record.status === 'error' ||
		record.status === 'cancelled' ||
		record.status === 'rejected' ||
		record.status === 'stale'
	) {
		return record.status;
	}
	// `consumed` is a post-terminal ingestion transition; the originating
	// terminal was counted when it was first observed.
	return null;
}

/**
 * The audit schema accepts only nonnegative safe integers, the row schema every
 * finite number: one odd record must not stop every checkpoint (issue #4204).
 */
function auditTimestamp(value: number): number {
	return Math.min(Math.max(Math.trunc(value), 0), Number.MAX_SAFE_INTEGER);
}

function mergeCheckpointAudit(
	previous: DelegationCheckpointAuditSummary | null,
	previousCheckpoint: BackgroundDelegationCheckpoint | null,
	folded: BackgroundDelegationRecord[],
	healthLateTerminals: number,
	retiredLineCount: number,
	newlySummarizedCount: number,
	now: number,
): DelegationCheckpointAuditSummary {
	const prev = previous ?? emptyAudit();
	const prevById = new Map<string, BackgroundDelegationRecord>();
	if (previousCheckpoint) {
		for (const record of previousCheckpoint.records) {
			prevById.set(record.correlationId, record);
		}
		for (const summary of previousCheckpoint.closed) {
			prevById.set(summary.correlationId, summary);
		}
	}
	const audit: DelegationCheckpointAuditSummary = {
		dispatchCount: prev.dispatchCount,
		terminalsByStatus: { ...prev.terminalsByStatus },
		settledCount: prev.settledCount,
		preservedCount: prev.preservedCount,
		lateTerminalCount: Math.max(prev.lateTerminalCount, healthLateTerminals),
		compactedTransitionCount: capCounter(
			prev.compactedTransitionCount,
			retiredLineCount,
		),
		compactedRecordCount: capCounter(
			prev.compactedRecordCount,
			newlySummarizedCount,
		),
		firstDispatchAt: prev.firstDispatchAt,
		lastTerminalAt: prev.lastTerminalAt,
		lastCompactionAt: now,
	};
	let minCreated = Number.POSITIVE_INFINITY;
	let maxTerminal = 0;
	for (const record of folded) {
		const prevRecord = prevById.get(record.correlationId);
		if (!prevRecord) {
			audit.dispatchCount += 1;
		}
		// Lifetime counters: a terminal/settled/preserved observation counts
		// exactly once — when this correlation's status first differs from its
		// previous epoch snapshot. Completed→consumed transitions keep the
		// originating terminal status via terminalResult, so they never
		// double-count.
		const terminalStatus = terminalEventStatusOf(record);
		if (terminalStatus) {
			const prevStatus = prevRecord ? terminalEventStatusOf(prevRecord) : null;
			if (prevStatus !== terminalStatus) {
				if (terminalStatus !== 'rejected') {
					audit.terminalsByStatus[terminalStatus] += 1;
				}
			}
			maxTerminal = Math.max(
				maxTerminal,
				record.terminalResult?.recordedAt ?? record.completedAt ?? 0,
			);
		}
		if (
			record.coderSettlement?.state === 'settled' &&
			prevRecord?.coderSettlement?.state !== 'settled'
		) {
			audit.settledCount += 1;
		}
		if (
			record.coderSettlement?.state === 'preserved' &&
			prevRecord?.coderSettlement?.state !== 'preserved'
		) {
			audit.preservedCount += 1;
		}
		minCreated = Math.min(minCreated, record.createdAt);
	}
	audit.firstDispatchAt = Number.isFinite(minCreated)
		? auditTimestamp(
				Math.min(prev.firstDispatchAt ?? Number.POSITIVE_INFINITY, minCreated),
			)
		: prev.firstDispatchAt;
	audit.lastTerminalAt =
		auditTimestamp(Math.max(prev.lastTerminalAt ?? 0, maxTerminal)) || null;
	return audit;
}

/** Clamp a monotonic counter at MAX_SAFE_INTEGER (operator-facing saturation). */
function capCounter(previous: number, delta: number): number {
	return Number.isSafeInteger(previous + delta)
		? previous + delta
		: Number.MAX_SAFE_INTEGER;
}

export interface CompactBackgroundDelegationsResult {
	status: 'compacted' | 'skipped' | 'uncertain';
	reason?: string;
	sequence?: number;
	tailBytes?: number;
	checkpointBytes?: number;
}

/**
 * Keep the SQLite authority aligned with the bounded checkpoint projection.
 * Compaction is a state replacement, so leaving full transcript rows behind
 * would make every subsequent read resurrect the data the checkpoint shed.
 * The row replacement/deletion is one coordination transaction. `revisions` is
 * the snapshot that `retained` was selected from: a row that is new or changed
 * since then was never judged, so the whole transaction aborts.
 */
function synchronizeCoordinationAfterCompaction(
	directory: string,
	retained: readonly BackgroundDelegationRecord[],
	revisions: ReadonlyMap<string, number>,
): void {
	if (!projectDbExists(directory)) return;
	const retainedById = new Map(
		retained.map((record) => [record.correlationId, record]),
	);
	withCoordinationTransaction(directory, () => {
		const rows = listCoordinationStates(
			directory,
			DELEGATION_COORDINATION_NAMESPACE,
			MAX_COORDINATION_STATE_LIST_ROWS,
		);
		if (rows.length >= MAX_COORDINATION_STATE_LIST_ROWS) {
			throw new Error(
				`delegation coordination read reached its ${MAX_COORDINATION_STATE_LIST_ROWS}-row safety bound`,
			);
		}
		for (const row of rows) {
			if (revisions.get(row.entityKey) !== row.revision) {
				throw new Error(
					`delegation coordination row ${row.entityKey} changed after the compaction snapshot`,
				);
			}
			const record = retainedById.get(row.entityKey);
			if (!record) {
				if (
					!deleteCoordinationStateWithinTransaction(
						directory,
						DELEGATION_COORDINATION_NAMESPACE,
						row.entityKey,
						row.revision,
					)
				) {
					throw new Error(
						`coordination compaction delete lost a concurrent update for ${row.entityKey}`,
					);
				}
				continue;
			}
			const current = RecordSchema.safeParse(JSON.parse(row.payload));
			if (!current.success) {
				throw new Error(
					`delegation coordination row failed schema validation for ${row.entityKey}`,
				);
			}
			if (isDeepStrictEqual(current.data, record)) continue;
			const result = getProjectDb(directory).run(
				`UPDATE coordination_state
				 SET revision = ?, generation = ?, status = ?, payload = ?, updated_at = ?
				 WHERE namespace = ? AND entity_key = ? AND revision = ?`,
				[
					row.revision + 1,
					Math.max(record.generation ?? 1, 1),
					record.status,
					JSON.stringify(record),
					new Date().toISOString(),
					DELEGATION_COORDINATION_NAMESPACE,
					row.entityKey,
					row.revision,
				],
			);
			if (result.changes !== 1) {
				throw new Error(
					`coordination compaction update lost a concurrent update for ${row.entityKey}`,
				);
			}
		}
	});
}

/**
 * Compact the delegation ledger: checkpoint the folded authoritative state,
 * publish it via the manifest, and roll the ledger to the post-cut tail. A store
 * with a database whose records do not fit is cleaned without a checkpoint.
 * Runs under the store lock (issue #2034 requirement 1).
 */
export async function compactBackgroundDelegations(
	directory: string,
	options: { force?: boolean } = {},
): Promise<CompactBackgroundDelegationsResult> {
	try {
		let outcome: CompactBackgroundDelegationsResult = {
			status: 'skipped',
			reason: 'not attempted',
		};
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				outcome = compactDelegationsLocked(directory, options);
			},
		);
		return outcome;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logger.warn(`[background] compactBackgroundDelegations failed: ${message}`);
		return { status: 'uncertain', reason: message };
	}
}

/** Missing and empty files have none; a file that cannot be examined counts. */
function storeFileHasContent(filePath: string): boolean {
	try {
		return fs.statSync(filePath).size > 0;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== 'ENOENT';
	}
}

function compactDelegationsLocked(
	directory: string,
	// `afterOverBudget`: the last pass was over budget, so a ledger below the
	// high-water mark is a reason to try the checkpoint again, not to return.
	// `atRowLimit`: a new delegation was refused although the clean-up keeps at
	// most 2,048 closed rows. So at least 2,048 rows are live, and with the refused
	// one they fit in no checkpoint: only the pass without a checkpoint helps.
	options: {
		force?: boolean;
		afterOverBudget?: boolean;
		atRowLimit?: boolean;
	},
): CompactBackgroundDelegationsResult {
	const hasAuthority = projectDbExists(directory);
	const snapshot = hasAuthority
		? coordinationRowsToDelegations(directory)
		: null;
	const authoritative = snapshot?.records ?? null;
	const revisions = snapshot?.revisions ?? new Map<string, number>();
	const manifestRead = hasAuthority ? readDelegationManifest(directory) : null;
	const checkpointRead = hasAuthority
		? readDelegationCheckpoint(directory)
		: null;
	const manifest =
		manifestRead?.kind === 'ok' &&
		sameProjectRoot(manifestRead.manifest.rootPath, directory)
			? manifestRead.manifest
			: null;
	const existingCheckpoint =
		checkpointRead?.kind === 'ok' &&
		sameProjectRoot(checkpointRead.checkpoint.rootPath, directory)
			? checkpointRead.checkpoint
			: null;
	if (hasAuthority && authoritative === null) {
		// A present SQLite database whose rows cannot be read is an unknown
		// authority state.  Falling back to the legacy ledger here could compact
		// stale data and overwrite a newer transaction, so fail closed.
		const reason =
			'SQLite delegation coordination authority is unreadable; refusing legacy compaction fallback';
		recordLedgerUncertainty(directory, reason, 'compaction');
		return { status: 'uncertain', reason };
	}
	if (
		authoritative?.length === 0 &&
		[
			storePath(directory),
			checkpointPath(directory),
			manifestPath(directory),
		].some(storeFileHasContent)
	) {
		// Not imported yet: the files hold the records, and a checkpoint of the
		// empty namespace would replace them.
		return {
			status: 'skipped',
			reason:
				'the database has no delegation rows yet, but the store files have content',
		};
	}
	const load: LedgerLoad = hasAuthority
		? {
				status: 'ok',
				mode: 'legacy',
				records: new Map(
					(authoritative ?? []).map((record) => [record.correlationId, record]),
				),
				manifest,
				checkpoint: existingCheckpoint,
			}
		: loadFoldedState(directory, { strict: false });
	if (load.status === 'uncertain') {
		recordLedgerUncertainty(
			directory,
			load.reason,
			'compaction',
			load.repairHint,
		);
		return { status: 'uncertain', reason: load.reason };
	}

	let ledgerBytes: Buffer;
	try {
		ledgerBytes = fs.readFileSync(storePath(directory));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
			return { status: 'skipped', reason: 'no ledger to compact' };
		}
		return {
			status: 'uncertain',
			reason: err instanceof Error ? err.message : String(err),
		};
	}
	if (
		ledgerBytes.length <= DELEGATION_COMPACTION_HIGH_WATER_BYTES &&
		!options.force &&
		!options.afterOverBudget &&
		!options.atRowLimit
	) {
		return {
			status: 'skipped',
			reason: 'ledger below the compaction high-water mark',
		};
	}
	const cutLedgerBytes = ledgerBytes.length;
	const retiredLineCount = countCompleteLines(ledgerBytes);

	const now = Date.now();
	const folded = [...load.records.values()];
	const live: BackgroundDelegationRecord[] = [];
	const closedCandidates: ClosedCandidate[] = [];
	for (const record of folded) {
		if (isCheckpointLiveRecord(record, now)) {
			live.push(record);
			continue;
		}
		const retention = hasAuthority
			? _internals.closedRetentionClass(record, now)
			: null;
		closedCandidates.push({
			retention,
			entry:
				retention === 'step-held'
					? record
					: (buildClosedSummary(record) ?? record),
		});
	}
	const compactOverBudget = (cause: string) =>
		compactWithoutCheckpointLocked(directory, {
			cause,
			folded,
			live,
			closedCandidates,
			revisions,
			ledgerBytes: ledgerBytes.length,
			now,
		});
	if (live.length + (options.atRowLimit ? 1 : 0) > MAX_CHECKPOINT_RECORDS) {
		if (hasAuthority) {
			return compactOverBudget(
				`${live.length} live records${
					options.atRowLimit ? ' and a refused new one' : ''
				}, at most ${MAX_CHECKPOINT_RECORDS} fit`,
			);
		}
		recordLedgerUncertainty(
			directory,
			`checkpoint live-record budget exceeded (${live.length} > ${MAX_CHECKPOINT_RECORDS}); compaction skipped`,
			'compaction',
		);
		return {
			status: 'skipped',
			reason: `live record count ${live.length} exceeds the checkpoint budget ${MAX_CHECKPOINT_RECORDS}`,
		};
	}

	// Byte-budget retention: by retention class (only with a database), then
	// newest-first. Step-held records and young summaries are never evicted.
	closedCandidates.sort(
		(a, b) =>
			retentionRank(a) - retentionRank(b) ||
			b.entry.updatedAt - a.entry.updatedAt,
	);
	const baseOverhead = Buffer.byteLength(
		JSON.stringify({
			schemaVersion: 1,
			sequence: 1,
			writerId: WRITER_ID,
			rootPath: path.resolve(directory),
			createdAt: now,
			cutLedgerBytes,
			cutLedgerDigest: sha256Hex(ledgerBytes),
			records: live,
			closed: [],
			audit: emptyAudit(),
			payloadChecksum: '0'.repeat(64),
		}),
		'utf-8',
	);
	let used = baseOverhead;
	const selectionBudget =
		MAX_CHECKPOINT_BYTES - CHECKPOINT_SELECTION_RESERVE_BYTES;
	const keptClosed: BackgroundDelegationRecord[] = [];
	let evicted = 0;
	for (const { entry, retention } of closedCandidates) {
		let retainedEntry = entry;
		let cost = Buffer.byteLength(JSON.stringify(retainedEntry), 'utf-8') + 1;
		if (used + cost > selectionBudget) {
			const young =
				retention === null
					? now - entry.updatedAt < TOMBSTONE_MIN_AGE_MS
					: retention === 'young';
			if (young) {
				retainedEntry = dropRetainedPrReviewReceipt(entry);
				cost = Buffer.byteLength(JSON.stringify(retainedEntry), 'utf-8') + 1;
				if (used + cost <= selectionBudget) {
					used += cost;
					keptClosed.push(retainedEntry);
					continue;
				}
			}
			if (hasAuthority && (young || retention === 'step-held')) {
				return compactOverBudget(
					`live, step-held and young closed records need more than the ${selectionBudget}-byte selection budget`,
				);
			}
			if (young) {
				recordLedgerUncertainty(
					directory,
					'checkpoint byte budget would evict a young closed summary; compaction skipped',
					'compaction',
				);
				return {
					status: 'skipped',
					reason: 'checkpoint byte budget would evict a young closed summary',
				};
			}
			evicted += 1;
			continue;
		}
		used += cost;
		keptClosed.push(retainedEntry);
	}

	const sequence =
		Math.max(load.manifest?.sequence ?? 0, load.checkpoint?.sequence ?? 0, 0) +
		1;
	let healthLateTerminals = 0;
	try {
		const artifact = readDelegationHealthArtifact(directory);
		healthLateTerminals = artifact?.counts.lateTerminals ?? 0;
	} catch {
		healthLateTerminals = 0;
	}
	const previousClosedIds = new Set(
		(load.checkpoint?.closed ?? []).map((entry) => entry.correlationId),
	);
	const newlySummarized = keptClosed.filter(
		(entry) => !previousClosedIds.has(entry.correlationId),
	).length;
	const audit = mergeCheckpointAudit(
		load.checkpoint?.audit ?? null,
		load.checkpoint,
		folded,
		healthLateTerminals,
		retiredLineCount,
		newlySummarized + evicted,
		now,
	);

	const checkpointCandidate: BackgroundDelegationCheckpoint = {
		schemaVersion: 1,
		sequence,
		writerId: WRITER_ID,
		rootPath: path.resolve(directory),
		createdAt: now,
		cutLedgerBytes,
		cutLedgerDigest: sha256Hex(ledgerBytes),
		records: live,
		closed: keptClosed,
		audit,
		payloadChecksum: '0'.repeat(64),
	};
	// Normalize through the same strict schema recovery uses before hashing.
	// Otherwise an optional `undefined` or future schema projection difference
	// can serialize successfully but hash differently after reload.
	const normalizedCheckpoint = CheckpointSchema.safeParse(checkpointCandidate);
	if (!normalizedCheckpoint.success) {
		recordLedgerUncertainty(
			directory,
			'generated checkpoint failed schema normalization; compaction skipped',
			'compaction',
		);
		return {
			status: 'skipped',
			reason: 'generated checkpoint failed schema normalization',
		};
	}
	const checkpoint =
		normalizedCheckpoint.data as BackgroundDelegationCheckpoint;
	checkpoint.payloadChecksum = checkpointPayloadChecksum(checkpoint);
	const checkpointJson = `${JSON.stringify(checkpoint)}\n`;
	if (Buffer.byteLength(checkpointJson, 'utf-8') > MAX_CHECKPOINT_BYTES) {
		if (hasAuthority) {
			return compactOverBudget(
				`the serialized checkpoint needs more than ${MAX_CHECKPOINT_BYTES} bytes`,
			);
		}
		recordLedgerUncertainty(
			directory,
			'serialized checkpoint exceeds the byte budget; compaction skipped',
			'compaction',
		);
		return {
			status: 'skipped',
			reason: 'serialized checkpoint exceeds the byte budget',
		};
	}

	// Publication order: checkpoint → manifest → rolled tail, each an atomic
	// durable rename. The manifest is the publication point. Every crash window
	// is covered: before the manifest, readers ignore the checkpoint and fold
	// the intact (unrolled) ledger; after the manifest, recovery folds the
	// checkpoint plus the verified post-cut suffix (unrolled crash window) or
	// the rolled tail — both interpretations converge on the same state.
	writeDurableFileSync(checkpointPath(directory), checkpointJson);
	writeDurableFileSync(
		manifestPath(directory),
		`${JSON.stringify({
			schemaVersion: 1,
			sequence,
			checkpointChecksum: checkpoint.payloadChecksum,
			writerId: WRITER_ID,
			rootPath: checkpoint.rootPath,
			updatedAt: now,
		})}\n`,
	);

	let currentSize: number;
	try {
		currentSize = fs.statSync(storePath(directory)).size;
	} catch (err) {
		return {
			status: 'uncertain',
			reason: `ledger vanished during compaction: ${
				err instanceof Error ? err.message : String(err)
			}`,
		};
	}
	if (currentSize < cutLedgerBytes) {
		// Foreign interference or another roller finished first. The published
		// checkpoint + manifest remain valid: recovery folds the whole (now
		// smaller) ledger as the tail with the update-time merge.
		return {
			status: 'skipped',
			reason: 'ledger shrank during compaction; checkpoint published unrolled',
		};
	}
	const tailContent =
		currentSize > cutLedgerBytes
			? readLedgerRegion(
					directory,
					cutLedgerBytes,
					currentSize - cutLedgerBytes,
				)
			: Buffer.alloc(0);
	writeDurableFileSync(storePath(directory), tailContent);
	try {
		synchronizeCoordinationAfterCompaction(
			directory,
			[...live, ...keptClosed],
			revisions,
		);
	} catch (error) {
		const reason = `coordination authority could not be synchronized after compaction: ${
			error instanceof Error ? error.message : String(error)
		}`;
		recordLedgerUncertainty(directory, reason, 'compaction');
		return { status: 'uncertain', reason };
	}
	overBudgetPassMemo.delete(canonicalRootKeyFresh(directory));
	recordRemovedDelegations(directory, {
		removedRecords: evicted,
		keptLive: live.length,
		keptClosed: keptClosed.length,
		checkpointPublished: true,
		ledgerBytes: tailContent.length,
	});

	try {
		const signal = readDelegationHealthArtifact(directory)?.lastUncertainty;
		writeDelegationHealthArtifact(directory, {
			ledger: ledgerHealthSection(directory, tailContent.length),
			...(signal?.source === 'compaction' &&
			signal.reason.startsWith(OVER_BUDGET_SIGNAL)
				? { lastUncertainty: null }
				: {}),
			checkpoint: {
				sequence,
				createdAt: now,
				liveRecords: live.length,
				closedSummaries: keptClosed.length,
				bytes: Buffer.byteLength(checkpointJson, 'utf-8'),
				audit,
			},
			counts: delegationHealthCounts(folded, audit.lateTerminalCount),
		});
	} catch {
		// observation sink must never fail the compaction
	}

	return {
		status: 'compacted',
		sequence,
		tailBytes: tailContent.length,
		checkpointBytes: Buffer.byteLength(checkpointJson, 'utf-8'),
	};
}

interface ClosedCandidate {
	/** Null without a database, where only the 72 h window protects. */
	retention: ClosedRetentionClass | null;
	/** The closed summary, or the full record while it is step-held. */
	entry: BackgroundDelegationRecord;
}

function retentionRank({ retention }: ClosedCandidate): number {
	return retention === null ? 0 : CLOSED_RETENTION_ORDER.indexOf(retention);
}

/**
 * The durable record of what a pass removed: the health artifact keeps only the
 * last pass (issue #4204). Counts only, no ids. An observation, so a failure
 * must not fail the pass.
 */
function recordRemovedDelegations(
	directory: string,
	counts: {
		removedRecords: number;
		keptLive: number;
		keptClosed: number;
		checkpointPublished: boolean;
		ledgerBytes: number;
	},
): void {
	if (counts.removedRecords === 0) return;
	try {
		appendCoreEventSync(directory, {
			type: 'background_delegations_removed',
			timestamp: new Date().toISOString(),
			...counts,
		});
	} catch (error) {
		logger.warn(
			`[background] the removal of ${counts.removedRecords} delegation records was not recorded: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
}

function ledgerHealthSection(
	directory: string,
	bytes: number,
): DelegationLedgerHealth['ledger'] {
	const limitBytes = recoveryLedgerLimitBytes(directory);
	return {
		bytes,
		limitBytes,
		pressurePct: Math.min(100, Math.round((bytes / limitBytes) * 1000) / 10),
		band:
			bytes > limitBytes
				? 'fail-closed'
				: bytes > DELEGATION_COMPACTION_HIGH_WATER_BYTES
					? 'compact-overdue'
					: bytes > DELEGATION_COMPACTION_LOW_WATER_BYTES
						? 'nominal'
						: 'ok',
	};
}

function delegationHealthCounts(
	folded: readonly BackgroundDelegationRecord[],
	lateTerminals: number,
): DelegationLedgerHealth['counts'] {
	return {
		activeOwners: folded.filter((record) => isActiveCoderOwner(record)).length,
		pendingAdvisories: folded.filter(
			(record) => record.advisoryInbox?.state === 'pending',
		).length,
		lateTerminals,
		orphanWorktreeOwners: folded.filter(isUnsettledWorktreeOwner).length,
	};
}

/**
 * Start of every signal of an over-budget pass, completed or failed. A later
 * normal checkpoint recognizes (and clears) the signal by this text.
 */
const OVER_BUDGET_SIGNAL = 'delegation records exceed the checkpoint budget';

/**
 * Over-budget pass (issue #4204): the database is the authority, but the records
 * that must stay do not fit in one checkpoint. Clean the rows anyway and keep
 * the ledger as their full projection. No byte limit stops the pass; strict
 * recovery reads at most {@link MAX_RECOVERY_PROJECTION_BYTES}.
 *
 * Write order: the files ({@link replaceStoreFilesWithProjectionLocked}), then
 * the rows, when the ledger is complete.
 */
function compactWithoutCheckpointLocked(
	directory: string,
	input: {
		cause: string;
		folded: readonly BackgroundDelegationRecord[];
		live: readonly BackgroundDelegationRecord[];
		closedCandidates: readonly ClosedCandidate[];
		revisions: ReadonlyMap<string, number>;
		ledgerBytes: number;
		now: number;
	},
): CompactBackgroundDelegationsResult {
	const { folded, live, now } = input;
	// Before the first write, so that a pass that fails is throttled too.
	noteOverBudgetPass(directory, [input.ledgerBytes], now);
	const keptById = new Map(
		live.map((record) => [record.correlationId, record]),
	);
	for (const { entry, retention } of input.closedCandidates) {
		if (retention !== 'other') keptById.set(entry.correlationId, entry);
	}
	const retained = folded.flatMap(
		(record) => keptById.get(record.correlationId) ?? [],
	);
	const signal = `${OVER_BUDGET_SIGNAL}: ${input.cause}`;
	let bytes = input.ledgerBytes;
	try {
		const unchanged = isDeepStrictEqual(retained, folded);
		// The ledger too: a write since the last read is only in the rows.
		const nothingToWrite =
			unchanged &&
			!fs.existsSync(manifestPath(directory)) &&
			fs.existsSync(projectionMarkerPath(storePath(directory))) &&
			delegationShadowMatches(directory, folded);
		if (!nothingToWrite) {
			const ledger = delegationProjectionText(retained);
			// Before the write, for the note about a pass that fails after it.
			bytes = Buffer.byteLength(ledger, 'utf-8');
			replaceStoreFilesWithProjectionLocked(directory, ledger);
			synchronizeCoordinationAfterCompaction(
				directory,
				retained,
				input.revisions,
			);
			// This rewrite of the same records is not a change that starts a pass.
			if (unchanged) noteOverBudgetPass(directory, [bytes], now);
		}
	} catch (error) {
		// The next ordinary read can write the old ledger back. Neither size is
		// then a change that starts a new pass.
		noteOverBudgetPass(directory, [input.ledgerBytes, bytes], now);
		const reason = boundedCompactionReason(
			`${signal}; the pass failed: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		try {
			writeDelegationHealthArtifact(directory, {
				// The pass can fail after it removed the file.
				...(fs.existsSync(checkpointPath(directory))
					? {}
					: { checkpoint: null }),
				uncertainty: { reason, at: now, source: 'compaction' },
			});
		} catch {
			// observation sink must never fail the compaction
		}
		return { status: 'uncertain', reason };
	}

	recordRemovedDelegations(directory, {
		removedRecords: folded.length - retained.length,
		keptLive: live.length,
		keptClosed: retained.length - live.length,
		checkpointPublished: false,
		ledgerBytes: bytes,
	});
	const reason = boundedCompactionReason(
		`${signal}; no checkpoint is published; ${live.length} live and ${
			retained.length - live.length
		} closed records kept, ${folded.length - retained.length} removed; ledger ${bytes} bytes${
			bytes > MAX_RECOVERY_PROJECTION_BYTES
				? `, over the ${MAX_RECOVERY_PROJECTION_BYTES}-byte recovery bound: if the database is lost, strict recovery from the ledger refuses`
				: ''
		}`,
	);
	try {
		writeDelegationHealthArtifact(directory, {
			ledger: ledgerHealthSection(directory, bytes),
			checkpoint: null,
			counts: delegationHealthCounts(
				folded,
				readDelegationHealthArtifact(directory)?.counts.lateTerminals ?? 0,
			),
			uncertainty: { reason, at: now, source: 'compaction' },
		});
	} catch {
		// observation sink must never fail the compaction
	}
	return { status: 'compacted', reason, tailBytes: bytes };
}

/**
 * Half of the 60 s that the clean stage has, so that the files after `swarm.db`
 * are still removed. At the row limit one maintenance was measured to hold the
 * store lock for up to 22 s. Several in a row, or an operator override, can hold
 * it longer: close then keeps the database, and the next close tries again.
 */
const DATABASE_REMOVAL_LOCK_TIMEOUT_MS = 30_000;

/**
 * For `/swarm close`, which deletes the database (issue #4204). A write changes
 * only the rows, so the ledger can be behind them, and after the deletion it is
 * the only copy. Write it from the rows, remove a checkpoint and a manifest
 * beside it (recovery would then read only the last 4 MiB), and run
 * `removeDatabase` under the same store lock, so that no write is lost between:
 * every write takes this lock. An ordinary read does not. When it found an old
 * ledger it writes a new one, and `writeProjectionAfterRead` keeps that from
 * replacing the ledger after the removal.
 *
 * Rejects before `removeDatabase` when the rows cannot all be read, or when the
 * ledger cannot be written or would be too large to recover from: the caller
 * must then keep the database. Without delegation rows the files stay as they
 * are, because they can hold records that are not imported yet.
 *
 * The next import of the ledger is one synchronous step, near 64 MiB of some
 * seconds. The first write does it, or a read that finds a new database, or the
 * maintenance at start-up.
 */
export async function removeDatabaseAfterDelegationRefresh(
	directory: string,
	removeDatabase: () => Promise<void>,
): Promise<void> {
	await withEvidenceLock(
		directory,
		BACKGROUND_DELEGATIONS_FILE,
		STORE_LOCK_AGENT,
		STORE_LOCK_TASK,
		async () => {
			if (projectDbExists(directory)) refreshLedgerFromRowsLocked(directory);
			await removeDatabase();
		},
		DATABASE_REMOVAL_LOCK_TIMEOUT_MS,
	);
}

/**
 * Write the ledger again after a read, which holds no lock. `/swarm close` can
 * refresh the ledger and remove the database after the read of the rows. The
 * ledger is then newer than `records` and the only copy, so do not touch a file:
 * returns false. The check comes directly before the renames, which is as near
 * as a writer without the lock can put it; a removal between the check and the
 * renames is not excluded.
 */
function writeProjectionAfterRead(
	directory: string,
	records: readonly BackgroundDelegationRecord[],
	checkpointFiles: readonly string[],
): boolean {
	try {
		writeDelegationShadowProjection(
			directory,
			delegationProjectionText(records),
			() => {
				if (!projectDbExists(directory)) {
					throw new Error('the database was removed after the read');
				}
				for (const file of [storePath(directory), ...checkpointFiles]) {
					archiveShadowFileBestEffort(file);
				}
			},
		);
		return true;
	} catch (error) {
		if (projectDbExists(directory)) throw error;
		return false;
	}
}

function refreshLedgerFromRowsLocked(directory: string): void {
	// Strict: a row that a lenient read skips would be lost with the database.
	const { records } = coordinationRowsToDelegations(directory);
	if (records === null) {
		throw new Error('the delegation rows of the database could not be read');
	}
	if (records.length === 0) return;
	const ledger = delegationProjectionText(records);
	const bytes = Buffer.byteLength(ledger, 'utf-8');
	if (bytes > _internals.maxProjectionBytes) {
		throw new Error(
			`the delegation records need ${bytes} bytes, and recovery reads at most ${_internals.maxProjectionBytes}`,
		);
	}
	replaceStoreFilesWithProjectionLocked(directory, ledger);
	try {
		writeDelegationHealthArtifact(directory, {
			ledger: ledgerHealthSection(directory, bytes),
			checkpoint: null,
		});
	} catch {
		// observation sink must never fail the refresh
	}
}

/** The health artifact rejects a longer reason, and the signal would be lost. */
function boundedCompactionReason(reason: string): string {
	return reason.slice(0, 1_000);
}

/** Repeat an over-budget pass only after this much ledger change or time. */
const OVER_BUDGET_REPASS_BYTES = 256 * 1024;
const OVER_BUDGET_REPASS_INTERVAL_MS = 10 * 60_000;
const MAX_TRACKED_OVER_BUDGET_ROOTS = 32;
/** Last over-budget pass per canonical root, least recent first (FIFO bound). */
const overBudgetPassMemo = new Map<
	string,
	{ ledgerBytes: readonly number[]; at: number }
>();

function noteOverBudgetPass(
	directory: string,
	ledgerBytes: readonly number[],
	at: number,
): void {
	const key = canonicalRootKeyFresh(directory);
	overBudgetPassMemo.delete(key);
	if (overBudgetPassMemo.size >= MAX_TRACKED_OVER_BUDGET_ROOTS) {
		const oldest = overBudgetPassMemo.keys().next().value;
		if (oldest !== undefined) overBudgetPassMemo.delete(oldest);
	}
	overBudgetPassMemo.set(key, { ledgerBytes, at });
}

function countCompleteLines(buffer: Buffer): number {
	let count = 0;
	for (const byte of buffer) {
		if (byte === 0x0a) count += 1;
	}
	return count;
}

/**
 * Lazy post-append maintenance (callers hold the store lock). Fails open: the
 * append has already landed, so a compaction failure must not fail the write.
 *
 * While the last pass was over budget, size and time decide instead of the
 * high-water mark: otherwise a store that stays over budget would run a full
 * pass on every mutation, and one that shrank would never publish again.
 *
 * `atRowLimit`: called for a new delegation that was refused, so nothing was
 * appended. Without a memo a small ledger is then no reason to wait.
 */
function maybeCompactDelegationsLocked(
	directory: string,
	atRowLimit = false,
): void {
	try {
		const { size } = fs.statSync(storePath(directory));
		const last = overBudgetPassMemo.get(canonicalRootKeyFresh(directory));
		if (last) {
			// Absolute differences: the clock can move back.
			if (
				last.ledgerBytes.some(
					(bytes) => Math.abs(size - bytes) < OVER_BUDGET_REPASS_BYTES,
				) &&
				Math.abs(Date.now() - last.at) < OVER_BUDGET_REPASS_INTERVAL_MS
			) {
				return;
			}
			// Also throttles a normal pass that fails; a checkpoint clears it.
			noteOverBudgetPass(directory, [size], Date.now());
		} else if (!atRowLimit && size <= DELEGATION_COMPACTION_HIGH_WATER_BYTES) {
			return;
		}
		const outcome = compactDelegationsLocked(directory, {
			afterOverBudget: last !== undefined,
			atRowLimit,
		});
		if (outcome.status === 'uncertain') {
			logger.warn(
				`[background] post-append compaction skipped: ${outcome.reason}`,
			);
		}
	} catch (err) {
		logger.warn(
			`[background] post-append compaction check failed: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
}

/** Monotonic clock: a system clock that moves back cannot extend a sweep. */
function lockedSweepBudgetSpent(startedAt: number): boolean {
	return performance.now() - startedAt >= _internals.lockedSweepBudgetMs;
}

function ensureSwarmDir(directory: string): void {
	fs.mkdirSync(path.resolve(directory, '.swarm'), { recursive: true });
}

/**
 * Bounded retry budget for advisory delegation reads (issue #2511): after a
 * first uncertain attempt the reader waits this long and re-attempts exactly
 * once, so the total budget stays at two attempts plus at most this delay
 * (~25 ms beyond a single read). Retry state is per-invocation only.
 */
export const DELEGATION_READ_RETRY_DELAY_MS = 25;

const MAX_TRACKED_DELEGATION_READ_UNCERTAIN_ROOTS = 32;
const DELEGATION_READ_UNCERTAIN_EMIT_COOLDOWN_MS = 60_000;
const delegationReadUncertainEmitAtByRoot = new Map<string, number>();
const delegationReadUncertainEmitOrder: string[] = [];

/**
 * Epistemic advisory-read result (issue #2511). `ok` covers both a loaded and
 * a healthy-empty store (empty `records` is a KNOWN-absent answer); `uncertain`
 * means the authoritative state could not be established — never read as
 * absence. Mirrors `RecoveryOwnershipScanResult` and the #2199
 * `readTaskEvidenceState` discriminated-reader precedent.
 */
export type DelegationReadOutcome =
	| {
			status: 'ok';
			records: BackgroundDelegationRecord[];
			source:
				| 'coordination'
				| 'legacy-ledger'
				| 'checkpoint+tail'
				| 'checkpoint+ledger-suffix';
			/**
			 * Coordination rows whose payload failed schema validation and was
			 * skipped by the lenient advisory read (bounded). Present only when
			 * the read is partial: writes and destructive cleanup stay
			 * fail-closed on these rows until the drift is repaired.
			 */
			skippedCoordinationRows?: string[];
	  }
	| {
			status: 'uncertain';
			reason: string;
			source: 'coordination-import' | 'coordination-read' | 'fold';
			repairHint?: string;
			attempts: number;
	  };

// Reason strings may embed raw fs/JSON error text from the store; bound them
// before they reach telemetry payloads, health artifacts, and BLOCKED
// operator messages (review P-004).
const DELEGATION_READ_REASON_MAX_CHARS = 200;

function readDelegationLoadAttempt(directory: string): DelegationReadOutcome {
	// The ordinary advisory read is LENIENT towards schema-drifted
	// coordination rows: one drifted row (a writer from a newer plugin release
	// whose vocabulary the current reader lacks) must not make every status
	// and count view report global uncertainty. Skipped rows are surfaced on
	// the ok outcome and durably via the health artifact; write and
	// destructive-cleanup paths keep their strict reads.
	const refusal: { repairHint?: string } = {};
	const importState = ensureDelegationCoordinationImported(directory, false, {
		lenientSchemaSkips: true,
		refusal,
	});
	if (importState === 'uncertain') {
		return {
			status: 'uncertain',
			reason: 'background delegation coordination state is uncertain',
			source: 'coordination-import',
			attempts: 1,
			...(refusal.repairHint ? { repairHint: refusal.repairHint } : {}),
		};
	}
	if (importState === 'ready') {
		const coordination = coordinationRowsToDelegations(directory, {
			lenientSchemaSkips: true,
		});
		if (coordination.records !== null) {
			return {
				status: 'ok',
				records: coordination.records,
				source: 'coordination',
				...(coordination.skippedEntityKeys.length > 0
					? { skippedCoordinationRows: coordination.skippedEntityKeys }
					: {}),
			};
		}
		// A ready SQLite authority that cannot be read (including the bounded
		// pagination ceiling) is uncertainty, never a fall back to a possibly
		// stale legacy projection (issue #2511; mirrors the strict reader).
		return {
			status: 'uncertain',
			reason:
				'background delegation coordination state is unreadable or over-bound',
			source: 'coordination-read',
			attempts: 1,
		};
	}
	const load = loadFoldedState(directory, { strict: false });
	if (load.status === 'uncertain') {
		return {
			status: 'uncertain',
			// The fold reader embeds raw fs/JSON error text; bound it before the
			// reason reaches telemetry payloads, health artifacts, and BLOCKED
			// operator messages (review P-004).
			reason: `background delegation store is unreadable: ${load.reason.slice(0, DELEGATION_READ_REASON_MAX_CHARS)}`,
			source: 'fold',
			attempts: 1,
			...(load.repairHint ? { repairHint: load.repairHint } : {}),
		};
	}
	const loadSource =
		load.mode === 'legacy'
			? ('legacy-ledger' as const)
			: (load.mode as 'checkpoint+tail' | 'checkpoint+ledger-suffix');
	return {
		status: 'ok',
		records: [...load.records.values()],
		source: loadSource,
	};
}

/**
 * Emit the bounded `delegation_read_uncertain` telemetry signal, rate-limited
 * per store root (bounded registry, FIFO eviction) so repeated reads of a
 * persistently-unreadable store cannot flood the stream. Payload is
 * content-free: attempt count, stable reason code, failure surface.
 */
function emitDelegationReadUncertainBounded(
	directory: string,
	outcome: Extract<DelegationReadOutcome, { status: 'uncertain' }>,
): void {
	try {
		const rootKey = canonicalRootKeyFresh(directory);
		const now = Date.now();
		const last = delegationReadUncertainEmitAtByRoot.get(rootKey);
		if (
			last !== undefined &&
			now - last < _internals.delegationReadUncertainEmitCooldownMs
		) {
			return;
		}
		delegationReadUncertainEmitAtByRoot.delete(rootKey);
		delegationReadUncertainEmitAtByRoot.set(rootKey, now);
		// Keep the order array duplicate-free: a stale duplicate surviving at
		// the array front would let the FIFO eviction below delete this root's
		// freshly-refreshed cooldown record (review P-003).
		const priorOccurrence = delegationReadUncertainEmitOrder.indexOf(rootKey);
		if (priorOccurrence >= 0) {
			delegationReadUncertainEmitOrder.splice(priorOccurrence, 1);
		}
		delegationReadUncertainEmitOrder.push(rootKey);
		while (delegationReadUncertainEmitOrder.length > 0) {
			if (
				delegationReadUncertainEmitOrder.length <=
				MAX_TRACKED_DELEGATION_READ_UNCERTAIN_ROOTS
			) {
				break;
			}
			const evicted = delegationReadUncertainEmitOrder.shift();
			if (evicted === undefined) break;
			delegationReadUncertainEmitAtByRoot.delete(evicted);
		}
		const reasonCode = outcome.reason
			.split('(')[0]
			.trim()
			.split(/\s+/)
			.slice(0, 6)
			.join('_')
			.slice(0, 64);
		telemetry.delegationReadUncertain({
			attempt: outcome.attempts,
			reasonCode,
			source: outcome.source,
		});
	} catch {
		// telemetry must never break the store read
	}
}

/**
 * Advisory delegation-store read that preserves epistemic state (issue #2511).
 *
 * Lock-free, defensive, never throws. One attempt = the exact composite the
 * legacy array reader used (coordination gate -> SQLite rows -> folded
 * checkpoint/ledger); an explicitly uncertain load retries exactly once within
 * the documented budget (DELEGATION_READ_RETRY_DELAY_MS), and a second failure
 * stays typed uncertainty: the durable health artifact records the last-known
 * evidence as stale (never as current proof) and one bounded
 * `delegation_read_uncertain` telemetry signal is emitted with the attempt
 * count. Retry-success returns the ok outcome with no telemetry.
 *
 * Consumers making decisions (gate settlement, completion coverage, collect,
 * duplicate-batch admission, receipt ownership) MUST consume this outcome and
 * propagate uncertainty; `[]` from the legacy wrapper below is reserved for
 * audited maintenance safe-skips.
 */
export function readDelegationsDetailed(
	directory: string,
): DelegationReadOutcome {
	const first = readDelegationLoadAttempt(directory);
	if (first.status === 'ok') return first;
	portableSyncSleep(_internals.readRetryDelayMs);
	const second = readDelegationLoadAttempt(directory);
	if (second.status === 'ok') return second;
	const finalOutcome: DelegationReadOutcome = { ...second, attempts: 2 };
	recordLedgerUncertainty(
		directory,
		finalOutcome.reason,
		`advisory-${finalOutcome.source}`,
		finalOutcome.repairHint,
	);
	emitDelegationReadUncertainBounded(directory, finalOutcome);
	logger.warn(
		`[background] readDelegationsDetailed: authoritative state uncertain after retry (${finalOutcome.reason}); treating the store as unknown, not empty`,
	);
	return finalOutcome;
}

/**
 * Decision-scoped delegation read (#2703-review F-005). The ordinary
 * {@link readDelegationsDetailed} is LENIENT towards schema-drifted
 * coordination rows (bounded skips, surfaced via `skippedCoordinationRows`
 * for status/advisory views), but a decision caller that checks only
 * `status === 'uncertain'` reads a partially-skipped store as a complete
 * truth — and in mixed-version/downgrade use the drifted rows are the
 * NEWEST ones, so the decision can bind an older record (a sounding-board
 * `evidenceTaskId`, a review-routing file list) as current. Every decision
 * consumer therefore reads through this wrapper: a non-empty skip set is
 * uncertainty, never a complete-looking older view. Status/advisory surfaces
 * (status service, health artifact, `readDelegations` maintenance
 * convenience) keep the lenient read and surface the skips.
 */
export function readDelegationsDetailedForDecisions(
	directory: string,
): DelegationReadOutcome {
	const read = readDelegationsDetailed(directory);
	const skippedCount =
		read.status === 'ok' ? (read.skippedCoordinationRows?.length ?? 0) : 0;
	if (read.status === 'ok' && skippedCount > 0) {
		return {
			status: 'uncertain',
			reason: `delegation coordination rows skipped schema validation (${skippedCount} drifted row(s)); decision paths fail closed until the drift is repaired`,
			source: 'coordination-read',
			attempts: 1,
		};
	}
	return read;
}

/**
 * Read and fold the store to the latest snapshot per correlationId. Lock-free and
 * defensive: a missing file yields an empty list, and malformed/partial lines are
 * skipped (never throws). Records are returned in first-seen correlationId order.
 *
 * Checkpoint-aware (issue #2034): when a published checkpoint exists, the fold is
 * checkpoint summaries + the bounded transition tail.
 *
 * MAINTENANCE-READ CONVENIENCE (issue #2511): an explicitly uncertain
 * authoritative state also yields [] here. That is an audited safe-skip for
 * maintenance callers only (findOpenAsyncLaneBatches,
 * reconcileLegacyCoderSettlements, recoverTerminalLaneReceipts) — decision
 * paths must call `readDelegationsDetailed` and propagate the typed
 * uncertainty instead of reading absence as fact. The strict recovery scan
 * (`scanDelegationsForRecovery`) remains the fail-closed authority.
 *
 * Cost: O(checkpoint + tail lines) per call. The tail is bounded by the
 * compaction high-water mark in normal operation.
 */
export function readDelegations(
	directory: string,
): BackgroundDelegationRecord[] {
	const outcome = readDelegationsDetailed(directory);
	return outcome.status === 'ok' ? outcome.records : [];
}

/**
 * Strict startup-recovery view of the primary store. Unlike the ordinary
 * advisory reader, this never treats unreadable, oversized, or malformed owner
 * data as absence: destructive orphan cleanup must fail closed on uncertainty.
 * Checkpoint-aware: folds checkpoint + the applicable bounded tail region and
 * rejects corrupt or ambiguous cuts (issue #2034). Remains synchronous —
 * callers depend on it.
 */
export function scanDelegationsForRecovery(
	directory: string,
): RecoveryOwnershipScanResult<BackgroundDelegationRecord> {
	const refusal: { repairHint?: string } = {};
	const importState = ensureDelegationCoordinationImported(directory, false, {
		refusal,
	});
	if (importState === 'uncertain') {
		return {
			status: 'uncertain',
			reason: 'background delegation coordination state is uncertain',
			source: 'unknown',
			...(refusal.repairHint ? { repairHint: refusal.repairHint } : {}),
		};
	}
	if (importState === 'ready') {
		const coordination = coordinationRowsToDelegations(directory);
		if (coordination.records !== null) {
			return {
				status: 'ok',
				owners: coordination.records,
				source: 'checkpoint+tail',
			};
		}
		// A ready SQLite authority that cannot be read (including the bounded
		// pagination ceiling) is uncertainty, not an invitation to fall back to a
		// potentially stale/truncated legacy projection.  Recovery consumers use
		// this result to fail closed before any destructive orphan cleanup.
		return {
			status: 'uncertain',
			reason:
				'background delegation coordination state is unreadable or over-bound',
			source: 'unknown',
		};
	}
	const load = loadFoldedState(directory, { strict: true });
	if (load.status === 'uncertain') {
		// Honest failure source (#2034 final-critic #4): a manifest-less store
		// failed in the legacy interpretation; anything else is unknown rather
		// than a wrongly-claimed recovery mode. The repair hint rides along so
		// the durable recovery observation stays actionable.
		const manifestKind = readDelegationManifest(directory).kind;
		return {
			status: 'uncertain',
			reason: load.reason,
			source: manifestKind === 'absent' ? 'legacy-ledger' : 'unknown',
			...(load.repairHint ? { repairHint: load.repairHint } : {}),
		};
	}
	const source =
		load.mode === 'legacy'
			? ('legacy-ledger' as const)
			: (load.mode as 'checkpoint+tail' | 'checkpoint+ledger-suffix');
	return { status: 'ok', owners: [...load.records.values()], source };
}

/** Typed single-lookup result (issue #2511): a found/absent answer, or typed uncertainty. */
export type DelegationLookupOutcome<T> =
	| { status: 'ok'; value: T }
	| {
			status: 'uncertain';
			reason: string;
			source: 'coordination-import' | 'coordination-read' | 'fold';
			repairHint?: string;
			attempts: number;
	  };

/**
 * Exact-child lookup preserving epistemic state (issue #2511): `ok` with a
 * record or `null` (genuinely absent), or `uncertain` when the store read
 * failed — decision callers must not read that as absence.
 */
export function findByCorrelationIdDetailed(
	directory: string,
	correlationId: string,
): DelegationLookupOutcome<BackgroundDelegationRecord | null> {
	if (!correlationId) return { status: 'ok', value: null };
	const read = readDelegationsDetailedForDecisions(directory);
	if (read.status === 'uncertain') return read;
	for (const record of read.records) {
		if (record.correlationId === correlationId) {
			return { status: 'ok', value: record };
		}
	}
	return { status: 'ok', value: null };
}

/**
 * Returns the folded record for a correlationId, or null. Lock-free read.
 * Maintenance convenience (issue #2511): an uncertain store yields null —
 * decision paths must use `findByCorrelationIdDetailed`.
 */
export function findByCorrelationId(
	directory: string,
	correlationId: string,
): BackgroundDelegationRecord | null {
	const outcome = findByCorrelationIdDetailed(directory, correlationId);
	return outcome.status === 'ok' ? outcome.value : null;
}

/** `keepIds`: every row of a batch that is written from one snapshot. */
function appendRecord(
	directory: string,
	record: BackgroundDelegationRecord,
	keepIds?: ReadonlySet<string>,
): void {
	const importState = ensureDelegationCoordinationImported(directory, true);
	if (importState === 'uncertain') {
		throw new Error('delegation coordination authority is uncertain');
	}
	if (importState === 'ready') {
		pruneCoordinationDelegationRows(directory, record.correlationId, keepIds);
		const current = getCoordinationState(
			directory,
			DELEGATION_COORDINATION_NAMESPACE,
			record.correlationId,
		);
		const eventPayload = JSON.stringify(record);
		const eventDigest = createHash('sha256').update(eventPayload).digest('hex');
		const result = transitionCoordinationState(directory, {
			namespace: DELEGATION_COORDINATION_NAMESPACE,
			entityKey: record.correlationId,
			expectedRevision: current?.revision ?? null,
			generation: Math.max(record.generation ?? 1, 1),
			status: record.status,
			payload: eventPayload,
			event: {
				streamId: record.correlationId,
				idempotencyKey: `${record.status}:${eventDigest}`,
				eventType: record.status,
				payload: eventPayload,
			},
		});
		if (result.outcome !== 'applied' && result.outcome !== 'duplicate') {
			throw new Error(
				`coordination append rejected for ${record.correlationId}: ${result.outcome}`,
			);
		}
		if (!fs.existsSync(projectionMarkerPath(storePath(directory)))) {
			const records = coordinationRowsToDelegations(directory).records;
			if (records) {
				writeDelegationShadowProjection(
					directory,
					delegationProjectionText(records),
				);
			}
		}
		return;
	}
	ensureSwarmDir(directory);
	fs.appendFileSync(
		storePath(directory),
		`${JSON.stringify(record)}\n`,
		'utf-8',
	);
}

export interface RecordPendingInput {
	correlationId: string;
	jobId: string | null;
	subagentSessionId: string;
	parentSessionId: string;
	callID: string;
	normalizedAgent: string;
	swarmPrefixedAgent: string;
	planTaskId: string | null;
	evidenceTaskId: string | null;
	batchId?: string;
	laneId?: string;
	mode?: string;
	workflowLane?: string;
	ownedWorkflowLanes?: string[];
	prReviewLegacyTranscriptCompatibility?: boolean;
	promptHash?: string;
	workspace?: BackgroundWorkspaceSnapshot;
	taskChangeContext?: BackgroundTaskChangeContext;
	/** Dispatch-time plan-critic binding; see {@link BackgroundPlanCriticDispatch}. */
	planCriticDispatch?: BackgroundPlanCriticDispatch;
	/** Validated caller-owned sounding-board category (r13 audit P1-3). */
	soundingBoardCategory?: string;
	workflowGeneration?: number;
	worktree?: BackgroundWorktreeDescriptor;
	coderReservationId?: string;
	prompt?: BackgroundPromptSnapshot;
	generation?: number;
}

function buildPendingRecord(
	input: RecordPendingInput,
	now: number,
): BackgroundDelegationRecord {
	return {
		schemaVersion: input.worktree ? 3 : input.batchId ? 2 : 1,
		correlationId: input.correlationId,
		jobId: input.jobId,
		subagentSessionId: input.subagentSessionId,
		parentSessionId: input.parentSessionId,
		callID: input.callID,
		normalizedAgent: input.normalizedAgent,
		swarmPrefixedAgent: input.swarmPrefixedAgent,
		planTaskId: input.planTaskId,
		evidenceTaskId: input.evidenceTaskId,
		status: 'pending',
		createdAt: now,
		updatedAt: now,
		...(input.batchId ? { batchId: input.batchId } : {}),
		...(input.laneId ? { laneId: input.laneId } : {}),
		...(input.mode ? { mode: input.mode } : {}),
		...(input.workflowLane ? { workflowLane: input.workflowLane } : {}),
		...(input.ownedWorkflowLanes?.length
			? { ownedWorkflowLanes: [...input.ownedWorkflowLanes] }
			: {}),
		...(input.prReviewLegacyTranscriptCompatibility !== undefined
			? {
					prReviewLegacyTranscriptCompatibility:
						input.prReviewLegacyTranscriptCompatibility,
				}
			: {}),
		...(input.promptHash ? { promptHash: input.promptHash } : {}),
		...(input.workspace ? { workspace: input.workspace } : {}),
		...(input.taskChangeContext
			? { taskChangeContext: input.taskChangeContext }
			: {}),
		...(input.planCriticDispatch
			? { planCriticDispatch: input.planCriticDispatch }
			: {}),
		...(input.soundingBoardCategory
			? { soundingBoardCategory: input.soundingBoardCategory }
			: {}),
		...(input.workflowGeneration !== undefined
			? { workflowGeneration: input.workflowGeneration }
			: {}),
		...(input.worktree ? { worktree: input.worktree } : {}),
		...(input.coderReservationId
			? { coderReservationId: input.coderReservationId }
			: {}),
		...(input.prompt ? { prompt: input.prompt } : {}),
		...(input.generation !== undefined ? { generation: input.generation } : {}),
	};
}

/**
 * Record a `pending` background delegation. Runs the stale sweep first (lazy maintenance,
 * no plugin-init cost), then appends the pending snapshot — all under one lock acquisition
 * so concurrent dispatches cannot interleave. The discriminated outcome lets async
 * launchers distinguish a safe duplicate from a write failure without disrupting
 * the already-owned session.
 */
export type RecordPendingDelegationOutcome =
	| { status: 'recorded'; record: BackgroundDelegationRecord }
	| { status: 'duplicate'; record: BackgroundDelegationRecord }
	| { status: 'conflict'; record: BackgroundDelegationRecord }
	| { status: 'failed'; record: null };

function pendingLaunchIdentity(
	record: BackgroundDelegationRecord,
	summaryAware: boolean,
): object {
	return {
		correlationId: record.correlationId,
		jobId: record.jobId,
		subagentSessionId: record.subagentSessionId,
		parentSessionId: record.parentSessionId,
		callID: record.callID,
		normalizedAgent: record.normalizedAgent,
		swarmPrefixedAgent: record.swarmPrefixedAgent,
		planTaskId: record.planTaskId,
		evidenceTaskId: record.evidenceTaskId,
		batchId: record.batchId,
		laneId: record.laneId,
		mode: record.mode,
		workflowLane: record.workflowLane,
		ownedWorkflowLanes: record.ownedWorkflowLanes,
		promptHash: record.promptHash,
		workspace: record.workspace,
		// Closed-record summaries drop these bodies (issue #2034); comparing
		// them against a replaying dispatch would turn a genuine host replay
		// of a closed session into a `conflict`. When the existing record is a
		// summary (see samePendingLaunchIdentity), project both sides without
		// the strippable bodies.
		...(summaryAware
			? {}
			: {
					taskChangeContext: record.taskChangeContext,
					workflowGeneration: record.workflowGeneration,
					worktree: record.worktree,
					coderReservationId: record.coderReservationId,
					prompt: record.prompt,
					generation: record.generation ?? 1,
				}),
	};
}

function samePendingLaunchIdentity(
	left: BackgroundDelegationRecord,
	right: BackgroundDelegationRecord,
): boolean {
	// `left` is the authoritative existing record. When it is a closed-record
	// summary (terminal, and its strippable bodies were dropped by
	// compaction), comparing the bodies against a replaying dispatch would
	// turn a genuine host replay into a `conflict` — the exact churn the
	// fallback store must not see on every post-restart replay. Live records
	// keep the full projection, so a re-dispatch with a different prompt
	// still conflicts.
	const summaryAware =
		isTerminal(left.status) &&
		left.prompt === undefined &&
		left.taskChangeContext === undefined;
	return isDeepStrictEqual(
		pendingLaunchIdentity(left, summaryAware),
		pendingLaunchIdentity(right, summaryAware),
	);
}

export async function recordPendingDelegationDetailed(
	directory: string,
	input: RecordPendingInput,
	options: { staleTimeoutMs?: number } = {},
): Promise<RecordPendingDelegationOutcome> {
	const now = Date.now();
	const record = buildPendingRecord(input, now);
	const parsedRecord = RecordSchema.safeParse(record);
	if (!parsedRecord.success) {
		logger.warn('[background] recordPendingDelegation rejected invalid input');
		return { status: 'failed', record: null };
	}

	try {
		let outcome: RecordPendingDelegationOutcome = {
			status: 'failed',
			record: null,
		};
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				if (options.staleTimeoutMs && options.staleTimeoutMs > 0) {
					sweepStaleLocked(
						directory,
						options.staleTimeoutMs,
						now,
						DEFAULT_SWEEPABLE_DELEGATION_STATUSES,
						{},
						{ maxSweep: DISPATCH_SWEEP_BATCH, timeLimited: true },
					);
				}
				// A correlation identifies one durable launch. Check while holding the
				// ledger lock so concurrent pending writers cannot append a fresh
				// snapshot over an already-running or terminal delegation. The
				// for-write load refuses to proceed when the authoritative state
				// (checkpoint + tail) is uncertain (issue #2034).
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const existing = findRecordForWrite(
					records,
					parsedRecord.data.correlationId,
				);
				if (existing) {
					outcome = {
						status: samePendingLaunchIdentity(existing, parsedRecord.data)
							? 'duplicate'
							: 'conflict',
						record: existing,
					};
					return;
				}
				appendRecord(directory, parsedRecord.data);
				maybeCompactDelegationsLocked(directory);
				outcome = { status: 'recorded', record: parsedRecord.data };
			},
		);
		return outcome;
	} catch (err) {
		logger.warn(
			`[background] recordPendingDelegation failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return { status: 'failed', record: null };
	}
}

/**
 * Idempotent compatibility wrapper. A duplicate returns the authoritative
 * existing record so native Task replay does not create a fallback owner.
 */
export async function recordPendingDelegation(
	directory: string,
	input: RecordPendingInput,
	options: { staleTimeoutMs?: number } = {},
): Promise<BackgroundDelegationRecord | null> {
	const outcome = await recordPendingDelegationDetailed(
		directory,
		input,
		options,
	);
	return outcome.status === 'recorded' || outcome.status === 'duplicate'
		? outcome.record
		: null;
}

export function buildPromptSnapshot(
	text: string,
	maxChars: number,
): BackgroundPromptSnapshot {
	const boundedMax = Math.max(0, Math.min(maxChars, 20_000));
	const truncated = text.length > boundedMax;
	const bounded = truncated ? text.slice(0, boundedMax) : text;
	return {
		text: bounded,
		chars: text.length,
		truncated,
		digest: createHash('sha256').update(text).digest('hex'),
	};
}

/**
 * Statuses for which the generic transition writer attaches typed terminal
 * evidence (issue #2700): the typed-event union minus `rejected` (no producer)
 * — `consumed` is post-terminal ingestion machinery that only the ingestion
 * result writer establishes, never this writer.
 */
function isTypedTerminalStatus(
	status: BackgroundDelegationStatus,
): status is BackgroundDelegationStatus & BackgroundTerminalResult['status'] {
	return (
		status === 'completed' ||
		status === 'error' ||
		status === 'cancelled' ||
		status === 'stale'
	);
}

export async function appendDelegationTransition(
	directory: string,
	correlationId: string,
	transition: {
		status: BackgroundDelegationStatus;
		result?: BackgroundDelegationResult;
		completedAt?: number;
		/** Test/recovery seam for replaying a persisted timestamp exactly. */
		updatedAt?: number;
		expectedCurrentStatuses?: readonly BackgroundDelegationStatus[];
		/**
		 * Issue #2700: the typed terminal event to write atomically with a
		 * terminal status flip. Ignored when the record already carries a
		 * `terminalResult` (the first typed event can never be erased, #2045)
		 * or when the transition is not to a terminal status.
		 */
		terminalResult?: BackgroundTerminalResult;
	},
): Promise<BackgroundDelegationRecord | null> {
	const now = Date.now();
	try {
		let next: BackgroundDelegationRecord | null = null;
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (!current) return;
				if (
					transition.expectedCurrentStatuses &&
					!transition.expectedCurrentStatuses.includes(current.status)
				) {
					next = current;
					return;
				}
				if (
					isTerminal(current.status) &&
					transition.status !== 'consumed' &&
					transition.status !== 'ingestion_error' &&
					!(current.status === 'completed' && transition.status === 'stale')
				) {
					next = current;
					return;
				}
				const effectiveUpdatedAt = transition.updatedAt ?? now;
				// Issue #2700: a transition that establishes a terminal
				// disposition writes the typed terminal evidence atomically with
				// the flip — either the caller's explicit event or, when the
				// transition result carries a failure class (the #2615 producers'
				// shape), one derived with the same identity rules the claim
				// path uses. A record that already carries a typed event keeps
				// it; classless status-only transitions (post-claim
				// terminal→terminal machinery) stay eventless by design.
				const typedTerminal = current.terminalResult
					? undefined
					: isTypedTerminalStatus(transition.status)
						? (transition.terminalResult ??
							(transition.result?.workflowLaneFailureClass
								? buildTypedDelegationTerminal(
										current,
										transition.status,
										transition.result,
										effectiveUpdatedAt,
									)
								: undefined))
						: undefined;
				next = {
					...current,
					schemaVersion: transition.result?.prReviewResultReceipt
						? 4
						: typedTerminal
							? current.schemaVersion === 4
								? 4
								: 3
							: current.schemaVersion === 1
								? 2
								: current.schemaVersion,
					status: transition.status,
					updatedAt: effectiveUpdatedAt,
					...(transition.completedAt !== undefined
						? { completedAt: transition.completedAt }
						: transition.status === 'completed' || transition.status === 'error'
							? { completedAt: now }
							: typedTerminal
								? { completedAt: typedTerminal.recordedAt }
								: {}),
					...(transition.result ? { result: transition.result } : {}),
					...(typedTerminal ? { terminalResult: typedTerminal } : {}),
				};
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
			},
		);
		return next;
	} catch (err) {
		logger.warn(
			`[background] appendDelegationTransition failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

export const PR_REVIEW_BUDGET_EXHAUSTED = 'PR_REVIEW_BUDGET_EXHAUSTED';

/** Record the host's authenticated child-session decision on the dispatch itself. */
export async function recordPrReviewBudgetExhaustion(
	directory: string,
	childSessionId: string,
	reason: NonNullable<BackgroundDelegationRecord['prReviewBudgetExhausted']>,
): Promise<void> {
	// A non-review invocation needs no write lock.
	const read = findByCorrelationIdDetailed(directory, childSessionId);
	if (
		read.status === 'ok' &&
		(!read.value || !isReviewBudgetLane(read.value))
	) {
		return;
	}
	await withEvidenceLock(
		directory,
		BACKGROUND_DELEGATIONS_FILE,
		STORE_LOCK_AGENT,
		STORE_LOCK_TASK,
		async () => {
			const records = loadRecordsForWrite(directory);
			if (records === null) throw new Error('Delegation store is unavailable');
			const current = findRecordForWrite(records, childSessionId);
			if (
				!current ||
				current.subagentSessionId !== childSessionId ||
				!isReviewBudgetLane(current) ||
				(current.status !== 'pending' && current.status !== 'running') ||
				current.prReviewBudgetExhausted ||
				recordedPrReviewResultReceipt(current)
			) {
				return;
			}
			appendRecord(directory, {
				...current,
				prReviewBudgetExhausted: reason,
				updatedAt: Math.max(current.updatedAt + 1, Date.now()),
			});
			maybeCompactDelegationsLocked(directory);
		},
	);
}

function isReviewBudgetLane(record: BackgroundDelegationRecord): boolean {
	return Boolean(
		record.batchId &&
			record.laneId &&
			record.workflowLane &&
			record.workspace?.prHeadSha &&
			(record.mode === 'swarm-pr-review:base' ||
				record.mode === 'swarm-pr-review:micro' ||
				record.mode === 'swarm-pr-review:council'),
	);
}

export type PublishPrReviewResultReceiptOutcome =
	| { status: 'recorded'; record: BackgroundDelegationRecord }
	| { status: 'duplicate'; record: BackgroundDelegationRecord }
	| { status: 'conflict'; reason: string }
	| { status: 'not_found'; reason: string }
	| { status: 'terminal'; reason: string }
	| { status: 'uncertain'; reason: string };

/**
 * Atomically publish the child-bound PR-review receipt while its delegation is
 * still live. The workflow gate performs the outer session-state validation;
 * this inner transaction rechecks immutable delegation identity under the
 * evidence lock and provides semantic exactly-once behavior.
 *
 * Issue #2585 (AC13): `parentRepair` marks an architect-PARENT submission for
 * a lane whose child died before submitting. It NEVER widens child
 * authentication by itself — the terminal-state gate below still requires the
 * authoritative under-lock recheck to observe a liveness-terminal record
 * (cancelled/stale/error carrying the #2615 typed liveness failure class), so
 * a child submission onto a terminal record fails exactly as before and a
 * parent marker onto any other terminal shape still refuses.
 */
export async function publishPrReviewResultReceipt(
	directory: string,
	input: {
		parentSessionId: string;
		childSessionId: string;
		batchId: string;
		laneId: string;
		expectedWorkflowInstanceId: string;
		expectedWorkflowRevision: number;
		expectedBaseSha: string;
		receipt: PrReviewResultReceipt;
		/** Issue #2585 AC13: architect-parent repair submission marker. */
		parentRepair?: boolean;
	},
): Promise<PublishPrReviewResultReceiptOutcome> {
	const parsed = PrReviewResultReceiptSchema.safeParse(input.receipt);
	if (!parsed.success) {
		return { status: 'conflict', reason: 'receipt schema validation failed' };
	}
	let outcome: PublishPrReviewResultReceiptOutcome = {
		status: 'uncertain',
		reason: 'receipt publication did not complete',
	};
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) {
					outcome = {
						status: 'uncertain',
						reason: 'delegation state is uncertain',
					};
					return;
				}
				const target = findReceiptPublicationTarget(records, input);
				if (target.count !== 1 || !target.record) {
					outcome = {
						status: 'not_found',
						reason: `expected one exact delegation record, found ${target.count}`,
					};
					return;
				}
				const current = target.record;
				if (current.prReviewBudgetExhausted) {
					outcome = {
						status: 'terminal',
						reason: PR_REVIEW_BUDGET_EXHAUSTED,
					};
					return;
				}
				if (current.result?.prReviewResultReceipt) {
					const existing = current.result.prReviewResultReceipt;
					if (samePrReviewReceiptSemantics(existing, parsed.data)) {
						outcome = { status: 'duplicate', record: current };
					} else {
						outcome = {
							status: 'conflict',
							reason: 'a different bound receipt is already recorded',
						};
					}
					return;
				}
				// Issue #2865 (claim-first interleaving): an `error` terminal
				// with workflowLaneFailureClass 'contract' that PASSED
				// record-result integrity and failed only at the receipt branch
				// is a stale-snapshot settlement — the collect settle path is
				// the sole producer of that shape and always includes its
				// snapshot's receipt in the result when it had one. Terminals
				// that failed record-result integrity (degraded/empty output,
				// missing digest) are genuine typed contract failures and are
				// NOT admitted. When the terminal claim won the lock before
				// the child's publish landed, the publish is the child's
				// genuine exactly-bound settlement; admit it below (the
				// immutable-identity checks still gate the write) so the lane
				// settles on its receipt instead of losing the dimension to
				// transport ordering.
				const staleContractResult =
					current.terminalResult?.result.workflowLaneFailureClass === 'contract'
						? current.terminalResult?.result
						: current.result?.workflowLaneFailureClass === 'contract'
							? current.result
							: undefined;
				const staleContractTerminalForReceipt =
					current.status === 'error' &&
					!current.result?.prReviewResultReceipt &&
					!current.terminalResult?.result.prReviewResultReceipt &&
					staleContractResult !== undefined &&
					staleContractResult.outputDegraded !== true &&
					(staleContractResult.chars ?? 0) > 0 &&
					!!staleContractResult.digest;
				if (current.status !== 'pending' && current.status !== 'running') {
					// Issue #2585 (AC13): the architect-parent repair lever may
					// publish onto a liveness-terminal lane ONLY when the submission
					// carries the parent-repair marker AND the authoritative
					// under-lock read still observes the typed liveness class — the
					// marker alone never admits a terminal publication.
					const livenessTerminalForParentRepair =
						input.parentRepair === true &&
						(current.status === 'cancelled' ||
							current.status === 'stale' ||
							current.status === 'error') &&
						(current.terminalResult?.result.workflowLaneFailureClass ===
							'liveness' ||
							current.result?.workflowLaneFailureClass === 'liveness');
					if (
						!livenessTerminalForParentRepair &&
						!staleContractTerminalForReceipt
					) {
						outcome = {
							status: 'terminal',
							reason: `delegation is already ${current.status}`,
						};
						return;
					}
				}
				// Issue #2700 (AC2): a parent-repair publish admitted onto an
				// EVENTLESS liveness-terminal lane — the pre-#2700 sweep/idle
				// flip shapes, including records left in legacy stores by an
				// older plugin version — backfills the typed terminal evidence
				// atomically with the receipt, so the record observably carries
				// its typed result the moment the publish settles. The event
				// mirrors the record's own terminal state and is bounded to one
				// execution per record: a replay short-circuits to `duplicate`
				// at the receipt check above before reaching this write again.
				const parentRepairBackfill =
					input.parentRepair === true &&
					(current.status === 'cancelled' ||
						current.status === 'stale' ||
						current.status === 'error') &&
					!current.terminalResult &&
					current.result?.workflowLaneFailureClass === 'liveness'
						? buildTypedDelegationTerminal(
								current,
								current.status,
								current.result,
								Date.now(),
							)
						: undefined;
				const owned = current.ownedWorkflowLanes?.length
					? current.ownedWorkflowLanes
					: current.workflowLane
						? [current.workflowLane]
						: [];
				const sameOwned =
					owned.length === parsed.data.ownedWorkflowLanes.length &&
					owned.every((lane) => parsed.data.ownedWorkflowLanes.includes(lane));
				const dispatchWorkflowInstanceId = decodePrReviewWorkflowBinding(
					current.jobId,
				);
				if (
					!dispatchWorkflowInstanceId ||
					current.workflowGeneration === undefined ||
					dispatchWorkflowInstanceId !== parsed.data.workflowInstanceId ||
					current.workflowGeneration !== parsed.data.workflowRevision ||
					parsed.data.workflowInstanceId !== input.expectedWorkflowInstanceId ||
					parsed.data.workflowRevision !== input.expectedWorkflowRevision ||
					parsed.data.baseSha !== input.expectedBaseSha ||
					current.mode !== parsed.data.mode ||
					current.workflowLane !== parsed.data.workflowLane ||
					!sameOwned ||
					current.workspace?.prHeadSha !== parsed.data.headSha ||
					current.workspace?.gitHead !== parsed.data.headSha ||
					(current.generation ?? 1) !== parsed.data.generation
				) {
					outcome = {
						status: 'conflict',
						reason: 'receipt does not match immutable delegation identity',
					};
					return;
				}
				// Issue #3312 (AC15): cross-lane duplicate finding-id rejection.
				// Per-envelope uniqueness (assertUniqueStrings in the receipt
				// schema) keeps one receipt's finding ids distinct, but nothing
				// kept two lanes of the same workflow from publishing the SAME
				// id — the first workflow-level duplicate only surfaced
				// downstream as the FATAL gate assertNoDuplicates refusal,
				// after the conflicting receipt was already durable. Under this
				// same locked record load, scan the receipts retained by SIBLING
				// records of the workflowInstanceId and reject before the
				// write-once receipt pins the collision. The incoming record's
				// OWN already-published ids never reach here: that replay
				// short-circuits to `duplicate` at the receipt check above.
				const duplicateFindingIdOwner = findCrossLaneFindingIdOwner(
					records,
					current,
					parsed.data,
				);
				if (duplicateFindingIdOwner) {
					outcome = {
						status: 'conflict',
						reason: `duplicate id ${duplicateFindingIdOwner.findingId} already published by lane ${duplicateFindingIdOwner.ownerLaneId}`,
					};
					return;
				}
				// Issue #2865 (claim-first interleaving): the admitted publish
				// supersedes the stale-decision terminal — the record settles
				// `completed` on the exactly-bound receipt, mirroring the
				// terminal the settle path would have written had its snapshot
				// observed the receipt. The stale error text and contract class
				// are dropped from the persisted result so the folded record
				// never carries a settlement verdict next to the receipt that
				// contradicts it. Idempotent: a replay short-circuits to
				// `duplicate` at the receipt check above; the new eventId
				// differs from the refused error terminal's (status+digest
				// identity), and the fold is last-wins.
				const staleContractAdmissionResult: BackgroundDelegationResult = {
					...(current.result ?? {
						chars: 0,
						truncated: false,
						digest: createHash('sha256').update('').digest('hex'),
					}),
					prReviewResultReceipt: parsed.data,
				};
				delete staleContractAdmissionResult.error;
				delete staleContractAdmissionResult.workflowLaneFailureClass;
				const staleContractAdmission =
					staleContractTerminalForReceipt === true
						? buildTypedDelegationTerminal(
								current,
								'completed',
								staleContractAdmissionResult,
								Date.now(),
							)
						: undefined;
				if (staleContractAdmission) {
					logger.warn(
						`[background] publishPrReviewResultReceipt: admitting receipt onto stale-decision ` +
							`contract terminal for correlationId=${input.parentSessionId}/${input.childSessionId} ` +
							`lane=${input.laneId}; record settles completed on the exactly-bound receipt`,
					);
				}
				const ordinaryPublishResult: BackgroundDelegationResult = {
					...(current.result ?? {
						chars: 0,
						truncated: false,
						digest: createHash('sha256').update('').digest('hex'),
					}),
					prReviewResultReceipt: parsed.data,
				};
				// Z43 (journal hygiene): a claim-first admission supersedes the
				// stale-decision terminal, so a closeout journal fenced to that
				// terminal's event must not ride along. This is a batch-lane
				// record, so the orphan would never enter the terminal-closeout
				// recovery set (hasPendingTerminalCloseout excludes batchId) and
				// cannot churn — it is dropped so the record never carries a
				// journal for an event it no longer holds.
				const { closeout: _staleTerminalCloseout, ...currentWithoutCloseout } =
					current;
				const next: BackgroundDelegationRecord = {
					...(staleContractAdmission ? currentWithoutCloseout : current),
					schemaVersion: 4,
					updatedAt: Date.now(),
					// On claim-first admission the folded record's own result is
					// the sanitized receipt-bearing result — the stale error
					// text and contract class must not survive next to the
					// receipt (downstream consumers project record.result.*).
					// Every other publish path keeps the ordinary result.
					result: staleContractAdmission
						? staleContractAdmissionResult
						: ordinaryPublishResult,
					...(parentRepairBackfill
						? {
								terminalResult: parentRepairBackfill,
								completedAt: parentRepairBackfill.recordedAt,
							}
						: {}),
					...(staleContractAdmission
						? {
								status: 'completed',
								terminalResult: staleContractAdmission,
								completedAt: staleContractAdmission.recordedAt,
							}
						: {}),
				};
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				outcome = { status: 'recorded', record: next };
			},
		);
		return outcome;
	} catch (error) {
		return {
			status: 'uncertain',
			reason: error instanceof Error ? error.message : String(error),
		};
	}
}

/**
 * Structural slice of the PR_REVIEW parent gate state the liveness
 * supersession needs (issue #3312 U7). The run-id ladder mirrors the landed
 * validation skip-disclosure resolution (pr-workflow-gate.ts): artifact id
 * first, then the reservation, then the trigger-eval binding — a COMPLETE run
 * may carry no artifact or reserved id, and the #3312 fixtures stamp only the
 * trigger-eval binding. Read through the same codec-bound disk reader the
 * dispatch-lanes collect path uses (`readPrWorkflowGateStateFromDisk`) so this
 * store module never statically imports the gate (the gate statically imports
 * this store; the persistence module is the sanctioned low-level seam).
 */
interface VerdictLaneSupersessionGateStateSlice
	extends PrWorkflowPersistedStateBase {
	prReviewArtifactRunId?: string;
	prReviewReservedRunId?: string;
	prReviewTriggerEvalRunId?: string;
}

/**
 * Issue #3312 (U7, AC32-AC35 + AC44): supersede one stale/liveness VERDICT
 * lane (`swarm-pr-review:reviewer`|`swarm-pr-review:critic` only) with a
 * later-validated completed transcript, under the store lock.
 *
 * The idle stale sweep settles a lane `stale` with the typed `liveness` class
 * on a silence horizon (dispatch-lanes.ts idle arm); when a later collection
 * pass observes the host session actually finished and the legacy-transcript
 * adapter validates the lane's rows, this narrow writer flips the record to
 * `completed` carrying that validated result. It deliberately bypasses the
 * generic terminal guard in `appendDelegationTransition` the same way the
 * existing late-publish exceptions are scoped (the #2865 claim-first
 * admission and the #2585 parent-repair backfill) — that guard is exactly
 * what would otherwise refuse the flip, and refusing is the DEFAULT here:
 * every gate below that can refuse, refuses.
 *
 * Refusal gates, in order:
 * - uncertain store, missing record;
 * - mode is not a verdict lane (discovery/base/micro/council lanes are out of
 *   scope — AC35);
 * - status is not exactly the sweep's `stale`;
 * - terminal failure class is `operator_cancelled` (stated explicitly even
 *   though the liveness check subsumes it — AC34 diagnostics) or anything
 *   other than `liveness`;
 * - the parent session's gate state cannot be read, carries no resolvable
 *   pr-review run id, or either persisted verdict-settlement receipt
 *   (reviewer AND critic phases) is unreadable — the citation check cannot
 *   be performed, so the supersession fails closed;
 * - either phase's receipt CITES this record (an item row's
 *   sourceBatchId/sourceLaneId pair matches — AC44): the N-of-M settlement
 *   already disclosed this lane as dead evidence, so a later transcript can
 *   no longer flip it to completed underneath the disclosure.
 *
 * The superseding result replaces `record.result` and is sanitized exactly
 * like the claim-first receipt admission: no `error`, no
 * `workflowLaneFailureClass` (C32 pins their absence) — the folded record
 * never carries a liveness verdict next to the completed evidence that
 * supersedes it.
 */
export async function supersedeStaleLivenessVerdictLane(
	directory: string,
	input: {
		correlationId: string;
		validatedResult: BackgroundDelegationResult;
	},
): Promise<{ status: 'superseded' | 'refused'; reason: string }> {
	let outcome: { status: 'superseded' | 'refused'; reason: string } = {
		status: 'refused',
		reason: 'liveness supersession did not complete',
	};
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) {
					outcome = {
						status: 'refused',
						reason: 'delegation state is uncertain',
					};
					return;
				}
				const record = findRecordForWrite(records, input.correlationId);
				if (!record) {
					outcome = {
						status: 'refused',
						reason: `no delegation record for correlationId ${input.correlationId}`,
					};
					return;
				}
				if (
					record.mode !== 'swarm-pr-review:reviewer' &&
					record.mode !== 'swarm-pr-review:critic'
				) {
					outcome = {
						status: 'refused',
						reason: `mode ${record.mode ?? '<none>'} is not a verdict lane (swarm-pr-review:reviewer|critic only)`,
					};
					return;
				}
				// The liveness sweep's exact terminal shape: status 'stale' (the
				// idle stale-sweep arm writes nothing else for this class).
				if (record.status !== 'stale') {
					outcome = {
						status: 'refused',
						reason: `record status is ${record.status}, not the liveness sweep's stale`,
					};
					return;
				}
				const terminalClass =
					record.terminalResult?.result.workflowLaneFailureClass ??
					record.result?.workflowLaneFailureClass;
				if (terminalClass === 'operator_cancelled') {
					// Explicitly stated for diagnostics even though the liveness
					// check below refuses it anyway (AC34): an authorized operator
					// cancellation is never resurrected by a later transcript.
					outcome = {
						status: 'refused',
						reason:
							'terminal failure class operator_cancelled is never superseded by a later transcript',
					};
					return;
				}
				if (terminalClass !== 'liveness') {
					outcome = {
						status: 'refused',
						reason: `terminal failure class ${terminalClass ?? '<none>'} is not liveness`,
					};
					return;
				}
				// AC44 receipt-cited refusal: read BOTH persisted phase receipts
				// (decision-time re-read under the store lock — the #3094 TOCTOU
				// discipline) and refuse when either cites this record. The runId
				// ladder mirrors the validation skip-disclosure resolution; the
				// citation match is the item row's sourceBatchId/sourceLaneId pair
				// against the record's own ids.
				let parentState: VerdictLaneSupersessionGateStateSlice | null;
				try {
					parentState =
						await readPrWorkflowGateStateFromDisk<VerdictLaneSupersessionGateStateSlice>(
							directory,
							record.parentSessionId,
						);
				} catch (error) {
					outcome = {
						status: 'refused',
						reason: `parent gate state read failed (${error instanceof Error ? error.message : String(error)}); cannot verify verdict-settlement receipts`,
					};
					return;
				}
				if (!parentState) {
					outcome = {
						status: 'refused',
						reason: `no PR_REVIEW gate state for parent session ${record.parentSessionId}; cannot verify verdict-settlement receipts`,
					};
					return;
				}
				const runId =
					parentState.prReviewArtifactRunId ??
					parentState.prReviewReservedRunId ??
					parentState.prReviewTriggerEvalRunId;
				if (!runId) {
					outcome = {
						status: 'refused',
						reason:
							'no resolvable pr-review run id in parent gate state; cannot verify verdict-settlement receipts',
					};
					return;
				}
				for (const phase of ['reviewer', 'critic'] as const) {
					const receiptRead = readVerdictSettlementReceipt(
						directory,
						runId,
						phase,
					);
					if (receiptRead.status === 'absent') continue;
					if (receiptRead.status === 'invalid') {
						outcome = {
							status: 'refused',
							reason: `verdict-settlement receipt for phase ${phase} under run ${runId} is unreadable (${receiptRead.reason}); cannot prove the lane uncited`,
						};
						return;
					}
					// Feedback F12: fail-closed identity check — a receipt read
					// from the run's path whose own runId disagrees with the
					// ladder-resolved run proves nothing about THIS run's
					// settlement; a mismatched receipt must refuse, not cite.
					if (receiptRead.receipt.runId !== runId) {
						outcome = {
							status: 'refused',
							reason: `verdict-settlement receipt under run ${runId} carries runId ${receiptRead.receipt.runId}; cannot prove the lane uncited`,
						};
						return;
					}
					const cited = receiptRead.receipt.items.find(
						(item) =>
							item.sourceBatchId === record.batchId &&
							item.sourceLaneId === record.laneId,
					);
					if (cited) {
						outcome = {
							status: 'refused',
							reason: `verdict-settlement receipt for phase ${phase} under run ${runId} cites lane ${record.laneId ?? record.correlationId} (batch ${record.batchId ?? '<none>'}, item ${cited.itemId}, ${cited.disposition}); a disclosed dead lane is never resurrected by a later transcript`,
						};
						return;
					}
				}
				// SUPERSEDE (mirrors the #2865 claim-first admission write): the
				// folded record's result IS the validated result — sanitized of
				// the stale error text and liveness class so no settlement verdict
				// survives next to the evidence that supersedes it — with a typed
				// completed terminal written atomically by the same append the
				// admission path uses. The record keeps a receipt-shaped
				// schemaVersion floor of 3 when it was not already 4.
				const now = Date.now();
				const supersedeResult: BackgroundDelegationResult = {
					...input.validatedResult,
				};
				delete supersedeResult.error;
				delete supersedeResult.workflowLaneFailureClass;
				const terminal = buildTypedDelegationTerminal(
					record,
					'completed',
					supersedeResult,
					now,
				);
				// Z43 (journal hygiene): the closeout journal (if any) belongs to
				// the SUPERSEDED terminal event. Verdict lanes are batch-lane
				// records, so the orphan would never enter the terminal-closeout
				// recovery set (hasPendingTerminalCloseout excludes batchId) and
				// cannot churn; it is dropped so the record never carries a
				// journal for an event it no longer holds.
				const { closeout: _supersededCloseout, ...recordWithoutCloseout } =
					record;
				const next: BackgroundDelegationRecord = {
					...recordWithoutCloseout,
					schemaVersion: record.schemaVersion === 4 ? 4 : 3,
					status: 'completed',
					updatedAt: now,
					result: supersedeResult,
					terminalResult: terminal,
					completedAt: terminal.recordedAt,
				};
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				outcome = {
					status: 'superseded',
					reason: `lane ${record.laneId ?? record.correlationId} superseded its stale/liveness terminal with validated rows`,
				};
			},
		);
		return outcome;
	} catch (error) {
		logger.warn(
			`[background] supersedeStaleLivenessVerdictLane failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		return {
			status: 'refused',
			reason: error instanceof Error ? error.message : String(error),
		};
	}
}

export interface BuildBackgroundCompletionEventIdInput {
	correlationId: string;
	jobId: string | null;
	status: BackgroundTerminalResult['status'];
	resultDigest: string;
}

/** Build the stable inbox/terminal identity without timestamps or process state. */
export function buildBackgroundCompletionEventId(
	input: BuildBackgroundCompletionEventIdInput,
): string {
	const canonical = JSON.stringify([
		input.correlationId,
		input.jobId,
		input.status,
		input.resultDigest,
	]);
	return `bgc1:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Build the typed terminal event for a settle path that establishes a terminal
 * disposition outside the interactive claim (issue #2700): the stale sweep's
 * under-lock flip, the generic transition writer's derivation, and the
 * parent-repair publish backfill all construct their event here so every
 * producer emits the byte-identical shape the claim path would have written —
 * same eventId identity material, same status-equals-record guarantee.
 */
export function buildTypedDelegationTerminal(
	record: Pick<BackgroundDelegationRecord, 'correlationId' | 'jobId'>,
	status: BackgroundTerminalResult['status'],
	result: BackgroundDelegationResult,
	now: number,
): BackgroundTerminalResult {
	return {
		eventId: buildBackgroundCompletionEventId({
			correlationId: record.correlationId,
			jobId: record.jobId,
			status,
			resultDigest: result.digest,
		}),
		status,
		recordedAt: now,
		result,
	};
}

function sameJson(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

function canonicalJson(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(canonicalJson).sort((left, right) => {
			const leftJson = JSON.stringify(left);
			const rightJson = JSON.stringify(right);
			return leftJson < rightJson ? -1 : leftJson > rightJson ? 1 : 0;
		});
	}
	if (value && typeof value === 'object') {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>)
				.sort(([left], [right]) => left.localeCompare(right))
				.map(([key, entry]) => [key, canonicalJson(entry)]),
		);
	}
	return value;
}

function sameCanonicalJson(left: unknown, right: unknown): boolean {
	return (
		JSON.stringify(canonicalJson(left)) === JSON.stringify(canonicalJson(right))
	);
}

function samePrReviewReceiptSemantics(
	left: PrReviewResultReceipt,
	right: PrReviewResultReceipt,
): boolean {
	// The digest is derived from the serialized envelope, so a semantically
	// equivalent replay with set-like arrays in another order has a different
	// digest. Compare the validated receipt content without that derived field.
	const { semanticEnvelopeDigest: _leftDigest, ...leftSemantic } = left;
	const { semanticEnvelopeDigest: _rightDigest, ...rightSemantic } = right;
	return sameCanonicalJson(leftSemantic, rightSemantic);
}

/**
 * Terminal-event identity. `result.digest` is sha256 over the full text/error
 * body (see completion-observer's digest(text)), so comparing the digest plus
 * every non-body scalar is equivalent to the historical full-JSON compare —
 * closed-record summaries may drop the bodies but never the digest (issue #2034).
 */
function sameTerminalEvent(
	left: BackgroundTerminalResult,
	right: BackgroundTerminalResult,
): boolean {
	return (
		left.eventId === right.eventId &&
		left.status === right.status &&
		sameRetainedResult(left.result, right.result)
	);
}

function sameRetainedResult(
	left: BackgroundDelegationResult,
	right: BackgroundDelegationResult,
): boolean {
	return (
		left.chars === right.chars &&
		left.truncated === right.truncated &&
		left.digest === right.digest &&
		left.outputRef === right.outputRef &&
		left.outputPreviewChars === right.outputPreviewChars &&
		left.outputDegraded === right.outputDegraded &&
		left.outputArtifactError === right.outputArtifactError &&
		left.transcriptIncomplete === right.transcriptIncomplete &&
		left.messageCount === right.messageCount &&
		sameJson(left.prReviewResultReceipt, right.prReviewResultReceipt) &&
		left.workflowLaneFailureClass === right.workflowLaneFailureClass &&
		sameJson(left.salvagedWorkflowLanes, right.salvagedWorkflowLanes) &&
		sameJson(
			left.salvagedWorkflowLaneRecoveries,
			right.salvagedWorkflowLaneRecoveries,
		)
	);
}

/**
 * The retained receipt for one delegation record (result copy first, the
 * closed-summary `terminalResult` copy second). Exported for the
 * `pr_workflow_status` read surface (issue #3095) so the status tool reads
 * receipts through the same accessor the store's own writers use instead of
 * duplicating the fallback order.
 */
export function recordedPrReviewResultReceipt(
	record: BackgroundDelegationRecord,
): PrReviewResultReceipt | undefined {
	return (
		record.result?.prReviewResultReceipt ??
		record.terminalResult?.result.prReviewResultReceipt
	);
}

function mergeRecordedPrReviewResultReceipt(
	record: BackgroundDelegationRecord,
	result: BackgroundDelegationResult,
): BackgroundDelegationResult {
	const existing = recordedPrReviewResultReceipt(record);
	if (!existing || result.prReviewResultReceipt) return result;
	return { ...result, prReviewResultReceipt: existing };
}

function findReceiptPublicationTarget(
	records: readonly BackgroundDelegationRecord[],
	input: {
		parentSessionId: string;
		childSessionId: string;
		batchId: string;
		laneId: string;
	},
): { count: number; record: BackgroundDelegationRecord | null } {
	let count = 0;
	let record: BackgroundDelegationRecord | null = null;
	for (const candidate of records) {
		if (
			candidate.parentSessionId !== input.parentSessionId ||
			candidate.subagentSessionId !== input.childSessionId ||
			candidate.batchId !== input.batchId ||
			candidate.laneId !== input.laneId
		) {
			continue;
		}
		count += 1;
		if (count === 1) record = candidate;
	}
	return { count, record: count === 1 ? record : null };
}

/**
 * Issue #3312 (AC15): the cross-lane finding-id ownership map for duplicate
 * rejection at receipt publication. Siblings are every OTHER record (a
 * different correlationId — the incoming record's own replay is already
 * handled by `samePrReviewReceiptSemantics` before this runs) whose retained
 * receipt carries the same workflowInstanceId. The receipt schema's id
 * surface is `envelope.findings[].id` only (there is no candidates array),
 * and both finding arrays are schema-bounded, so the scan is bounded by the
 * record load every publish already performs. Returns the first incoming
 * finding id a sibling receipt already owns, with the owning lane id for the
 * refusal reason.
 */
function findCrossLaneFindingIdOwner(
	records: readonly BackgroundDelegationRecord[],
	incoming: BackgroundDelegationRecord,
	receipt: PrReviewResultReceipt,
): { findingId: string; ownerLaneId: string } | null {
	const ownedByLane = new Map<string, string>();
	for (const sibling of records) {
		if (sibling.correlationId === incoming.correlationId) continue;
		const siblingReceipt = recordedPrReviewResultReceipt(sibling);
		if (!siblingReceipt) continue;
		if (siblingReceipt.workflowInstanceId !== receipt.workflowInstanceId) {
			continue;
		}
		for (const finding of siblingReceipt.envelope.findings) {
			if (!ownedByLane.has(finding.id)) {
				ownedByLane.set(finding.id, siblingReceipt.laneId);
			}
		}
	}
	for (const finding of receipt.envelope.findings) {
		const ownerLaneId = ownedByLane.get(finding.id);
		if (ownerLaneId !== undefined) {
			return { findingId: finding.id, ownerLaneId };
		}
	}
	return null;
}

function settlementProvenanceFor(
	record: BackgroundDelegationRecord,
): BackgroundCoderSettlementProvenance | null {
	const baseline = record.taskChangeContext?.baseline;
	if (!baseline) return null;
	return {
		correlationId: record.correlationId,
		parentSessionId: record.parentSessionId,
		callID: record.callID,
		planTaskId: record.planTaskId,
		baseline,
		worktree: record.worktree ?? null,
	};
}

function terminalDisposition(
	record: BackgroundDelegationRecord,
): TerminalClaimDisposition {
	if (record.status === 'consumed') return 'consumed';
	if (record.coderSettlement?.state === 'settling') return 'resume_settlement';
	if (record.coderSettlement?.state === 'preserved') return 'preserved';
	if (record.status === 'ingestion_error') return 'retry_ingestion';
	return 'duplicate';
}

export type TerminalClaimDisposition =
	| 'claimed'
	| 'resume_settlement'
	| 'retry_ingestion'
	| 'preserved'
	| 'consumed'
	| 'duplicate';

export interface TerminalClaim {
	disposition: TerminalClaimDisposition;
	record: BackgroundDelegationRecord;
}

/**
 * Establish an immutable trusted terminal event exactly once.
 *
 * A different event for an already-claimed correlation is rejected. Replays of the
 * same event receive an explicit resume/retry disposition from durable state.
 *
 * This function is the FIRST terminal writer for a correlation. It is not the
 * only one: `publishPrReviewResultReceipt`'s issue #2865 claim-first admission
 * deliberately supersedes a provably-stale error/`contract` terminal with a
 * completed receipt-backed terminal under separate rules (and a later claim of
 * a different event here is rejected and counted as a late terminal in the
 * delegation-health artifact — an operator-visible audit counter, with no
 * alerting threshold attached).
 */
export async function claimTerminalResult(
	directory: string,
	correlationId: string,
	terminalResult: BackgroundTerminalResult,
): Promise<TerminalClaim | null> {
	const parsedTerminal = TerminalResultSchema.safeParse(terminalResult);
	if (!correlationId || !parsedTerminal.success) return null;
	let claim: TerminalClaim | null = null;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (!current) return;
				const normalizedResult = mergeRecordedPrReviewResultReceipt(
					current,
					parsedTerminal.data.result,
				);
				const normalizedTerminal =
					normalizedResult === parsedTerminal.data.result
						? parsedTerminal.data
						: { ...parsedTerminal.data, result: normalizedResult };
				if (current.terminalResult) {
					if (!sameTerminalEvent(current.terminalResult, normalizedTerminal)) {
						logger.warn(
							`[background] claimTerminalResult: different terminal event for ` +
								`correlationId=${correlationId}; ` +
								`existing={status: ${current.terminalResult.status}, eventId: ${current.terminalResult.eventId}} ` +
								`incoming={status: ${normalizedTerminal.status}, eventId: ${normalizedTerminal.eventId}}; ` +
								`rejected`,
						);
						incrementLateTerminalCount(directory);
						return;
					}
					claim = {
						disposition: terminalDisposition(current),
						record: current,
					};
					return;
				}
				if (current.status !== 'pending' && current.status !== 'running') {
					return;
				}
				// A guardrail marker can land after collection loaded its snapshot.
				// Re-observe the attempt before accepting a stale non-budget decision.
				if (
					current.prReviewBudgetExhausted &&
					normalizedTerminal.status !== 'cancelled' &&
					(normalizedTerminal.status !== 'error' ||
						normalizedTerminal.result.error !== PR_REVIEW_BUDGET_EXHAUSTED)
				) {
					return;
				}
				// Issue #2865: refuse to persist an error/`contract` terminal
				// whose result lacks a receipt the record provably holds at
				// claim time. That signature arises from a settlement decision
				// made on a stale record snapshot: the single producer of an
				// error+`contract` terminal is the PR-review collect path, and
				// a terminal that PASSED record-result integrity (not degraded,
				// non-empty content, digest present) and carries no receipt in
				// its result failed at the receipt branch only — the
				// stale-snapshot shape (a "mismatched structured receipt"
				// rejection carries the receipt and never reaches this guard
				// because the merge below is then a no-op; degraded/empty
				// content-integrity failures keep their typed class and are
				// persisted normally). Refusing leaves the record open, so the
				// next collection pass — which re-reads records at entry —
				// settles the lane on the now visible receipt instead of
				// persisting the self-contradicting terminal state (error says
				// "missing structured receipt" while the receipt sits in the
				// same record).
				const staleContractIncoming =
					parsedTerminal.data.status === 'error' &&
					parsedTerminal.data.result.workflowLaneFailureClass === 'contract' &&
					parsedTerminal.data.result.outputDegraded !== true &&
					(parsedTerminal.data.result.chars ?? 0) > 0 &&
					!!parsedTerminal.data.result.digest;
				if (
					normalizedResult !== parsedTerminal.data.result &&
					staleContractIncoming
				) {
					logger.warn(
						`[background] claimTerminalResult: refusing stale-decision contract terminal for ` +
							`correlationId=${correlationId}; a structured receipt is already recorded on the open record; ` +
							`lane left open for the next collection pass`,
					);
					return;
				}

				let coderSettlement = current.coderSettlement;
				if (current.normalizedAgent === 'coder' && !coderSettlement) {
					const provenance = settlementProvenanceFor(current);
					if (provenance) {
						coderSettlement = {
							state: 'pending',
							provenance,
							observedFiles: null,
							updatedAt: normalizedTerminal.recordedAt,
						};
					}
				}
				// Monotonic fold baseline (#2034 review PRR-012): recordedAt is
				// caller-supplied and may be backdated; the fold's update-time
				// merge would then drop this terminal against a later checkpoint
				// entry. Clamp updatedAt to at least the current snapshot's.
				const foldUpdatedAt = Math.max(
					normalizedTerminal.recordedAt,
					current.updatedAt,
				);
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: normalizedTerminal.result.prReviewResultReceipt
						? 4
						: current.schemaVersion === 4
							? 4
							: 3,
					status: normalizedTerminal.status,
					terminalResult: normalizedTerminal,
					result: normalizedTerminal.result,
					completedAt: normalizedTerminal.recordedAt,
					updatedAt: foldUpdatedAt,
					...(coderSettlement ? { coderSettlement } : {}),
				};
				if (!RecordSchema.safeParse(next).success) return;
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				claim = { disposition: 'claimed', record: next };
			},
		);
		return claim;
	} catch (err) {
		logger.warn(
			`[background] claimTerminalResult failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

export interface ClaimCoderSettlementInput {
	sourceHeadAfterCommit?: string | null;
	targetHeadBeforeMerge?: string | null;
}

export interface CoderSettlementClaim {
	disposition: 'claimed' | 'resume' | 'settled' | 'preserved';
	record: BackgroundDelegationRecord;
}

/**
 * Record a late/duplicate terminal observation in the durable health artifact.
 * Best-effort: the observation sink must never break the claim path.
 */
function incrementLateTerminalCount(directory: string): void {
	try {
		const artifact = readDelegationHealthArtifact(directory);
		const current = artifact?.counts.lateTerminals ?? 0;
		writeDelegationHealthArtifact(directory, {
			counts: {
				activeOwners: artifact?.counts.activeOwners ?? 0,
				pendingAdvisories: artifact?.counts.pendingAdvisories ?? 0,
				lateTerminals: current + 1,
				orphanWorktreeOwners: artifact?.counts.orphanWorktreeOwners ?? 0,
			},
		});
	} catch {
		// ignore — observation only
	}
}

/**
 * Claim coder settlement under the ledger lock. A `settling` operation may resume only
 * with its original operationId; completed or preserved outcomes are returned unchanged.
 */
export async function claimCoderSettlement(
	directory: string,
	correlationId: string,
	operationId: string,
	input: ClaimCoderSettlementInput = {},
): Promise<CoderSettlementClaim | null> {
	if (!correlationId || !operationId || operationId.length > 256) return null;
	let claim: CoderSettlementClaim | null = null;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (
					!current ||
					current.normalizedAgent !== 'coder' ||
					current.terminalResult?.status !== 'completed'
				) {
					return;
				}
				const provenance = settlementProvenanceFor(current);
				if (!provenance) return;
				const existing = current.coderSettlement ?? {
					state: 'pending' as const,
					provenance,
					observedFiles: null,
					updatedAt: current.updatedAt,
				};
				if (existing.state === 'settled' || existing.state === 'preserved') {
					claim = {
						disposition: existing.state,
						record: current,
					};
					return;
				}
				if (
					existing.state === 'settling' &&
					existing.operationId !== operationId
				) {
					return;
				}
				if (
					existing.sourceHeadAfterCommit !== undefined &&
					input.sourceHeadAfterCommit !== undefined &&
					existing.sourceHeadAfterCommit !== input.sourceHeadAfterCommit
				) {
					return;
				}
				if (
					existing.targetHeadBeforeMerge !== undefined &&
					input.targetHeadBeforeMerge !== undefined &&
					existing.targetHeadBeforeMerge !== input.targetHeadBeforeMerge
				) {
					return;
				}

				const settlement: BackgroundCoderSettlement = {
					...existing,
					state: 'settling',
					operationId,
					...(input.sourceHeadAfterCommit !== undefined
						? { sourceHeadAfterCommit: input.sourceHeadAfterCommit }
						: {}),
					...(input.targetHeadBeforeMerge !== undefined
						? { targetHeadBeforeMerge: input.targetHeadBeforeMerge }
						: {}),
					updatedAt: Date.now(),
				};
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					coderSettlement: settlement,
					updatedAt: settlement.updatedAt,
				};
				if (!RecordSchema.safeParse(next).success) return;
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				claim = {
					disposition: existing.state === 'settling' ? 'resume' : 'claimed',
					record: next,
				};
			},
		);
		return claim;
	} catch (err) {
		logger.warn(
			`[background] claimCoderSettlement failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

function normalizeObservedFile(value: string): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim().replace(/\\/g, '/');
	if (
		trimmed.length === 0 ||
		trimmed.length > 4_096 ||
		trimmed.includes('\0') ||
		path.posix.isAbsolute(trimmed) ||
		/^[A-Za-z]:\//.test(trimmed)
	) {
		return null;
	}
	const normalized = path.posix.normalize(trimmed).replace(/^\.\//, '');
	if (
		normalized === '.' ||
		normalized === '..' ||
		normalized.startsWith('../') ||
		normalized.endsWith('/')
	) {
		return null;
	}
	return normalized;
}

export function normalizeBackgroundObservedFiles(
	files: readonly string[],
): string[] | null {
	if (!Array.isArray(files) || files.length > MAX_BACKGROUND_OBSERVED_FILES) {
		return null;
	}
	const normalized = new Set<string>();
	for (const file of files) {
		const candidate = normalizeObservedFile(file);
		if (!candidate) return null;
		normalized.add(candidate);
	}
	return [...normalized].sort();
}

export interface UpdateCoderSettlementInput {
	operationId: string;
	state: 'settling' | 'settled' | 'preserved';
	sourceHeadAfterCommit?: string | null;
	targetHeadBeforeMerge?: string | null;
	observedFiles?: string[] | null;
	outcome?: BackgroundCoderSettlementOutcome;
}

// #4240 R2: the background coder settlement is the durable authority Stage A
// recovery consumes (findLatestSettledBackgroundCoderSettlement). The ledger's
// own manifest checksum is an unkeyed, in-workspace SHA-256 and a manifest-free
// ledger folds through the legacy path, so neither is an external freshness
// boundary. Anchor the settlement authority with the same HMAC head boundary as
// the other Stage-B records: commit on the settled/preserved transition, verify
// at the recovery consumer, and reject unsigned / modified / replayed state.
const BACKGROUND_SETTLEMENT_REL_PREFIX = '.swarm/background-settlements/';

function backgroundSettlementRelPath(
	record: BackgroundDelegationRecord,
): string {
	return `${BACKGROUND_SETTLEMENT_REL_PREFIX}${record.correlationId}.json`;
}

function backgroundSettlementBinding(
	directory: string,
	record: BackgroundDelegationRecord,
) {
	const taskId =
		record.evidenceTaskId ?? record.planTaskId ?? record.correlationId;
	return evidenceRecordBinding(directory, {
		phase: 'background',
		recordFamily: 'background-coder-settlement',
		relativePath: backgroundSettlementRelPath(record),
		taskId,
	});
}

/** The settlement facts Stage A recovery consumes, plus the fields that make a
 *  modified or replayed settlement detectable. `ingestionOutcome` is passed
 *  explicitly so a caller can verify against the PRE-ingestion seal (null) as
 *  well as the post-ingestion seal (the record's current outcome). */
function backgroundSettlementAuthorityWithOutcome(
	record: BackgroundDelegationRecord,
	ingestionOutcome: DurableIngestionOutcome | null,
): Buffer {
	const settlement = record.coderSettlement;
	return Buffer.from(
		JSON.stringify({
			correlationId: record.correlationId,
			taskId: record.evidenceTaskId ?? record.planTaskId ?? null,
			state: settlement?.state ?? null,
			observedFiles: settlement?.observedFiles ?? null,
			outcome: settlement?.outcome ?? null,
			ingestionOutcome,
			updatedAt: settlement?.updatedAt ?? null,
		}),
	);
}

function backgroundSettlementAuthority(
	record: BackgroundDelegationRecord,
): Buffer {
	return backgroundSettlementAuthorityWithOutcome(
		record,
		record.ingestion?.outcome ?? null,
	);
}

function settlementSealLogPath(directory: string): string {
	// Tag by project root so two projects sharing a correlationId cannot collide.
	const rootTag = createHash('sha256')
		.update(fs.realpathSync(directory))
		.digest('hex')
		.slice(0, 16);
	return path.join(
		resolveHiveDataDir(),
		'stage-b-settlement-seal-log',
		`${rootTag}.jsonl`,
	);
}

// #4240 R18: durable seal log. Appended BEFORE the head rename so a committed
// seal is distinguishable from an uncommitted intent across crashes and failed
// writes: the log entry survives even if the head is later lost, so a surviving
// 'intent' marker can never stand in for a seal that already committed.
function appendSettlementSealLog(
	directory: string,
	record: BackgroundDelegationRecord,
): void {
	const digest = createHash('sha256')
		.update(backgroundSettlementAuthority(record))
		.digest('hex');
	const file = settlementSealLogPath(directory);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(
		file,
		`${JSON.stringify({
			correlationId: record.correlationId,
			digest,
			sealedAtMs: Date.now(),
		})}\n`,
	);
}

function hasSettlementSealLog(
	directory: string,
	record: BackgroundDelegationRecord,
): boolean {
	const digest = createHash('sha256')
		.update(backgroundSettlementAuthority(record))
		.digest('hex');
	let lines: string[];
	try {
		lines = fs
			.readFileSync(settlementSealLogPath(directory), 'utf8')
			.split('\n');
	} catch {
		return false;
	}
	// #4240 R19: only the LATEST logged seal for this correlation is a trusted
	// freshness boundary. An older matching entry (a superseded authority, e.g. a
	// pre-ingestion settlement rolled back into the ledger) must not authorize
	// recovery, so a replay of an older state fails closed.
	let latestDigest: string | null = null;
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as {
				correlationId: string;
				digest: string;
			};
			if (entry.correlationId === record.correlationId)
				latestDigest = entry.digest;
		} catch {
			// #4240 R22: a malformed line makes the latest seal indeterminate —
			// fail closed rather than letting an earlier entry stand as latest.
			return false;
		}
	}
	return latestDigest !== null && latestDigest === digest;
}

// #4240 R19/R21: state of the seal log for this correlation. A live 'intent'
// marker may only authorize recovery in the append-to-log window, i.e. when no
// seal was ever logged for the correlation — and that window may only be
// proven by an ABSENT log (no file, or a file with no entry for the
// correlation). Any other read error (permission, I/O, malformed line) is
// INDETERMINATE and must fail closed: an existing but unreadable log is not
// proof that no seal was logged.
type SettlementSealLogState = 'absent' | 'present' | 'indeterminate';

function settlementSealLogState(
	directory: string,
	record: BackgroundDelegationRecord,
): SettlementSealLogState {
	let lines: string[];
	try {
		lines = fs
			.readFileSync(settlementSealLogPath(directory), 'utf8')
			.split('\n');
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === 'ENOENT'
			? 'absent'
			: 'indeterminate';
	}
	let matched = false;
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as { correlationId: string };
			if (entry.correlationId === record.correlationId) matched = true;
		} catch {
			// A malformed line cannot be ruled out as this correlation's entry.
			return 'indeterminate';
		}
	}
	return matched ? 'present' : 'absent';
}

const INGESTION_RESULT_LOG = 'stage-b-ingestion-results';

function ingestionResultLogPath(directory: string): string {
	const rootTag = createHash('sha256')
		.update(fs.realpathSync(directory))
		.digest('hex')
		.slice(0, 16);
	return path.join(
		resolveHiveDataDir(),
		INGESTION_RESULT_LOG,
		`${rootTag}.jsonl`,
	);
}

function appendRegisteredIngestionOutcome(
	directory: string,
	record: BackgroundDelegationRecord,
	claimToken: string,
	outcome: DurableIngestionOutcome,
): void {
	const file = ingestionResultLogPath(directory);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(
		file,
		`${JSON.stringify({
			correlationId: record.correlationId,
			claimToken,
			outcome,
		})}\n`,
		{ mode: 0o600 },
	);
}

export function readRegisteredIngestionOutcome(
	directory: string,
	record: BackgroundDelegationRecord,
): DurableIngestionOutcome | null {
	try {
		let found: DurableIngestionOutcome | null = null;
		for (const line of fs
			.readFileSync(ingestionResultLogPath(directory), 'utf8')
			.split('\n')) {
			if (!line) continue;
			try {
				const entry = JSON.parse(line) as {
					correlationId?: string;
					claimToken?: string;
					outcome?: DurableIngestionOutcome;
				};
				if (
					entry.correlationId === record.correlationId &&
					entry.claimToken === record.ingestion?.claimToken &&
					['accepted', 'rejected', 'skipped', 'stale'].includes(
						String(entry.outcome),
					)
				) {
					found = entry.outcome ?? null;
				}
			} catch {
				return null;
			}
		}
		return found === record.ingestion?.outcome ? found : null;
	} catch {
		return null;
	}
}

function commitBackgroundSettlementHead(
	directory: string,
	record: BackgroundDelegationRecord,
): void {
	// #4240 R18: log the seal BEFORE the head rename so the committed seal is
	// durable independently of the head file.
	appendSettlementSealLog(directory, record);
	commitRecordHead(
		backgroundSettlementBinding(directory, record),
		backgroundSettlementRelPath(record),
		backgroundSettlementAuthority(record),
	);
}

/**
 * #4240 R15/R17: durable seal-intent marker. The settle transition writes this
 * marker (keyed by correlationId, bound to the exact authority digest and the
 * settle operationId) BEFORE appendRecord, then consumes it to a durable
 * 'sealed' tombstone once the head seal lands. A retry that finds an ABSENT head
 * can re-seal ONLY when the marker is present, still 'intent', and matches the
 * record's operationId; otherwise it fails closed. So neither a legacy/altered
 * headless terminal record nor a marker surviving a successful seal can mint
 * authority out of workspace data.
 */
const SETTLEMENT_SEAL_INTENT_DIR = 'stage-b-settlement-seal-intent';

function settlementSealIntentPath(
	directory: string,
	record: BackgroundDelegationRecord,
): string {
	const digest = createHash('sha256')
		.update(backgroundSettlementAuthority(record))
		.digest('hex');
	// Tag by project root so two projects sharing a correlationId cannot collide.
	const rootTag = createHash('sha256')
		.update(fs.realpathSync(directory))
		.digest('hex')
		.slice(0, 16);
	return path.join(
		resolveHiveDataDir(),
		SETTLEMENT_SEAL_INTENT_DIR,
		`${rootTag}.${record.correlationId}.${digest}.json`,
	);
}

interface SettlementSealIntent {
	correlationId: string;
	operationId: string;
	createdAtMs: number;
	state: 'intent' | 'sealed';
}

function writeSettlementSealIntent(
	directory: string,
	record: BackgroundDelegationRecord,
	operationId: string,
): void {
	const file = settlementSealIntentPath(directory, record);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(
		file,
		`${JSON.stringify({
			correlationId: record.correlationId,
			operationId,
			createdAtMs: Date.now(),
			state: 'intent' as const,
		})}\n`,
	);
}

function readSettlementSealIntent(
	directory: string,
	record: BackgroundDelegationRecord,
): SettlementSealIntent | null {
	try {
		return JSON.parse(
			fs.readFileSync(settlementSealIntentPath(directory, record), 'utf8'),
		) as SettlementSealIntent;
	} catch {
		return null;
	}
}

// #4240 R17: consume the marker by rewriting it to a durable 'sealed' tombstone,
// so a marker that survives a successful seal can never re-authorize a later
// headless retry. If the tombstone write fails, remove the marker instead, so a
// failed consumption never leaves a stale 'intent' behind either.
function consumeSettlementSealIntent(
	directory: string,
	record: BackgroundDelegationRecord,
): void {
	const file = settlementSealIntentPath(directory, record);
	const prior = readSettlementSealIntent(directory, record);
	try {
		fs.writeFileSync(
			file,
			`${JSON.stringify({
				correlationId: record.correlationId,
				operationId: prior?.operationId ?? '',
				createdAtMs: prior?.createdAtMs ?? Date.now(),
				state: 'sealed' as const,
			})}\n`,
		);
	} catch {
		try {
			fs.unlinkSync(file);
		} catch {
			/* best effort */
		}
	}
}

function verifyBackgroundSettlementHead(
	directory: string,
	record: BackgroundDelegationRecord,
): boolean {
	try {
		authenticateRecordBytes(
			backgroundSettlementBinding(directory, record),
			backgroundSettlementRelPath(record),
			backgroundSettlementAuthority(record),
		);
		return true;
	} catch {
		return false;
	}
}

/** #4240 R17: classify the existing settlement head for a same-token ingestion
 *  retry. `'current'` — the head already seals the post-ingestion record.
 *  `'pre-ingestion'` — the head is the settlement seal (ingestionOutcome null),
 *  the crash window where appendRecord landed but the re-seal did not. `'altered'`
 *  — the head matches neither, so the ledger's settlement fields were changed
 *  since the last seal and must not be re-signed. */
type SettlementHeadIngestionState = 'current' | 'pre-ingestion' | 'altered';

function verifySettlementHeadForIngestion(
	directory: string,
	record: BackgroundDelegationRecord,
): SettlementHeadIngestionState {
	const binding = backgroundSettlementBinding(directory, record);
	const rel = backgroundSettlementRelPath(record);
	try {
		authenticateRecordBytes(
			binding,
			rel,
			backgroundSettlementAuthority(record),
		);
		return 'current';
	} catch {
		/* not the post-ingestion seal */
	}
	try {
		authenticateRecordBytes(
			binding,
			rel,
			backgroundSettlementAuthorityWithOutcome(record, null),
		);
		return 'pre-ingestion';
	} catch {
		/* not the pre-ingestion seal */
	}
	return 'altered';
}

/**
 * Persist settlement progress or its terminal outcome. Once settled/preserved, every
 * replay returns the original snapshot and ignores recomputation attempts.
 */
export async function updateCoderSettlement(
	directory: string,
	correlationId: string,
	input: UpdateCoderSettlementInput,
): Promise<BackgroundDelegationRecord | null> {
	if (!correlationId || !input.operationId) return null;
	let result: BackgroundDelegationRecord | null = null;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				const existing = current?.coderSettlement;
				if (!current || !existing) return;
				if (existing.state === 'settled' || existing.state === 'preserved') {
					// #4240 R7/R11: the record is already terminal, but a crash between
					// appendRecord and commitBackgroundSettlementHead can leave the
					// durable head ABSENT. Re-seal only that proven crash window — an
					// ABSENT head on a settled record. A present head (verifying or
					// mismatched) is never re-sealed here: a mismatched head means the
					// ledger was altered since the last seal and must fail closed, not be
					// re-signed (mirrors the ingestion policy at the re-seal site).
					const priorBinding = backgroundSettlementBinding(directory, current);
					if (!authenticatedHeadExists(priorBinding)) {
						// #4240 R15/R17/R18/R19/R21: re-seal only with durable proof the
						// seal was intended for this exact authority — a seal-log entry
						// whose digest is the LATEST for the correlation (a committed seal
						// whose head was later lost) OR a live 'intent' marker matching the
						// operationId in the append-to-log window, proven by an ABSENT log.
						// A 'sealed' tombstone, a missing marker, a mismatched operation, a
						// surviving intent once any seal is logged, or an indeterminate log
						// all fail closed, so neither a legacy/altered headless terminal
						// record nor a stale marker can mint or replay authority.
						const intent = readSettlementSealIntent(directory, current);
						const intentProves =
							intent !== null &&
							intent.state === 'intent' &&
							intent.operationId === existing.operationId &&
							settlementSealLogState(directory, current) === 'absent';
						if (hasSettlementSealLog(directory, current) || intentProves) {
							commitBackgroundSettlementHead(directory, current);
							consumeSettlementSealIntent(directory, current);
						}
					}
					result = current;
					return;
				}
				if (
					existing.state !== 'settling' ||
					existing.operationId !== input.operationId
				) {
					return;
				}
				if (
					existing.sourceHeadAfterCommit !== undefined &&
					input.sourceHeadAfterCommit !== undefined &&
					existing.sourceHeadAfterCommit !== input.sourceHeadAfterCommit
				) {
					return;
				}
				if (
					existing.targetHeadBeforeMerge !== undefined &&
					input.targetHeadBeforeMerge !== undefined &&
					existing.targetHeadBeforeMerge !== input.targetHeadBeforeMerge
				) {
					return;
				}
				if (
					(input.state === 'settled' || input.state === 'preserved') &&
					!input.outcome
				) {
					return;
				}
				if (
					input.outcome &&
					((existing.provenance.worktree &&
						input.outcome.kind !== 'standard-worktree') ||
						(!existing.provenance.worktree &&
							input.outcome.kind !== 'shared-root'))
				) {
					return;
				}
				if (
					input.state === 'settled' &&
					input.outcome &&
					(input.outcome.result === 'partial' ||
						input.outcome.result === 'failed')
				) {
					return;
				}
				if (
					input.state === 'preserved' &&
					input.outcome &&
					input.outcome.result !== 'partial' &&
					input.outcome.result !== 'failed'
				) {
					return;
				}
				let observedFiles = existing.observedFiles;
				if (input.observedFiles !== undefined) {
					if (input.observedFiles === null) {
						observedFiles = null;
					} else {
						const normalized = normalizeBackgroundObservedFiles(
							input.observedFiles,
						);
						if (!normalized) return;
						observedFiles = normalized;
					}
				}
				if (input.state === 'settled' && observedFiles === null) return;

				const updatedAt = Date.now();
				const settlement: BackgroundCoderSettlement = {
					...existing,
					state: input.state,
					...(input.sourceHeadAfterCommit !== undefined
						? { sourceHeadAfterCommit: input.sourceHeadAfterCommit }
						: {}),
					...(input.targetHeadBeforeMerge !== undefined
						? { targetHeadBeforeMerge: input.targetHeadBeforeMerge }
						: {}),
					observedFiles,
					...(input.outcome ? { outcome: input.outcome } : {}),
					updatedAt,
				};
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					coderSettlement: settlement,
					updatedAt,
				};
				if (!RecordSchema.safeParse(next).success) return;
				const sealsSettlement =
					settlement.state === 'settled' || settlement.state === 'preserved';
				// #4240 R15: record the seal intent BEFORE the ledger append, so a crash
				// between appendRecord and the head seal is provably the interrupted
				// trusted transition for this exact authority.
				if (sealsSettlement)
					writeSettlementSealIntent(directory, next, input.operationId);
				appendRecord(directory, next);
				// #4240 R2: anchor the durable settlement authority with an external
				// head so the recovery consumer can reject forged/modified/replayed state.
				if (sealsSettlement) {
					commitBackgroundSettlementHead(directory, next);
					// #4240 R17: consume the marker to a 'sealed' tombstone so a marker
					// surviving this successful seal cannot re-authorize a later retry.
					consumeSettlementSealIntent(directory, next);
				}
				maybeCompactDelegationsLocked(directory);
				result = next;
			},
		);
		return result;
	} catch (err) {
		logger.warn(
			`[background] updateCoderSettlement failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

export interface LegacyCoderSettlementTransfer {
	taskId: string;
	transitionId: string;
}

/**
 * Replays a legacy-transfer coder terminal; resolves true when the record was
 * consumed. Z43: `'skipped'` = deliberately not replayed (not charged).
 */
export type LegacyCoderSettlementReconciler = (
	record: BackgroundDelegationRecord,
) => Promise<boolean | 'skipped'>;

export interface ReplacePendingBackgroundAdvisoryResult {
	advisory: BackgroundAdvisoryInboxEntry;
	replacedMessage?: string;
}

const MAX_LEGACY_CODER_SETTLEMENT_RECONCILERS = 32;
const RETRYABLE_LEGACY_SETTLEMENT_ERROR_CODES = new Set([
	'CODER_SETTLEMENT_LOCKED',
	'EACCES',
	'EBUSY',
	'EIO',
	'EPERM',
	'ETIMEDOUT',
]);
const legacyCoderSettlementReconcilers = new Map<
	string,
	LegacyCoderSettlementReconciler
>();
const legacyCoderSettlementReconcilerOrder: string[] = [];

/** Compare names by locale-independent UTF-16 code-unit order. */
function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Register the observer-owned replay callback for a project. Maintenance is
 * also invoked by admission and status paths that cannot receive the observer
 * instance directly, so this directory-keyed, bounded registry keeps those
 * backstops wired without retaining unbounded process state.
 */
export function registerLegacyCoderSettlementReconciler(
	directory: string,
	reconciler: LegacyCoderSettlementReconciler,
): void {
	const key = canonicalRootKeyFresh(directory);
	if (legacyCoderSettlementReconcilers.has(key)) {
		const existingIndex = legacyCoderSettlementReconcilerOrder.indexOf(key);
		if (existingIndex >= 0) {
			legacyCoderSettlementReconcilerOrder.splice(existingIndex, 1);
		}
		legacyCoderSettlementReconcilerOrder.push(key);
		legacyCoderSettlementReconcilers.set(key, reconciler);
		return;
	}
	if (
		legacyCoderSettlementReconcilerOrder.length >=
		MAX_LEGACY_CODER_SETTLEMENT_RECONCILERS
	) {
		const evicted = legacyCoderSettlementReconcilerOrder.shift();
		if (evicted) legacyCoderSettlementReconcilers.delete(evicted);
	}
	legacyCoderSettlementReconcilerOrder.push(key);
	legacyCoderSettlementReconcilers.set(key, reconciler);
}

function getLegacyCoderSettlementReconciler(
	directory: string,
): LegacyCoderSettlementReconciler | undefined {
	return legacyCoderSettlementReconcilers.get(canonicalRootKeyFresh(directory));
}

// r13 audit repair (P0-3): per-directory terminal-closeout reconcilers. The
// live completion observer registers itself so maintenance passes can re-drive
// crashed closeouts WITHOUT depending on a new host completion event arriving.
//
// Z43: a reconciler resolves `'skipped'` when it deliberately did NOT replay
// the record (the record is in flight in this observer, or another replay
// holds the observer's single-flight slot). A skipped pass is not charged
// against the journal's bounded re-drive budget; every other outcome —
// including a throw — counts as one replay attempt.
type TerminalCloseoutReconciler = (
	record: BackgroundDelegationRecord,
) => Promise<unknown>;
const terminalCloseoutReconcilers = new Map<
	string,
	TerminalCloseoutReconciler
>();
const terminalCloseoutReconcilerOrder: string[] = [];
const MAX_TERMINAL_CLOSEOUT_RECONCILERS = 8;

export function registerTerminalCloseoutReconciler(
	directory: string,
	reconciler: TerminalCloseoutReconciler,
): void {
	const key = canonicalRootKeyFresh(directory);
	if (terminalCloseoutReconcilers.has(key)) {
		const existingIndex = terminalCloseoutReconcilerOrder.indexOf(key);
		if (existingIndex >= 0) {
			terminalCloseoutReconcilerOrder.splice(existingIndex, 1);
		}
		terminalCloseoutReconcilerOrder.push(key);
		terminalCloseoutReconcilers.set(key, reconciler);
		return;
	}
	if (
		terminalCloseoutReconcilerOrder.length >= MAX_TERMINAL_CLOSEOUT_RECONCILERS
	) {
		const evicted = terminalCloseoutReconcilerOrder.shift();
		if (evicted) terminalCloseoutReconcilers.delete(evicted);
	}
	terminalCloseoutReconcilerOrder.push(key);
	terminalCloseoutReconcilers.set(key, reconciler);
}

function getTerminalCloseoutReconciler(
	directory: string,
): TerminalCloseoutReconciler | undefined {
	return terminalCloseoutReconcilers.get(canonicalRootKeyFresh(directory));
}

/**
 * Whether the record's terminal closeout still has un-acked steps (or has a
 * trusted terminal but no journal yet — the crash-between-claim-and-initialize
 * shape, and every pre-repair legacy record). r14 (P0-2): a step durably
 * marked `failed` is terminally closed — it does not keep the record in the
 * recovery set. Layer 23: a completed-terminal record with a live/recoverable
 * ingestion (claimed/retryable, never durably consumed) also stays in the set
 * even when its journal predates the ingestion_commit step.
 */
export function hasPendingTerminalCloseout(
	record: BackgroundDelegationRecord,
): boolean {
	if (record.batchId !== undefined) return false; // lanes settle elsewhere
	const terminal = record.terminalResult;
	if (!terminal) return false;
	const closeout = record.closeout;
	if (!closeout) return true;
	if (closeout.terminalEventId !== terminal.eventId) return true;
	if (Object.values(closeout.steps).some((step) => step.state === 'pending')) {
		return true;
	}
	// Layer 23 (the 2026-11-27 consumer 3.8 evening wedge): a record whose
	// durable terminal-result ingestion has NOT committed must stay in the
	// recovery set even when every journaled step is already completed — the
	// journal can predate the ingestion_commit step (initialized before that
	// step existed, ingestion apply failed afterwards). `record.ingestion` is
	// written exclusively by the ingestion claim/commit path (coder or
	// gate-bearing rounds), so its presence plus a non-consumed state proves
	// membership in the ingestion-claim set WITHOUT importing the role
	// predicate (stage-b-gates imports this module — a reverse import would
	// cycle). The re-drive upserts the missing step (initializeTerminalCloseout)
	// and acks it only on a durable consumed commit, so a completed step plus
	// consumed ingestion drops out of the recovery set. A step durably marked
	// `failed` (r14 P0-2: terminally closed with a visible reason) also drops
	// out — an authorized give-up must not re-drive forever.
	if (
		terminal.status === 'completed' &&
		record.ingestion !== undefined &&
		record.ingestion.state !== 'consumed' &&
		(closeout.steps.ingestion_commit?.state === undefined ||
			closeout.steps.ingestion_commit?.state === 'pending')
	) {
		return true;
	}
	return false;
}

/**
 * Bounded recovery pass: re-drive the closeout of terminal records with
 * pending steps. Runs OUTSIDE the store locks (the reconciler takes its own
 * locks), bounded by maxRecords — no O(all-records) work per ordinary event.
 */
/**
 * r14 audit repair (P1-4): per-directory recovery rotation cursor. The naive
 * `slice(0, maxRecords)` selection starves later records forever when the
 * head records cannot complete (persistently failing effects). The cursor
 * rotates the start position through the candidate list each pass, so every
 * pending record is eventually examined even with a stuck head.
 */
const terminalCloseoutRecoveryCursors = new Map<string, string>();
// F-002 (PR 3922 review): the cursor map is module-level state keyed by
// canonical root, so it must have an explicit eviction strategy (AGENTS.md
// invariant 8) — long-lived host processes serving many repos/worktrees
// would otherwise accumulate one entry per distinct root forever. The bound
// mirrors the sibling reconciler registries above (FIFO eviction on
// insertion, most-recently-updated roots refreshed). Eviction is safe: a
// lost cursor only resets that root's rotation to the head of its next
// recovery pass — the r14 fairness rotation re-converges from there.
const MAX_TERMINAL_CLOSEOUT_RECOVERY_CURSORS = 32;
const terminalCloseoutRecoveryCursorOrder: string[] = [];

function noteTerminalCloseoutRecoveryCursor(
	key: string,
	correlationId: string,
): void {
	if (terminalCloseoutRecoveryCursors.has(key)) {
		const existingIndex = terminalCloseoutRecoveryCursorOrder.indexOf(key);
		if (existingIndex >= 0) {
			terminalCloseoutRecoveryCursorOrder.splice(existingIndex, 1);
		}
		terminalCloseoutRecoveryCursorOrder.push(key);
		terminalCloseoutRecoveryCursors.set(key, correlationId);
		return;
	}
	if (
		terminalCloseoutRecoveryCursorOrder.length >=
		MAX_TERMINAL_CLOSEOUT_RECOVERY_CURSORS
	) {
		const evicted = terminalCloseoutRecoveryCursorOrder.shift();
		if (evicted) terminalCloseoutRecoveryCursors.delete(evicted);
	}
	terminalCloseoutRecoveryCursorOrder.push(key);
	terminalCloseoutRecoveryCursors.set(key, correlationId);
}

function rotateCloseoutCandidates<T extends { correlationId: string }>(
	directory: string,
	candidates: T[],
): T[] {
	if (candidates.length <= 1) return candidates;
	const cursor = terminalCloseoutRecoveryCursors.get(
		canonicalRootKeyFresh(directory),
	);
	if (!cursor) return candidates;
	const startIndex = candidates.findIndex(
		(record) => record.correlationId === cursor,
	);
	if (startIndex < 0) return candidates;
	const rotated = [
		...candidates.slice(startIndex + 1),
		...candidates.slice(0, startIndex + 1),
	];
	return rotated;
}

/**
 * Z43: may a maintenance pass replay this record's terminal closeout now?
 * The one re-drive gate shared by every maintenance replay path (the
 * terminal-closeout recovery pass and the legacy coder-settlement replay).
 * Pure.
 *
 * - `'orphaned'`: the journal references a superseded terminal event — it is
 *   retired, never replayed.
 * - `'exhausted'`: the journal's bounded budget is spent — never replayed.
 * - `'throttled'`: `now` is within {@link CLOSEOUT_REDRIVE_MIN_INTERVAL_MS} of
 *   the last charged replay, on either side — skipped, free. The window is
 *   symmetric like the charge-side re-check, so a pass whose `now` lags a
 *   stamp a concurrent pass just wrote skips rather than replays uncharged;
 *   a stamp at least one floor away (on either side) never throttles.
 * - `'ready'`: replay (no journal yet, or a journal with budget left).
 */
function closeoutRedriveGate(
	record: BackgroundDelegationRecord,
	now: number,
): 'ready' | 'orphaned' | 'exhausted' | 'throttled' {
	const closeout = record.closeout;
	const terminal = record.terminalResult;
	if (!closeout || !terminal) return 'ready';
	if (closeout.terminalEventId !== terminal.eventId) return 'orphaned';
	if ((closeout.redriveAttempts ?? 0) >= MAX_CLOSEOUT_REDRIVE_ATTEMPTS) {
		return 'exhausted';
	}
	if (
		closeout.lastRedriveAt !== undefined &&
		Math.abs(now - closeout.lastRedriveAt) < CLOSEOUT_REDRIVE_MIN_INTERVAL_MS
	) {
		return 'throttled';
	}
	return 'ready';
}

async function reconcileTerminalCloseouts(
	directory: string,
	maxRecords: number,
	onRecord?: MaintainBackgroundDelegationsOptions['onTerminalCloseoutPending'],
	now: number = Date.now(),
): Promise<number> {
	const reconciler = onRecord ?? getTerminalCloseoutReconciler(directory);
	if (!reconciler) return 0;
	const candidates = rotateCloseoutCandidates(
		directory,
		readDelegations(directory).filter(hasPendingTerminalCloseout),
	).slice(0, maxRecords);
	if (candidates.length === 0) return 0;
	let reDriven = 0;
	for (const record of candidates) {
		// Z43 (consumer coordination-event churn): an orphaned journal — one
		// whose terminalEventId references a superseded terminal event — can
		// never be acked by the replay (the step claims/acks are fenced against
		// the journal's event, and the full-pipeline replay ends in a
		// terminal-status sub-failure before any closeout step runs). Re-driving
		// it on every maintenance pass appended a fresh record-snapshot
		// coordination event per record per pass, forever (field: 59 of 82
		// churn records, ~968 stale events/day). Retire the orphaned journal
		// terminally (visible give-up reason, r14 P0-2 semantics) instead.
		// An orphan is NEVER replayed: when retirement fails (store lock
		// contention, IO), this pass skips the record without appending
		// anything and the next pass retries the retirement.
		const gate = closeoutRedriveGate(record, now);
		if (gate === 'orphaned') {
			if (
				await retireOrphanedTerminalCloseout(directory, record.correlationId)
			) {
				reDriven += 1;
			}
			continue;
		}
		// Z43: the bounded re-drive budget is enforced HERE — the single choke
		// point every caller shares (the registered observer reconciler and the
		// trusted-terminal / ingestion-rejection overrides alike). A journal
		// whose budget is already spent is not replayed: the budget call only
		// (re)applies the give-up, which is a no-op append-free pass while a
		// live step lease defers it.
		if (gate === 'exhausted') {
			await noteTerminalCloseoutRedriveAttempt(
				directory,
				record.correlationId,
				{
					now,
				},
			);
			continue;
		}
		// Z43 wall-clock floor: inside the minimum interval since the last
		// charged replay the pass skips the record — no replay, no charge, no
		// append — so the bounded budget spans minutes, not one burst of
		// event-driven maintenance passes.
		if (gate === 'throttled') continue;
		let skipped = false;
		try {
			skipped = (await reconciler(record)) === 'skipped';
			reDriven += 1;
		} catch (error) {
			logger.warn(
				`[background] terminal closeout recovery failed for ${record.correlationId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
		// Charge only a replay that actually ran (a throw counts — it ran and
		// failed). A deliberately skipped pass (record in flight, observer
		// single-flight slot busy) is free. The charge is itself a no-op when
		// the replay closed the journal.
		if (!skipped) {
			await noteTerminalCloseoutRedriveAttempt(
				directory,
				record.correlationId,
				{
					now,
				},
			);
		}
	}
	// Advance the rotation cursor to the LAST examined record: the next pass
	// starts after it, so head-of-line starvation cannot pin later records.
	noteTerminalCloseoutRecoveryCursor(
		canonicalRootKeyFresh(directory),
		candidates[candidates.length - 1].correlationId,
	);
	return reDriven;
}

/** Test-only seam for the bounded legacy-settlement reconciler registry. */
export const _internals = {
	readRetryDelayMs: DELEGATION_READ_RETRY_DELAY_MS,
	/**
	 * Two-phase rollout gate for the durable terminal-negative ingestion
	 * reason. Phase 1 (v7.206.2) shipped only the forward-compatible READER
	 * (DelegationIngestionSchema accepts `lastReason` on a consumed
	 * rejected/stale/skipped row) so a later writer could not strand older
	 * builds. Phase 2 (shipped, #4066/#4070) flips the WRITER: a
	 * consumed terminal-negative commit persists its bounded reason on the
	 * same atomic write as the consumed flip. Builds older than the phase-1
	 * reader still reject such a row (strict schema) — rolling back past the
	 * v7.206.2 reader is therefore no longer write-safe, which is exactly the
	 * one-release window the two-phase plan prescribed. Also the test seam
	 * that exercises the gate-off (phase-1 rollback) write path.
	 */
	persistTerminalIngestionReason: true,
	/** Test seam (#4204): 0 stops every time-limited sweep after its first row. */
	lockedSweepBudgetMs: LOCKED_SWEEP_BUDGET_MS,
	/** Test seam (#4204): the largest ledger for which close drops the database. */
	maxProjectionBytes: MAX_RECOVERY_PROJECTION_BYTES,
	/** Test-only seam for the delegation_read_uncertain emit registry. */
	delegationReadUncertainEmitCooldownMs:
		DELEGATION_READ_UNCERTAIN_EMIT_COOLDOWN_MS,
	resetDelegationReadUncertainRegistry: () => {
		delegationReadUncertainEmitAtByRoot.clear();
		delegationReadUncertainEmitOrder.length = 0;
	},
	delegationReadUncertainEmitOrderSnapshot: () => [
		...delegationReadUncertainEmitOrder,
	],
	delegationReadUncertainCooldownsSnapshot: () =>
		new Map(delegationReadUncertainEmitAtByRoot),
	getLegacyCoderSettlementReconciler,
	readFallbackDirectory,
	getLegacyCoderSettlementReconcilerOrder: () => [
		...legacyCoderSettlementReconcilerOrder,
	],
	resetLegacyCoderSettlementReconcilers: () => {
		legacyCoderSettlementReconcilers.clear();
		legacyCoderSettlementReconcilerOrder.length = 0;
	},
	/** Test-only seam for the bounded terminal-closeout recovery cursor map. */
	noteTerminalCloseoutRecoveryCursor,
	terminalCloseoutRecoveryCursorSnapshot: () => ({
		cursors: new Map(terminalCloseoutRecoveryCursors),
		order: [...terminalCloseoutRecoveryCursorOrder],
		maxCursors: MAX_TERMINAL_CLOSEOUT_RECOVERY_CURSORS,
	}),
	/** Test-only: what a restart does to the in-memory retry reasons (#4331). */
	resetCoderSettlementRetryReasons: () => coderSettlementRetryReasons.clear(),
	resetTerminalCloseoutRecoveryCursors: () => {
		terminalCloseoutRecoveryCursors.clear();
		terminalCloseoutRecoveryCursorOrder.length = 0;
	},
	/** #4204: the one retention decision; compaction and pruning call it here. */
	closedRetentionClass,
	/** Test-only seam for the bounded over-budget pass memo (#4204). */
	overBudgetPassMemoSnapshot: () => new Map(overBudgetPassMemo),
	resetOverBudgetPassMemo: () => {
		overBudgetPassMemo.clear();
	},
	reservationCoordinationRowLimit: MAX_COORDINATION_STATE_LIST_ROWS,
	writeBackgroundCoderReservations,
	/** Maintenance scope-binding renewal (PR #3971): fresh owner re-read. */
	readScopeRenewalOwner: findByCorrelationIdDetailed,
	/** Maintenance scope-binding renewal (PR #3971): the binding CAS. */
	renewClaimedScopeBinding: renewClaimedScopeBindingForDelegation,
	/**
	 * #4128 liveness-expiry phases (`expireStaleTerminalAdvisories`,
	 * `abandonUnclaimableCoderSettlements`): the give-up record's schema
	 * guard, and a fault-injection point run immediately before each give-up
	 * `appendRecord` (a no-op in production; the append itself stays a direct
	 * `appendRecord` call so the settle/admit census sees it). Test-only seam
	 * for the fail-open branches (a record that would not validate never
	 * occupies a batch slot; an append failure on one record never blocks the
	 * others).
	 */
	livenessExpiryStore: {
		isValid: (record: BackgroundDelegationRecord): boolean =>
			RecordSchema.safeParse(record).success,
		beforeAppend: (_record: BackgroundDelegationRecord): void => {},
	},
};

/** Record an exact legacy-WAL transfer that must be retried after contention. */
export async function markLegacyCoderSettlementTransferPending(
	directory: string,
	correlationId: string,
	transfer: LegacyCoderSettlementTransfer,
): Promise<BackgroundDelegationRecord | null> {
	return updateLegacyCoderSettlementTransfer(
		directory,
		correlationId,
		transfer,
	);
}

/** Clear a transfer marker only after the WAL is terminal and any replay succeeds. */
export async function clearLegacyCoderSettlementTransferPending(
	directory: string,
	correlationId: string,
): Promise<BackgroundDelegationRecord | null> {
	return updateLegacyCoderSettlementTransfer(directory, correlationId, null);
}

async function updateLegacyCoderSettlementTransfer(
	directory: string,
	correlationId: string,
	transfer: LegacyCoderSettlementTransfer | null,
): Promise<BackgroundDelegationRecord | null> {
	if (!correlationId) return null;
	let result: BackgroundDelegationRecord | null = null;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (!current) return;
				if (
					transfer &&
					(current.status === 'consumed' ||
						(current.legacyCoderSettlementTransfer &&
							(current.legacyCoderSettlementTransfer.taskId !==
								transfer.taskId ||
								current.legacyCoderSettlementTransfer.transitionId !==
									transfer.transitionId)))
				) {
					// A racing observer may already have consumed the terminal, or may
					// own a different exact transfer identity. Never resurrect/overwrite
					// that durable decision from a late failure report.
					result = current;
					return;
				}
				if (!transfer && !current.legacyCoderSettlementTransfer) {
					// Nothing to clear. A rewrite would only restart the 72 h window.
					result = current;
					return;
				}
				const updatedAt = Date.now();
				const next: BackgroundDelegationRecord = transfer
					? {
							...current,
							schemaVersion: current.schemaVersion === 4 ? 4 : 3,
							legacyCoderSettlementTransfer: {
								...transfer,
								updatedAt,
							},
							updatedAt,
						}
					: (() => {
							const { legacyCoderSettlementTransfer: _pending, ...rest } =
								current;
							return {
								...rest,
								schemaVersion: 3 as const,
								updatedAt,
							};
						})();
				if (!RecordSchema.safeParse(next).success) return;
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				result = next;
			},
		);
	} catch (error) {
		logger.warn(
			`[background] legacy coder settlement transfer marker update failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return result;
}

export type DelegationIngestionDisposition =
	| 'claimed'
	| 'retry'
	| 'busy'
	| 'not_ready'
	| 'preserved'
	| 'consumed';

export interface DelegationIngestionClaim {
	disposition: DelegationIngestionDisposition;
	record: BackgroundDelegationRecord;
}

export interface ClaimDelegationIngestionOptions {
	claimantId: string;
	now?: number;
	leaseMs?: number;
}

/**
 * Lease-backed CAS claim for ingestion.
 *
 * An interrupted claimant cannot strand the record permanently: after the
 * bounded lease expires, a replay may reclaim and retry the immutable settled
 * input. A still-live claim remains busy and must never be reported as success.
 */
export async function claimDelegationIngestion(
	directory: string,
	correlationId: string,
	options: ClaimDelegationIngestionOptions,
): Promise<DelegationIngestionClaim | null> {
	if (!correlationId || !options.claimantId) return null;
	const now = options.now ?? Date.now();
	const leaseMs = Math.max(
		1_000,
		Math.min(options.leaseMs ?? INGESTION_CLAIM_LEASE_MS, 5 * 60_000),
	);
	let claim: DelegationIngestionClaim | null = null;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (!current?.terminalResult) return;
				if (current.status === 'consumed') {
					claim = { disposition: 'consumed', record: current };
					return;
				}
				if (
					current.ingestion?.state === 'claimed' &&
					(current.ingestion.leaseExpiresAt ?? Number.MAX_SAFE_INTEGER) > now
				) {
					claim = { disposition: 'busy', record: current };
					return;
				}
				if (current.coderSettlement?.state === 'preserved') {
					claim = { disposition: 'preserved', record: current };
					return;
				}
				if (
					current.terminalResult.status !== 'completed' ||
					(current.normalizedAgent === 'coder' &&
						current.coderSettlement?.state !== 'settled')
				) {
					claim = { disposition: 'not_ready', record: current };
					return;
				}
				if (
					current.status !== 'completed' &&
					current.status !== 'ingestion_error'
				) {
					claim = { disposition: 'not_ready', record: current };
					return;
				}
				const disposition =
					current.status === 'ingestion_error' ||
					current.ingestion?.state === 'claimed'
						? 'retry'
						: 'claimed';
				const attempt = (current.ingestion?.attempt ?? 0) + 1;
				const claimToken = createHash('sha256')
					.update(
						JSON.stringify([correlationId, options.claimantId, attempt, now]),
					)
					.digest('hex');
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					ingestion: {
						state: 'claimed',
						attempt,
						updatedAt: now,
						claimToken,
						leaseExpiresAt: now + leaseMs,
						// Preserve the last retryable reason across the claim: the
						// claim itself has no verdict yet, and if this claim's lease
						// expires before any commit, the durable record still says why
						// the previous attempt failed.
						...(current.ingestion?.lastReason !== undefined
							? { lastReason: current.ingestion.lastReason }
							: {}),
					},
					updatedAt: now,
				};
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				claim = { disposition, record: next };
			},
		);
		return claim;
	} catch (err) {
		logger.warn(
			`[background] claimDelegationIngestion failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

/** Bound a retryable-commit reason for durable persistence (F3). */
function boundedIngestionReason(
	reason: string | undefined,
): string | undefined {
	if (reason === undefined) return undefined;
	// Single-line, control/bidi chars replaced with '?' (defense in depth: the reason is
	// echoed into the parent advisory). No length cap here — the code-point
	// safe cut below owns the bound.
	const cleaned = sanitizeDiagnosticText(reason, Number.MAX_SAFE_INTEGER);
	if (!cleaned) return undefined;
	if (cleaned.length <= 256) return cleaned;
	let cut = 253;
	// Never orphan a high surrogate at the cut.
	const prev = cleaned.charCodeAt(cut - 1);
	if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1;
	return `${cleaned.slice(0, cut)}...`;
}

/** Commit an ingestion claim to consumed or retryable ingestion_error.
 *
 * r14 audit repair (P0-1): the semantic outcome of the consumed commit is
 * stored under the SAME atomic persistence boundary as the `consumed`
 * flip — never in a second write. A `success` commit without an explicit
 * outcome is recorded as `accepted` (the caller asserts success); a
 * retryable commit never carries an outcome. Replays route on the stored
 * outcome via {@link readDurableIngestionOutcome}, never on `consumed`
 * alone. */
export async function recordDelegationIngestionResult(
	directory: string,
	correlationId: string,
	claimToken: string,
	success: boolean,
	options: {
		now?: number;
		outcome?: DurableIngestionOutcome;
		/** Reason of a retryable commit (bounded); on a consumed terminal-negative commit it persists as `lastReason` (phase 2 shipped). */
		reason?: string;
	} = {},
): Promise<BackgroundDelegationRecord | null> {
	if (!correlationId || !claimToken) return null;
	let result: BackgroundDelegationRecord | null = null;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (!current) return;
				const requestedOutcome = options.outcome ?? 'accepted';
				const registeredPendingOutcome =
					success &&
					current.ingestion?.state === 'claimed' &&
					current.ingestion.claimToken === claimToken &&
					readRegisteredIngestionOutcome(directory, {
						...current,
						status: 'consumed',
						ingestion: {
							...current.ingestion,
							state: 'consumed',
							outcome: requestedOutcome,
						},
					}) === requestedOutcome;
				if (
					registeredPendingOutcome &&
					current.ingestion?.state === 'claimed' &&
					current.ingestion.claimToken === claimToken
				) {
					// Complete a retry after the outcome was logged but the consumed
					// record append did not reach durable storage.
					const now = options.now ?? Date.now();
					const recovered: BackgroundDelegationRecord = {
						...current,
						status: 'consumed',
						ingestion: {
							...current.ingestion,
							state: 'consumed',
							updatedAt: now,
							outcome: requestedOutcome,
						},
						updatedAt: now,
					};
					const resealsSettlement =
						recovered.coderSettlement?.state === 'settled' ||
						recovered.coderSettlement?.state === 'preserved';
					let priorHeadVerified = false;
					if (resealsSettlement) {
						const priorBinding = backgroundSettlementBinding(
							directory,
							current,
						);
						if (authenticatedHeadExists(priorBinding)) {
							const headState = verifySettlementHeadForIngestion(
								directory,
								current,
							);
							const registeredOutcome = readRegisteredIngestionOutcome(
								directory,
								recovered,
							);
							const repairablePreIngestion =
								headState === 'pre-ingestion' &&
								registeredOutcome === requestedOutcome;
							if (
								registeredOutcome !== requestedOutcome ||
								(headState !== 'current' && !repairablePreIngestion)
							) {
								throw new Error(
									'BACKGROUND_SETTLEMENT_QUARANTINED: settlement head does not match the delegation ledger on outcome recovery',
								);
							}
							priorHeadVerified = true;
						}
					}
					appendRecord(directory, recovered);
					if (resealsSettlement && priorHeadVerified) {
						commitBackgroundSettlementHead(directory, recovered);
					}
					result = recovered;
					return;
				}
				if (
					(success &&
						current.status === 'consumed' &&
						current.ingestion?.state === 'consumed' &&
						current.ingestion.claimToken === claimToken) ||
					(!success &&
						current.status === 'ingestion_error' &&
						current.ingestion?.state === 'retryable' &&
						current.ingestion.claimToken === claimToken)
				) {
					// #4240 R14/R17: a prior call may have appended this transition and
					// crashed before re-sealing the settlement head. Re-seal here so a
					// same-token retry repairs the stale head instead of leaving Stage A
					// unable to verify the already-consumed record. But the retry reads the
					// settlement fields from the workspace ledger, so authenticate the prior
					// head first: re-seal only when the head is the post-ingestion seal or
					// the pre-ingestion (crash-stale) seal, and fail closed when it matches
					// neither (an altered ledger). An ABSENT head is never bootstrapped (R19).
					if (
						current.coderSettlement?.state === 'settled' ||
						current.coderSettlement?.state === 'preserved'
					) {
						const priorBinding = backgroundSettlementBinding(
							directory,
							current,
						);
						if (authenticatedHeadExists(priorBinding)) {
							const headState = verifySettlementHeadForIngestion(
								directory,
								current,
							);
							// A pre-ingestion seal can be repaired only when the durable
							// ingestion outcome matches this trusted retry request. The head
							// authenticates settlement fields; the ledger records the prior
							// accepted transition atomically with the consumed state.
							const retryOutcome = options.outcome;
							const registeredOutcome = readRegisteredIngestionOutcome(
								directory,
								current,
							);
							const outcomeMatches =
								retryOutcome !== undefined &&
								retryOutcome === registeredOutcome;
							const repairablePreIngestion =
								headState === 'pre-ingestion' && outcomeMatches;
							if (
								!outcomeMatches ||
								(headState !== 'current' && !repairablePreIngestion)
							) {
								throw new Error(
									'BACKGROUND_SETTLEMENT_QUARANTINED: settlement head does not match the delegation ledger on ingestion retry',
								);
							}
							commitBackgroundSettlementHead(directory, current);
						}
					}
					result = current;
					return;
				}
				if (
					current.ingestion?.state !== 'claimed' ||
					current.ingestion.claimToken !== claimToken ||
					(current.ingestion.leaseExpiresAt ?? 0) <= (options.now ?? Date.now())
				)
					return;
				const updatedAt = options.now ?? Date.now();
				// INTENTIONAL-EVENTLESS: post-terminal ingestion machinery (issue
				// #2700 disposition) — `consumed` follows a typed `completed`
				// claim (the record already carries its typed terminal event;
				// this is a terminal→post-terminal transition, not a first
				// terminal), and `ingestion_error` is a non-terminal retryable
				// state, so neither write establishes a first terminal
				// disposition.
				// F3 observability: a retryable commit persists WHY the attempt
				// failed and falls back to the previous reason when its caller has
				// none. An accepted consumption never carries one (the durable
				// schema refuses it). A consumed terminal-negative commit
				// (rejected/stale/skipped; 2026-12-05 field incident, 3.9
				// Reviewer-Slot-2) persists ONLY the reason its caller provided —
				// never an inherited retryable one — and only while
				// persistTerminalIngestionReason is on (default since #4070).
				const reasonProvided = boundedIngestionReason(options.reason);
				const acceptedSuccess =
					success &&
					(options.outcome === undefined || options.outcome === 'accepted');
				// Phase 2 of the two-phase rollout (follow-up #4070, shipped after
				// the v7.206.2 reader): a consumed terminal-negative commit
				// persists ONLY the reason its caller provided — never an
				// inherited retryable one. The gate-off branch below remains as
				// the test seam for the phase-1 rollback shape.
				const durableReason = acceptedSuccess
					? undefined
					: success
						? _internals.persistTerminalIngestionReason
							? reasonProvided
							: undefined
						: (reasonProvided ?? current.ingestion?.lastReason);
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					status: success ? 'consumed' : 'ingestion_error',
					ingestion: {
						state: success ? 'consumed' : 'retryable',
						attempt: current.ingestion.attempt,
						claimToken,
						updatedAt,
						// r14 audit repair (P0-1): the semantic outcome rides the
						// SAME atomic commit as the consumed flip, so a crash can
						// never leave a consumed record without its provable
						// outcome (or vice versa).
						...(success
							? { outcome: options.outcome ?? ('accepted' as const) }
							: {}),
						...(durableReason !== undefined
							? { lastReason: durableReason }
							: {}),
					},
					updatedAt,
				};
				// #4240 R7: the ingestion outcome is part of the settlement
				// authority, so the accepted/rejected transition must re-seal the
				// head — otherwise the head committed at settlement time no longer
				// matches the record and Stage A recovery rejects the accepted
				// settlement it is supposed to justify.
				const resealsSettlement =
					next.coderSettlement?.state === 'settled' ||
					next.coderSettlement?.state === 'preserved';
				// #4240 R13/R19: the re-seal signs settlement fields read from the
				// workspace ledger, so it may only re-anchor an EXISTING head that
				// still verifies. A present-but-mismatched head means the ledger was
				// altered since the last seal → fail closed instead of signing the
				// altered fields. An ABSENT head (unsealed/legacy record) is NOT
				// bootstrapped here: it stays non-authoritative until a fresh trusted
				// settlement transition seals it, so a workspace-selected binding can
				// never mint authority out of nothing.
				let priorHeadVerified = false;
				if (resealsSettlement) {
					const priorBinding = backgroundSettlementBinding(directory, current);
					if (authenticatedHeadExists(priorBinding)) {
						if (!verifyBackgroundSettlementHead(directory, current)) {
							throw new Error(
								'BACKGROUND_SETTLEMENT_QUARANTINED: prior settlement head does not match the delegation ledger',
							);
						}
						priorHeadVerified = true;
					}
				}
				if (success) {
					// Register first. If the process stops before appendRecord, the retry
					// sees the claimed record and can append the same outcome again.
					appendRegisteredIngestionOutcome(
						directory,
						next,
						claimToken,
						next.ingestion?.outcome ?? 'accepted',
					);
				}
				appendRecord(directory, next);
				if (resealsSettlement && priorHeadVerified) {
					commitBackgroundSettlementHead(directory, next);
				}
				maybeCompactDelegationsLocked(directory);
				result = next;
			},
		);
		return result;
	} catch (err) {
		logger.warn(
			`[background] recordDelegationIngestionResult failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

export interface PutPendingBackgroundAdvisoryInput {
	eventId: string;
	parentSessionId: string;
	message: string;
	createdAt?: number;
}

/** Establish one immutable durable advisory for the terminal event. */
export async function putPendingBackgroundAdvisory(
	directory: string,
	correlationId: string,
	input: PutPendingBackgroundAdvisoryInput,
): Promise<BackgroundAdvisoryInboxEntry | null> {
	const createdAt = input.createdAt ?? Date.now();
	const parsed = AdvisoryInboxSchema.safeParse({
		eventId: input.eventId,
		parentSessionId: input.parentSessionId,
		state: 'pending',
		message: input.message,
		createdAt,
	});
	if (!correlationId || !parsed.success) return null;
	let result: BackgroundAdvisoryInboxEntry | null = null;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (
					!current?.terminalResult ||
					current.terminalResult.eventId !== parsed.data.eventId ||
					current.parentSessionId !== parsed.data.parentSessionId
				) {
					return;
				}
				if (current.advisoryInbox) {
					if (
						current.advisoryInbox.eventId === parsed.data.eventId &&
						current.advisoryInbox.parentSessionId ===
							parsed.data.parentSessionId &&
						current.advisoryInbox.message === parsed.data.message
					) {
						result = current.advisoryInbox;
					}
					return;
				}
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					advisoryInbox: parsed.data,
					updatedAt: Math.max(createdAt, current.updatedAt + 1),
				};
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				result = parsed.data;
			},
		);
		return result;
	} catch (err) {
		logger.warn(
			`[background] putPendingBackgroundAdvisory failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

/**
 * Replace a pending transfer-warning advisory with the corrected terminal
 * status after durable legacy-WAL reconciliation. The replacement is narrowly
 * gated by the exact terminal identity and the warning marker so the ordinary
 * one-advisory-per-event immutability contract remains intact.
 */
export async function replacePendingBackgroundAdvisory(
	directory: string,
	correlationId: string,
	input: PutPendingBackgroundAdvisoryInput,
): Promise<ReplacePendingBackgroundAdvisoryResult | null> {
	const createdAt = input.createdAt ?? Date.now();
	const parsed = AdvisoryInboxSchema.safeParse({
		eventId: input.eventId,
		parentSessionId: input.parentSessionId,
		state: 'pending',
		message: input.message,
		createdAt,
	});
	if (!correlationId || !parsed.success) return null;
	let result: ReplacePendingBackgroundAdvisoryResult | null = null;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				const existing = current?.advisoryInbox;
				if (
					!current?.terminalResult ||
					current.terminalResult.eventId !== parsed.data.eventId ||
					current.parentSessionId !== parsed.data.parentSessionId ||
					!existing ||
					!existing.message.includes(
						LEGACY_CODER_SETTLEMENT_PENDING_ADVISORY_MARKER,
					) ||
					parsed.data.message.includes(
						LEGACY_CODER_SETTLEMENT_PENDING_ADVISORY_MARKER,
					)
				) {
					if (
						existing &&
						existing.eventId === parsed.data.eventId &&
						existing.parentSessionId === parsed.data.parentSessionId &&
						existing.message === parsed.data.message
					) {
						result = { advisory: existing };
					}
					return;
				}
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					advisoryInbox: parsed.data,
					updatedAt: Math.max(createdAt, current.updatedAt + 1),
				};
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				result = {
					advisory: parsed.data,
					replacedMessage: existing.message,
				};
			},
		);
		return result;
	} catch (err) {
		logger.warn(
			`[background] replacePendingBackgroundAdvisory failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

/**
 * r13 audit repair (P0-3): initialize the terminal closeout journal with the
 * exact set of required steps for this terminal (role/applicability decided
 * by the observer). Event-fenced CAS under the store lock: only succeeds
 * when the record's durable terminal eventId matches. Idempotent — an
 * existing journal for the SAME terminal is kept (its step states are
 * preserved); a journal for a DIFFERENT terminal is refused (stale writer).
 */
export async function initializeTerminalCloseout(
	directory: string,
	correlationId: string,
	terminalEventId: string,
	requiredSteps: readonly TerminalCloseoutStep[],
): Promise<boolean> {
	if (!correlationId || !terminalEventId) return false;
	const now = Date.now();
	let ok = false;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (
					!current?.terminalResult ||
					current.terminalResult.eventId !== terminalEventId
				) {
					return;
				}
				if (current.closeout) {
					// Same terminal: keep existing step states (a re-drive must not
					// reset completed steps). Different terminal: refuse.
					if (current.closeout.terminalEventId !== terminalEventId) return;
					// Layer 23 upsert: a same-terminal replay ADDS required steps the
					// journal predates (e.g. ingestion_commit on records whose journal
					// was initialized before that step existed) as pending while
					// preserving every existing step state. Without the upsert a
					// legacy journal could never grow the step, and recovery could
					// never ack the ingestion commit it just re-drove.
					const missingSteps = requiredSteps.filter(
						(step) => current.closeout?.steps[step] === undefined,
					);
					if (missingSteps.length > 0) {
						const upsertedSteps: BackgroundDelegationCloseout['steps'] = {
							...current.closeout.steps,
						};
						for (const step of missingSteps) {
							upsertedSteps[step] = { state: 'pending', updatedAt: now };
						}
						appendRecord(directory, {
							...current,
							closeout: {
								...current.closeout,
								steps: upsertedSteps,
							},
						});
					}
					ok = true;
					return;
				}
				const steps: BackgroundDelegationCloseout['steps'] = {};
				for (const step of requiredSteps) {
					steps[step] = { state: 'pending', updatedAt: now };
				}
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					closeout: {
						schemaVersion: 1,
						terminalEventId,
						steps,
						updatedAt: now,
					},
					updatedAt: now,
				};
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				ok = true;
			},
		);
	} catch (err) {
		logger.warn(
			`[background] initializeTerminalCloseout failed: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
	return ok;
}

/**
 * Mark one closeout step completed. Event-fenced CAS under the store lock:
 * the step is ONLY acked for the exact terminal event the caller processed.
 * A crash between the business effect and this ack leaves the step pending
 * (re-drivable); a late mark for a superseded terminal is refused.
 *
 * r14 audit repair (P1-4): when `options.leaseToken` is provided, the ack is
 * ADDITIONALLY fenced on the step's durable execution lease — a stale worker
 * whose lease was stolen (or whose step is leased by a live worker) can
 * never ack. Without a token (pure acks that ran no effect, and legacy
 * callers), a step carrying a live foreign lease is refused (busy); a step
 * without a lease keeps the pre-r14 eventId-fenced behavior.
 */
export async function markTerminalCloseoutStepCompleted(
	directory: string,
	correlationId: string,
	terminalEventId: string,
	step: TerminalCloseoutStep,
	options: { leaseToken?: string } = {},
): Promise<boolean> {
	if (!correlationId || !terminalEventId) return false;
	const now = Date.now();
	let ok = false;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (
					!current?.terminalResult ||
					current.terminalResult.eventId !== terminalEventId
				) {
					return;
				}
				const closeout: BackgroundDelegationCloseout =
					current.closeout &&
					current.closeout.terminalEventId === terminalEventId
						? current.closeout
						: {
								schemaVersion: 1,
								terminalEventId,
								steps: {},
								updatedAt: now,
							};
				const existing = closeout.steps[step];
				if (existing?.state === 'completed') {
					ok = true;
					return;
				}
				if (existing?.state === 'failed') {
					// A durably failed step is terminally closed — it cannot be
					// retroactively completed (r14 P0-2).
					return;
				}
				if (options.leaseToken !== undefined) {
					// Lease-fenced ack (r14 P1-4): only the current lease holder
					// may complete the step it claimed.
					if (existing?.leaseToken !== options.leaseToken) {
						return;
					}
				} else if (
					existing?.leaseToken !== undefined &&
					(existing.leaseExpiresAt ?? 0) > now
				) {
					// A pure ack (no effect ran) must not complete a step a live
					// worker currently owns; the lease owner resolves it.
					return;
				}
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					closeout: {
						...closeout,
						steps: {
							...closeout.steps,
							[step]: {
								state: 'completed',
								completedAt: now,
								updatedAt: now,
							},
						},
						updatedAt: now,
					},
					updatedAt: now,
				};
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				ok = true;
			},
		);
	} catch (err) {
		logger.warn(
			`[background] markTerminalCloseoutStepCompleted failed: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
	return ok;
}

/**
 * r14 audit repair (P0-2): mark one closeout step as PERMANENTLY failed.
 * Event-fenced CAS under the store lock, mirroring
 * {@link markTerminalCloseoutStepCompleted}. A failed step is terminally
 * visible in the journal (with its reason) and is NOT re-driven by recovery —
 * the durable failure state is the recovery record. Returns false when the
 * failure state itself could not be persisted (the step then stays pending,
 * which is the conservative fallback: recovery keeps re-driving it).
 */
export async function markTerminalCloseoutStepFailed(
	directory: string,
	correlationId: string,
	terminalEventId: string,
	step: TerminalCloseoutStep,
	reason: string,
	options: { leaseToken?: string } = {},
): Promise<boolean> {
	if (!correlationId || !terminalEventId || !reason) return false;
	const now = Date.now();
	let ok = false;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (
					!current?.terminalResult ||
					current.terminalResult.eventId !== terminalEventId
				) {
					return;
				}
				const closeout: BackgroundDelegationCloseout =
					current.closeout &&
					current.closeout.terminalEventId === terminalEventId
						? current.closeout
						: {
								schemaVersion: 1,
								terminalEventId,
								steps: {},
								updatedAt: now,
							};
				const existing = closeout.steps[step];
				if (existing?.state === 'failed') {
					ok = true;
					return;
				}
				if (existing?.state === 'completed') {
					// A completed step cannot be retroactively failed.
					return;
				}
				// r14 (P1-4): a lease-fenced failure mark — only the current
				// lease holder may terminally fail the step it claimed.
				if (
					options.leaseToken !== undefined &&
					existing?.leaseToken !== options.leaseToken
				) {
					return;
				}
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					closeout: {
						...closeout,
						steps: {
							...closeout.steps,
							[step]: {
								state: 'failed',
								reason: reason.slice(0, 512),
								updatedAt: now,
							},
						},
						updatedAt: now,
					},
					updatedAt: now,
				};
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				ok = true;
			},
		);
	} catch (err) {
		logger.warn(
			`[background] markTerminalCloseoutStepFailed failed: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
	return ok;
}

/** Disposition of a closeout-step lease claim (r14 audit repair P1-4). */
export interface TerminalCloseoutStepClaim {
	disposition:
		| 'claimed'
		/** Another live worker holds an unexpired lease on this step. */
		| 'busy'
		/** The step is terminally closed (completed or durably failed). */
		| 'closed'
		/** The record's terminal no longer matches — the caller is stale. */
		| 'stale';
	/** The CAS token for the acquired lease (disposition 'claimed' only). */
	leaseToken?: string;
}

/**
 * r14 audit repair (P1-4): durably claim the execution lease of ONE pending
 * closeout step before its effect runs. Event-fenced CAS under the store
 * lock: the record's terminal must match exactly (a stale worker is
 * refused), a terminally closed step is not claimable, and an unexpired
 * foreign lease is busy. An expired lease is stolen (crash recovery): the
 * previous holder's later ack fails its token CAS and can never complete a
 * step the new holder owns. The same claimant re-claiming its own unexpired
 * lease is idempotent (same token returned).
 *
 * GUARANTEE CLASS (documented, not exactly-once): the lease prevents
 * DUPLICATE ACKS and stale-worker writes; duplicate effect EXECUTION across
 * a lease steal remains possible in the crash window (claim expired → new
 * worker runs the effect while the old one still does) — every journal-gated
 * effect is therefore required to be idempotent with a stable idempotency
 * key (advisories dedupe by eventId, the context map upserts by task id,
 * telemetry dedupes by record id, the critic-approval ledger dedupes by call
 * id). Exactly-once execution against non-transactional sinks is impossible;
 * the documented guarantee is at-least-once-execution + exactly-once-ack.
 */
export async function claimTerminalCloseoutStep(
	directory: string,
	correlationId: string,
	terminalEventId: string,
	step: TerminalCloseoutStep,
	options: { claimantId: string; now?: number; leaseMs?: number },
): Promise<TerminalCloseoutStepClaim | null> {
	if (!correlationId || !terminalEventId || !step || !options.claimantId) {
		return null;
	}
	const now = options.now ?? Date.now();
	const leaseMs = Math.max(
		1_000,
		Math.min(options.leaseMs ?? TERMINAL_CLOSEOUT_LEASE_MS, 5 * 60_000),
	);
	let claim: TerminalCloseoutStepClaim | null = null;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (
					!current?.terminalResult ||
					current.terminalResult.eventId !== terminalEventId
				) {
					claim = { disposition: 'stale' };
					return;
				}
				const closeout: BackgroundDelegationCloseout =
					current.closeout &&
					current.closeout.terminalEventId === terminalEventId
						? current.closeout
						: {
								schemaVersion: 1,
								terminalEventId,
								steps: {},
								updatedAt: now,
							};
				const existing = closeout.steps[step];
				if (existing?.state === 'completed' || existing?.state === 'failed') {
					claim = { disposition: 'closed' };
					return;
				}
				if (
					existing?.leaseToken !== undefined &&
					existing.leaseClaimant !== options.claimantId &&
					(existing.leaseExpiresAt ?? 0) > now
				) {
					claim = { disposition: 'busy' };
					return;
				}
				if (
					existing?.leaseToken !== undefined &&
					existing.leaseClaimant === options.claimantId &&
					(existing.leaseExpiresAt ?? 0) > now
				) {
					// Idempotent re-claim by the same live worker.
					claim = {
						disposition: 'claimed',
						leaseToken: existing.leaseToken,
					};
					return;
				}
				// No lease, an expired lease, or a foreign expired lease: claim
				// (or steal) it with a fresh token.
				const leaseToken = createHash('sha256')
					.update(
						JSON.stringify([
							correlationId,
							terminalEventId,
							step,
							options.claimantId,
							now,
						]),
					)
					.digest('hex');
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					closeout: {
						...closeout,
						steps: {
							...closeout.steps,
							[step]: {
								state: 'pending',
								leaseClaimant: options.claimantId,
								leaseToken,
								leaseExpiresAt: now + leaseMs,
								updatedAt: now,
							},
						},
						updatedAt: now,
					},
					updatedAt: now,
				};
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				claim = { disposition: 'claimed', leaseToken };
			},
		);
		return claim;
	} catch (err) {
		logger.warn(
			`[background] claimTerminalCloseoutStep failed: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
		return null;
	}
}

/**
 * r14 audit repair (P1-4): release a step's execution lease after a
 * retryable failure so recovery can retry immediately instead of waiting
 * for the lease to expire. Token-fenced CAS: a stale worker cannot release a
 * lease another worker owns.
 */
export async function releaseTerminalCloseoutStepLease(
	directory: string,
	correlationId: string,
	terminalEventId: string,
	step: TerminalCloseoutStep,
	leaseToken: string,
): Promise<boolean> {
	if (!correlationId || !terminalEventId || !step || !leaseToken) {
		return false;
	}
	const now = Date.now();
	let ok = false;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (
					!current?.terminalResult ||
					current.terminalResult.eventId !== terminalEventId
				) {
					return;
				}
				const closeout = current.closeout;
				if (!closeout || closeout.terminalEventId !== terminalEventId) return;
				const existing = closeout.steps[step];
				if (
					existing?.state !== 'pending' ||
					existing.leaseToken !== leaseToken
				) {
					return;
				}
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					closeout: {
						...closeout,
						steps: {
							...closeout.steps,
							[step]: {
								state: 'pending',
								updatedAt: now,
							},
						},
						updatedAt: now,
					},
					updatedAt: now,
				};
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				ok = true;
			},
		);
	} catch (err) {
		logger.warn(
			`[background] releaseTerminalCloseoutStepLease failed: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
	return ok;
}

/**
 * Z43 (consumer coordination-event churn): retire an ORPHANED closeout
 * journal — one whose `terminalEventId` references a terminal event the
 * record no longer carries (the terminal was superseded after the journal was
 * initialized). Such a journal can never be acked: `initializeTerminalCloseout`
 * refuses a different terminal, every step claim/ack for the current terminal
 * is fenced against the journal's event, and `hasPendingTerminalCloseout`
 * keeps the record in the recovery set forever — so the maintenance pass
 * re-drove it on every pass, appending a fresh record-snapshot coordination
 * event each time (field: 59 of 82 churn records were this shape).
 *
 * The retirement re-initializes the journal on the CURRENT terminal event:
 * pending steps become `failed` with the visible orphaned-retirement reason
 * (bounded give-up, r14 P0-2 semantics — the record drops out of the recovery
 * set), while completed/failed steps keep their state verbatim (the effects
 * of the superseded event already ran). The fresh journal starts without a
 * `redriveAttempts` count, so a genuinely new obligation gets a full budget.
 * Idempotent: a journal already matching the current terminal is a no-op.
 */
export async function retireOrphanedTerminalCloseout(
	directory: string,
	correlationId: string,
	options: { now?: number } = {},
): Promise<boolean> {
	if (!correlationId) return false;
	const now = options.now ?? Date.now();
	let retired = false;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (!current?.terminalResult || !current.closeout) return;
				if (
					current.closeout.terminalEventId === current.terminalResult.eventId
				) {
					return;
				}
				const steps: BackgroundDelegationCloseout['steps'] = {};
				for (const [step, state] of Object.entries(current.closeout.steps)) {
					steps[step as TerminalCloseoutStep] =
						state.state === 'pending'
							? {
									state: 'failed',
									reason: ORPHANED_CLOSEOUT_RETIREMENT_REASON,
									updatedAt: now,
								}
							: state;
				}
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					closeout: {
						schemaVersion: 1,
						terminalEventId: current.terminalResult.eventId,
						steps,
						updatedAt: now,
					},
					updatedAt: now,
				};
				if (!RecordSchema.safeParse(next).success) return;
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				retired = true;
				logger.warn(
					`[background] retired orphaned closeout journal for ${correlationId}: journal terminal ${current.closeout.terminalEventId} superseded by ${current.terminalResult.eventId}; pending steps failed (bounded give-up)`,
				);
			},
		);
	} catch (err) {
		logger.warn(
			`[background] retireOrphanedTerminalCloseout failed: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
	return retired;
}

/**
 * #4128 (review F-10): at most this many correlation ids are named per
 * liveness give-up fact and per give-up log line. The counts are always
 * exact; only the id list is capped (the 20-entry maintenance-fact ring and
 * the log line stay bounded however large the burst).
 */
const MAX_LIVENESS_GIVE_UP_IDS_NAMED = 8;

/**
 * #4128 (review F-11): failed give-up appends tolerated per phase per pass
 * before the phase stops. A failed append never consumes a batch slot (one
 * record the store keeps rejecting must not cost the healthy records behind
 * it their disposal), and a store-wide failure (every append throws) still
 * stops after this many attempts instead of walking the whole store.
 */
const MAX_LIVENESS_GIVE_UP_APPEND_FAILURES = 16;

/** `a, b, c (+N more)` — the bounded id list of one give-up summary. */
function nameLivenessGiveUpIds(ids: readonly string[]): string {
	const named = ids
		.slice(0, MAX_LIVENESS_GIVE_UP_IDS_NAMED)
		.map((id) => (id.length > 128 ? `${id.slice(0, 128)}…` : id));
	const more = ids.length - named.length;
	return `${named.join(', ')}${more > 0 ? ` (+${more} more)` : ''}`;
}

/**
 * #4128 (review F-10): ONE summary maintenance fact for one give-up
 * disposition of one liveness-expiry phase — the count and a capped id list
 * ride in the reason, the first id in `correlationId` — instead of one fact
 * per record, which flooded the 20-entry fact ring and pushed earlier
 * failure/contention facts out. Null when the disposition is empty.
 */
function livenessGiveUpFact(
	at: number,
	kind: 'advisory-expired' | 'settlement-abandoned',
	reason: string,
	correlationIds: readonly string[],
): DelegationMaintenanceFact | null {
	const first = correlationIds[0];
	if (first === undefined) return null;
	return {
		at,
		kind,
		...(first.length <= 256 ? { correlationId: first } : {}),
		reason:
			`${reason} [${correlationIds.length} this pass: ${nameLivenessGiveUpIds(correlationIds)}]`.slice(
				0,
				2_000,
			),
	};
}

/**
 * #4128 (review F-3): the `updatedAt` a liveness give-up append stamps —
 * strictly newer than the record's own snapshot (so the checkpoint-baseline
 * fold in {@link foldLedgerTail}, which admits a tail line only when it is
 * strictly newer, still lands it), but NOT `now`. A give-up is bookkeeping on
 * a record that has been idle for the whole TTL, not fresh activity: stamping
 * `now` made every record of a disposal burst a YOUNG closed summary, and the
 * {@link TOMBSTONE_MIN_AGE_MS} retention rule then refused to evict any of
 * them while the checkpoint was over budget — compaction stayed blocked for
 * up to 72 h after the burst (field: "checkpoint byte budget would evict a
 * young closed summary"). `updatedAt` does not say which round is the latest:
 * {@link latestDispatchedCoderTask} compares `createdAt` (#4379), so a
 * give-up cannot change that choice. No persisted field is added (RecordSchema
 * is strict; a new field would make older builds reject the row).
 */
function livenessGiveUpUpdatedAt(record: BackgroundDelegationRecord): number {
	return record.updatedAt + 1;
}

/**
 * #4128 (closeout-critic A): a completed-terminal record whose durable
 * ingestion has not committed, and that a bounded driver can still ingest.
 * The ingestion re-drive (the terminal-closeout replay of the Layer-23
 * recovery set, or the completion observer) ingests from the record's OWN
 * result body; `buildClosedSummary` drops that body, so compacting such a
 * record turns the later re-drive into a durable `rejected` ingestion ("no
 * valid structured verdict"). The hold is bounded by the ingestion's own
 * termini: a consumed ingestion, an exhausted ingestion budget
 * ({@link isIngestionRedriveExhausted}), and an ingestion the closeout
 * give-up abandoned ({@link isIngestionCommitGivenUp}) all release it. The
 * claim gate refuses a non-`completed` terminal AND a record status other than
 * `completed`/`ingestion_error`, so neither is ever held here — an
 * operator-finalized or `stale` record with a leftover claim cannot become a
 * permanent hold. The hold applies only while a terminal-closeout re-drive
 * owns the record ({@link hasPendingTerminalCloseout}): a lane record, or a
 * settled closeout journal beside a `retryable` ingestion, has no driver that
 * would ever charge the ingestion budget, so it is released. Pure.
 */
function hasDrivableUnconsumedIngestion(
	record: BackgroundDelegationRecord,
	now: number,
): boolean {
	const ingestion = record.ingestion;
	if (!ingestion || ingestion.state === 'consumed') return false;
	if (record.terminalResult?.status !== 'completed') return false;
	if (record.status !== 'completed' && record.status !== 'ingestion_error') {
		return false;
	}
	if (!hasPendingTerminalCloseout(record)) return false; // no re-drive owns it (lane, or settled journal)
	return (
		!isIngestionRedriveExhausted(record, now) &&
		!isIngestionCommitGivenUp(record, now)
	);
}

/**
 * #4128 (review F-7, generalized by closeout-critic A/B): does a terminal
 * re-drive still own this record, so a liveness give-up must leave it alone?
 *
 * - A pending terminal closeout ({@link hasPendingTerminalCloseout}) whose
 *   re-drive gate is neither orphaned nor exhausted: `reconcileTerminalCloseouts`
 *   will replay it through the journal-gated pipeline. That replay can
 *   (re)establish the parent advisory slot (`putPendingBackgroundAdvisory`
 *   writes a FRESH slot when none exists — an expired slot would resurrect as
 *   checkpoint-live for another whole TTL, with the same eventId also rehomed
 *   into `closeoutAdvisories`), can re-create an abandoned coder settlement
 *   (`claimCoderSettlement` builds a fresh `pending` one), and ingests from
 *   the record's result body.
 * - A drivable un-consumed ingestion ({@link hasDrivableUnconsumedIngestion}).
 *
 * Bounded: the re-drive retires orphaned journals and gives exhausted ones
 * up (then this predicate releases the record), and the ingestion hold ends
 * at the ingestion's own termini. Pure.
 */
function terminalRedriveOwnsRecord(
	record: BackgroundDelegationRecord,
	now: number,
): boolean {
	if (hasDrivableUnconsumedIngestion(record, now)) return true;
	if (!hasPendingTerminalCloseout(record)) return false;
	const gate = closeoutRedriveGate(record, now);
	return gate !== 'orphaned' && gate !== 'exhausted';
}

export interface ExpireStaleTerminalAdvisoriesResult {
	/** Slots cleared this pass (rehomed + droppedAtCap). */
	expired: number;
	/**
	 * Slots whose body was rehomed into `closeoutAdvisories`: deliverable
	 * only until compaction evicts the closed summary, under byte-budget
	 * pressure or once the message is older than {@link CLOSEOUT_HOLD_MS}
	 * (possibly in this same pass) — not a delivery guarantee.
	 */
	rehomed: number;
	/** Slots cleared WITHOUT a rehome because the list was full (cap 4). */
	droppedAtCap: number;
	/** Eligible records skipped because the give-up record would not validate. */
	skippedInvalid: number;
	/** Eligible records whose give-up append threw (retried on a later pass). */
	appendFailures: number;
	/** Every expired record, in append order. */
	correlationIds: string[];
	rehomedCorrelationIds: string[];
	droppedAtCapCorrelationIds: string[];
}

/**
 * #4128 (checkpoint compaction unblock): expire the pending advisory-inbox
 * slots of TERMINAL records that no delivery lease has served for the whole
 * {@link STALE_TERMINAL_ADVISORY_TTL_MS} window. Field shape (2026-12-10):
 * every one of 439 ledger records was checkpoint-live through exactly such a
 * slot, so the serialized checkpoint stayed over its byte budget and
 * compaction skipped forever.
 *
 * Disposition (bounded, visible):
 * - The advisory BODY is rehomed into the bounded `closeoutAdvisories` list
 *   (dedupe by eventId, cap 4 — the `putTerminalCloseoutAdvisory` semantics),
 *   which `preparePendingBackgroundAdvisories` also leases from, so a parent
 *   that returns later can still be delivered the message. A rehomed entry
 *   drops any expired preparation lease (a fresh delivery re-leases).
 * - At the cap (4 entries, no eventId duplicate) the slot is cleared WITHOUT
 *   a rehome and the body is dropped: once compaction retires the ledger
 *   lines that carried it, no durable copy remains. The drop is reported
 *   separately from a rehome — `droppedAtCap` here, a distinct
 *   {@link TERMINAL_ADVISORY_DROPPED_AT_CAP_REASON} maintenance fact, and the
 *   pass's warning — never folded into the rehome count.
 * - The single-slot `advisoryInbox` field is removed in the same append as
 *   the rehome, so `isCheckpointLiveRecord` stops holding the record. The
 *   append keeps the record's pre-disposal age ({@link livenessGiveUpUpdatedAt}).
 *
 * Skipped: records with a pending legacy coder-settlement transfer (the Z43
 * legacy replay owns their advisory lifecycle end-to-end), and records a
 * terminal re-drive still owns ({@link terminalRedriveOwnsRecord}: a pending
 * closeout whose re-drive gate is neither orphaned nor exhausted — the replay
 * could re-establish the slot or ingest from the body — or a drivable
 * un-consumed ingestion). Closeout-critic A: expiring a Layer-23 record
 * (parent_advisory done, ingestion_commit pending) released its last
 * checkpoint hold, the same pass compacted it into a body-less closed
 * summary, and the re-drive then committed a durable `rejected` ingestion.
 *
 * Bounded to `maxRecords` expiries per pass. Without that option the bound is
 * {@link DEFAULT_MAINTENANCE_BATCH} and {@link LOCKED_SWEEP_BUDGET_MS}, but at
 * least one expiry (#4204). Every per-record guard — including the
 * schema validation of the give-up record — runs BEFORE the batch is cut, so
 * a record that can never be disposed never occupies a batch slot (no
 * head-of-line starvation); such records are counted once per pass. A store
 * error on one record never blocks the others (fail-open, Z43 precedent):
 * failed appends do not consume the batch, and are themselves bounded by
 * {@link MAX_LIVENESS_GIVE_UP_APPEND_FAILURES}. The compaction attempt runs ONCE after the batch, not per
 * append — a bulk pass would otherwise re-fold the whole ledger per record.
 */
export async function expireStaleTerminalAdvisories(
	directory: string,
	options: { now?: number; ttlMs?: number; maxRecords?: number } = {},
): Promise<ExpireStaleTerminalAdvisoriesResult> {
	const now = options.now ?? Date.now();
	const ttlMs = options.ttlMs ?? STALE_TERMINAL_ADVISORY_TTL_MS;
	const maxRecords = options.maxRecords ?? DEFAULT_MAINTENANCE_BATCH;
	const result: ExpireStaleTerminalAdvisoriesResult = {
		expired: 0,
		rehomed: 0,
		droppedAtCap: 0,
		skippedInvalid: 0,
		appendFailures: 0,
		correlationIds: [],
		rehomedCorrelationIds: [],
		droppedAtCapCorrelationIds: [],
	};
	let firstAppendError: string | null = null;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const startedAt = performance.now();
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const planned: Array<{
					record: BackgroundDelegationRecord;
					next: BackgroundDelegationRecord;
					rehome: boolean;
				}> = [];
				for (const record of records) {
					const inbox = record.advisoryInbox;
					if (
						!isTerminal(record.status) ||
						inbox?.state !== 'pending' ||
						record.legacyCoderSettlementTransfer ||
						now - inbox.createdAt < ttlMs ||
						(inbox.preparation?.leaseExpiresAt ?? 0) > now ||
						terminalRedriveOwnsRecord(record, now)
					) {
						continue;
					}
					const existing = record.closeoutAdvisories ?? [];
					const duplicate = existing.some(
						(entry) => entry.eventId === inbox.eventId,
					);
					const hasRoom = existing.length < 4;
					const { advisoryInbox: _expiredInbox, ...withoutInbox } = record;
					const next: BackgroundDelegationRecord = {
						...withoutInbox,
						schemaVersion: record.schemaVersion === 4 ? 4 : 3,
						...(duplicate || !hasRoom
							? {}
							: {
									closeoutAdvisories: [
										...existing,
										{
											eventId: inbox.eventId,
											parentSessionId: inbox.parentSessionId,
											state: 'pending' as const,
											message: inbox.message,
											createdAt: inbox.createdAt,
											deliveredAt: inbox.deliveredAt,
										} satisfies BackgroundAdvisoryInboxEntry,
									],
								}),
						updatedAt: livenessGiveUpUpdatedAt(record),
					};
					if (!_internals.livenessExpiryStore.isValid(next)) {
						result.skippedInvalid += 1;
						continue;
					}
					planned.push({ record, next, rehome: duplicate || hasRoom });
				}
				for (const { record, next, rehome } of planned) {
					if (
						result.expired >= maxRecords ||
						(options.maxRecords === undefined &&
							result.expired > 0 &&
							lockedSweepBudgetSpent(startedAt)) ||
						result.appendFailures >= MAX_LIVENESS_GIVE_UP_APPEND_FAILURES
					) {
						break;
					}
					try {
						_internals.livenessExpiryStore.beforeAppend(next);
						appendRecord(directory, next);
					} catch (err) {
						result.appendFailures += 1;
						firstAppendError ??= `${record.correlationId}: ${
							err instanceof Error ? err.message : String(err)
						}`;
						continue;
					}
					result.expired += 1;
					result.correlationIds.push(record.correlationId);
					if (rehome) {
						result.rehomed += 1;
						result.rehomedCorrelationIds.push(record.correlationId);
					} else {
						result.droppedAtCap += 1;
						result.droppedAtCapCorrelationIds.push(record.correlationId);
					}
				}
				if (result.expired > 0) {
					maybeCompactDelegationsLocked(directory);
				}
			},
		);
	} catch (err) {
		logger.warn(
			`[background] expireStaleTerminalAdvisories failed: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
	if (result.expired > 0) {
		logger.warn(
			`[background] expired ${result.expired} stale terminal advisory slot(s); the records can now leave the live checkpoint. Rehomed to the bounded closeout advisory list (deliverable only until compaction evicts the closed summary, under byte-budget pressure or once the message is older than ${Math.round(CLOSEOUT_HOLD_MS / 86_400_000)} days, possibly in this same pass): ${result.rehomed}${
				result.rehomed > 0
					? ` (${nameLivenessGiveUpIds(result.rehomedCorrelationIds)})`
					: ''
			}. Dropped at the cap WITHOUT a rehome: ${result.droppedAtCap}${
				result.droppedAtCap > 0
					? ` (${nameLivenessGiveUpIds(result.droppedAtCapCorrelationIds)})`
					: ''
			}.`,
		);
	}
	if (result.appendFailures > 0) {
		logger.warn(
			`[background] advisory expiry append failed for ${result.appendFailures} record(s) this pass (retried on a later pass); first: ${firstAppendError}`,
		);
	}
	if (result.skippedInvalid > 0) {
		logger.warn(
			`[background] advisory expiry skipped ${result.skippedInvalid} eligible record(s) whose give-up record would not validate`,
		);
	}
	return result;
}

/**
 * #4128 (review F-12): the durable announcement of one settlement
 * abandonment. Names the task and correlation id, the manual recovery path,
 * and — for a `preserved` settlement — the recorded outcome the abandonment
 * erases (the attribution-failure reason must not be lost with the field).
 * Bounded to the advisory schema's message limit.
 */
function settlementAbandonmentMessage(
	record: BackgroundDelegationRecord,
): string {
	const taskId = record.evidenceTaskId ?? record.planTaskId ?? 'unknown';
	const settlement = record.coderSettlement;
	const outcome = settlement?.outcome;
	if (outcome?.reason && RECOVERY_REASONS.includes(outcome.reason)) {
		return `old coder settlement record removed [coder task ${taskId}, correlation ${record.correlationId}]: ${outcome.reason}`;
	}
	const preserved =
		settlement?.state === 'preserved' && outcome
			? ` The abandoned settlement was preserved with outcome ${outcome.kind}/${outcome.result}${
					outcome.reason ? `: ${outcome.reason}` : ''
				}.`
			: '';
	return `${CODER_SETTLEMENT_ABANDONED_REASON} [coder task ${taskId}, correlation ${record.correlationId}, settlement state ${settlement?.state ?? 'unknown'}]${preserved}`.slice(
		0,
		MAX_BACKGROUND_ADVISORY_CHARS,
	);
}

export interface AbandonUnclaimableCoderSettlementsResult {
	/** Settlements dropped this pass (announced + unannounced). */
	abandoned: number;
	/** Abandonments announced by a durable closeout advisory. */
	announced: number;
	/**
	 * Abandonments WITHOUT an announcement: the bounded closeout advisory
	 * list was full (cap 4), or the announcement entry would not validate.
	 */
	unannounced: number;
	/** Eligible records skipped because the give-up record would not validate. */
	skippedInvalid: number;
	/** Eligible records whose give-up append threw (retried on a later pass). */
	appendFailures: number;
	/** Every abandoned record, in append order. */
	correlationIds: string[];
	announcedCorrelationIds: string[];
	unannouncedCorrelationIds: string[];
}

/**
 * #4128 (checkpoint compaction unblock): abandon coder settlements that no
 * automatic driver can settle any more. Settlement is not a closeout step
 * (see TERMINAL_CLOSEOUT_STEPS); its drivers are the live completion
 * pipeline (which only a `completed` record stays in — `isActiveCoderOwner`
 * keeps those records live regardless, so abandoning them would not even
 * clear their liveness; the F-001 hold stands) and the legacy-transfer
 * replay (skipped here: the Z43 bounded machinery owns those records). What
 * remains is a settlement on a stale/error/cancelled/consumed record —
 * field shapes 2026-12-10: 2× `preserved` on claim-first-flip `stale` records
 * (trusted `completed` terminal, attribution-failed flip; 11–12 days
 * untouched) and 3× `pending` on error/cancelled records — where the claim
 * gate (`claimCoderSettlement` requires `terminalResult.status ===
 * 'completed'`) or the dead pipeline makes the state permanent.
 *
 * Disposition: after {@link CODER_SETTLEMENT_ABANDON_TTL_MS} untouched, the
 * settlement field is dropped in the same append as ONE closeout advisory
 * announcing the abandonment ({@link settlementAbandonmentMessage}: manual
 * recovery, and a `preserved` settlement's recorded outcome; synthetic
 * eventId, deduped — the Critic N-1 same-append rule; `closeoutAdvisories`
 * never holds checkpoint liveness, so the announcement does not re-block the
 * record). When the list is already full (cap 4) or the announcement would
 * not validate, the settlement is still abandoned (it is the liveness
 * blocker) but reported as `unannounced` — a distinct
 * {@link CODER_SETTLEMENT_ABANDONED_UNANNOUNCED_REASON} maintenance fact and
 * the pass's warning — never counted as announced. The append keeps the
 * record's pre-disposal age ({@link livenessGiveUpUpdatedAt}). Worktree
 * owners are skipped: `isUnsettledWorktreeOwner`/orphan cleanup owns that
 * liveness until the worktree itself is settled. Records a terminal re-drive
 * still owns ({@link terminalRedriveOwnsRecord}) are skipped too
 * (closeout-critic B): the replay's `claimCoderSettlement` would re-create the
 * settlement this pass just dropped. Batch bound, time limit, pre-slice
 * guards, and fail-open semantics match {@link expireStaleTerminalAdvisories}.
 */
export async function abandonUnclaimableCoderSettlements(
	directory: string,
	options: { now?: number; ttlMs?: number; maxRecords?: number } = {},
): Promise<AbandonUnclaimableCoderSettlementsResult> {
	const now = options.now ?? Date.now();
	const ttlMs = options.ttlMs ?? CODER_SETTLEMENT_ABANDON_TTL_MS;
	const maxRecords = options.maxRecords ?? DEFAULT_MAINTENANCE_BATCH;
	const result: AbandonUnclaimableCoderSettlementsResult = {
		abandoned: 0,
		announced: 0,
		unannounced: 0,
		skippedInvalid: 0,
		appendFailures: 0,
		correlationIds: [],
		announcedCorrelationIds: [],
		unannouncedCorrelationIds: [],
	};
	let firstAppendError: string | null = null;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const startedAt = performance.now();
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const planned: Array<{
					record: BackgroundDelegationRecord;
					next: BackgroundDelegationRecord;
					announced: boolean;
				}> = [];
				for (const record of records) {
					if (
						!isTerminal(record.status) ||
						record.status === 'completed' ||
						record.coderSettlement === undefined ||
						record.coderSettlement.state === 'settled' ||
						record.worktree ||
						record.legacyCoderSettlementTransfer ||
						now - record.coderSettlement.updatedAt < ttlMs ||
						terminalRedriveOwnsRecord(record, now)
					) {
						continue;
					}
					const {
						coderSettlement: _abandonedSettlement,
						...withoutSettlement
					} = record;
					const existing = record.closeoutAdvisories ?? [];
					const announcementEventId = `bgc1:settlement-abandoned:${record.correlationId}`;
					const duplicate = existing.some(
						(entry) => entry.eventId === announcementEventId,
					);
					const announcement = AdvisoryInboxSchema.safeParse({
						eventId: announcementEventId,
						parentSessionId: record.parentSessionId,
						state: 'pending',
						message: settlementAbandonmentMessage(record),
						createdAt: now,
					} satisfies BackgroundAdvisoryInboxEntry);
					const append =
						!duplicate && existing.length < 4 && announcement.success
							? (announcement.data as BackgroundAdvisoryInboxEntry)
							: null;
					const next: BackgroundDelegationRecord = {
						...withoutSettlement,
						schemaVersion: record.schemaVersion === 4 ? 4 : 3,
						...(append ? { closeoutAdvisories: [...existing, append] } : {}),
						updatedAt: livenessGiveUpUpdatedAt(record),
					};
					if (!_internals.livenessExpiryStore.isValid(next)) {
						result.skippedInvalid += 1;
						continue;
					}
					planned.push({
						record,
						next,
						announced: duplicate || append !== null,
					});
				}
				for (const { record, next, announced } of planned) {
					if (
						result.abandoned >= maxRecords ||
						(options.maxRecords === undefined &&
							result.abandoned > 0 &&
							lockedSweepBudgetSpent(startedAt)) ||
						result.appendFailures >= MAX_LIVENESS_GIVE_UP_APPEND_FAILURES
					) {
						break;
					}
					try {
						_internals.livenessExpiryStore.beforeAppend(next);
						appendRecord(directory, next);
					} catch (err) {
						result.appendFailures += 1;
						firstAppendError ??= `${record.correlationId}: ${
							err instanceof Error ? err.message : String(err)
						}`;
						continue;
					}
					result.abandoned += 1;
					result.correlationIds.push(record.correlationId);
					if (announced) {
						result.announced += 1;
						result.announcedCorrelationIds.push(record.correlationId);
					} else {
						result.unannounced += 1;
						result.unannouncedCorrelationIds.push(record.correlationId);
					}
				}
				if (result.abandoned > 0) {
					maybeCompactDelegationsLocked(directory);
				}
			},
		);
	} catch (err) {
		logger.warn(
			`[background] abandonUnclaimableCoderSettlements failed: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
	if (result.abandoned > 0) {
		logger.warn(
			`[background] abandoned ${result.abandoned} unclaimable coder settlement(s) after the bounded TTL; manual recovery: /swarm recover (or /swarm reset-session). Announced: ${result.announced}${
				result.announced > 0
					? ` (${nameLivenessGiveUpIds(result.announcedCorrelationIds)})`
					: ''
			}. Unannounced (advisory list full or announcement invalid): ${result.unannounced}${
				result.unannounced > 0
					? ` (${nameLivenessGiveUpIds(result.unannouncedCorrelationIds)})`
					: ''
			}.`,
		);
	}
	if (result.appendFailures > 0) {
		logger.warn(
			`[background] settlement abandonment append failed for ${result.appendFailures} record(s) this pass (retried on a later pass); first: ${firstAppendError}`,
		);
	}
	if (result.skippedInvalid > 0) {
		logger.warn(
			`[background] settlement abandonment skipped ${result.skippedInvalid} eligible record(s) whose give-up record would not validate`,
		);
	}
	return result;
}

/**
 * Z43: the give-up applied when a closeout journal's re-drive budget is spent.
 * Pure. Every `pending` step becomes `failed` with the visible exhausted
 * reason, EXCEPT a step whose execution lease is still live (F-6: a live lease
 * holder may be running the effect right now and must be able to ack it; the
 * step stays pending and a later pass gives up once the lease has expired).
 * Layer 23: a completed-terminal record whose ingestion never committed stays
 * in the recovery set while `ingestion_commit` is absent or pending, so the
 * give-up records that step as failed too — unless a live ingestion claim can
 * still commit (deferred the same way). `deferred` reports a skipped live
 * lease/claim; `changed` reports whether any step state changed.
 *
 * Critic N-1: once the give-up has abandoned an un-consumed ingestion, the
 * parent must learn it (the F-002 re-dispatch remedy). `advisoryOutcome`
 * asks the caller to establish that advisory in the SAME append — only when
 * the record holds no advisory yet, or holds only the interim legacy-transfer
 * advisory (its "durable reconciliation will retry" promise is what the
 * give-up ends; the corrected message no longer carries the marker, so it is
 * replaced at most once). One advisory per record otherwise: a later pass can
 * never publish a duplicate. Nothing is published while the parent_advisory
 * step is under a live lease (its holder is establishing one). The step is
 * then recorded completed: the advisory obligation is discharged by that
 * publication.
 *
 * Round 3 (N-1): a pending legacy coder-settlement transfer is abandoned at
 * the bound too (`abandonLegacyTransfer`: the caller drops the flag in the
 * same append). Only the transfer flag re-drives that replay, so keeping it
 * would hold the record checkpoint-live — and, carried through a later stale
 * sweep, re-arm the replay under a fresh journal — forever. The parent learns
 * it: the abandoned-ingestion re-dispatch advisory for a completed,
 * un-consumed result, else the manual-recovery outcome replacing the interim
 * advisory. Deferred, like the advisory, while parent_advisory is under a
 * live lease (the holder may be the replay publishing the final outcome).
 */
function giveUpExhaustedCloseoutSteps(
	record: BackgroundDelegationRecord,
	closeout: BackgroundDelegationCloseout,
	now: number,
): {
	steps: BackgroundDelegationCloseout['steps'];
	changed: boolean;
	deferred: boolean;
	advisoryOutcome: string | null;
	abandonLegacyTransfer: boolean;
} {
	const steps: BackgroundDelegationCloseout['steps'] = { ...closeout.steps };
	let changed = false;
	let deferred = false;
	const failed = (): BackgroundDelegationCloseoutStepState => ({
		state: 'failed',
		reason: CLOSEOUT_REDRIVE_EXHAUSTED_REASON,
		updatedAt: now,
	});
	for (const [step, state] of Object.entries(steps)) {
		if (state.state !== 'pending') continue;
		if (state.leaseToken !== undefined && (state.leaseExpiresAt ?? 0) > now) {
			deferred = true;
			continue;
		}
		steps[step as TerminalCloseoutStep] = failed();
		changed = true;
	}
	const ingestion = record.ingestion;
	if (
		record.terminalResult?.status === 'completed' &&
		ingestion !== undefined &&
		ingestion.state !== 'consumed' &&
		steps.ingestion_commit === undefined
	) {
		if (
			ingestion.state === 'claimed' &&
			(ingestion.leaseExpiresAt ?? 0) > now
		) {
			deferred = true;
		} else {
			steps.ingestion_commit = failed();
			changed = true;
		}
	}
	// After the loop a parent_advisory still `pending` is under a live lease.
	const advisoryLeased = steps.parent_advisory?.state === 'pending';
	const completedUnconsumed =
		record.terminalResult?.status === 'completed' &&
		record.status !== 'consumed' &&
		ingestion?.state !== 'consumed';
	const ingestionAbandoned =
		completedUnconsumed &&
		ingestion !== undefined &&
		steps.ingestion_commit?.state === 'failed' &&
		steps.ingestion_commit.reason === CLOSEOUT_REDRIVE_EXHAUSTED_REASON;
	const legacyPending = record.legacyCoderSettlementTransfer !== undefined;
	const abandonLegacyTransfer = legacyPending && !advisoryLeased;
	if (legacyPending && advisoryLeased) deferred = true;
	if (abandonLegacyTransfer) changed = true;
	const inbox = record.advisoryInbox;
	const interimLegacyInbox =
		inbox !== undefined &&
		inbox.eventId === record.terminalResult?.eventId &&
		inbox.parentSessionId === record.parentSessionId &&
		inbox.message.includes(LEGACY_CODER_SETTLEMENT_PENDING_ADVISORY_MARKER);
	const outcome =
		ingestionAbandoned || (abandonLegacyTransfer && completedUnconsumed)
			? formatIngestionAbandonedOutcome(MAX_CLOSEOUT_REDRIVE_ATTEMPTS)
			: abandonLegacyTransfer
				? LEGACY_CODER_SETTLEMENT_ABANDONED_OUTCOME
				: null;
	const advisoryOutcome =
		outcome !== null &&
		!advisoryLeased &&
		(inbox === undefined || interimLegacyInbox)
			? outcome
			: null;
	if (advisoryOutcome !== null) {
		steps.parent_advisory = {
			state: 'completed',
			completedAt: now,
			updatedAt: now,
		};
		changed = true;
	}
	return { steps, changed, deferred, advisoryOutcome, abandonLegacyTransfer };
}

/**
 * #4331: why the last attempt of an open coder settlement had no verdict. Kept
 * in memory only: after a restart the release notice loses the git command name
 * until the next attempt notes it again. Oldest entry first out at the bound.
 */
const coderSettlementRetryReasons = new Map<string, string>();
const MAX_CODER_SETTLEMENT_RETRY_REASONS = 256;

function coderSettlementRetryKey(
	directory: string,
	correlationId: string,
): string {
	return `${canonicalRootKeyFresh(directory)}\0${correlationId}`;
}

/** Note why an attempt must be retried. A named timeout outlives `git failed`. */
export function noteCoderSettlementRetry(
	directory: string,
	correlationId: string,
	reason: string,
): void {
	const key = coderSettlementRetryKey(directory, correlationId);
	const prior = coderSettlementRetryReasons.get(key);
	if (prior?.includes('timed out') && reason.startsWith('git failed')) return;
	coderSettlementRetryReasons.delete(key);
	coderSettlementRetryReasons.set(key, reason);
	if (coderSettlementRetryReasons.size > MAX_CODER_SETTLEMENT_RETRY_REASONS) {
		const oldest = coderSettlementRetryReasons.keys().next().value;
		if (oldest !== undefined) coderSettlementRetryReasons.delete(oldest);
	}
}

/** Completed, claimed, and without any receipt that Git already changed state. */
function isUnresolvedCoderSettlement(
	record: BackgroundDelegationRecord,
): boolean {
	const settlement = record.coderSettlement;
	return (
		record.normalizedAgent === 'coder' &&
		record.status === 'completed' &&
		settlement?.state === 'settling' &&
		settlement.outcome === undefined &&
		settlement.sourceHeadAfterCommit === undefined
	);
}

const RECOVERY_NO_CHANGE_REASON =
	'a recovery already finished this lane, but it recorded no change in the declared files. The lane can be gone. Look in the project for other changes of this coder, and dispatch the task again if it is not done';
const RECOVERY_REWORK_REASON =
	'a recovery already recorded the changes of this coder, but the task needs rework';
const RECOVERY_RECORDED_REASON =
	'the work of this coder was already recovered and recorded, so there is nothing left to settle';
/** The lane, or the shared root, now holds the unfinished work of that launch. */
export const RECOVERY_SUPERSEDED_REASON =
	'a newer launch of the same task took over, so this settlement merged and recorded nothing. Check in the project if the work of this coder is there';
const RECOVERY_REASONS: readonly string[] = [
	RECOVERY_SUPERSEDED_REASON,
	RECOVERY_NO_CHANGE_REASON,
	RECOVERY_REWORK_REASON,
	RECOVERY_RECORDED_REASON,
];

/**
 * What a recovery or a newer launch did with an open settlement, as the reason
 * to close it, or null when the launch is still open (#4331). A shared-root launch with
 * no accepted change has no lane to lose, so its replay can still settle.
 * `strict` throws when the recovery record exists but cannot be read.
 */
export async function readCoderSettlementRecovery(
	directory: string,
	record: BackgroundDelegationRecord,
	options: { strict?: boolean } = {},
): Promise<string | null> {
	if (!isUnresolvedCoderSettlement(record) || record.planTaskId === null) {
		return null;
	}
	const committed = await readCommittedSettlementForLaunch(
		directory,
		record.planTaskId,
		`coder:${record.callID}`,
		{ ...options, launchedAt: record.createdAt },
	);
	if (!committed) return null;
	if (committed.superseded) return RECOVERY_SUPERSEDED_REASON;
	if (!committed.accepted) {
		return record.worktree ? RECOVERY_NO_CHANGE_REASON : null;
	}
	return committed.settlementFailed
		? RECOVERY_REWORK_REASON
		: RECOVERY_RECORDED_REASON;
}

/**
 * True while a closeout replay can still settle a coder of this project. An
 * unreadable store counts as true: the caller bounds its passes.
 */
export function hasRetryableCoderSettlement(directory: string): boolean {
	const read = readDelegationsDetailed(directory);
	if (read.status !== 'ok') return true;
	return read.records.some(
		(record) =>
			isUnresolvedCoderSettlement(record) && hasPendingTerminalCloseout(record),
	);
}

function settlementReleaseOutcome(
	record: BackgroundDelegationRecord,
	reason: string,
): string {
	const lane = record.worktree;
	const task = record.planTaskId ?? record.evidenceTaskId;
	const recover = task
		? `ask the user to run /swarm recover ${task}. If it reports that this process still owns the settlement, the user decides about --force. If it finds nothing to recover, `
		: '';
	return lane
		? `not settled: ${reason}. This settlement has not merged the work. The lane is ${lane.worktreePath} on branch ${lane.branchName}. If the lane is gone, first check if a recovery already put the work in the project. The coder slot is free for other tasks, but this session can still refuse a new dispatch of the same task while that lane exists. To recover the work, ${recover}review the lane, commit the work there, and merge the branch by hand`
		: `not settled: ${reason}. The changes stay in ${record.coderSettlement?.provenance.baseline.directory ?? 'the project directory'}, but this settlement did not record them as finished work. The coder slot is free. Review the changes, then ${recover}commit the changes by hand or dispatch the task again`;
}

/**
 * #4331: end a coder settlement whose retry budget is spent. The settlement
 * becomes `preserved` and the record `stale`, which frees the coder slot
 * (`isPostCompletionStaleCoderOwner`); `isUnsettledWorktreeOwner` still protects
 * the lane. The caller writes this in the give-up append, so a crash cannot
 * record the give-up without the release and its notice. Null when there is
 * nothing to release, or while a live lease holds the advisory step.
 */
function releaseUnresolvedCoderSettlement(
	directory: string,
	record: BackgroundDelegationRecord,
	steps: BackgroundDelegationCloseout['steps'],
	terminalEventId: string,
	now: number,
	recovery: string | null,
): Partial<BackgroundDelegationRecord> | null {
	const settlement = record.coderSettlement;
	if (!settlement || !isUnresolvedCoderSettlement(record)) return null;
	const advisoryStep = steps.parent_advisory;
	if (
		advisoryStep?.state === 'pending' &&
		advisoryStep.leaseToken !== undefined &&
		(advisoryStep.leaseExpiresAt ?? 0) > now
	) {
		return null;
	}
	const cause = coderSettlementRetryReasons.get(
		coderSettlementRetryKey(directory, record.correlationId),
	);
	const reason =
		recovery ??
		`${cause ? `${cause}; ` : ''}the settlement did not finish in ${MAX_CLOSEOUT_REDRIVE_ATTEMPTS} retries`;
	const inbox = record.advisoryInbox;
	const existing = record.closeoutAdvisories ?? [];
	const eventId =
		inbox === undefined
			? terminalEventId
			: `bgc1:settlement-released:${record.correlationId}`;
	const lane =
		recovery === RECOVERY_SUPERSEDED_REASON && record.worktree
			? ` The lane is ${record.worktree.worktreePath} on branch ${record.worktree.branchName}, and it can hold the work of both launches.`
			: '';
	const messages = recovery
		? [lane, ''].map(
				(where) =>
					`closed: ${reason}.${where} This launch holds no coder slot any more`,
			)
		: [
				settlementReleaseOutcome(record, reason),
				`not settled: ${reason}. This settlement has not merged the work. The coder slot is free`,
			];
	const entry = messages
		.map((outcome) =>
			AdvisoryInboxSchema.safeParse({
				eventId,
				parentSessionId: record.parentSessionId,
				state: 'pending',
				message: formatBackgroundCompletionAdvisory(record, eventId, outcome),
				createdAt: now,
			}),
		)
		.find((parsed) => parsed.success)?.data;
	const announced =
		entry !== undefined && (inbox === undefined || existing.length < 4);
	if (announced) {
		steps.parent_advisory = {
			state: 'completed',
			completedAt: now,
			updatedAt: now,
		};
	} else {
		logger.warn(
			`[background] coder settlement ${record.correlationId} was released without a parent notice (no free advisory slot)`,
		);
	}
	return {
		status: 'stale',
		coderSettlement: {
			...settlement,
			state: 'preserved',
			observedFiles: null,
			outcome: {
				kind: settlement.provenance.worktree
					? 'standard-worktree'
					: 'shared-root',
				result: 'failed',
				reason,
			},
			updatedAt: now,
		},
		...(announced && inbox === undefined ? { advisoryInbox: entry } : {}),
		...(announced && inbox !== undefined
			? { closeoutAdvisories: [...existing, entry] }
			: {}),
	};
}

/**
 * #4331: close an open settlement that a recovery finished. The settlement, the
 * `stale` status and the parent notice go into one append, so a failed write
 * leaves the record open for the next replay. Null when nothing was written.
 */
export async function closeRecoveredCoderSettlement(
	directory: string,
	correlationId: string,
	operationId: string,
	recovery: string,
): Promise<BackgroundDelegationRecord | null> {
	let result: BackgroundDelegationRecord | null = null;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (
					!current?.terminalResult ||
					current.coderSettlement?.operationId !== operationId
				) {
					return;
				}
				const now = Date.now();
				const steps = { ...current.closeout?.steps };
				const release = releaseUnresolvedCoderSettlement(
					directory,
					current,
					steps,
					current.terminalResult.eventId,
					now,
					recovery,
				);
				if (!release) return;
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					...release,
					...(current.closeout
						? { closeout: { ...current.closeout, steps, updatedAt: now } }
						: {}),
					updatedAt: now,
				};
				if (!RecordSchema.safeParse(next).success) return;
				appendRecord(directory, next);
				coderSettlementRetryReasons.delete(
					coderSettlementRetryKey(directory, correlationId),
				);
				maybeCompactDelegationsLocked(directory);
				result = next;
			},
		);
	} catch (err) {
		logger.warn(
			`[background] closeRecoveredCoderSettlement failed for ${correlationId}: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
		return null;
	}
	return result;
}

/**
 * Z43: charge one terminal-closeout re-drive attempt against the journal's
 * bounded budget. Called by `reconcileTerminalCloseouts` — the single choke
 * point every maintenance caller shares — AFTER a replay actually ran (a
 * skipped pass is never charged), and BEFORE any replay of a journal whose
 * budget is already spent.
 *
 * - `'ignored'`: nothing to charge — no record/terminal/journal, an orphaned
 *   journal (retired separately; a replay can never ack it), or the replay
 *   closed the journal (no longer in the recovery set). Nothing is appended.
 * - `'continue'`: the attempt was counted and the budget is not spent.
 * - `'throttled'`: `now` is within the {@link CLOSEOUT_REDRIVE_MIN_INTERVAL_MS}
 *   floor of the last counted attempt, on either side (re-checked under the
 *   store lock: a concurrent pass, possibly one that started later, already
 *   charged this window). Nothing is counted or appended. An exhausted
 *   journal is never throttled.
 * - `'exhausted'`: the budget is spent; the pending steps were terminally
 *   failed with {@link CLOSEOUT_REDRIVE_EXHAUSTED_REASON} (a step under a live
 *   lease is left for a later pass) and the caller must not replay again.
 *
 * The counter is clamped at {@link MAX_CLOSEOUT_REDRIVE_ATTEMPTS}, so calling
 * this on an exhausted journal only (re)applies the give-up and can never walk
 * the counter toward the schema ceiling; a pass that changes nothing appends
 * nothing (no record-snapshot churn). Each counted attempt stamps
 * `lastRedriveAt` (the {@link CLOSEOUT_REDRIVE_MIN_INTERVAL_MS} floor); the
 * stamp only moves forward.
 *
 * `chargeSettledJournal` (the legacy coder-settlement replay): charge a
 * journal on the current terminal even when it no longer keeps the record in
 * the recovery set — that replay is driven by the legacy-transfer flag, not by
 * a pending step, so it must be bounded by the same budget.
 */
export async function noteTerminalCloseoutRedriveAttempt(
	directory: string,
	correlationId: string,
	options: { now?: number; chargeSettledJournal?: boolean } = {},
): Promise<'continue' | 'exhausted' | 'ignored' | 'throttled'> {
	if (!correlationId) return 'ignored';
	const now = options.now ?? Date.now();
	let outcome: 'continue' | 'exhausted' | 'ignored' | 'throttled' = 'ignored';
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (!current?.terminalResult || !current.closeout) return;
				if (
					current.closeout.terminalEventId !== current.terminalResult.eventId
				) {
					return;
				}
				if (
					!options.chargeSettledJournal &&
					!hasPendingTerminalCloseout(current)
				) {
					return;
				}
				const prior = current.closeout.redriveAttempts ?? 0;
				// Round 5 (F1): the wall-clock floor is re-checked under the
				// store lock. The pass-level gate reads a snapshot taken before
				// the lock, so two concurrent passes can both replay inside one
				// floor window; only the first charge counts and the second is
				// throttled (no increment, no append). The window is symmetric
				// (round 6): each pass captured `now` when it started, so the
				// pass that charges second may carry the EARLIER `now`. An
				// exhausted journal is not throttled: its give-up must still
				// (re)apply.
				const lastRedriveAt = current.closeout.lastRedriveAt;
				if (
					prior < MAX_CLOSEOUT_REDRIVE_ATTEMPTS &&
					lastRedriveAt !== undefined &&
					Math.abs(now - lastRedriveAt) < CLOSEOUT_REDRIVE_MIN_INTERVAL_MS
				) {
					outcome = 'throttled';
					return;
				}
				const attempts = Math.min(prior + 1, MAX_CLOSEOUT_REDRIVE_ATTEMPTS);
				const exhausted = attempts >= MAX_CLOSEOUT_REDRIVE_ATTEMPTS;
				const giveUp = exhausted
					? giveUpExhaustedCloseoutSteps(current, current.closeout, now)
					: {
							steps: current.closeout.steps,
							changed: false,
							deferred: false,
							advisoryOutcome: null,
							abandonLegacyTransfer: false,
						};
				outcome = exhausted ? 'exhausted' : 'continue';
				const release = exhausted
					? releaseUnresolvedCoderSettlement(
							directory,
							current,
							giveUp.steps,
							current.terminalResult.eventId,
							now,
							await readCoderSettlementRecovery(directory, current),
						)
					: null;
				if (attempts === prior && !giveUp.changed && !release) return;
				// Critic N-1: the give-up's parent-visible outcome is established
				// in the SAME append as the give-up, so a crash can never record
				// the give-up without it.
				const advisoryInbox =
					giveUp.advisoryOutcome !== null && !release?.advisoryInbox
						? AdvisoryInboxSchema.safeParse({
								eventId: current.terminalResult.eventId,
								parentSessionId: current.parentSessionId,
								state: 'pending',
								message: formatBackgroundCompletionAdvisory(
									current,
									current.terminalResult.eventId,
									giveUp.advisoryOutcome,
								),
								createdAt: now,
							})
						: undefined;
				if (advisoryInbox && !advisoryInbox.success) {
					outcome = 'ignored';
					return;
				}
				// Round 3 (N-1): an abandoned legacy transfer drops its flag in
				// the same append (nothing re-drives it any more).
				const {
					legacyCoderSettlementTransfer: _abandonedTransfer,
					...withoutTransfer
				} = current;
				const next: BackgroundDelegationRecord = {
					...(giveUp.abandonLegacyTransfer ? withoutTransfer : current),
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					...(advisoryInbox ? { advisoryInbox: advisoryInbox.data } : {}),
					...(release ?? {}),
					closeout: {
						...current.closeout,
						steps: giveUp.steps,
						redriveAttempts: attempts,
						// Round 6: the stamp never moves backwards.
						...(attempts !== prior
							? {
									lastRedriveAt: Math.max(
										now,
										current.closeout.lastRedriveAt ?? now,
									),
								}
							: {}),
						updatedAt: now,
					},
					updatedAt: now,
				};
				if (!RecordSchema.safeParse(next).success) {
					outcome = 'ignored';
					return;
				}
				appendRecord(directory, next);
				if (release) {
					coderSettlementRetryReasons.delete(
						coderSettlementRetryKey(directory, correlationId),
					);
					// No replay can reach this record again (same as the stale sweep).
					flushRouteRetirementObligation(
						directory,
						current.parentSessionId,
						current.callID,
					);
				}
				maybeCompactDelegationsLocked(directory);
				if (giveUp.changed) {
					logger.warn(
						`[background] terminal closeout re-drive exhausted for ${correlationId} after ${MAX_CLOSEOUT_REDRIVE_ATTEMPTS} attempts; pending steps failed (bounded give-up)${
							giveUp.deferred ? '; a step under a live lease is deferred' : ''
						}${
							giveUp.abandonLegacyTransfer
								? '; legacy coder settlement transfer abandoned'
								: ''
						}${
							giveUp.advisoryOutcome !== null
								? '; parent advisory published'
								: ''
						}${release ? '; unresolved coder settlement released' : ''}`,
					);
				}
			},
		);
	} catch (err) {
		logger.warn(
			`[background] noteTerminalCloseoutRedriveAttempt failed for ${correlationId}: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
		// The give-up bound is a churn guard, not a correctness gate: an
		// uncounted attempt never strands the record's recovery; the next
		// healthy pass counts again.
		return 'ignored';
	}
	return outcome;
}

/**
 * Pure check: is this closeout step still pending for the exact terminal
 * event? True when the durable journal has not acked it (crash-safety: a
 * missing journal, a foreign terminal event, or an unacked step all
 * re-drive). A step marked `failed` (r14 P0-2) is terminally closed — it is
 * NOT re-driven; its durable failure state is the recovery record.
 */
export function isTerminalCloseoutStepPending(
	record: BackgroundDelegationRecord,
	terminalEventId: string,
	step: TerminalCloseoutStep,
): boolean {
	if (record.batchId !== undefined) return false; // lane records never journal here
	const closeout = record.closeout;
	if (!closeout || closeout.terminalEventId !== terminalEventId) return true;
	const state = closeout.steps[step]?.state;
	return state === undefined || state === 'pending';
}

/**
 * r13 audit repair (P2-2): durably store a closeout advisory (sounding-board
 * verdict, pipeline continuation) in the record's bounded closeout advisory
 * list — independent of the single {@link advisoryInbox} slot and of the
 * parent session being live in memory. Deduplicated by eventId; a repeated
 * delivery (replay/crash recovery) is a no-op.
 */
export async function putTerminalCloseoutAdvisory(
	directory: string,
	correlationId: string,
	input: PutPendingBackgroundAdvisoryInput,
): Promise<BackgroundAdvisoryInboxEntry | null> {
	const createdAt = input.createdAt ?? Date.now();
	const parsed = AdvisoryInboxSchema.safeParse({
		eventId: input.eventId,
		parentSessionId: input.parentSessionId,
		state: 'pending',
		message: input.message,
		createdAt,
	});
	if (!correlationId || !parsed.success) return null;
	let result: BackgroundAdvisoryInboxEntry | null = null;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const current = findRecordForWrite(records, correlationId);
				if (
					!current?.terminalResult ||
					current.parentSessionId !== parsed.data.parentSessionId
				) {
					return;
				}
				const existing = current.closeoutAdvisories ?? [];
				const duplicate = existing.find(
					(entry) => entry.eventId === parsed.data?.eventId,
				);
				if (duplicate) {
					result = duplicate;
					return;
				}
				if (existing.length >= 4) return;
				const next: BackgroundDelegationRecord = {
					...current,
					schemaVersion: current.schemaVersion === 4 ? 4 : 3,
					closeoutAdvisories: [...existing, parsed.data],
					updatedAt: Math.max(createdAt, current.updatedAt + 1),
				};
				appendRecord(directory, next);
				maybeCompactDelegationsLocked(directory);
				result = parsed.data;
			},
		);
	} catch (err) {
		logger.warn(
			`[background] putTerminalCloseoutAdvisory failed: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
	return result;
}

export interface PreparePendingBackgroundAdvisoriesOptions {
	preparationId: string;
	now?: number;
	leaseMs?: number;
}

/**
 * `updatedAt` for a write that only takes or returns the delivery lease of an
 * advisory or counts its offer. For a closeout advisory it is bookkeeping on a
 * closed record: `now`
 * would restart the 72 h window each time. The `+ 1` is needed: the fold admits
 * only a strictly newer line, and an event with an equal payload is dropped as
 * already written. A record with a pending `advisoryInbox` slot is live, so the
 * window does not apply to it; it still needs a strictly newer line when two
 * writes share one millisecond.
 */
function advisoryLeaseUpdatedAt(
	record: BackgroundDelegationRecord,
	slot: 'advisoryInbox' | 'closeoutAdvisories',
	now: number,
): number {
	return slot === 'closeoutAdvisories'
		? record.updatedAt + 1
		: Math.max(now, record.updatedAt + 1);
}

/**
 * Lease one pending entry for one message transform. The entry with the fewest
 * offers goes first, then the oldest: every notice is offered once before any
 * notice repeats (#4331). Expired leases are reclaimable after restart. The
 * caller reports the result with {@link commitPreparedBackgroundAdvisoryOffers}
 * or {@link releasePreparedBackgroundAdvisories}.
 */
export async function preparePendingBackgroundAdvisories(
	directory: string,
	parentSessionId: string,
	options: PreparePendingBackgroundAdvisoriesOptions,
): Promise<BackgroundAdvisoryInboxEntry[]> {
	if (!parentSessionId || !options.preparationId) return [];
	const now = options.now ?? Date.now();
	const leaseMs = Math.max(
		1_000,
		Math.min(options.leaseMs ?? ADVISORY_PREPARE_LEASE_MS, 5 * 60_000),
	);
	const prepared: BackgroundAdvisoryInboxEntry[] = [];
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				// Candidates include the single-slot terminal advisory AND the
				// bounded closeout advisory list (r13 P2-2): one terminal may
				// carry several distinct durable messages.
				const candidates: Array<{
					record: BackgroundDelegationRecord;
					entry: BackgroundAdvisoryInboxEntry;
					slot: 'advisoryInbox' | 'closeoutAdvisories';
					index: number;
				}> = [];
				const consider = (
					record: BackgroundDelegationRecord,
					entry: BackgroundAdvisoryInboxEntry,
					slot: 'advisoryInbox' | 'closeoutAdvisories',
					index: number,
				): void => {
					if (
						entry.parentSessionId !== parentSessionId ||
						entry.state !== 'pending' ||
						(entry.preparation &&
							entry.preparation.id !== options.preparationId &&
							entry.preparation.leaseExpiresAt > now)
					) {
						return;
					}
					candidates.push({ record, entry, slot, index });
				};
				for (const record of records) {
					if (record.advisoryInbox) {
						consider(record, record.advisoryInbox, 'advisoryInbox', 0);
					}
					for (const [index, entry] of (
						record.closeoutAdvisories ?? []
					).entries()) {
						consider(record, entry, 'closeoutAdvisories', index);
					}
				}
				// The sort is stable, so equal entries keep the record order.
				candidates.sort(
					(left, right) =>
						Number(left.entry.deliveredAt !== undefined) -
							Number(right.entry.deliveredAt !== undefined) ||
						left.entry.createdAt - right.entry.createdAt,
				);
				// One entry per transaction keeps the append-only ledger atomic;
				// subsequent requests drain subsequent entries.
				const chosen = candidates[0];
				if (!chosen) return;
				const nextAdvisory: BackgroundAdvisoryInboxEntry = {
					...chosen.entry,
					preparation: {
						id: options.preparationId,
						preparedAt: now,
						leaseExpiresAt: now + leaseMs,
					},
				};
				appendRecord(directory, {
					...chosen.record,
					schemaVersion: chosen.record.schemaVersion === 4 ? 4 : 3,
					updatedAt: advisoryLeaseUpdatedAt(chosen.record, chosen.slot, now),
					...(chosen.slot === 'advisoryInbox'
						? { advisoryInbox: nextAdvisory }
						: {
								closeoutAdvisories: (
									chosen.record.closeoutAdvisories ?? []
								).map((entry, index) =>
									index === chosen.index ? nextAdvisory : entry,
								),
							}),
				});
				maybeCompactDelegationsLocked(directory);
				prepared.push(nextAdvisory);
			},
		);
		return prepared;
	} catch (err) {
		logger.warn(
			`[background] preparePendingBackgroundAdvisories failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return [];
	}
}

/** End a delivery lease: `offered` counts the insertion, `released` does not. */
async function releaseBackgroundAdvisoryPreparation(
	directory: string,
	parentSessionId: string,
	preparationId: string,
	eventIds: readonly string[],
	outcome: 'released' | 'offered',
): Promise<boolean> {
	const uniqueEventIds = [...new Set(eventIds)];
	if (!parentSessionId || !preparationId || uniqueEventIds.length !== 1) {
		return false;
	}
	try {
		return await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return false;
				// r13 (P2-2): release covers both advisory slots. The lease is part of
				// the match: a rehomed entry can have the event id of a newer slot.
				const byEvent = new Map<
					string,
					{
						record: BackgroundDelegationRecord;
						entry: BackgroundAdvisoryInboxEntry;
						slot: 'advisoryInbox' | 'closeoutAdvisories';
						index: number;
					}
				>();
				for (const current of records) {
					if (current.advisoryInbox) {
						const advisory = current.advisoryInbox;
						if (
							advisory.parentSessionId === parentSessionId &&
							advisory.preparation?.id === preparationId &&
							uniqueEventIds.includes(advisory.eventId)
						) {
							byEvent.set(advisory.eventId, {
								record: current,
								entry: advisory,
								slot: 'advisoryInbox',
								index: 0,
							});
						}
					}
					for (
						let index = 0;
						index < (current.closeoutAdvisories ?? []).length;
						index++
					) {
						const entry = current.closeoutAdvisories?.[index];
						if (
							entry &&
							entry.parentSessionId === parentSessionId &&
							entry.preparation?.id === preparationId &&
							uniqueEventIds.includes(entry.eventId)
						) {
							byEvent.set(entry.eventId, {
								record: current,
								entry,
								slot: 'closeoutAdvisories',
								index,
							});
						}
					}
				}
				for (const eventId of uniqueEventIds) {
					const found = byEvent.get(eventId);
					if (
						!found ||
						found.entry.state !== 'pending' ||
						found.entry.preparation?.id !== preparationId
					) {
						return false;
					}
				}
				for (const eventId of uniqueEventIds) {
					const found = byEvent.get(eventId);
					if (!found) return false;
					const now = Date.now();
					const { preparation: _endedLease, ...unleased } = found.entry;
					const ended: BackgroundAdvisoryInboxEntry =
						outcome === 'released'
							? unleased
							: {
									...unleased,
									state:
										unleased.deliveredAt === undefined
											? 'pending'
											: 'delivered',
									deliveredAt: now,
								};
					const next: BackgroundDelegationRecord = {
						...found.record,
						schemaVersion: found.record.schemaVersion === 4 ? 4 : 3,
						updatedAt: advisoryLeaseUpdatedAt(found.record, found.slot, now),
						...(found.slot === 'advisoryInbox'
							? { advisoryInbox: ended }
							: {
									closeoutAdvisories: (
										found.record.closeoutAdvisories ?? []
									).map((entry, index) =>
										index === found.index ? ended : entry,
									),
								}),
					};
					appendRecord(directory, next);
				}
				maybeCompactDelegationsLocked(directory);
				return true;
			},
			outcome === 'offered' ? ADVISORY_OFFER_LOCK_TIMEOUT_MS : undefined,
		);
	} catch (err) {
		logger.warn(
			`[background] ending an advisory delivery lease (${outcome}) failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return false;
	}
}

/**
 * Commit delivery early when a request already carries the exact advisory text
 * in its history: that proves an earlier insertion reached the host. Current
 * hosts do not store inserted guidance, so the offer count is the normal path
 * ({@link commitPreparedBackgroundAdvisoryOffers}).
 */
export async function acknowledgeObservedBackgroundAdvisories(
	directory: string,
	parentSessionId: string,
	observedTexts: readonly string[],
): Promise<number> {
	if (!parentSessionId || observedTexts.length === 0) return 0;
	let acknowledged = 0;
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () => {
				const records = loadRecordsForWrite(directory);
				if (records === null) return;
				const now = Date.now();
				const observed = (message: string) =>
					observedTexts.some((text) => {
						// Prefer exact advisory-block parsing when the host
						// transform wraps advisories in [ADVISORIES] tags.
						const advisoryBlock = text.match(
							/\[ADVISORIES\]([\s\S]*?)\[\/ADVISORIES\]/,
						);
						if (advisoryBlock) {
							return advisoryBlock[1]
								.split('\n---\n')
								.some((entry) => entry.trim() === message);
						}
						// Fall back to substring match for host-reflected text
						// that embeds the advisory message naturally (e.g.
						// "host history: <message>"). Advisory messages are
						// full sentences, so false-positive collision risk is low.
						return text.includes(message);
					});
				const updates: BackgroundDelegationRecord[] = [];
				for (const current of records) {
					// r13 (P2-2): acknowledgement covers both advisory slots; the
					// delivered flag is written back to the entry's own slot.
					const slots: Array<{
						entry: BackgroundAdvisoryInboxEntry;
						slot: 'advisoryInbox' | 'closeoutAdvisories';
						index: number;
					}> = [];
					if (current.advisoryInbox) {
						slots.push({
							entry: current.advisoryInbox,
							slot: 'advisoryInbox',
							index: 0,
						});
					}
					for (
						let index = 0;
						index < (current.closeoutAdvisories ?? []).length;
						index++
					) {
						const entry = current.closeoutAdvisories?.[index];
						if (entry) slots.push({ entry, slot: 'closeoutAdvisories', index });
					}
					const toDeliver = slots.filter(
						(candidate) =>
							candidate.entry.parentSessionId === parentSessionId &&
							candidate.entry.state === 'pending' &&
							observed(candidate.entry.message),
					);
					if (toDeliver.length === 0) continue;
					let next: BackgroundDelegationRecord = {
						...current,
						schemaVersion: current.schemaVersion === 4 ? 4 : 3,
						updatedAt: Math.max(now, current.updatedAt + 1),
					};
					for (const candidate of toDeliver) {
						const delivered: BackgroundAdvisoryInboxEntry = {
							...candidate.entry,
							state: 'delivered',
							deliveredAt: now,
							preparation: undefined,
						};
						next =
							candidate.slot === 'advisoryInbox'
								? { ...next, advisoryInbox: delivered }
								: {
										...next,
										closeoutAdvisories: (next.closeoutAdvisories ?? []).map(
											(entry, index) =>
												index === candidate.index ? delivered : entry,
										),
									};
						acknowledged += 1;
					}
					updates.push(next);
				}
				// The clean-up before one write must not delete the row of a later one.
				const batchIds = new Set(updates.map((next) => next.correlationId));
				for (const next of updates) appendRecord(directory, next, batchIds);
				if (acknowledged > 0) maybeCompactDelegationsLocked(directory);
			},
		);
		return acknowledged;
	} catch (err) {
		logger.warn(
			`[background] acknowledgeObservedBackgroundAdvisories failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return 0;
	}
}

export async function releasePreparedBackgroundAdvisories(
	directory: string,
	parentSessionId: string,
	preparationId: string,
	eventIds: readonly string[],
): Promise<boolean> {
	return releaseBackgroundAdvisoryPreparation(
		directory,
		parentSessionId,
		preparationId,
		eventIds,
		'released',
	);
}

/**
 * Count one offer of a prepared advisory. Call it only after the text is in the
 * request; a rolled-back insertion goes to
 * {@link releasePreparedBackgroundAdvisories}. The second offer marks the
 * advisory delivered. False when nothing was counted: the notice stays pending
 * and is offered again.
 */
export async function commitPreparedBackgroundAdvisoryOffers(
	directory: string,
	parentSessionId: string,
	preparationId: string,
	eventIds: readonly string[],
): Promise<boolean> {
	return releaseBackgroundAdvisoryPreparation(
		directory,
		parentSessionId,
		preparationId,
		eventIds,
		'offered',
	);
}

/**
 * Batch lookup preserving epistemic state (issue #2511): `ok` with the batch's
 * records (possibly empty — a KNOWN-absent answer), or `uncertain` when the
 * store read failed. Decision callers (terminal/coverage/inventory paths) must
 * propagate uncertainty rather than treating an unreadable store as an empty
 * batch.
 */
export function findByBatchIdDetailed(
	directory: string,
	batchId: string,
	opts?: { parentSessionId?: string },
): DelegationLookupOutcome<BackgroundDelegationRecord[]> {
	if (!batchId) return { status: 'ok', value: [] };
	const read = readDelegationsDetailedForDecisions(directory);
	if (read.status === 'uncertain') return read;
	return {
		status: 'ok',
		value: read.records.filter(
			(record) =>
				record.batchId === batchId &&
				(opts?.parentSessionId === undefined ||
					record.parentSessionId === opts.parentSessionId),
		),
	};
}

/**
 * Maintenance convenience over {@link findByBatchIdDetailed} (issue #2511): an
 * uncertain store yields [] — safe only for audited maintenance callers.
 */
export function findByBatchId(
	directory: string,
	batchId: string,
	opts?: { parentSessionId?: string },
): BackgroundDelegationRecord[] {
	const outcome = findByBatchIdDetailed(directory, batchId, opts);
	return outcome.status === 'ok' ? outcome.value : [];
}

/**
 * Lane-knowledge maintenance pass (issue #2511 audited SAFE-SKIP): an
 * uncertain store intentionally yields [] — this enumeration is re-run on
 * every call, so a transiently unreadable store only delays maintenance and
 * never feeds a decision that treats absence as fact.
 */
export function findOpenAsyncLaneBatches(
	directory: string,
): BackgroundDelegationRecord[] {
	return readDelegations(directory).filter(
		(record) =>
			record.batchId !== undefined &&
			(record.status === 'pending' || record.status === 'running'),
	);
}

function isTerminal(status: BackgroundDelegationStatus): boolean {
	return (
		status === 'completed' ||
		status === 'error' ||
		status === 'cancelled' ||
		status === 'stale' ||
		status === 'consumed'
	);
}

/**
 * Public alias of the internal terminal predicate so shared lifecycle callers
 * (issue #2045: `delegation-lifecycle.ts`) classify post-claim re-reads with
 * the exact same status set as the store's own guards — never a second copy.
 */
export function isTerminalDelegationStatus(
	status: BackgroundDelegationStatus,
): boolean {
	return isTerminal(status);
}

/**
 * Mark all overdue records in `statuses` as `stale` (status-only; no gate
 * effect). Called within an already-held store lock.
 *
 * `statuses` defaults to {@link DEFAULT_SWEEPABLE_DELEGATION_STATUSES}, which is
 * exactly the set this sweep has always finalized.
 *
 * `filters.excludeCorrelationIds` (issue #2251) removes specific records from an
 * otherwise directory-wide sweep. A caller that has already DECIDED a record is
 * not stale — e.g. the PR-workflow gate's liveness probe reported its session
 * still running — must be able to keep this age-only sweep from durably
 * contradicting that decision one line later. Omitting it is the historical
 * behaviour.
 *
 * `filters.includeCorrelationIds` (issue #2251) is its opposite: it narrows the
 * sweep to exactly the named records, so a caller that reasoned about a specific
 * handful of lanes can finalize those and NOTHING else. Both filters compose;
 * the status and age filters still apply on top of either, which is the point —
 * an included record that has since gone `completed` is still spared.
 */
/**
 * #2482: stale-sweep terminal observer. Registered by delegation-lifecycle
 * (which imports this store) so the sweep's recovered `delegation_end`
 * emission lives beside its pairing `delegation_begin` — while keeping the
 * import graph acyclic (this store must not import delegation-lifecycle
 * back; the cycle left DEFAULT_STALE_DELEGATION_TIMEOUT_MS in its TDZ for
 * transitively-importing modules). Unregistered = no observation.
 */
export type StaleSweepObserver = (
	record: BackgroundDelegationRecord,
	status: 'stale',
) => void;
let _staleSweepObserver: StaleSweepObserver | null = null;

/**
 * #2482: register the stale-sweep terminal observer. Returns the previous one,
 * so that a caller that replaces it for a time can put it back.
 */
export function registerStaleSweepObserver(
	observer: StaleSweepObserver | null,
): StaleSweepObserver | null {
	const previous = _staleSweepObserver;
	_staleSweepObserver = observer;
	return previous;
}

function sweepStaleLocked(
	directory: string,
	timeoutMs: number,
	now: number,
	statuses: ReadonlySet<BackgroundDelegationStatus> = DEFAULT_SWEEPABLE_DELEGATION_STATUSES,
	filters: {
		excludeCorrelationIds?: ReadonlySet<string>;
		includeCorrelationIds?: ReadonlySet<string>;
	} = {},
	limits: {
		maxSweep?: number;
		/**
		 * Issue #4204: sweep nothing more after {@link LOCKED_SWEEP_BUDGET_MS}, but
		 * at least one row. The rows that are left stay as they are for the next run.
		 */
		timeLimited?: boolean;
		/**
		 * Issue #2971: opt-in terminal override for authorized operator
		 * finalizations (the /swarm abort-pr-workflow force path). Defaults
		 * preserve the historical 'liveness' stale terminal byte-for-byte.
		 */
		failureClass?: BackgroundDelegationWorkflowLaneFailureClass;
		reasonPrefix?: string;
	} = {},
): number {
	let swept = 0;
	const startedAt = performance.now();
	const { excludeCorrelationIds, includeCorrelationIds } = filters;
	const records = loadRecordsForWrite(directory);
	if (records === null) return 0;
	for (const record of records) {
		if (limits.maxSweep !== undefined && swept >= limits.maxSweep) break;
		if (limits.timeLimited && swept > 0 && lockedSweepBudgetSpent(startedAt)) {
			break;
		}
		if (
			includeCorrelationIds !== undefined &&
			!includeCorrelationIds.has(record.correlationId)
		) {
			continue;
		}
		if (excludeCorrelationIds?.has(record.correlationId)) continue;
		if (!statuses.has(record.status)) continue;
		// Layer 23 (the 3.8 evening wedge): a record whose ingestion is live
		// or recoverable is OWNED by the ingestion state machine — the r13
		// closeout re-drive replays its trusted terminal every maintenance
		// pass until the ingestion commits. Sweeping it would overwrite the
		// trusted terminal with the liveness-stale terminal, and
		// claimDelegationIngestion refuses a non-'completed' terminalResult
		// forever — dead-ending the recovery the journal just promised. The
		// historical assumption below ("ingestion_error cannot carry a
		// terminalResult") is wrong for exactly this class: the failed commit
		// keeps the trusted terminal.
		//
		// #2971 scoping: this immunity belongs to the AUTOMATIC liveness sweep
		// only. An authorized operator finalization (failureClass/reasonPrefix
		// overrides, e.g. /swarm abort-pr-workflow) may still deliberately
		// terminalize a record whose ingestion will never be re-driven.
		//
		// F-002 bound: the immunity ends once the ingestion re-drive is
		// exhausted (MAX_INGESTION_REDRIVE_ATTEMPTS). The observer stops
		// claiming at that point, so updatedAt ages and the sweep falls back to
		// its pre-Layer-23 stale flip — a deterministic ingestion failure
		// terminates instead of becoming a permanent ingestion_error zombie.
		// Z43 (critic N-1): the same holds when the CLOSEOUT re-drive budget
		// gave the ingestion up first (ingestion_commit failed on the current
		// journal) — nothing re-drives the record any more, so immunity would
		// strand it (and a coder's capacity slot) forever.
		if (
			limits.failureClass === undefined &&
			limits.reasonPrefix === undefined &&
			(record.ingestion?.state === 'claimed' ||
				record.ingestion?.state === 'retryable') &&
			!isIngestionRedriveExhausted(record, now) &&
			!isIngestionCommitGivenUp(record, now)
		) {
			continue;
		}
		if (now - record.updatedAt <= timeoutMs) continue;
		// 2026-11-26 (task 2.15 liveness wedge): the store's `updatedAt` only
		// proves the absence of STORE writes — a live child running a long
		// operation writes nothing in between (observed live: three consecutive
		// coder rounds stale-swept at the 30-minute mark while actively
		// committing). The child-activity registry (fed by the v2 event pump)
		// holds the OBSERVED liveness: a recent host event or an open tool
		// call blocks the flip. An operator-forced sweep (#2971 terminal
		// stamping) bypasses the guard — the audited operator decision wins.
		// Unknown/quiet sessions never block: the historical store-age
		// semantics apply unchanged (fail-open to the pre-registry behavior,
		// including hosts without an event pump).
		if (
			limits.failureClass === undefined &&
			childBlocksStaleSweep(record.correlationId, timeoutMs)
		) {
			continue;
		}
		// PR #4114 review (F-03, second half): a REAL completion for this row
		// is durably parked and waiting for the next pending-completion
		// reconcile. Maintenance points that sweep without reconciling
		// (delegation admission, the completion observer) must not burn it
		// with a synthetic stale terminal. Bounded: an exhausted entry, one
		// parked longer than the exemption horizon, or an unreadable/corrupt
		// entry does not exempt, and an operator-forced sweep bypasses this.
		if (
			limits.failureClass === undefined &&
			limits.reasonPrefix === undefined &&
			(record.status === 'pending' || record.status === 'running') &&
			hasLiveParkedCompletionSync(
				directory,
				record.subagentSessionId,
				record.parentSessionId,
				now,
			)
		) {
			continue;
		}
		// Issue #2615: the presumed-stale flip must carry a typed failure
		// class so PR-review partial-coverage admission can settle a
		// stale-swept dimension without abort_pr_workflow. 'liveness' marks a
		// lane abandoned without an observed host failure.
		const staleReason = limits.reasonPrefix
			? `${limits.reasonPrefix} (lane finalized after ${timeoutMs}ms without a terminal event)`
			: `lane presumed stale after ${timeoutMs}ms without a terminal event`;
		const failureClass: BackgroundDelegationWorkflowLaneFailureClass =
			limits.failureClass ?? 'liveness';
		// Issue #2615 (review finding): a pre-existing result (e.g. a classless
		// partial-transcript preview stamped before the flip) must not silently
		// survive the stale transition untyped — merge the 'liveness' class over
		// it while preserving its original error/digest evidence. Only a record
		// with NO result gets the synthesized stale-reason result (fresh digest).
		const livenessResult: BackgroundDelegationResult = record.result
			? { ...record.result, workflowLaneFailureClass: failureClass }
			: {
					error: staleReason,
					chars: staleReason.length,
					truncated: false,
					digest: createHash('sha256').update(staleReason).digest('hex'),
					workflowLaneFailureClass: failureClass,
				};
		// Issue #2700: the flip writes the typed terminal evidence atomically
		// with the disposition — same event shape the claim path produces
		// (shared builder, fold-monotonic clamp, schemaVersion floor) — so a
		// swept lane is never liveness-terminal without its typed result. The
		// sweep only visits pending/running/ingestion_error records. Pending
		// and running carry no terminalResult yet (the claim writes status and
		// event atomically); an ingestion_error record DOES keep its trusted
		// terminal, but the Layer 23 guard above already skipped every record
		// with a live/recoverable ingestion, so this can never overwrite a
		// typed event that the ingestion recovery still needs.
		const staleTerminal = buildTypedDelegationTerminal(
			record,
			'stale',
			livenessResult,
			now,
		);
		// Z43: an ingestion_error record keeps the closeout journal of its
		// trusted terminal. Carried next to the new stale terminal it became an
		// orphaned journal (`terminalEventId` mismatch) — the live non-batch
		// producer of the field churn shape. Drop it: the stale terminal enters
		// the recovery set without a journal like every other swept record, and
		// its own closeout (delegation_end, parent_advisory, the coder
		// reservation/retry cleanup) is replayed under a fresh, bounded journal.
		const { closeout: _sweptTerminalCloseout, ...recordWithoutCloseout } =
			record;
		appendRecord(directory, {
			...recordWithoutCloseout,
			schemaVersion: record.schemaVersion === 4 ? 4 : 3,
			status: 'stale',
			updatedAt: Math.max(staleTerminal.recordedAt, record.updatedAt),
			completedAt: staleTerminal.recordedAt,
			result: livenessResult,
			terminalResult: staleTerminal,
		});
		// #3564: the sweep just moved the record to a durable terminal status —
		// its route-invalidation marker (if any) can never be consulted again
		// (claimTerminalResult refuses non-pending/running; claimDelegationIngestion
		// refuses swept terminal status), so discharge the retirement obligation
		// now instead of letting dead occupancy accumulate toward the capacity
		// wedge. Idempotent: no-op when no obligation exists.
		flushRouteRetirementObligation(
			directory,
			record.parentSessionId,
			record.callID,
		);
		// #2482 / #2244: the sweep just moved an open record to a durable
		// terminal status WITHOUT the claim path emitting the terminal event
		// — by definition its `delegation_begin` is unpaired. Emit the
		// exactly-once recovered end (record-attributed identity via the
		// shared leaf builder; the store lock is already held, mirroring the
		// council-observability precedent). Fail-open by design.
		try {
			_staleSweepObserver?.(record, 'stale');
		} catch {
			// Observation only — the sweep result must not change.
		}
		swept += 1;
	}
	if (swept > 0) maybeCompactDelegationsLocked(directory);
	return swept;
}

/**
 * Public stale sweep: acquires the store lock and marks overdue pendings as `stale`.
 * Best-effort; returns the number swept (0 on lock timeout / error).
 *
 * `options.statuses` narrows which status classes may be finalized; omitting it
 * preserves the historical scope ({@link DEFAULT_SWEEPABLE_DELEGATION_STATUSES}).
 * The sweep is directory-wide with no session or mode filter, so a caller whose
 * own decision covers only some status classes must narrow accordingly rather
 * than finalizing records it never reasoned about.
 *
 * `options.excludeCorrelationIds` (issue #2251) is the per-record counterpart:
 * status narrowing cannot express "this specific overdue record was verified
 * alive". Both filters are AND-ed — an excluded record is spared regardless of
 * status or age.
 *
 * `options.includeCorrelationIds` (issue #2251) inverts that: the sweep visits
 * ONLY the named records. It exists so a caller that decided something about a
 * specific, already-identified handful of lanes can finalize exactly those
 * without a directory-wide pass that would also finalize other sessions' records
 * and retryable `ingestion_error` records it never reasoned about. Passing an
 * empty set sweeps nothing.
 *
 * Narrowing to a record does NOT force it terminal: the status and age filters
 * still apply, so a named record that has since reached a terminal status (a
 * lane that completed between the caller's decision and this call) is spared and
 * its collected output survives. That is deliberate — an unconditional write
 * here would re-introduce the very discard this subsystem exists to prevent.
 *
 * The sweep has a time limit ({@link LOCKED_SWEEP_BUDGET_MS}, issue #4204), so
 * overdue records can be left for the next run, named ones too. An operator
 * finalization (`failureClass`) has none: it must reach every record it names.
 */
export async function sweepStaleDelegations(
	directory: string,
	timeoutMs: number,
	options: {
		statuses?: ReadonlySet<SweepableDelegationStatus>;
		excludeCorrelationIds?: ReadonlySet<string>;
		includeCorrelationIds?: ReadonlySet<string>;
		/** Issue #2971: opt-in operator-action terminal stamping (see sweepStaleLocked). */
		failureClass?: BackgroundDelegationWorkflowLaneFailureClass;
		reasonPrefix?: string;
	} = {},
): Promise<number> {
	if (!timeoutMs || timeoutMs <= 0) return 0;
	const statuses = options.statuses ?? DEFAULT_SWEEPABLE_DELEGATION_STATUSES;
	const filters = {
		excludeCorrelationIds: options.excludeCorrelationIds,
		includeCorrelationIds: options.includeCorrelationIds,
	};
	const limits = {
		...(options.failureClass ? { failureClass: options.failureClass } : {}),
		...(options.reasonPrefix ? { reasonPrefix: options.reasonPrefix } : {}),
		timeLimited: options.failureClass === undefined,
	};
	try {
		return await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () =>
				sweepStaleLocked(
					directory,
					timeoutMs,
					Date.now(),
					statuses,
					filters,
					limits,
				),
		);
	} catch (err) {
		logger.warn(
			`[background] sweepStaleDelegations failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return 0;
	}
}

export interface BackgroundDelegationFallbackArtifact {
	schemaVersion: 1;
	correlationId: string;
	createdAt: number;
	record: BackgroundDelegationRecord;
}

function fallbackRelativePath(correlationId: string): string {
	const digest = createHash('sha256').update(correlationId).digest('hex');
	return path.join(BACKGROUND_DELEGATION_FALLBACK_DIR, `${digest}.json`);
}

function fallbackPath(directory: string, correlationId: string): string {
	return validateSwarmPath(directory, fallbackRelativePath(correlationId));
}

function fallbackDirectoryPath(directory: string): string {
	return path.dirname(
		validateSwarmPath(
			directory,
			path.join(BACKGROUND_DELEGATION_FALLBACK_DIR, '.containment-anchor'),
		),
	);
}

function readFallbackDirectory(directory: string): fs.Dirent[] {
	return fs.readdirSync(fallbackDirectoryPath(directory), {
		withFileTypes: true,
	});
}

async function readFallbackFile(
	directory: string,
	correlationId: string,
): Promise<BackgroundDelegationFallbackArtifact | null> {
	for (let attempt = 0; attempt < 5; attempt++) {
		try {
			const raw = await fs.promises.readFile(
				fallbackPath(directory, correlationId),
				'utf-8',
			);
			const parsedJson: unknown = JSON.parse(raw);
			const parsed = FallbackArtifactSchema.safeParse(parsedJson);
			if (!parsed.success || parsed.data.correlationId !== correlationId) {
				return null;
			}
			return parsed.data;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === 'ENOENT' && attempt < 4) {
				await new Promise((resolve) => setTimeout(resolve, 10));
				continue;
			}
			return null;
		}
	}
	return null;
}

/** Read one exact fallback artifact with bounded post-rename visibility retries. */
export async function readDelegationFallback(
	directory: string,
	correlationId: string,
): Promise<BackgroundDelegationFallbackArtifact | null> {
	if (!correlationId) return null;
	return readFallbackFile(directory, correlationId);
}

/**
 * Enumerate valid live fallback owners for startup orphan recovery. Malformed files are
 * ignored as data but still count toward the fail-closed capacity bound.
 */
export async function listDelegationFallbacks(
	directory: string,
): Promise<BackgroundDelegationFallbackArtifact[]> {
	let entries: fs.Dirent[];
	try {
		entries = _internals
			.readFallbackDirectory(directory)
			.sort((a, b) => compareCodeUnits(a.name, b.name))
			.filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
			.slice(0, MAX_LIVE_BACKGROUND_FALLBACKS);
	} catch {
		return [];
	}
	const artifacts: BackgroundDelegationFallbackArtifact[] = [];
	for (const entry of entries) {
		try {
			const raw = await fs.promises.readFile(
				path.join(fallbackDirectoryPath(directory), entry.name),
				'utf-8',
			);
			const parsed = FallbackArtifactSchema.safeParse(JSON.parse(raw));
			if (parsed.success) artifacts.push(parsed.data);
		} catch {
			// Invalid/unreadable fallback cannot confer ownership.
		}
	}
	return artifacts;
}

/**
 * Strict startup-recovery view of fallback owners. Every candidate must be
 * readable and schema-valid, and overflow is uncertainty rather than
 * truncation, because omitted ownership could make cleanup destructive.
 */
export async function scanDelegationFallbacksForRecovery(
	directory: string,
): Promise<RecoveryOwnershipScanResult<BackgroundDelegationFallbackArtifact>> {
	let fallbackDir: string;
	let entries: fs.Dirent[];
	try {
		fallbackDir = fallbackDirectoryPath(directory);
		entries = _internals
			.readFallbackDirectory(directory)
			.sort((a, b) => compareCodeUnits(a.name, b.name))
			.filter((entry) => entry.isFile() && entry.name.endsWith('.json'));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return { status: 'ok', owners: [] };
		}
		return {
			status: 'uncertain',
			reason: `background fallback directory is unreadable: ${
				error instanceof Error ? error.message : String(error)
			}`,
		};
	}
	if (entries.length > MAX_LIVE_BACKGROUND_FALLBACKS) {
		return {
			status: 'uncertain',
			reason: `background fallback owner count exceeds the ${MAX_LIVE_BACKGROUND_FALLBACKS}-artifact safety bound`,
		};
	}

	const artifacts: BackgroundDelegationFallbackArtifact[] = [];
	for (const entry of entries) {
		const artifactPath = path.join(fallbackDir, entry.name);
		let raw: string;
		try {
			const stat = fs.statSync(artifactPath);
			if (stat.size > MAX_RECOVERY_FALLBACK_BYTES) {
				return {
					status: 'uncertain',
					reason: `background fallback artifact "${entry.name}" exceeds the recovery size bound`,
				};
			}
			raw = await fs.promises.readFile(artifactPath, 'utf-8');
		} catch (error) {
			return {
				status: 'uncertain',
				reason: `background fallback artifact "${entry.name}" is unreadable: ${
					error instanceof Error ? error.message : String(error)
				}`,
			};
		}
		if (Buffer.byteLength(raw, 'utf8') > MAX_RECOVERY_FALLBACK_BYTES) {
			return {
				status: 'uncertain',
				reason: `background fallback artifact "${entry.name}" changed beyond the recovery size bound`,
			};
		}
		let parsedJson: unknown;
		try {
			parsedJson = JSON.parse(raw);
		} catch {
			return {
				status: 'uncertain',
				reason: `background fallback artifact "${entry.name}" has malformed JSON`,
			};
		}
		const parsed = FallbackArtifactSchema.safeParse(parsedJson);
		if (!parsed.success) {
			return {
				status: 'uncertain',
				reason: `background fallback artifact "${entry.name}" has an invalid owner record`,
			};
		}
		artifacts.push(parsed.data);
	}
	return { status: 'ok', owners: artifacts };
}

function countFallbackFiles(directory: string): number {
	try {
		return fs
			.readdirSync(fallbackDirectoryPath(directory), {
				withFileTypes: true,
			})
			.filter((entry) => entry.isFile() && entry.name.endsWith('.json')).length;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
		return MAX_LIVE_BACKGROUND_FALLBACKS;
	}
}

export interface WriteDelegationFallbackOptions {
	/** Testable lower cap; callers cannot raise the production maximum. */
	maxLive?: number;
}

/**
 * Atomically persist a launched-but-unledgered delegation in an independent,
 * per-correlation artifact. Capacity failure never removes another live artifact.
 */
export async function writeDelegationFallback(
	directory: string,
	input: RecordPendingInput,
	options: WriteDelegationFallbackOptions = {},
): Promise<BackgroundDelegationFallbackArtifact | null> {
	const now = Date.now();
	const record: BackgroundDelegationRecord = {
		...buildPendingRecord(input, now),
		schemaVersion: 3,
	};
	const artifact: BackgroundDelegationFallbackArtifact = {
		schemaVersion: 1,
		correlationId: input.correlationId,
		createdAt: now,
		record,
	};
	const parsed = FallbackArtifactSchema.safeParse(artifact);
	if (!parsed.success) return null;
	const requestedCap = Math.floor(
		Math.max(1, options.maxLive ?? MAX_LIVE_BACKGROUND_FALLBACKS),
	);
	const maxLive = Math.min(requestedCap, MAX_LIVE_BACKGROUND_FALLBACKS);
	try {
		return await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATION_FALLBACK_DIR,
			STORE_LOCK_AGENT,
			FALLBACK_LOCK_TASK,
			async () => {
				const existing = await readFallbackFile(directory, input.correlationId);
				if (existing) {
					return samePendingRecord(existing.record, parsed.data.record)
						? existing
						: null;
				}
				if (countFallbackFiles(directory) >= maxLive) return null;
				const absPath = fallbackPath(directory, input.correlationId);
				fs.mkdirSync(path.dirname(absPath), { recursive: true });
				await bunWrite(absPath, `${JSON.stringify(parsed.data)}\n`);
				return parsed.data;
			},
		);
	} catch (err) {
		logger.warn(
			`[background] writeDelegationFallback failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

/** Idempotently remove one exact fallback after durable primary promotion. */
export async function removeDelegationFallback(
	directory: string,
	correlationId: string,
): Promise<boolean> {
	if (!correlationId) return false;
	try {
		return await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATION_FALLBACK_DIR,
			STORE_LOCK_AGENT,
			FALLBACK_LOCK_TASK,
			async () => {
				try {
					await fs.promises.unlink(fallbackPath(directory, correlationId));
					return true;
				} catch (err) {
					return (err as NodeJS.ErrnoException).code === 'ENOENT';
				}
			},
		);
	} catch (err) {
		logger.warn(
			`[background] removeDelegationFallback failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return false;
	}
}

export interface CompletionDelegationLookup {
	source: 'primary' | 'fallback';
	record: BackgroundDelegationRecord;
	fallback?: BackgroundDelegationFallbackArtifact;
}

/**
 * Issue #2511: the primary ledger read stayed uncertain. `record` is null —
 * consumers must check `source === 'uncertain'` (or `'uncertain' in lookup`)
 * BEFORE the no-owner branch and defer terminal ingestion instead of treating
 * the trusted receipt as unowned.
 */
export type CompletionDelegationLookupResult =
	| CompletionDelegationLookup
	| { source: 'uncertain'; record: null; uncertain: string };

/**
 * Durable task binding for sounding-board dispatches (2026-11-25 restart wedge).
 *
 * A critic_sounding_board dispatch carries NO `task_id` argument: the task id
 * is only in free prompt prose, which the strict attribution policy correctly
 * refuses. The in-memory session fallback (currentTaskId) supplies the binding,
 * but a host restart empties that map. The completion ingestion of a record
 * without a task is a no-op, so the sounding-board gate receipt never lands.
 *
 * This helper is the durable substitute: the task of the LATEST DISPATCHED coder
 * record of the SAME parent session. A round without a task, or a tie of tasks,
 * gives null; an uncertain store read yields `uncertain`. The caller keeps null.
 */
export function findLatestCoderTaskForParentSession(
	directory: string,
	parentSessionId: string,
): { status: 'ok'; taskId: string | null } | { status: 'uncertain' } {
	if (!parentSessionId) return { status: 'ok', taskId: null };
	const read = readDelegationsDetailedForDecisions(directory);
	if (read.status === 'uncertain') return { status: 'uncertain' };
	const taskId = latestDispatchedCoderTask(read.records, parentSessionId);
	return { status: 'ok', taskId };
}

/** Task of the coder round dispatched last; null: no task, or a tie of tasks. */
export function latestDispatchedCoderTask(
	records: readonly BackgroundDelegationRecord[],
	parentSessionId: string,
	notAfter = Number.POSITIVE_INFINITY,
): string | null {
	let at = Number.NEGATIVE_INFINITY;
	let task: string | null = null;
	for (const record of records) {
		if (record.normalizedAgent !== 'coder') continue;
		if (record.parentSessionId !== parentSessionId) continue;
		if (record.createdAt > notAfter || record.createdAt < at) continue;
		const taskId = record.evidenceTaskId ?? record.planTaskId;
		task = record.createdAt === at && taskId !== task ? null : taskId;
		at = record.createdAt;
	}
	return task;
}

/**
 * Durable changed-files fallback for review routing (the 2026-11-24
 * swarm_communication_debug agent-gate wedge).
 *
 * The dispatch-time review router reads the reviewed task's changed files from
 * the PARENT SESSION's in-memory per-task attribution
 * (`getModifiedFilesForTask`). A host restart wipes that map while the task's
 * durable state survives, so every post-restart reviewer/test-engineer
 * dispatch routed `NO_CHANGED_FILES` — the fail-open `review_route_router_error`
 * receipt — and the completion-side enforcement (rightly) refuses that receipt
 * terminally: the gate receipt never lands, the workflow rotates
 * `stage_b_failed`, and the loop wedges (6 lost reviewer receipts across 3
 * server instances in the debug log; the pre-restart 2.19 dispatch with a live
 * in-memory map is the working counterexample).
 *
 * This helper reads the durable executed contract instead: the LATEST SETTLED
 * coder delegation record for the task carries `coderSettlement.observedFiles`
 * — the settled observed-file list the checkpoint contract calls "the
 * executed-contract audit artifact — final and never recomputed". Selection
 * mirrors the in-memory semantics EXACTLY (`recordModifiedFilesForTask`
 * REPLACES the per-task list on every coder ingestion, so the latest settled
 * leg's files — empty after a settled no-mutation leg — are what a live map
 * would hold).
 *
 * Fail-closed by construction: an uncertain store read yields
 * `{ status: 'uncertain' }` and the caller keeps today's behavior (never
 * invents files). Bounded by the store's own read bounds — the same class as
 * `findByCorrelationIdDetailed`.
 */
export function findLatestSettledCoderFilesForTask(
	directory: string,
	taskId: string,
): { status: 'ok'; files: string[] } | { status: 'uncertain' } {
	if (!taskId) return { status: 'ok', files: [] };
	const read = readDelegationsDetailedForDecisions(directory);
	if (read.status === 'uncertain') return { status: 'uncertain' };
	let latest: { files: string[]; updatedAt: number } | null = null;
	for (const record of read.records) {
		if (record.normalizedAgent !== 'coder') continue;
		const recordTaskId = record.evidenceTaskId ?? record.planTaskId;
		if (recordTaskId !== taskId) continue;
		const settlement = record.coderSettlement;
		if (settlement?.state !== 'settled') continue;
		// >= : a same-tick tie resolves to the later record in store order
		// (the fold's own last-write-wins), mirroring how a live in-memory
		// map would hold the most recent leg's files.
		if (latest === null || settlement.updatedAt >= latest.updatedAt) {
			latest = {
				files: [...(settlement.observedFiles ?? [])],
				updatedAt: settlement.updatedAt,
			};
		}
	}
	return { status: 'ok', files: latest?.files ?? [] };
}

/**
 * Durable Stage-A settlement receipt for background-dispatched coder rounds
 * (the 2026-11-26 task 2.14 wedge).
 *
 * A background coder round that reached a completed terminal, settled its
 * coder settlement (state 'settled'), and had its completion durably
 * consumed with ingestion outcome 'accepted' holds the same durable
 * settlement fact the #2828 Stage-A recovery reads from a COMMITTED
 * settlement WAL or a chain-verified accepted_mutation requirements
 * receipt. For a verification-only round — the deliverable landed outside
 * the delegation lane (e.g. user-committed after a liveness-stale
 * predecessor, observed live: task 2.14, WAL ABORTED-by-transfer, zero
 * observed files, ingestion accepted) — this settled record is the ONLY
 * durable receipt that the round ran and completed. Without it the
 * supervised recovery and the /swarm recover scan refuse with
 * RECOVER_STAGE_A_SETTLEMENT_REQUIRED and the task wedges at idle with no
 * agent-legal exit (recover_stage_a_task refuses, retry dispatches just
 * re-settle no-mutation).
 *
 * Mirrors findLatestSettledCoderFilesForTask's read semantics: latest
 * settlement by `updatedAt`, `>=` resolves same-tick ties to the later
 * record in store order (the fold's own last-write-wins). Fail-closed: an
 * uncertain store read yields `{ status: 'uncertain' }` and the caller
 * keeps null — a justification is never invented from a partial read.
 */
export function findLatestSettledBackgroundCoderSettlement(
	directory: string,
	taskId: string,
):
	| {
			status: 'ok';
			settlement: {
				correlationId: string;
				settledAtMs: number;
				observedFiles: string[];
				ingestionOutcome: string | null;
			} | null;
	  }
	| { status: 'uncertain' } {
	if (!taskId) return { status: 'ok', settlement: null };
	const read = readDelegationsDetailedForDecisions(directory);
	if (read.status === 'uncertain') return { status: 'uncertain' };
	let latest: {
		correlationId: string;
		settledAtMs: number;
		observedFiles: string[];
		ingestionOutcome: string | null;
	} | null = null;
	for (const record of read.records) {
		if (record.normalizedAgent !== 'coder') continue;
		const recordTaskId = record.evidenceTaskId ?? record.planTaskId;
		if (recordTaskId !== taskId) continue;
		const settlement = record.coderSettlement;
		if (settlement?.state !== 'settled') continue;
		// #4240 R2: only an authenticated settlement authorizes Stage A recovery.
		// Unsigned (legacy), modified, or replayed records fail this check and are
		// skipped, so they never justify the background_settlement wedge.
		if (!verifyBackgroundSettlementHead(directory, record)) continue;
		if (latest === null || settlement.updatedAt >= latest.settledAtMs) {
			latest = {
				correlationId: record.correlationId,
				settledAtMs: settlement.updatedAt,
				observedFiles: [...(settlement.observedFiles ?? [])],
				ingestionOutcome: record.ingestion?.outcome ?? null,
			};
		}
	}
	return { status: 'ok', settlement: latest };
}
/**
 * Lookup used by terminal handling: primary ledger first, exact fallback
 * second. Issue #2511: an uncertain primary read is returned typed — the
 * fallback file is deliberately NOT consulted then, because a durable primary
 * owner would make the fallback irrelevant and the defer must stand.
 */
export async function findDelegationForCompletion(
	directory: string,
	correlationId: string,
): Promise<CompletionDelegationLookupResult | null> {
	if (!correlationId) return null;
	const primary = findByCorrelationIdDetailed(directory, correlationId);
	if (primary.status === 'uncertain') {
		return {
			source: 'uncertain',
			record: null,
			uncertain: `delegation store unreadable after ${primary.attempts} attempts (${primary.reason})`,
		};
	}
	if (primary.value) return { source: 'primary', record: primary.value };
	const fallback = await readDelegationFallback(directory, correlationId);
	return fallback
		? { source: 'fallback', record: fallback.record, fallback }
		: null;
}

function samePromotionIdentity(
	primary: BackgroundDelegationRecord,
	fallback: BackgroundDelegationRecord,
): boolean {
	return (
		primary.correlationId === fallback.correlationId &&
		primary.subagentSessionId === fallback.subagentSessionId &&
		primary.parentSessionId === fallback.parentSessionId &&
		primary.callID === fallback.callID &&
		primary.planTaskId === fallback.planTaskId &&
		primary.coderReservationId === fallback.coderReservationId &&
		sameJson(primary.worktree ?? null, fallback.worktree ?? null) &&
		sameJson(
			primary.taskChangeContext ?? null,
			fallback.taskChangeContext ?? null,
		)
	);
}

function samePendingRecord(
	left: BackgroundDelegationRecord,
	right: BackgroundDelegationRecord,
): boolean {
	const {
		createdAt: _leftCreatedAt,
		updatedAt: _leftUpdatedAt,
		...leftIdentity
	} = left;
	const {
		createdAt: _rightCreatedAt,
		updatedAt: _rightUpdatedAt,
		...rightIdentity
	} = right;
	return sameJson(leftIdentity, rightIdentity);
}

/**
 * Promote one exact fallback into the append-only primary ledger, then remove it.
 * A conflicting primary identity fails closed and leaves the fallback untouched.
 */
export async function promoteDelegationFallback(
	directory: string,
	correlationId: string,
): Promise<CompletionDelegationLookup | null> {
	if (!correlationId) return null;
	try {
		return await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATION_FALLBACK_DIR,
			STORE_LOCK_AGENT,
			FALLBACK_LOCK_TASK,
			async () => {
				const fallback = await readFallbackFile(directory, correlationId);
				if (!fallback) {
					const primary = findByCorrelationId(directory, correlationId);
					return primary
						? { source: 'primary' as const, record: primary }
						: null;
				}
				let promoted: BackgroundDelegationRecord | null = null;
				await withEvidenceLock(
					directory,
					BACKGROUND_DELEGATIONS_FILE,
					STORE_LOCK_AGENT,
					STORE_LOCK_TASK,
					async () => {
						const records = loadRecordsForWrite(directory);
						if (records === null) return;
						const current = findRecordForWrite(records, correlationId);
						if (current) {
							if (samePromotionIdentity(current, fallback.record)) {
								promoted = current;
							}
							return;
						}
						appendRecord(directory, fallback.record);
						maybeCompactDelegationsLocked(directory);
						promoted = fallback.record;
					},
				);
				if (!promoted) return null;
				try {
					await fs.promises.unlink(fallbackPath(directory, correlationId));
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
						// #3577 (PRR-004): the record IS durably appended to the
						// primary ledger at this point — the promotion succeeded;
						// only the best-effort artifact cleanup failed. Returning
						// null here made the completion observer flush the call's
						// route-invalidation marker for a LIVE pending record
						// (skipping its Stage-B route consult on a later
						// delivery). The stale artifact file is inert: reads
						// prefer the primary ledger, and a later promote attempt
						// with the same identity resolves `current` from the
						// primary and re-unlinks.
						logger.warn(
							`[background] fallback artifact for ${correlationId} could not be unlinked after promotion; the stale artifact is inert (primary record is authoritative)`,
						);
					}
				}
				return { source: 'primary' as const, record: promoted };
			},
		);
	} catch (err) {
		logger.warn(
			`[background] promoteDelegationFallback failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

const MAX_BACKGROUND_CODER_RESERVATION_STORE_BYTES = 2 * 1024 * 1024;

function reservationStorePath(directory: string): string {
	return validateSwarmPath(directory, BACKGROUND_CODER_RESERVATIONS_FILE);
}

function reservationShadowDigest(
	directory: string,
	reservations: readonly BackgroundCoderReservation[],
): string {
	const hash = createHash('sha256');
	hash.update(JSON.stringify(reservations));
	const filePath = reservationStorePath(directory);
	if (fs.existsSync(filePath)) {
		hash.update(fs.readFileSync(filePath));
	}
	return hash.digest('hex');
}

function writeReservationShadowProjection(
	directory: string,
	reservations: readonly BackgroundCoderReservation[],
): void {
	const parsed = BackgroundCoderReservationStoreSchema.parse({
		schemaVersion: 1,
		reservations,
	});
	fs.writeFileSync(
		reservationStorePath(directory),
		`${JSON.stringify(parsed)}\n`,
		'utf-8',
	);
	fs.writeFileSync(
		projectionMarkerPath(reservationStorePath(directory)),
		'',
		'utf-8',
	);
}

function coordinationRowsToReservations(
	directory: string,
): BackgroundCoderReservation[] | null {
	if (!projectDbExists(directory)) return null;
	try {
		const rows = listCoordinationStates(
			directory,
			RESERVATION_COORDINATION_NAMESPACE,
			MAX_COORDINATION_STATE_LIST_ROWS,
		);
		if (rows.length >= MAX_COORDINATION_STATE_LIST_ROWS) {
			throw new Error(
				`reservation coordination read reached its ${MAX_COORDINATION_STATE_LIST_ROWS}-row safety bound`,
			);
		}
		return rows
			.map((row) => {
				const parsed = BackgroundCoderReservationSchema.safeParse(
					JSON.parse(row.payload) as unknown,
				);
				if (
					!parsed.success ||
					parsed.data.reservationId !== row.entityKey ||
					(parsed.data.generation ?? 1) !== row.generation ||
					parsed.data.state !== row.status
				) {
					throw new Error(
						`reservation coordination row failed schema or authority binding validation for ${row.entityKey}`,
					);
				}
				return parsed.data as BackgroundCoderReservation;
			})
			.sort((left, right) =>
				left.createdAt === right.createdAt
					? left.reservationId.localeCompare(right.reservationId)
					: left.createdAt - right.createdAt,
			);
	} catch (error) {
		recordLedgerUncertainty(
			directory,
			error instanceof Error ? error.message : String(error),
			'reservation-coordination-read',
		);
		return null;
	}
}

function scanLegacyBackgroundCoderReservationsForAdmission(
	directory: string,
): BackgroundCoderReservationScanResult {
	let absolutePath: string;
	let raw: string;
	try {
		absolutePath = reservationStorePath(directory);
		const stat = fs.statSync(absolutePath);
		if (stat.size > MAX_BACKGROUND_CODER_RESERVATION_STORE_BYTES) {
			return {
				status: 'uncertain',
				reason: `background coder reservation store exceeds the ${MAX_BACKGROUND_CODER_RESERVATION_STORE_BYTES}-byte safety bound`,
			};
		}
		raw = fs.readFileSync(absolutePath, 'utf-8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return { status: 'ok', reservations: [] };
		}
		return {
			status: 'uncertain',
			reason: `background coder reservation store is unreadable: ${
				error instanceof Error ? error.message : String(error)
			}`,
		};
	}
	if (
		Buffer.byteLength(raw, 'utf8') >
		MAX_BACKGROUND_CODER_RESERVATION_STORE_BYTES
	) {
		return {
			status: 'uncertain',
			reason:
				'background coder reservation store changed beyond its safety bound',
		};
	}
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(raw);
	} catch {
		return {
			status: 'uncertain',
			reason: 'background coder reservation store contains malformed JSON',
		};
	}
	const parsed = BackgroundCoderReservationStoreSchema.safeParse(parsedJson);
	if (!parsed.success) {
		return {
			status: 'uncertain',
			reason:
				'background coder reservation store failed strict schema validation',
		};
	}
	return { status: 'ok', reservations: parsed.data.reservations };
}

type ReservationCoordinationImportState = 'ready' | 'absent' | 'uncertain';

function ensureReservationCoordinationImported(
	directory: string,
	createIfNeeded: boolean,
): ReservationCoordinationImportState {
	const dbExists = projectDbExists(directory);
	if (!createIfNeeded && !dbExists) return 'absent';
	const existing = dbExists ? coordinationRowsToReservations(directory) : null;
	if (dbExists && existing === null) return 'uncertain';
	if (existing && existing.length > 0) {
		const legacy = scanLegacyBackgroundCoderReservationsForAdmission(directory);
		if (
			!fs.existsSync(projectionMarkerPath(reservationStorePath(directory))) ||
			legacy.status !== 'ok' ||
			!isDeepStrictEqual(
				legacy.reservations.sort((left, right) =>
					left.reservationId.localeCompare(right.reservationId),
				),
				[...existing].sort((left, right) =>
					left.reservationId.localeCompare(right.reservationId),
				),
			)
		) {
			archiveShadowFileBestEffort(reservationStorePath(directory));
		}
		writeReservationShadowProjection(directory, existing);
		return 'ready';
	}
	const legacy = scanLegacyBackgroundCoderReservationsForAdmission(directory);
	if (legacy.status === 'uncertain') {
		recordLedgerUncertainty(
			directory,
			legacy.reason,
			'reservation-legacy-import',
		);
		return 'uncertain';
	}
	if (
		legacy.reservations.length === 0 &&
		!fs.existsSync(reservationStorePath(directory))
	) {
		if (!createIfNeeded) return 'absent';
		withCoordinationTransaction(directory, () => undefined);
		return 'ready';
	}
	const outcome = importCoordinationOnce(
		directory,
		{
			source: BACKGROUND_CODER_RESERVATIONS_FILE,
			sourceDigest: reservationShadowDigest(directory, legacy.reservations),
			rowCount: legacy.reservations.length,
			emptyNamespace: RESERVATION_COORDINATION_NAMESPACE,
		},
		() => {
			for (const reservation of legacy.reservations) {
				const result = transitionCoordinationState(directory, {
					namespace: RESERVATION_COORDINATION_NAMESPACE,
					entityKey: reservation.reservationId,
					expectedRevision: null,
					generation: reservation.generation ?? 1,
					status: reservation.state,
					payload: JSON.stringify(reservation),
				});
				if (result.outcome !== 'applied') {
					throw new Error(
						`reservation import failed for ${reservation.reservationId}: ${result.outcome}`,
					);
				}
				if (reservation.leaseExpiresAt !== undefined) {
					const lease = acquireCoordinationLease(directory, {
						...coordinationReservationLeaseKey(reservation),
						leaseExpiresAt: new Date(reservation.leaseExpiresAt).toISOString(),
						payload: JSON.stringify({
							parentSessionId: reservation.parentSessionId,
							correlationId: reservation.correlationId,
						}),
					});
					if (
						lease.outcome === 'held' ||
						lease.outcome === 'stale_generation'
					) {
						throw new Error(
							`reservation lease import failed for ${reservation.reservationId}: ${lease.outcome}`,
						);
					}
				}
			}
		},
	);
	if (outcome === 'imported') {
		archiveShadowFileBestEffort(reservationStorePath(directory));
		writeReservationShadowProjection(directory, legacy.reservations);
	}
	return 'ready';
}

export function buildBackgroundCoderReservationId(input: {
	parentSessionId: string;
	planTaskId: string | null;
	callID: string;
}): string {
	const ownerIdentity =
		input.planTaskId === null
			? ['call', input.parentSessionId, input.callID]
			: ['task', input.parentSessionId, input.planTaskId];
	return `bgcr1:${createHash('sha256')
		.update(JSON.stringify(ownerIdentity))
		.digest('hex')}`;
}

export type BackgroundCoderReservationScanResult =
	| { status: 'ok'; reservations: BackgroundCoderReservation[] }
	| { status: 'uncertain'; reason: string };

/**
 * Strict reservation read for admission. Corruption is uncertainty, never absence.
 */
export function scanBackgroundCoderReservationsForAdmission(
	directory: string,
): BackgroundCoderReservationScanResult {
	const importState = ensureReservationCoordinationImported(directory, false);
	if (importState === 'uncertain') {
		return {
			status: 'uncertain',
			reason: 'background coder reservation coordination state is uncertain',
		};
	}
	if (importState === 'ready') {
		const reservations = coordinationRowsToReservations(directory);
		if (reservations !== null) return { status: 'ok', reservations };
		return {
			status: 'uncertain',
			reason:
				'background coder reservation coordination state is unreadable or over-bound',
		};
	}
	return scanLegacyBackgroundCoderReservationsForAdmission(directory);
}

async function writeBackgroundCoderReservations(
	directory: string,
	reservations: BackgroundCoderReservation[],
): Promise<boolean> {
	const parsed = BackgroundCoderReservationStoreSchema.safeParse({
		schemaVersion: 1,
		reservations,
	});
	if (!parsed.success) return false;
	const importState = ensureReservationCoordinationImported(directory, true);
	if (importState === 'uncertain') return false;
	if (importState === 'ready') {
		try {
			withCoordinationTransaction(directory, () => {
				const safetyBound = _internals.reservationCoordinationRowLimit;
				const authoritativeCount = countCoordinationStates(
					directory,
					RESERVATION_COORDINATION_NAMESPACE,
				);
				if (authoritativeCount > safetyBound) {
					throw new Error(
						`reservation coordination write exceeded its ${safetyBound}-row safety bound`,
					);
				}
				const currentRows = listCoordinationStates(
					directory,
					RESERVATION_COORDINATION_NAMESPACE,
					safetyBound,
				);
				if (currentRows.length !== authoritativeCount) {
					throw new Error(
						'reservation coordination state changed during bounded reconciliation',
					);
				}
				const current = new Map(currentRows.map((row) => [row.entityKey, row]));
				const nextIds = new Set(
					parsed.data.reservations.map((entry) => entry.reservationId),
				);
				for (const [reservationId, row] of current) {
					if (nextIds.has(reservationId)) continue;
					const currentReservation = BackgroundCoderReservationSchema.parse(
						JSON.parse(row.payload) as unknown,
					);
					const deleted = deleteCoordinationState(
						directory,
						RESERVATION_COORDINATION_NAMESPACE,
						reservationId,
						row.revision,
					);
					if (!deleted) {
						throw new Error(`reservation delete conflict for ${reservationId}`);
					}
					releaseReservationLeaseIfPresent(directory, currentReservation);
				}
				for (const reservation of parsed.data.reservations) {
					const row = current.get(reservation.reservationId);
					const result = transitionCoordinationState(directory, {
						namespace: RESERVATION_COORDINATION_NAMESPACE,
						entityKey: reservation.reservationId,
						expectedRevision: row?.revision ?? null,
						generation: reservation.generation ?? 1,
						status: reservation.state,
						payload: JSON.stringify(reservation),
						event: {
							streamId: reservation.reservationId,
							idempotencyKey: createHash('sha256')
								.update(JSON.stringify(reservation))
								.digest('hex'),
							eventType: reservation.state,
							payload: JSON.stringify(reservation),
						},
					});
					if (result.outcome !== 'applied' && result.outcome !== 'duplicate') {
						throw new Error(
							`reservation write failed for ${reservation.reservationId}: ${result.outcome}`,
						);
					}
					const leaseKey = coordinationReservationLeaseKey(reservation);
					if (reservation.leaseExpiresAt !== undefined) {
						const lease = acquireCoordinationLease(directory, {
							...leaseKey,
							leaseExpiresAt: new Date(
								reservation.leaseExpiresAt,
							).toISOString(),
							payload: JSON.stringify({
								parentSessionId: reservation.parentSessionId,
								correlationId: reservation.correlationId,
							}),
						});
						if (
							lease.outcome === 'held' ||
							lease.outcome === 'stale_generation'
						) {
							throw new Error(
								`reservation lease write failed for ${reservation.reservationId}: ${lease.outcome}`,
							);
						}
					} else {
						releaseReservationLeaseIfPresent(directory, reservation);
					}
				}
			});
			writeReservationShadowProjection(directory, parsed.data.reservations);
			return true;
		} catch (error) {
			logger.warn(
				`[background] reservation coordination write failed: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return false;
		}
	}
	try {
		await bunWrite(
			reservationStorePath(directory),
			`${JSON.stringify(parsed.data)}\n`,
		);
		return true;
	} catch (error) {
		logger.warn(
			`[background] reservation write failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
}

function reservationOwnerKey(input: {
	parentSessionId: string;
	planTaskId: string | null;
	callID: string;
}): string {
	return input.planTaskId === null
		? `call:${input.parentSessionId}:${input.callID}`
		: `task:${input.parentSessionId}:${input.planTaskId}`;
}

function isActiveCoderOwner(record: BackgroundDelegationRecord): boolean {
	if (record.normalizedAgent !== 'coder' || record.status === 'consumed') {
		return false;
	}
	if (
		record.status === 'pending' ||
		record.status === 'running' ||
		record.status === 'completed' ||
		record.status === 'ingestion_error'
	) {
		return true;
	}
	if (record.coderSettlement?.state === 'preserved') return true;
	return record.worktree !== undefined;
}

/**
 * True for a `stale` coder record whose child already produced its trusted
 * `completed` terminal event before it was flipped `stale` — the completion
 * observer's post-claim flip after a shared-root attribution failure keeps
 * that earlier typed terminal (a preserved settlement can only be claimed on
 * a `completed` terminal). The liveness sweep
 * instead writes a typed terminal whose own status is `'stale'`: a timeout
 * that presumes death without proving the child stopped. Only the former is
 * finished work that can safely release capacity.
 */
function isPostCompletionStaleCoderOwner(
	record: BackgroundDelegationRecord,
): boolean {
	return (
		record.status === 'stale' && record.terminalResult?.status === 'completed'
	);
}

/**
 * Admission- and renewal-scoped liveness for coder owners.
 *
 * Unlike {@link isActiveCoderOwner} — which additionally keeps checkpoint
 * compaction from stripping the bodies of unconsumed terminal records — this
 * predicate answers exactly one question: does the record still occupy a LIVE
 * background-coder launch slot? A child that already produced its trusted
 * terminal event does not: a `completed` result awaiting ingestion, and an
 * `ingestion_error` whose result stays durably claimable in the delegations
 * store, are finished work. Counting them as admission-active wedges every
 * later coder dispatch in a `maxConcurrent = 1` parent after a single failed
 * ingestion (the launch is dead, nothing but the 30-minute stale sweep ever
 * frees the slot, and the reservation lease keeps renewing on the same
 * "active" record) — a full work stoppage observed in the wild. Preserved
 * settlements and worktree-holding records still count: they own recoverable
 * resources, not just unconsumed results.
 */
function isAdmissionActiveCoderOwner(
	record: BackgroundDelegationRecord,
): boolean {
	if (record.normalizedAgent !== 'coder' || record.status === 'consumed') {
		return false;
	}
	if (record.status === 'pending' || record.status === 'running') return true;
	// A post-completion `stale` owner frees the admission slot (see
	// isPostCompletionStaleCoderOwner). Field class (consumer wedge,
	// 2026-11-29): two such records (a completed round whose shared-root
	// attribution failed, settlement `preserved`, then flipped `stale` by the
	// completion observer) permanently consumed the admission slots of a
	// max_concurrent_tasks=1 profile and denied every later coder dispatch
	// with PARALLEL_SLOTS_EXHAUSTED. A sweep-produced (timeout-only) `stale`
	// owner is NOT freed here: the sweep only presumes death, so its
	// preserved/worktree holds below stay fail-closed exactly as before.
	if (isPostCompletionStaleCoderOwner(record)) return false;
	if (record.coderSettlement?.state === 'preserved') return true;
	return record.worktree !== undefined;
}

type DurableCoderOwnerScan =
	| {
			status: 'ok';
			recordsByCorrelation: Map<string, BackgroundDelegationRecord>;
			primaryByCorrelation: Map<string, BackgroundDelegationRecord>;
			primaryByReservationId: Map<string, BackgroundDelegationRecord[]>;
	  }
	| { status: 'uncertain'; reason: string };

/**
 * Fallback MUST be scanned before primary: promotion appends primary before
 * removing fallback, so this order may double-observe (deduped by correlation)
 * but cannot miss an owner moving between stores.
 */
async function scanDurableCoderOwners(
	directory: string,
): Promise<DurableCoderOwnerScan> {
	const fallbackScan = await scanDelegationFallbacksForRecovery(directory);
	if (fallbackScan.status === 'uncertain') return fallbackScan;
	const primaryScan = scanDelegationsForRecovery(directory);
	if (primaryScan.status === 'uncertain') return primaryScan;
	const recordsByCorrelation = new Map<string, BackgroundDelegationRecord>();
	for (const artifact of fallbackScan.owners) {
		recordsByCorrelation.set(artifact.correlationId, artifact.record);
	}
	const primaryByCorrelation = new Map<string, BackgroundDelegationRecord>();
	const primaryByReservationId = new Map<
		string,
		BackgroundDelegationRecord[]
	>();
	for (const record of primaryScan.owners) {
		primaryByCorrelation.set(record.correlationId, record);
		if (record.coderReservationId) {
			const owners =
				primaryByReservationId.get(record.coderReservationId) ?? [];
			owners.push(record);
			primaryByReservationId.set(record.coderReservationId, owners);
		}
		// Primary is authoritative after a safe promotion.
		recordsByCorrelation.set(record.correlationId, record);
	}
	return {
		status: 'ok',
		recordsByCorrelation,
		primaryByCorrelation,
		primaryByReservationId,
	};
}

function exactReservationOwnerCoordinates(
	reservation: BackgroundCoderReservation,
	record: BackgroundDelegationRecord,
): boolean {
	return (
		record.coderReservationId === reservation.reservationId &&
		record.parentSessionId === reservation.parentSessionId &&
		record.planTaskId === reservation.planTaskId &&
		record.callID === reservation.callID
	);
}

function exactReservationRecordMatch(
	reservation: BackgroundCoderReservation,
	record: BackgroundDelegationRecord,
): boolean {
	return (
		exactReservationOwnerCoordinates(reservation, record) &&
		record.correlationId === reservation.correlationId
	);
}

function findExactPrimaryReservationOwner(
	reservation: BackgroundCoderReservation,
	ownerScan: Extract<DurableCoderOwnerScan, { status: 'ok' }>,
): BackgroundDelegationRecord | null {
	if (reservation.correlationId !== null) {
		const primary = ownerScan.primaryByCorrelation.get(
			reservation.correlationId,
		);
		return primary && exactReservationRecordMatch(reservation, primary)
			? primary
			: null;
	}
	const exactOwners = (
		ownerScan.primaryByReservationId.get(reservation.reservationId) ?? []
	).filter((record) => exactReservationOwnerCoordinates(reservation, record));
	return exactOwners.length === 1 ? exactOwners[0]! : null;
}

function hasProvenReleasedReservationOwner(
	record: BackgroundDelegationRecord,
): boolean {
	if (record.status === 'consumed') return true;
	// A post-completion `stale` owner (trusted `completed` terminal, then a
	// post-claim `stale` flip) is finished work: its reservation is provably
	// idle even with a preserved settlement or leftover worktree lane. Without
	// this the 2026-11-29 wedge artifacts kept their reservations through
	// admission reconciliation. A sweep-produced `stale` owner is NOT proven
	// here; it stays on the lease-gated 'owner-swept-stale' arm.
	if (isPostCompletionStaleCoderOwner(record)) return true;
	// A worktree-holding owner still owns a recoverable resource: not proven.
	if (record.worktree !== undefined) return false;
	// A preserved settlement still owns recoverable work: not proven.
	if (record.coderSettlement?.state === 'preserved') return false;
	// The child produced its immutable trusted terminal event, but the parent
	// has not ingested the result yet (`completed`), or one ingestion attempt
	// failed and the result stays durably claimable in the delegations store
	// (`ingestion_error`). Either way the launch is finished: its reservation
	// is provably idle, and releasing it never drops the result — only the
	// capacity claim goes away. Without this proof the reservation lease keeps
	// renewing on the terminal record forever and, with maxConcurrent = 1,
	// blocks every later coder dispatch of that parent session.
	if (record.status === 'completed' || record.status === 'ingestion_error') {
		return record.terminalResult !== undefined;
	}
	return (
		(record.status === 'error' || record.status === 'cancelled') &&
		record.terminalResult?.status === record.status
	);
}

/**
 * Workflow-settlement release proof for one background coder reservation
 * (the 2026-11-27 task 2.18 stale-reservation wedge): the launch this
 * reservation was minted for (task + callID) is durably finished on the
 * WORKFLOW side — the architect settled its coder settlement
 * (`state: 'COMMITTED'`, `accepted: true`) for exactly
 * `coder:<reservation.callID>` — even though the delegation record never
 * observed the child terminal (observer gap, restart, host event loss; the
 * record stays `pending` and the sweep would renew the lease forever).
 *
 * The launch identity is exact: a settlement for any other dispatch of the
 * task never proves this reservation idle, and a call-keyed reservation
 * (`planTaskId === null`) has no settlement-WAL identity at all. Fail-closed:
 * missing, unreadable, non-terminal, unaccepted, or foreign-transition WAL →
 * not proven, the reservation stays.
 */
async function isReservationProvenReleasedByWorkflowSettlement(
	directory: string,
	reservation: BackgroundCoderReservation,
): Promise<boolean> {
	if (reservation.planTaskId === null) return false;
	const committed = await readCommittedSettlementForLaunch(
		directory,
		reservation.planTaskId,
		`coder:${reservation.callID}`,
	);
	return committed?.accepted === true;
}

/**
 * Record-level twin of the reservation proof above: the delegation record's
 * OWN launch (planTaskId + callID) is durably settled on the workflow side.
 * Used by admission capacity accounting so a `pending` record that never
 * observed its child terminal (but whose launch the architect durably
 * settled) no longer occupies the task's admission slot — the second
 * duplicate_task source of the 2026-11-27 task 2.18 wedge (the reservation
 * was reconciled away, the owner record still matched the task-keyed
 * owner key). Same fail-closed identity bar: exact launch, COMMITTED,
 * accepted.
 */
async function isRecordLaunchProvenSettledByWorkflow(
	directory: string,
	record: BackgroundDelegationRecord,
): Promise<boolean> {
	if (record.normalizedAgent !== 'coder' || record.planTaskId === null) {
		return false;
	}
	const committed = await readCommittedSettlementForLaunch(
		directory,
		record.planTaskId,
		`coder:${record.callID}`,
	);
	return committed?.accepted === true;
}

function validateReservationIdentity(input: {
	parentSessionId: string;
	planTaskId: string | null;
	callID: string;
}): boolean {
	return (
		typeof input.parentSessionId === 'string' &&
		input.parentSessionId.length > 0 &&
		input.parentSessionId.length <= 256 &&
		input.parentSessionId.trim() === input.parentSessionId &&
		typeof input.callID === 'string' &&
		input.callID.length > 0 &&
		input.callID.length <= 256 &&
		input.callID.trim() === input.callID &&
		(input.planTaskId === null ||
			(typeof input.planTaskId === 'string' &&
				input.planTaskId.length > 0 &&
				input.planTaskId.length <= 256 &&
				input.planTaskId.trim() === input.planTaskId))
	);
}

export interface ReserveBackgroundCoderSlotInput {
	parentSessionId: string;
	planTaskId: string | null;
	callID: string;
	maxConcurrent: number;
	occupiedTaskIds?: readonly string[];
	/** Launch generation to seed the reservation with (default 1, issue #2104). */
	generation?: number;
	/** Lease duration; clamped to the documented min/max bounds. */
	leaseMs?: number;
	now?: number;
}

export type ReserveBackgroundCoderSlotResult =
	| {
			ok: true;
			reservation: BackgroundCoderReservation;
			activeCount: number;
	  }
	| {
			ok: false;
			reason:
				| 'invalid'
				| 'duplicate_task'
				| 'duplicate_call'
				| 'capacity'
				| 'uncertain';
			activeCount?: number;
			detail?: string;
			existing?: BackgroundCoderReservation;
	  };

/**
 * Atomically reserve one parent-scoped background coder slot before launch.
 * This has no workflow-state side effect.
 */
export async function reserveBackgroundCoderSlot(
	directory: string,
	input: ReserveBackgroundCoderSlotInput,
): Promise<ReserveBackgroundCoderSlotResult> {
	if (
		!validateReservationIdentity(input) ||
		!Number.isInteger(input.maxConcurrent) ||
		input.maxConcurrent < 1 ||
		input.maxConcurrent > 64 ||
		(input.occupiedTaskIds?.length ?? 0) > 64 ||
		!isValidReservationGeneration(input.generation)
	) {
		return { ok: false, reason: 'invalid' };
	}
	const occupiedTaskIds = new Set<string>();
	for (const taskId of input.occupiedTaskIds ?? []) {
		if (
			typeof taskId !== 'string' ||
			taskId.length === 0 ||
			taskId.length > 256 ||
			taskId.trim() !== taskId
		) {
			return { ok: false, reason: 'invalid' };
		}
		occupiedTaskIds.add(taskId);
	}
	try {
		return await withEvidenceLock(
			directory,
			BACKGROUND_CODER_RESERVATIONS_FILE,
			STORE_LOCK_AGENT,
			RESERVATION_LOCK_TASK,
			async () => {
				const reservationScan =
					scanBackgroundCoderReservationsForAdmission(directory);
				if (reservationScan.status === 'uncertain') {
					return {
						ok: false as const,
						reason: 'uncertain' as const,
						detail: reservationScan.reason,
					};
				}
				const ownerScan = await scanDurableCoderOwners(directory);
				if (ownerScan.status === 'uncertain') {
					return {
						ok: false as const,
						reason: 'uncertain' as const,
						detail: ownerScan.reason,
					};
				}

				// Reconcile only an exact primary owner that durably proves the slot is
				// finished. The reservation may still be unbound when a crash occurs
				// after primary persistence, so reservation id + parent/task/call are
				// the recovery identity. Ambiguous matches remain fail-closed.
				// The workflow-settlement arm (2026-11-27 task 2.18 wedge) adds the
				// second durable proof: a COMMITTED accepted coder settlement for
				// exactly this reservation's launch finishes the slot even when the
				// delegation record never observed the child terminal.
				const reservations: BackgroundCoderReservation[] = [];
				for (const reservation of reservationScan.reservations) {
					const primary = findExactPrimaryReservationOwner(
						reservation,
						ownerScan,
					);
					if (primary && hasProvenReleasedReservationOwner(primary)) {
						continue;
					}
					if (
						await isReservationProvenReleasedByWorkflowSettlement(
							directory,
							reservation,
						)
					) {
						continue;
					}
					reservations.push(reservation);
				}
				if (
					reservations.length !== reservationScan.reservations.length &&
					!(await writeBackgroundCoderReservations(directory, reservations))
				) {
					return {
						ok: false as const,
						reason: 'uncertain' as const,
						detail:
							'finished reservation reconciliation could not be persisted',
					};
				}

				const activeOwnerKeys = new Set<string>();
				for (const taskId of occupiedTaskIds) {
					activeOwnerKeys.add(
						reservationOwnerKey({
							parentSessionId: input.parentSessionId,
							planTaskId: taskId,
							callID: '',
						}),
					);
				}
				for (const reservation of reservations) {
					if (reservation.parentSessionId === input.parentSessionId) {
						activeOwnerKeys.add(reservationOwnerKey(reservation));
					}
				}
				for (const record of ownerScan.recordsByCorrelation.values()) {
					if (
						record.parentSessionId !== input.parentSessionId ||
						!isAdmissionActiveCoderOwner(record)
					) {
						continue;
					}
					if (await isRecordLaunchProvenSettledByWorkflow(directory, record)) {
						// Workflow-settled launch (2026-11-27 task 2.18 wedge): a
						// pending record whose exact launch the architect durably
						// settled (COMMITTED + accepted) does not occupy a live
						// admission slot, even though it never observed its child
						// terminal.
						continue;
					}
					activeOwnerKeys.add(
						reservationOwnerKey({
							parentSessionId: record.parentSessionId,
							planTaskId: record.planTaskId,
							callID: record.callID,
						}),
					);
				}

				const reservationId = buildBackgroundCoderReservationId(input);
				const existing = reservations.find(
					(reservation) => reservation.reservationId === reservationId,
				);
				if (existing) {
					return {
						ok: false as const,
						reason:
							input.planTaskId === null
								? ('duplicate_call' as const)
								: ('duplicate_task' as const),
						activeCount: activeOwnerKeys.size,
						existing,
					};
				}
				const incomingOwnerKey = reservationOwnerKey(input);
				if (
					input.planTaskId !== null &&
					activeOwnerKeys.has(incomingOwnerKey)
				) {
					return {
						ok: false as const,
						reason: 'duplicate_task' as const,
						activeCount: activeOwnerKeys.size,
					};
				}
				if (activeOwnerKeys.size >= input.maxConcurrent) {
					return {
						ok: false as const,
						reason: 'capacity' as const,
						activeCount: activeOwnerKeys.size,
					};
				}
				if (reservations.length >= MAX_LIVE_BACKGROUND_CODER_RESERVATIONS) {
					return {
						ok: false as const,
						reason: 'capacity' as const,
						activeCount: activeOwnerKeys.size,
						detail: 'durable reservation store is at its hard safety cap',
					};
				}
				const now = input.now ?? Date.now();
				// The lease is created only after every admission/capacity check
				// above has passed (issue #2104): a denied call never mints a lease.
				const leaseMs = clampReservationLeaseMs(input.leaseMs);
				const reservation: BackgroundCoderReservation = {
					reservationId,
					parentSessionId: input.parentSessionId,
					planTaskId: input.planTaskId,
					callID: input.callID,
					state: 'reserved',
					correlationId: null,
					generation: input.generation ?? 1,
					leaseExpiresAt: now + leaseMs,
					createdAt: now,
					updatedAt: now,
				};
				if (
					!(await writeBackgroundCoderReservations(directory, [
						...reservations,
						reservation,
					]))
				) {
					return {
						ok: false as const,
						reason: 'uncertain' as const,
						detail: 'durable reservation claim could not be persisted',
					};
				}
				return {
					ok: true as const,
					reservation,
					activeCount: activeOwnerKeys.size + 1,
				};
			},
		);
	} catch (error) {
		return {
			ok: false,
			reason: 'uncertain',
			detail: `background coder reservation lock failed: ${
				error instanceof Error ? error.message : String(error)
			}`,
		};
	}
}

export interface BindBackgroundCoderReservationInput {
	reservationId: string;
	parentSessionId: string;
	planTaskId: string | null;
	callID: string;
	correlationId: string;
	/**
	 * Launch generation of the dispatch being bound (issue #2104). May move
	 * the reservation's generation FORWARD only (a session.create retry after
	 * PR #2091 relaunches under a newer generation); an older generation can
	 * never rebind. Absent keeps the current generation.
	 */
	generation?: number;
	/** Lease duration for the renewal implied by this verified launch; clamped. */
	leaseMs?: number;
	now?: number;
}

/** Bind the pre-launch owner to the exact trusted completion correlation. */
export async function bindBackgroundCoderReservation(
	directory: string,
	input: BindBackgroundCoderReservationInput,
): Promise<BackgroundCoderReservation | null> {
	if (
		!validateReservationIdentity(input) ||
		!input.reservationId ||
		!input.correlationId ||
		input.correlationId.length > 256 ||
		input.correlationId.trim() !== input.correlationId ||
		input.reservationId !== buildBackgroundCoderReservationId(input) ||
		!isValidReservationGeneration(input.generation)
	) {
		return null;
	}
	try {
		return await withEvidenceLock(
			directory,
			BACKGROUND_CODER_RESERVATIONS_FILE,
			STORE_LOCK_AGENT,
			RESERVATION_LOCK_TASK,
			async () => {
				const scan = scanBackgroundCoderReservationsForAdmission(directory);
				if (scan.status === 'uncertain') return null;
				const index = scan.reservations.findIndex(
					(reservation) => reservation.reservationId === input.reservationId,
				);
				if (index < 0) return null;
				const current = scan.reservations[index]!;
				if (
					current.parentSessionId !== input.parentSessionId ||
					current.planTaskId !== input.planTaskId ||
					current.callID !== input.callID
				) {
					return null;
				}
				if (current.state === 'bound') {
					if (current.correlationId !== input.correlationId) return null;
					// Idempotent rebind of the same correlation is verified activity
					// for the bound owner (e.g. the completion observer's repair
					// path): refresh the lease so status never shows a live bound
					// reservation as 'expired' between terminal events. Generation
					// never moves on a rebind — only a reserved→bound transition may
					// couple to a newer launch generation.
					const now = input.now ?? Date.now();
					const leaseMs = clampReservationLeaseMs(input.leaseMs);
					const next: BackgroundCoderReservation = {
						...current,
						leaseExpiresAt: now + leaseMs,
						updatedAt: now,
					};
					const reservations = [...scan.reservations];
					reservations[index] = next;
					return (await writeBackgroundCoderReservations(
						directory,
						reservations,
					))
						? next
						: current;
				}
				const currentGeneration = current.generation ?? 1;
				if (
					input.generation !== undefined &&
					input.generation < currentGeneration
				) {
					// An older generation must never rebind (issue #2104): the
					// reservation is owned by a newer launch.
					return null;
				}
				const now = input.now ?? Date.now();
				// Binding IS verified launch activity: it (re)news the lease. A
				// legacy reservation without a lease gains one here — protective,
				// never a reclaim.
				const leaseMs = clampReservationLeaseMs(input.leaseMs);
				const next: BackgroundCoderReservation = {
					...current,
					state: 'bound',
					correlationId: input.correlationId,
					...(input.generation !== undefined || current.generation === undefined
						? { generation: input.generation ?? currentGeneration }
						: {}),
					leaseExpiresAt: now + leaseMs,
					updatedAt: now,
				};
				const reservations = [...scan.reservations];
				reservations[index] = next;
				return (await writeBackgroundCoderReservations(directory, reservations))
					? next
					: null;
			},
		);
	} catch {
		return null;
	}
}

export interface ReleaseBackgroundCoderReservationInput {
	reservationId: string;
	parentSessionId: string;
	planTaskId: string | null;
	callID: string;
	correlationId: string | null;
	/**
	 * Generation of the terminal claiming this release (issue #2104). When
	 * both this and the stored generation are present and differ, the release
	 * is refused: a terminal for generation N must never release the
	 * generation N+1 reservation.
	 */
	generation?: number;
	reason: 'consumed' | 'recovered';
}

/**
 * Release only an exact owner. `consumed` is independently proven from the strict
 * primary ledger; `recovered` is reserved for a caller that completed recovery.
 */
export async function releaseBackgroundCoderReservation(
	directory: string,
	input: ReleaseBackgroundCoderReservationInput,
): Promise<boolean> {
	if (
		!validateReservationIdentity(input) ||
		!input.reservationId ||
		input.reservationId !== buildBackgroundCoderReservationId(input) ||
		(input.correlationId !== null &&
			(input.correlationId.length === 0 ||
				input.correlationId.length > 256 ||
				input.correlationId.trim() !== input.correlationId)) ||
		!isValidReservationGeneration(input.generation)
	) {
		return false;
	}
	try {
		return await withEvidenceLock(
			directory,
			BACKGROUND_CODER_RESERVATIONS_FILE,
			STORE_LOCK_AGENT,
			RESERVATION_LOCK_TASK,
			async () => {
				const scan = scanBackgroundCoderReservationsForAdmission(directory);
				if (scan.status === 'uncertain') return false;
				const index = scan.reservations.findIndex(
					(reservation) => reservation.reservationId === input.reservationId,
				);
				if (index < 0) return false;
				const current = scan.reservations[index]!;
				if (
					current.parentSessionId !== input.parentSessionId ||
					current.planTaskId !== input.planTaskId ||
					current.callID !== input.callID ||
					current.correlationId !== input.correlationId
				) {
					return false;
				}
				if (
					input.generation !== undefined &&
					current.generation !== undefined &&
					input.generation !== current.generation
				) {
					// A terminal for generation N must never release the
					// reservation currently owned by generation N+1 (issue #2104).
					logger.warn(
						`[background] refusing reservation release: terminal generation ${input.generation} does not match owned generation ${current.generation} for ${input.reservationId}`,
					);
					return false;
				}
				if (input.reason === 'consumed') {
					if (current.state !== 'bound' || !current.correlationId) {
						return false;
					}
					const ownerScan = await scanDurableCoderOwners(directory);
					if (ownerScan.status === 'uncertain') return false;
					const primary = ownerScan.primaryByCorrelation.get(
						current.correlationId,
					);
					if (
						!primary ||
						primary.status !== 'consumed' ||
						!exactReservationRecordMatch(current, primary)
					) {
						return false;
					}
				}
				const reservations = scan.reservations.filter(
					(_, reservationIndex) => reservationIndex !== index,
				);
				return writeBackgroundCoderReservations(directory, reservations);
			},
		);
	} catch {
		return false;
	}
}

export interface MaintainBackgroundDelegationsOptions {
	/** Stale-delegation corroboration timeout (default 30 min). */
	staleTimeoutMs?: number;
	/**
	 * Per-invocation bound on swept records and reconciled reservations. An
	 * explicit value replaces the time limit of the sweep and the two give-ups.
	 */
	maxRecords?: number;
	/** Lock wait bound. Short values let callers (status, admission) proceed. */
	lockTimeoutMs?: number;
	/** Typed label of the maintenance point invoking this run. */
	reason?: string;
	now?: number;
	/**
	 * Replay a terminal after its exact legacy WAL transfer succeeds. Resolves
	 * true when the replay consumed the record. Z43: resolve `'skipped'` when
	 * the record was deliberately not replayed (in flight, single-flight slot
	 * busy) — only a replay that ran is charged against the closeout budget.
	 */
	onLegacyCoderSettlementReconciled?: (
		record: BackgroundDelegationRecord,
	) => Promise<boolean | 'skipped'>;
	/** Notify the live observer after replacing a queued transfer advisory. */
	onLegacyCoderSettlementAdvisoryReplaced?: (
		record: BackgroundDelegationRecord,
		replacement: ReplacePendingBackgroundAdvisoryResult,
	) => void | Promise<void>;
	/** Skip legacy coder WAL replay when this pass is already handling that path. */
	skipLegacyCoderSettlementReconciliation?: boolean;
	/**
	 * r13 audit repair (P0-3): re-drive the terminal closeout of records whose
	 * closeout journal still has pending steps (crash between the terminal
	 * claim and a business side effect). Falls back to the directory's
	 * registered terminal-closeout reconciler (the live completion observer).
	 * Z43: resolve `'skipped'` when the record was deliberately not replayed;
	 * any other outcome is charged as one bounded re-drive attempt.
	 */
	onTerminalCloseoutPending?: (
		record: BackgroundDelegationRecord,
	) => Promise<unknown>;
	/**
	 * #4094 (+ the 2026-12-08 field variant, task 3.10 Teil-2b): apply one
	 * durably parked native-subagent completion through the
	 * completion-observer pipeline. Resolves true only when the row now
	 * carries the terminal result. Called with NO pending-completions lock
	 * held (lock-ordering invariant in the maintainBackgroundDelegations
	 * header).
	 */
	onPendingCompletion?: (entry: PendingCompletionEntry) => Promise<boolean>;
}

export interface MaintainBackgroundDelegationsResult {
	status: 'ok' | 'contention' | 'failure';
	reason?: string;
	sweptStale: number;
	released: Array<{
		reservationId: string;
		generation: number;
		reason: string;
	}>;
	renewed: Array<{ reservationId: string; generation: number }>;
	retained: Array<{ reservationId: string; reason: string }>;
	examinedReservations: number;
	/**
	 * #4094 parked-completion reconcile summary (present only when the caller
	 * supplied `onPendingCompletion`).
	 */
	pendingCompletions?: ReconcilePendingCompletionsSummary;
	/**
	 * #4128 (checkpoint compaction unblock): stale terminal advisory slots
	 * expired by this run's liveness-expiry phase (bodies rehomed to the
	 * bounded closeout advisory list where the cap allowed).
	 */
	expiredTerminalAdvisories?: number;
	/**
	 * #4128: unclaimable coder settlements abandoned by this run's
	 * liveness-expiry phase (visible give-up; manual recovery named in the
	 * durable announcement).
	 */
	abandonedSettlements?: number;
}

const DEFAULT_MAINTENANCE_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_MAINTENANCE_BATCH = 256;

/**
 * Retry retiring legacy foreground coder WALs after a background terminal was
 * already durably recorded. This runs outside the delegation/reservation locks
 * so settlement-lock contention cannot deadlock maintenance. Missing or
 * already-terminal WALs are harmless: pure background launches have no legacy
 * WAL, and a successful transfer is idempotent.
 */
async function reconcileLegacyCoderSettlements(
	directory: string,
	maxRecords: number,
	onReconciled?: MaintainBackgroundDelegationsOptions['onLegacyCoderSettlementReconciled'],
	onAdvisoryReplaced?: MaintainBackgroundDelegationsOptions['onLegacyCoderSettlementAdvisoryReplaced'],
	now: number = Date.now(),
): Promise<number> {
	const reconciler =
		onReconciled ?? getLegacyCoderSettlementReconciler(directory);
	const candidates = readDelegations(directory)
		.filter(
			(record) =>
				record.normalizedAgent === 'coder' &&
				Boolean(record.legacyCoderSettlementTransfer) &&
				Boolean(record.terminalResult),
		)
		.slice(0, maxRecords);
	if (candidates.length === 0) return 0;

	const { transferCoderSettlementToBackground } = await import(
		'../workflow/coder-settlement.js'
	);
	let transferred = 0;
	for (const record of candidates) {
		try {
			// Z43: this replay is the same full trusted-terminal pipeline the
			// terminal-closeout recovery runs, so it shares that path's gate
			// (orphaned/exhausted journals are never replayed; the wall-clock
			// floor applies) and its bounded budget below. An exhausted journal
			// only (re)applies the give-up — a legacy abandonment deferred by a
			// live parent_advisory lease lands on a later pass; once applied it
			// drops the transfer flag and the record leaves this loop.
			const gate = closeoutRedriveGate(record, now);
			if (gate === 'exhausted') {
				await noteTerminalCloseoutRedriveAttempt(
					directory,
					record.correlationId,
					{ now, chargeSettledJournal: true },
				);
				continue;
			}
			const outcome = await transferCoderSettlementToBackground({
				directory,
				taskId: record.legacyCoderSettlementTransfer!.taskId,
				transitionId: record.legacyCoderSettlementTransfer!.transitionId,
			});
			if (
				(outcome === 'transferred' ||
					outcome === 'already-terminal' ||
					outcome === 'missing') &&
				reconciler &&
				gate === 'ready'
			) {
				const replayed = await reconciler(record);
				if (replayed === true) {
					await clearLegacyCoderSettlementTransferPending(
						directory,
						record.correlationId,
					);
				} else if (replayed !== 'skipped') {
					// Charge the replay that ran and did not settle the record.
					// The legacy-transfer flag (not a pending step) drives this
					// replay, so a settled journal is charged too — otherwise a
					// record whose replay can never clear the flag would be
					// re-driven on every maintenance pass, unbounded.
					await noteTerminalCloseoutRedriveAttempt(
						directory,
						record.correlationId,
						{ now, chargeSettledJournal: true },
					);
				}
			}
			if (outcome === 'transferred') transferred += 1;
		} catch (error) {
			const code = legacySettlementErrorCode(error);
			if (!RETRYABLE_LEGACY_SETTLEMENT_ERROR_CODES.has(code ?? '')) {
				const advisory = record.advisoryInbox;
				const manualMessage =
					`[BACKGROUND COMPLETION ${record.terminalResult?.eventId ?? record.correlationId}] ` +
					`coder task ${record.evidenceTaskId ?? record.planTaskId ?? 'unknown'} ` +
					'legacy coder settlement requires manual recovery; run /swarm recover for this task (or /swarm reset-session).';
				let advisoryRecorded = false;
				// The interim notice can be delivered already (#4331); the slot is
				// still taken, so only a replacement can publish the final one.
				if (advisory) {
					const replaced = await replacePendingBackgroundAdvisory(
						directory,
						record.correlationId,
						{
							eventId: advisory.eventId,
							parentSessionId: advisory.parentSessionId,
							message: manualMessage,
						},
					);
					advisoryRecorded = replaced !== null;
					if (replaced) {
						try {
							await onAdvisoryReplaced?.(record, replaced);
						} catch (callbackError) {
							logger.warn(
								`[background] legacy coder settlement advisory replacement notification failed for ${record.correlationId}: ${callbackError instanceof Error ? callbackError.message : String(callbackError)}`,
							);
						}
					}
				} else if (record.terminalResult) {
					const stored = await putPendingBackgroundAdvisory(
						directory,
						record.correlationId,
						{
							eventId: record.terminalResult.eventId,
							parentSessionId: record.parentSessionId,
							message: manualMessage,
						},
					);
					advisoryRecorded = stored !== null;
				}
				if (advisoryRecorded) {
					await clearLegacyCoderSettlementTransferPending(
						directory,
						record.correlationId,
					);
				}
				logger.warn(
					`[background] legacy coder settlement reconciliation requires manual recovery for ${record.correlationId}: ${code ?? 'unknown transfer failure'}`,
				);
				continue;
			}
			logger.warn(
				`[background] legacy coder settlement reconciliation deferred for ${record.correlationId}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return transferred;
}

function legacySettlementErrorCode(error: unknown): string | null {
	if (
		error &&
		typeof error === 'object' &&
		'code' in error &&
		typeof (error as NodeJS.ErrnoException).code === 'string'
	) {
		return (error as NodeJS.ErrnoException).code ?? null;
	}
	const detail = error instanceof Error ? error.message : String(error);
	const match = /^([A-Z][A-Z0-9_]*)(?::|$)/.exec(detail.trim());
	return match?.[1] ?? null;
}

/**
 * Shared background maintenance service (issue #2104): one bounded,
 * event-driven pass that sweeps stale delegation records and reconciles
 * expired coder-reservation leases with corroborated owner evidence.
 *
 * Lock-ordering invariant: this is the ONLY site that touches both store
 * locks, and it takes them SEQUENTIALLY — the delegations STORE lock first,
 * fully released, then the RESERVATION lock. Never nested. No code path may
 * acquire the RESERVATION lock and then the STORE lock.
 *
 * Per invocation the work is bounded (maxRecords sweeps / reconciliations;
 * the underlying reads are already bounded by the checkpoint machinery and
 * the 4 MiB recovery window). Without an explicit maxRecords, the stale sweep
 * and the two give-ups also stop after LOCKED_SWEEP_BUDGET_MS each. They take the
 * lock separately, so a long sweep cannot use up the time of the give-ups
 * (issue #4204). Every release, retained ambiguity, renewal,
 * contention, and failure emits a durable operator fact into the health
 * artifact's bounded maintenance ring. Expiry alone never releases: reclaim
 * requires corroborated owner absence (stale exact owner record, or no owner
 * record at all beyond the stale timeout), and any uncertainty retains the
 * reservation fail-closed.
 */
export async function maintainBackgroundDelegations(
	directory: string,
	options: MaintainBackgroundDelegationsOptions = {},
): Promise<MaintainBackgroundDelegationsResult> {
	const now = options.now ?? Date.now();
	const staleTimeoutMs =
		options.staleTimeoutMs ?? DEFAULT_STALE_DELEGATION_TIMEOUT_MS;
	const maxRecords = options.maxRecords ?? DEFAULT_MAINTENANCE_BATCH;
	const lockTimeoutMs =
		options.lockTimeoutMs ?? DEFAULT_MAINTENANCE_LOCK_TIMEOUT_MS;
	const reason = options.reason ?? 'manual';
	const result: MaintainBackgroundDelegationsResult = {
		status: 'ok',
		sweptStale: 0,
		released: [],
		renewed: [],
		retained: [],
		examinedReservations: 0,
	};
	const facts: DelegationMaintenanceFact[] = [];
	// Phase B collects each reservation it renews together with the exact
	// primary owner record that proved the renewal, so Phase C can re-arm the
	// dispatch's claimed scope binding outside the reservation store lock —
	// and only once the reservation renewal itself committed.
	const renewedReservations: Array<{
		reservation: BackgroundCoderReservation;
		owner: BackgroundDelegationRecord;
	}> = [];
	let reservationRenewalCommitted = false;
	const emitObservation = (
		status: 'ok' | 'contention' | 'failure',
		failureReason?: string,
	): MaintainBackgroundDelegationsResult => {
		appendDelegationMaintenanceObservation(directory, {
			at: now,
			status,
			reason: failureReason,
			summary:
				status === 'ok'
					? {
							sweptStale: result.sweptStale,
							released: result.released.length,
							renewed: result.renewed.length,
							retained: result.retained.length,
						}
					: undefined,
			facts,
		});
		return {
			...result,
			status,
			...(failureReason ? { reason: failureReason } : {}),
		};
	};

	// Phase D — parked native-subagent completion reconcile (#4094 + the
	// 2026-12-08 field variant, task 3.10 Teil-2b). The live application path
	// is one-shot: a completion can be lost before the pending row exists
	// (drop point A), before the child is registered as verified (drop point
	// B, dropped by the v2 mapping before the observer ever runs), or on a
	// single in-flight claim failure (field variant C). This phase applies
	// every durably parked completion to its row exactly once through the
	// caller-supplied observer pipeline, expires entries whose row never
	// materialized, and bounds repeated application failures.
	//
	// ORDERING (PR #4114 review F-03): Phase D runs FIRST, before the Phase A
	// stale sweep. A parked REAL completion for a row that aged past the
	// stale timeout must be applied before the sweep can synthesize a stale
	// terminal for that row and lose the real result. Running first also keeps
	// the reconcile alive when Phase A/B return early on lock contention.
	// Maintenance points that sweep WITHOUT this phase (delegation admission,
	// the completion observer) are covered by the sweep itself: it skips a
	// row with a live, non-exhausted parked completion (sweepStaleLocked), and
	// a row the sweep did burn retires its entry as `superseded`.
	// No store lock is held across the apply callback: Phase D completes and
	// releases everything before Phase A takes the delegations STORE lock
	// (lock-ordering invariant above).
	if (options.onPendingCompletion) {
		try {
			result.pendingCompletions = await reconcilePendingCompletions(directory, {
				findRow: async (childSessionId) => {
					const lookup = await findDelegationForCompletion(
						directory,
						childSessionId,
					);
					if (!lookup) return null;
					if (lookup.source === 'uncertain') return 'uncertain';
					return {
						status: lookup.record.status,
						terminalStatus: lookup.record.terminalResult?.status ?? null,
					};
				},
				applyCompletion: options.onPendingCompletion,
				now,
			});
		} catch (error) {
			logger.warn(
				`[background] pending-completion reconcile pass failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	// Phase A — sweep stale delegation records under the STORE lock.
	try {
		result.sweptStale = await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			STORE_LOCK_AGENT,
			STORE_LOCK_TASK,
			async () =>
				sweepStaleLocked(
					directory,
					staleTimeoutMs,
					now,
					DEFAULT_SWEEPABLE_DELEGATION_STATUSES,
					{},
					{
						maxSweep: maxRecords,
						timeLimited: options.maxRecords === undefined,
					},
				),
			lockTimeoutMs,
		);
	} catch (error) {
		if (error instanceof EvidenceLockTimeoutError) {
			facts.push({
				at: now,
				kind: 'lock-contention',
				reason: `maintenance point '${reason}' skipped: delegations store lock contended`,
			});
			return emitObservation('contention', error.message);
		}
		facts.push({
			at: now,
			kind: 'maintenance-failure',
			reason: `maintenance point '${reason}' sweep failed: ${
				error instanceof Error ? error.message : String(error)
			}`,
		});
		return emitObservation(
			'failure',
			error instanceof Error ? error.message : String(error),
		);
	}

	// Phase B — reconcile reservation leases under the RESERVATION lock.
	// The decision is re-derived from a FRESH owner scan here; the phase-A
	// sweep only durably marks records stale, it is not trusted as evidence.
	try {
		await withEvidenceLock(
			directory,
			BACKGROUND_CODER_RESERVATIONS_FILE,
			STORE_LOCK_AGENT,
			RESERVATION_LOCK_TASK,
			async () => {
				const reservationScan =
					scanBackgroundCoderReservationsForAdmission(directory);
				if (reservationScan.status === 'uncertain') {
					result.status = 'failure';
					result.reason = reservationScan.reason;
					facts.push({
						at: now,
						kind: 'maintenance-failure',
						reason: `reservation store uncertain: ${reservationScan.reason}`,
					});
					return;
				}
				const ownerScan = await scanDurableCoderOwners(directory);
				if (ownerScan.status === 'uncertain') {
					result.status = 'failure';
					result.reason = ownerScan.reason;
					facts.push({
						at: now,
						kind: 'maintenance-failure',
						reason: `owner evidence uncertain; all reservations retained: ${ownerScan.reason}`,
					});
					return;
				}
				const batch = reservationScan.reservations.slice(0, maxRecords);
				result.examinedReservations = batch.length;
				const next: BackgroundCoderReservation[] = [];
				let mutated = false;
				for (const reservation of batch) {
					const generation = reservation.generation ?? 1;
					const primary = findExactPrimaryReservationOwner(
						reservation,
						ownerScan,
					);
					if (primary && hasProvenReleasedReservationOwner(primary)) {
						if ((primary.generation ?? 1) !== generation) {
							// Proven-terminal owner, but for an OLDER generation: a
							// newer launch may still own this reservation (issue
							// #2104 — a terminal for generation N must never release
							// generation N+1). Retain fail-closed.
							result.retained.push({
								reservationId: reservation.reservationId,
								reason: 'owner-terminal-older-generation',
							});
							facts.push({
								at: now,
								kind: 'retained-ambiguity',
								reservationId: reservation.reservationId,
								correlationId: reservation.correlationId ?? undefined,
								generation,
								reason: `proven-terminal owner is generation ${primary.generation ?? 1}, reservation owns ${generation}`,
							});
							next.push(reservation);
							continue;
						}
						// Proof-based release (no age involved) — also the only path
						// that may release a legacy, lease-less reservation.
						mutated = true;
						result.released.push({
							reservationId: reservation.reservationId,
							generation,
							reason: 'proven-terminal-owner',
						});
						facts.push({
							at: now,
							kind: 'release',
							reservationId: reservation.reservationId,
							correlationId: reservation.correlationId ?? undefined,
							generation,
							reason: 'proven-terminal-owner',
						});
						continue;
					}
					if (
						await isReservationProvenReleasedByWorkflowSettlement(
							directory,
							reservation,
						)
					) {
						// Workflow-settlement proof (2026-11-27 task 2.18 wedge): the
						// architect durably settled the exact launch this reservation
						// was minted for (COMMITTED + accepted, transitionId
						// `coder:<callID>`), so the capacity claim is provably idle
						// even though the delegation record never observed the child
						// terminal. Proof-based release — same no-age class as the
						// arm above; the exact-launch identity (task + callID)
						// subsumes the #2104 generation guard because a newer launch
						// mints a new callID and therefore never matches this WAL
						// entry.
						mutated = true;
						result.released.push({
							reservationId: reservation.reservationId,
							generation,
							reason: 'workflow-settlement-committed',
						});
						facts.push({
							at: now,
							kind: 'release',
							reservationId: reservation.reservationId,
							correlationId: reservation.correlationId ?? undefined,
							generation,
							reason: 'workflow settlement COMMITTED+accepted for this launch',
						});
						continue;
					}
					if (reservation.leaseExpiresAt === undefined) {
						// Legacy reservation without a lease: protected until
						// corroborated reconciliation; age never releases it.
						result.retained.push({
							reservationId: reservation.reservationId,
							reason: 'protected-legacy-no-lease',
						});
						facts.push({
							at: now,
							kind: 'retained-protected-legacy',
							reservationId: reservation.reservationId,
							generation,
							reason: 'legacy reservation without leaseExpiresAt',
						});
						next.push(reservation);
						continue;
					}
					const leaseExpired = reservation.leaseExpiresAt <= now;
					if (!leaseExpired) {
						next.push(reservation);
						continue;
					}
					if (primary) {
						if ((primary.generation ?? 1) !== generation) {
							// Owner evidence from an older generation can neither
							// release nor renew a newer reservation.
							result.retained.push({
								reservationId: reservation.reservationId,
								reason: 'owner-older-generation',
							});
							facts.push({
								at: now,
								kind: 'retained-ambiguity',
								reservationId: reservation.reservationId,
								correlationId: reservation.correlationId ?? undefined,
								generation,
								reason: `owner record is generation ${primary.generation ?? 1}, reservation owns ${generation}`,
							});
							next.push(reservation);
							continue;
						}
						if (primary.status === 'stale') {
							// Corroborated owner verdict: the delegation record itself
							// was finalized stale (by a sweep under the store lock).
							mutated = true;
							result.released.push({
								reservationId: reservation.reservationId,
								generation,
								reason: 'owner-swept-stale',
							});
							facts.push({
								at: now,
								kind: 'release',
								reservationId: reservation.reservationId,
								correlationId: reservation.correlationId ?? undefined,
								generation,
								reason: 'owner record durably stale',
							});
							continue;
						}
						if (isAdmissionActiveCoderOwner(primary)) {
							// Fresh durable owner activity: verified evidence of live
							// work — renew the lease for the same generation only.
							// Terminal-child states (completed / ingestion_error)
							// normally prove release above instead; a preserved
							// settlement or worktree-holding record can still reach
							// here, so Phase C re-fences scope renewal to a running
							// launch.
							mutated = true;
							renewedReservations.push({ reservation, owner: primary });
							result.renewed.push({
								reservationId: reservation.reservationId,
								generation,
							});
							facts.push({
								at: now,
								kind: 'lease-renewed',
								reservationId: reservation.reservationId,
								correlationId: reservation.correlationId ?? undefined,
								generation,
								reason: 'exact owner record still active',
							});
							next.push({
								...reservation,
								leaseExpiresAt: now + BACKGROUND_CODER_RESERVATION_LEASE_MS,
								updatedAt: now,
							});
							continue;
						}
						// Terminal-but-unproven owner (e.g. preserved worktree lane):
						// ambiguity retains the reservation fail-closed.
						result.retained.push({
							reservationId: reservation.reservationId,
							reason: 'owner-terminal-unproven',
						});
						facts.push({
							at: now,
							kind: 'retained-ambiguity',
							reservationId: reservation.reservationId,
							correlationId: reservation.correlationId ?? undefined,
							generation,
							reason: `owner status '${primary.status}' does not prove release`,
						});
						next.push(reservation);
						continue;
					}
					// No exact primary owner. A record at this correlation with a
					// DIFFERENT identity is an ownership ambiguity → retain.
					if (
						reservation.correlationId !== null &&
						ownerScan.recordsByCorrelation.has(reservation.correlationId)
					) {
						result.retained.push({
							reservationId: reservation.reservationId,
							reason: 'owner-identity-mismatch',
						});
						facts.push({
							at: now,
							kind: 'retained-ambiguity',
							reservationId: reservation.reservationId,
							correlationId: reservation.correlationId ?? undefined,
							generation,
							reason: 'correlation exists under a different owner identity',
						});
						next.push(reservation);
						continue;
					}
					if (now - reservation.createdAt > staleTimeoutMs) {
						// Every authoritative owner source available to this
						// subsystem agrees there is no owner: no primary record, no
						// fallback record, lease expired, and the pre-launch window
						// exceeded the stale timeout. Reclaim.
						mutated = true;
						result.released.push({
							reservationId: reservation.reservationId,
							generation,
							reason: 'unbound-orphan',
						});
						facts.push({
							at: now,
							kind: 'release',
							reservationId: reservation.reservationId,
							generation,
							reason:
								'no durable owner anywhere and pre-launch window exceeded',
						});
						continue;
					}
					result.retained.push({
						reservationId: reservation.reservationId,
						reason: 'unbound-within-stale-window',
					});
					facts.push({
						at: now,
						kind: 'retained-ambiguity',
						reservationId: reservation.reservationId,
						generation,
						reason:
							'no owner record yet; still inside the pre-launch stale window',
					});
					next.push(reservation);
				}
				// Reservations beyond the batch stay untouched.
				next.push(...reservationScan.reservations.slice(maxRecords));
				if (mutated) {
					const written = await writeBackgroundCoderReservations(
						directory,
						next,
					);
					reservationRenewalCommitted = written;
					if (!written) {
						result.status = 'failure';
						result.reason = 'reservation reconciliation could not be persisted';
						facts.push({
							at: now,
							kind: 'maintenance-failure',
							reason: 'reservation store write failed during reconciliation',
						});
					}
				}
			},
			lockTimeoutMs,
		);
	} catch (error) {
		if (error instanceof EvidenceLockTimeoutError) {
			facts.push({
				at: now,
				kind: 'lock-contention',
				reason: `maintenance point '${reason}' skipped: reservation store lock contended`,
			});
			return emitObservation('contention', error.message);
		}
		facts.push({
			at: now,
			kind: 'maintenance-failure',
			reason: `maintenance point '${reason}' reconciliation failed: ${
				error instanceof Error ? error.message : String(error)
			}`,
		});
		return emitObservation(
			'failure',
			error instanceof Error ? error.message : String(error),
		);
	}

	// Phase C — dispatch-liveness scope-binding renewal (field class
	// 2.23 / 3.18, 2026-11-25/28). The claimed scope binding of a dispatch
	// only re-arms on verified in-scope FILE mutations, so a coder
	// verification phase that legitimately performs none for longer than the
	// binding TTL (strict serial test runs, replays, background shells) lets
	// the binding lapse mid-round. Re-arm it here, outside every store lock,
	// but only for the exact still-running launch (PR #3971 review):
	//   - the reservation renewal itself committed (FB-002);
	//   - a fresh lock-free re-read of Phase B's proven primary owner record
	//     is still `pending`/`running`, unsettled, with an unchanged launch
	//     identity (FB-003) — `isAdmissionActiveCoderOwner` alone also admits
	//     preserved settlements and worktree holders, which are not live work;
	//   - a child the activity registry tracks must have an observed host
	//     event within the binding TTL; open tool calls do not count, so a
	//     stuck call cannot keep write authority alive forever (FB-004). An
	//     UNTRACKED child (no v2 event pump, plugin restart, evicted entry)
	//     still renews, but Phase C itself enforces the store-age bound
	//     (New-1, PR #3971 round 3): the sweep's protection of an untracked
	//     owner is only as wide as its bounded slot budget (maxRecords) — an
	//     unrelated record can consume the slot and leave an overdue untracked
	//     owner unswept — so a record whose updatedAt is past staleTimeoutMs
	//     is refused below on the same store age the sweep itself would use;
	//   - a local revocation/retirement overlay always wins (FB-001, inside
	//     renewClaimedScopeBindingForDelegation).
	// Maintenance is event-driven (startup, session close, terminal and
	// ingestion events, dispatch admission, status), not a timer: a quiet
	// round with no trigger inside the TTL still lapses. Best-effort by
	// design: every skip, refusal, or failure is recorded as a fact and never
	// fails the maintenance point; the binding TTL plus the authorization
	// gate's bounded idle-revival (#2271) remain the authority.
	for (const { reservation, owner } of renewedReservations) {
		const correlationId = owner.correlationId;
		const recordRenewal = (reason: string): void => {
			facts.push({
				at: now,
				kind: 'scope-binding-renewal',
				reservationId: reservation.reservationId,
				correlationId,
				reason,
			});
		};
		if (!reservationRenewalCommitted) {
			recordRenewal('skipped: reservation renewal did not commit');
			continue;
		}
		const taskId = reservation.planTaskId;
		if (!taskId) {
			recordRenewal('skipped: reservation carries no plan task identity');
			continue;
		}
		const fresh = _internals.readScopeRenewalOwner(directory, correlationId);
		if (fresh.status === 'uncertain') {
			recordRenewal('skipped: owner record re-read was uncertain');
			continue;
		}
		const record = fresh.value;
		if (!record) {
			recordRenewal('skipped: owner record no longer present');
			continue;
		}
		if (
			(record.status !== 'pending' && record.status !== 'running') ||
			record.terminalResult !== undefined ||
			record.coderSettlement !== undefined
		) {
			recordRenewal(
				`skipped: owner launch is no longer running (status '${record.status}')`,
			);
			continue;
		}
		if (
			record.normalizedAgent !== 'coder' ||
			!exactReservationOwnerCoordinates(reservation, record) ||
			(reservation.correlationId !== null &&
				reservation.correlationId !== record.correlationId) ||
			record.subagentSessionId !== owner.subagentSessionId ||
			(record.generation ?? 1) !== (reservation.generation ?? 1)
		) {
			recordRenewal('skipped: owner launch identity changed since renewal');
			continue;
		}
		const childSessionId = record.subagentSessionId;
		const childLiveness = childActivityState(
			childSessionId,
			DEFAULT_SCOPE_BINDING_TTL_MS,
		);
		if (childLiveness === 'stale') {
			recordRenewal(
				'skipped: no child activity observed within the binding TTL',
			);
			continue;
		}
		if (
			childLiveness === 'unknown' &&
			now - record.updatedAt > staleTimeoutMs
		) {
			// New-1 (PR #3971 round 3): the sweep's protection of an untracked
			// owner is only as wide as its bounded slot budget — an unrelated
			// record can consume the maxRecords slot and leave an overdue
			// untracked owner unswept. Enforce the same store age the sweep
			// would use right here: no observed host liveness AND no store
			// write for longer than the stale cutoff is not a live launch,
			// whatever the sweep reached.
			recordRenewal('skipped: untracked owner record is past the stale cutoff');
			continue;
		}
		let renewalReason: string;
		try {
			const renewal = await _internals.renewClaimedScopeBinding({
				directory,
				childSessionId,
				taskId,
				dispatchCallId: reservation.callID,
			});
			renewalReason =
				renewal === null
					? 'no claimed binding for this dispatch'
					: renewal.ok
						? 'claimed binding lease re-armed'
						: `renewal refused: ${renewal.code} (${renewal.message.slice(0, 300)})`;
		} catch (error) {
			// Bounded (FB-008): the fact schema caps `reason` at 2000 chars and
			// an oversize reason would drop the whole health write.
			renewalReason = `renewal failed: ${(
				error instanceof Error ? error.message : String(error)
			).slice(0, 500)}`;
		}
		recordRenewal(renewalReason);
	}

	// A terminal observer may have completed ingestion while legacy WAL transfer
	// was temporarily unavailable. Reconcile those exact task/call identities at
	// every successful maintenance point, including admission before the next
	// coder dispatch. The work is bounded by the same maintenance batch.
	if (!options.skipLegacyCoderSettlementReconciliation) {
		try {
			await reconcileLegacyCoderSettlements(
				directory,
				maxRecords,
				options.onLegacyCoderSettlementReconciled ??
					getLegacyCoderSettlementReconciler(directory),
				options.onLegacyCoderSettlementAdvisoryReplaced,
				now,
			);
		} catch (error) {
			logger.warn(
				`[background] legacy coder settlement reconciliation pass failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	// #4128 (checkpoint compaction unblock): the two liveness reasons that
	// held every terminal record in the live checkpoint (field 2026-12-10:
	// 439/439 through a pending advisory slot, plus a small unclaimable
	// settlement tail) kept the serialized checkpoint over its byte budget,
	// so compaction skipped forever (lastUncertainty since 2026-11-30,
	// closedSummaries: 0). Both get a bounded, visible give-up here; the
	// records then leave the live checkpoint and the over-budget skip
	// unblocks. Runs before the closeout reconcile; both phases skip every
	// record a terminal re-drive still owns (terminalRedriveOwnsRecord), so a
	// give-up never races the replay that follows in this same pass.
	// Both phases fail open internally (each catches its own lock/store
	// errors and reports them), so nothing here can throw. Facts: ONE summary
	// fact per non-empty disposition per phase (review F-10), with a distinct
	// reason for the at-cap dispositions (review F-4/F-5).
	// They get the caller's own maxRecords, not the default: an explicit bound
	// switches their time limit off.
	const advisoryOutcome = await expireStaleTerminalAdvisories(directory, {
		now,
		maxRecords: options.maxRecords,
	});
	if (advisoryOutcome.expired > 0) {
		result.expiredTerminalAdvisories = advisoryOutcome.expired;
	}
	const settlementOutcome = await abandonUnclaimableCoderSettlements(
		directory,
		{ now, maxRecords: options.maxRecords },
	);
	if (settlementOutcome.abandoned > 0) {
		result.abandonedSettlements = settlementOutcome.abandoned;
	}
	for (const fact of [
		livenessGiveUpFact(
			now,
			'advisory-expired',
			TERMINAL_ADVISORY_EXPIRED_REASON,
			advisoryOutcome.rehomedCorrelationIds,
		),
		livenessGiveUpFact(
			now,
			'advisory-expired',
			TERMINAL_ADVISORY_DROPPED_AT_CAP_REASON,
			advisoryOutcome.droppedAtCapCorrelationIds,
		),
		livenessGiveUpFact(
			now,
			'settlement-abandoned',
			CODER_SETTLEMENT_ABANDONED_REASON,
			settlementOutcome.announcedCorrelationIds,
		),
		livenessGiveUpFact(
			now,
			'settlement-abandoned',
			CODER_SETTLEMENT_ABANDONED_UNANNOUNCED_REASON,
			settlementOutcome.unannouncedCorrelationIds,
		),
	]) {
		if (fact) facts.push(fact);
	}

	// r13 audit repair (P0-3): re-drive closeouts whose journal still has
	// pending steps — a crash between the terminal claim and a business side
	// effect must never permanently lose that effect. Bounded by the same
	// maintenance batch; the reconciler runs outside the store locks.
	try {
		await reconcileTerminalCloseouts(
			directory,
			maxRecords,
			options.onTerminalCloseoutPending,
			now,
		);
	} catch (error) {
		logger.warn(
			`[background] terminal closeout reconciliation pass failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (result.status === 'failure') {
		return emitObservation('failure', result.reason);
	}
	return emitObservation('ok');
}
