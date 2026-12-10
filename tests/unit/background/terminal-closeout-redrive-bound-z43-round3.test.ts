/**
 * Z43 round 3 (PR #4127 Stage B): the bounded terminal-closeout give-up
 *
 * 1. abandons a pending legacy coder-settlement transfer at the bound — the
 *    flag is dropped in the give-up append and the parent learns the outcome
 *    exactly once (a new advisory, or the interim "will retry" advisory
 *    replaced), deferred while a live parent_advisory lease is held (N-1);
 * 2. publishes the abandoned-ingestion advisory ONLY for a completed terminal
 *    whose ingestion_commit the give-up itself failed (pins M13 / M18);
 * 3. ends the sweep's Layer-23 immunity only once no live ingestion claim can
 *    still commit, on the journal of the CURRENT terminal (pins M11 / M14).
 * (N-2, the shared F-002 outcome, is pinned in the ingestion-commit sweep test.)
 *
 * Clock discipline: every pass takes an explicit `now` derived from durable
 * record timestamps (no raw wall clock in the test).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	type BackgroundDelegationRecord,
	CLOSEOUT_REDRIVE_EXHAUSTED_REASON,
	CLOSEOUT_REDRIVE_MIN_INTERVAL_MS,
	findByCorrelationId,
	formatIngestionAbandonedOutcome,
	isIngestionCommitGivenUp,
	LEGACY_CODER_SETTLEMENT_ABANDONED_OUTCOME,
	LEGACY_CODER_SETTLEMENT_PENDING_ADVISORY_MARKER,
	MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
	MAX_INGESTION_REDRIVE_ATTEMPTS,
	maintainBackgroundDelegations,
	noteTerminalCloseoutRedriveAttempt,
	type TerminalCloseoutStep,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { resetSwarmState } from '../../../src/state';
import {
	countCoordinationEvents,
	overwriteRecordPayload,
	seedTerminalRecordWithPendingCloseout,
} from './_terminal-closeout-redrive-z43-helpers';

const FLOOR = CLOSEOUT_REDRIVE_MIN_INTERVAL_MS;
const STALE_TIMEOUT_MS = 30 * 60_000;
const ABANDONED = formatIngestionAbandonedOutcome(
	MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
);
const LEGACY_TRANSFER = {
	taskId: '1.1',
	transitionId: 'coder:z43-round3',
};

function mustJournal(dir: string, correlationId: string) {
	const record = findByCorrelationId(dir, correlationId);
	if (!record?.terminalResult || !record.closeout) {
		throw new Error(`record ${correlationId} lost its terminal/journal`);
	}
	return {
		...record,
		terminalResult: record.terminalResult,
		closeout: record.closeout,
	};
}

type Journal = ReturnType<typeof mustJournal>;
type Steps = Journal['closeout']['steps'];

/** Every pending step of the seeded journal acked (a settled journal). */
function settledSteps(seeded: Journal): Steps {
	const steps: Steps = {};
	for (const [step, state] of Object.entries(seeded.closeout.steps)) {
		steps[step as TerminalCloseoutStep] =
			state.state === 'pending'
				? {
						state: 'completed',
						completedAt: seeded.updatedAt,
						updatedAt: seeded.updatedAt,
					}
				: state;
	}
	return steps;
}

/**
 * Reshape the seeded record into an un-consumed `ingestion_error` coder record
 * with the given journal steps (and any further overrides).
 */
function shape(
	dir: string,
	correlationId: string,
	stepsFor: (seeded: Journal) => Steps,
	overrides: Partial<BackgroundDelegationRecord> = {},
): number {
	const seeded = mustJournal(dir, correlationId);
	const t0 = seeded.updatedAt;
	const { advisoryInbox: _dropInbox, ...rest } = seeded;
	overwriteRecordPayload(dir, correlationId, {
		...rest,
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		status: 'ingestion_error',
		closeout: { ...seeded.closeout, steps: stepsFor(seeded) },
		ingestion: {
			state: 'retryable',
			attempt: 1,
			updatedAt: t0,
			claimToken: 'z43-round3-claim',
		},
		...overrides,
	});
	return t0;
}

function interimAdvisory(record: Journal, createdAt: number) {
	return {
		eventId: record.terminalResult.eventId,
		parentSessionId: record.parentSessionId,
		state: 'pending' as const,
		message: `[BACKGROUND COMPLETION ${record.terminalResult.eventId}] coder task 1.1 completed and settled; ${LEGACY_CODER_SETTLEMENT_PENDING_ADVISORY_MARKER}; durable reconciliation will retry.`,
		createdAt,
	};
}

async function exhaustByNotes(dir: string, correlationId: string, now: number) {
	let outcome = '';
	for (let i = 0; i < MAX_CLOSEOUT_REDRIVE_ATTEMPTS; i += 1) {
		outcome = await noteTerminalCloseoutRedriveAttempt(dir, correlationId, {
			now: now + i * FLOOR,
		});
	}
	return outcome;
}

describe('Z43 round 3 — legacy abandonment, advisory predicates, claim boundary', () => {
	let fixtures: Array<() => void>;

	beforeEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		fixtures = [];
	});

	afterEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		for (const cleanup of fixtures) cleanup();
	});

	test('N-1: the legacy replay give-up on a settled journal publishes the re-dispatch advisory once and drops the transfer flag', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r3-legacy');
		fixtures.push(fx.cleanup);
		// Settled journal: the F-002 arm already failed ingestion_commit, so
		// only the legacy-transfer flag still re-drives this record.
		const t0 = shape(
			fx.dir,
			fx.correlationId,
			(seeded) => ({
				...settledSteps(seeded),
				ingestion_commit: {
					state: 'failed',
					reason: formatIngestionAbandonedOutcome(
						MAX_INGESTION_REDRIVE_ATTEMPTS,
					),
					updatedAt: seeded.updatedAt,
				},
			}),
			{
				legacyCoderSettlementTransfer: {
					...LEGACY_TRANSFER,
					updatedAt: 0,
				},
			},
		);
		const replays: number[] = [];
		const pass = (now: number, staleTimeoutMs?: number) =>
			maintainBackgroundDelegations(fx.dir, {
				maxRecords: 8,
				reason: 'z43-r3-legacy-pass',
				now,
				...(staleTimeoutMs ? { staleTimeoutMs } : {}),
				onLegacyCoderSettlementReconciled: async () => {
					replays.push(now);
					return false;
				},
				onTerminalCloseoutPending: async () => 'skipped',
			});

		for (let k = 0; k < MAX_CLOSEOUT_REDRIVE_ATTEMPTS; k += 1) {
			await pass(t0 + k * FLOOR);
		}
		expect(replays.length).toBe(MAX_CLOSEOUT_REDRIVE_ATTEMPTS);
		const givenUp = mustJournal(fx.dir, fx.correlationId);
		expect(givenUp.closeout.redriveAttempts).toBe(
			MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
		);
		expect(givenUp.legacyCoderSettlementTransfer).toBeUndefined();
		expect(givenUp.advisoryInbox).toMatchObject({
			eventId: givenUp.terminalResult.eventId,
			parentSessionId: givenUp.parentSessionId,
			state: 'pending',
		});
		expect(givenUp.advisoryInbox?.message).toContain(ABANDONED);
		expect(givenUp.closeout.steps.parent_advisory?.state).toBe('completed');

		// Nothing re-drives it any more: no replay, no append, no duplicate —
		// and once the stale sweep flips it, the swept record carries no flag
		// that could re-arm the replay under the sweep's fresh journal.
		const events = countCoordinationEvents(fx.dir);
		await pass(t0 + 10 * FLOOR);
		expect(countCoordinationEvents(fx.dir)).toBe(events);
		await pass(t0 + 10 * STALE_TIMEOUT_MS, STALE_TIMEOUT_MS);
		const swept = findByCorrelationId(fx.dir, fx.correlationId);
		expect(swept?.status).toBe('stale');
		expect(swept?.legacyCoderSettlementTransfer).toBeUndefined();
		await pass(t0 + 10 * STALE_TIMEOUT_MS + FLOOR);
		expect(replays.length).toBe(MAX_CLOSEOUT_REDRIVE_ATTEMPTS);
		expect(swept?.advisoryInbox).toEqual(givenUp.advisoryInbox);
	});

	test('N-1: the closeout give-up replaces the interim legacy advisory once, fails the ingestion, and drops the flag', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r3-interim');
		fixtures.push(fx.cleanup);
		const seeded = mustJournal(fx.dir, fx.correlationId);
		const interim = interimAdvisory(seeded, seeded.updatedAt);
		const t0 = shape(
			fx.dir,
			fx.correlationId,
			(s) => ({
				...s.closeout.steps,
				ingestion_commit: { state: 'pending', updatedAt: s.updatedAt },
			}),
			{
				advisoryInbox: interim,
				legacyCoderSettlementTransfer: { ...LEGACY_TRANSFER, updatedAt: 0 },
			},
		);
		expect(await exhaustByNotes(fx.dir, fx.correlationId, t0 + 1)).toBe(
			'exhausted',
		);
		const givenUp = mustJournal(fx.dir, fx.correlationId);
		expect(givenUp.legacyCoderSettlementTransfer).toBeUndefined();
		expect(givenUp.closeout.steps.ingestion_commit).toMatchObject({
			state: 'failed',
			reason: CLOSEOUT_REDRIVE_EXHAUSTED_REASON,
		});
		expect(givenUp.advisoryInbox?.message).toContain(ABANDONED);
		expect(givenUp.advisoryInbox?.message).not.toContain(
			LEGACY_CODER_SETTLEMENT_PENDING_ADVISORY_MARKER,
		);
		expect(givenUp.advisoryInbox?.state).toBe('pending');
		expect(isIngestionCommitGivenUp(givenUp, t0 + 1)).toBe(true);

		// Replaced at most once: the corrected message no longer carries the
		// marker, and the record left the recovery set.
		const events = countCoordinationEvents(fx.dir);
		expect(
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: t0 + 2,
			}),
		).toBe('ignored');
		expect(countCoordinationEvents(fx.dir)).toBe(events);
	});

	test('N-1: a live parent_advisory lease defers the legacy abandonment; the legacy pass applies it once the step is settled', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r3-lease');
		fixtures.push(fx.cleanup);
		const seeded = mustJournal(fx.dir, fx.correlationId);
		const leaseExpiresAt = seeded.updatedAt + 10 * FLOOR;
		const t0 = shape(
			fx.dir,
			fx.correlationId,
			(s) => ({
				...settledSteps(s),
				parent_advisory: {
					state: 'pending',
					updatedAt: s.updatedAt,
					leaseClaimant: 'z43-live-holder',
					leaseToken: 'z43-live-token',
					leaseExpiresAt,
				},
			}),
			{
				legacyCoderSettlementTransfer: { ...LEGACY_TRANSFER, updatedAt: 0 },
			},
		);
		await exhaustByNotes(fx.dir, fx.correlationId, t0 + 1);
		const deferred = mustJournal(fx.dir, fx.correlationId);
		expect(deferred.closeout.redriveAttempts).toBe(
			MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
		);
		expect(deferred.legacyCoderSettlementTransfer).toBeDefined();
		expect(deferred.advisoryInbox).toBeUndefined();

		// The holder settles the step with the interim (still-pending-transfer)
		// advisory: the journal is no longer in the recovery set, so only the
		// legacy pass can apply the deferred abandonment.
		overwriteRecordPayload(fx.dir, fx.correlationId, {
			...deferred,
			advisoryInbox: interimAdvisory(deferred, t0 + 2),
			closeout: {
				...deferred.closeout,
				steps: {
					...deferred.closeout.steps,
					parent_advisory: {
						state: 'completed',
						completedAt: t0 + 2,
						updatedAt: t0 + 2,
					},
				},
			},
		});
		let replays = 0;
		await maintainBackgroundDelegations(fx.dir, {
			maxRecords: 8,
			reason: 'z43-r3-deferred-legacy',
			now: leaseExpiresAt + 1,
			onLegacyCoderSettlementReconciled: async () => {
				replays += 1;
				return false;
			},
			onTerminalCloseoutPending: async () => 'skipped',
		});
		expect(replays).toBe(0);
		const abandoned = mustJournal(fx.dir, fx.correlationId);
		expect(abandoned.legacyCoderSettlementTransfer).toBeUndefined();
		expect(abandoned.advisoryInbox?.message).toContain(ABANDONED);
		expect(abandoned.advisoryInbox?.message).not.toContain(
			LEGACY_CODER_SETTLEMENT_PENDING_ADVISORY_MARKER,
		);
	});

	test('N-1: a legacy transfer abandoned on a non-completed terminal replaces the interim advisory with the manual-recovery outcome', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r3-manual');
		fixtures.push(fx.cleanup);
		const seeded = mustJournal(fx.dir, fx.correlationId);
		const t0 = shape(fx.dir, fx.correlationId, (s) => s.closeout.steps, {
			terminalResult: { ...seeded.terminalResult, status: 'error' },
			advisoryInbox: interimAdvisory(seeded, seeded.updatedAt),
			legacyCoderSettlementTransfer: { ...LEGACY_TRANSFER, updatedAt: 0 },
		});
		await exhaustByNotes(fx.dir, fx.correlationId, t0 + 1);
		const givenUp = mustJournal(fx.dir, fx.correlationId);
		expect(givenUp.legacyCoderSettlementTransfer).toBeUndefined();
		expect(givenUp.advisoryInbox?.message).toContain(
			LEGACY_CODER_SETTLEMENT_ABANDONED_OUTCOME,
		);
		expect(givenUp.advisoryInbox?.message).not.toContain(ABANDONED);
	});

	test('N-1: an interim advisory of another event or parent is never replaced (one advisory per record)', async () => {
		for (const foreign of [
			{ eventId: 'bgc1:z43-superseded-terminal-event' },
			{ parentSessionId: 'ses_z43_other_parent' },
		]) {
			const fx = await seedTerminalRecordWithPendingCloseout(
				`r3-foreign-${Object.keys(foreign)[0]}`,
			);
			fixtures.push(fx.cleanup);
			const seeded = mustJournal(fx.dir, fx.correlationId);
			const inbox = {
				...interimAdvisory(seeded, seeded.updatedAt),
				...foreign,
			};
			const t0 = shape(fx.dir, fx.correlationId, (s) => s.closeout.steps, {
				advisoryInbox: inbox,
				legacyCoderSettlementTransfer: { ...LEGACY_TRANSFER, updatedAt: 0 },
			});
			await exhaustByNotes(fx.dir, fx.correlationId, t0 + 1);
			const givenUp = mustJournal(fx.dir, fx.correlationId);
			expect(givenUp.legacyCoderSettlementTransfer).toBeUndefined();
			expect(givenUp.advisoryInbox).toEqual(inbox);
		}
	});

	test('M13: a non-completed terminal with an un-consumed ingestion gets no abandoned-ingestion advisory', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r3-m13');
		fixtures.push(fx.cleanup);
		const seeded = mustJournal(fx.dir, fx.correlationId);
		const t0 = shape(
			fx.dir,
			fx.correlationId,
			(s) => ({
				...s.closeout.steps,
				ingestion_commit: { state: 'pending', updatedAt: s.updatedAt },
			}),
			{ terminalResult: { ...seeded.terminalResult, status: 'error' } },
		);
		expect(await exhaustByNotes(fx.dir, fx.correlationId, t0 + 1)).toBe(
			'exhausted',
		);
		const givenUp = mustJournal(fx.dir, fx.correlationId);
		expect(givenUp.closeout.steps.ingestion_commit?.state).toBe('failed');
		expect(givenUp.advisoryInbox).toBeUndefined();
		expect(givenUp.closeout.steps.parent_advisory?.state).toBe('failed');
	});

	test('M18: an ingestion_commit failed for another reason gets no abandoned-ingestion advisory', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r3-m18');
		fixtures.push(fx.cleanup);
		const t0 = shape(fx.dir, fx.correlationId, (s) => ({
			...s.closeout.steps,
			ingestion_commit: {
				state: 'failed',
				reason: 'z43 earlier ingestion failure',
				updatedAt: s.updatedAt,
			},
		}));
		expect(
			mustJournal(fx.dir, fx.correlationId).closeout.steps.parent_advisory
				?.state,
		).toBe('pending');
		expect(await exhaustByNotes(fx.dir, fx.correlationId, t0 + 1)).toBe(
			'exhausted',
		);
		const givenUp = mustJournal(fx.dir, fx.correlationId);
		expect(givenUp.closeout.steps.parent_advisory?.state).toBe('failed');
		expect(givenUp.advisoryInbox).toBeUndefined();
	});

	test('M11/M14: isIngestionCommitGivenUp — live claim, expiry boundary, stale-event journal', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r3-pure');
		fixtures.push(fx.cleanup);
		const seeded = mustJournal(fx.dir, fx.correlationId);
		const now = seeded.updatedAt + 1_000;
		const failedCommit = {
			...seeded.closeout,
			steps: {
				...seeded.closeout.steps,
				ingestion_commit: {
					state: 'failed' as const,
					reason: CLOSEOUT_REDRIVE_EXHAUSTED_REASON,
					updatedAt: now,
				},
			},
		};
		const claimed = (leaseExpiresAt: number) => ({
			terminalResult: seeded.terminalResult,
			closeout: failedCommit,
			ingestion: {
				state: 'claimed' as const,
				attempt: 1,
				updatedAt: now,
				claimToken: 'z43-pure-claim',
				leaseExpiresAt,
			},
		});
		// A live claim can still commit: not given up (M11b).
		expect(isIngestionCommitGivenUp(claimed(now + 1), now)).toBe(false);
		// Expired, including exactly at the expiry instant (M11).
		expect(isIngestionCommitGivenUp(claimed(now), now)).toBe(true);
		expect(isIngestionCommitGivenUp(claimed(now - 1), now)).toBe(true);
		// A journal of a superseded terminal event proves nothing (M14).
		const retryable = {
			terminalResult: seeded.terminalResult,
			ingestion: {
				state: 'retryable' as const,
				attempt: 1,
				updatedAt: now,
				claimToken: 'z43-pure-claim',
			},
		};
		expect(
			isIngestionCommitGivenUp({ ...retryable, closeout: failedCommit }, now),
		).toBe(true);
		expect(
			isIngestionCommitGivenUp(
				{
					...retryable,
					closeout: {
						...failedCommit,
						terminalEventId: 'bgc1:z43-superseded-terminal-event',
					},
				},
				now,
			),
		).toBe(false);
		// And the predicate drives the sweep: a live claim keeps the Layer-23
		// immunity, the expiry instant ends it.
		const t0 = shape(fx.dir, fx.correlationId, () => failedCommit.steps, {
			ingestion: claimed(seeded.updatedAt + 10 * STALE_TIMEOUT_MS).ingestion,
		});
		const sweep = (at: number) =>
			maintainBackgroundDelegations(fx.dir, {
				maxRecords: 8,
				reason: 'z43-r3-claim-sweep',
				now: at,
				staleTimeoutMs: STALE_TIMEOUT_MS,
				skipLegacyCoderSettlementReconciliation: true,
				onTerminalCloseoutPending: async () => 'skipped',
			});
		await sweep(t0 + 10 * STALE_TIMEOUT_MS - 1);
		expect(findByCorrelationId(fx.dir, fx.correlationId)?.status).toBe(
			'ingestion_error',
		);
		await sweep(t0 + 10 * STALE_TIMEOUT_MS);
		expect(findByCorrelationId(fx.dir, fx.correlationId)?.status).toBe('stale');
	});
});
