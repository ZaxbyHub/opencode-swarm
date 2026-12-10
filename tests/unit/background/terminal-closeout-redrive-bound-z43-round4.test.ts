/**
 * Z43 round 4 (PR #4127 Stage B): two corners of the legacy coder-settlement
 * abandonment at the bounded closeout give-up.
 *
 * 1. Dropping the transfer flag is a change on its own: when it is the ONLY
 *    change (no pending step, no advisory to publish because the record
 *    already holds one of another event), the give-up still appends the
 *    flag-less record — otherwise the flag would hold the record
 *    checkpoint-live and re-arm the replay forever (pins `changed = true`).
 * 2. A record whose result was already consumed (`status: 'consumed'`) is not
 *    an abandoned ingestion: the parent learns the manual-recovery outcome,
 *    never the re-dispatch one, and the flag still drops — the transfer is
 *    abandoned either way, only the remedy differs (pins the
 *    `record.status !== 'consumed'` leg of `completedUnconsumed`).
 *
 * Clock discipline: every call takes an explicit `now` derived from durable
 * record timestamps (no raw wall clock in the test).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	CLOSEOUT_REDRIVE_MIN_INTERVAL_MS,
	findByCorrelationId,
	formatIngestionAbandonedOutcome,
	LEGACY_CODER_SETTLEMENT_ABANDONED_OUTCOME,
	LEGACY_CODER_SETTLEMENT_PENDING_ADVISORY_MARKER,
	MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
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

const ABANDONED = formatIngestionAbandonedOutcome(
	MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
);
const LEGACY_TRANSFER = {
	taskId: '1.1',
	transitionId: 'coder:z43-round4',
	updatedAt: 0,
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

function interimAdvisory(record: Journal, createdAt: number) {
	return {
		eventId: record.terminalResult.eventId,
		parentSessionId: record.parentSessionId,
		state: 'pending' as const,
		message: `[BACKGROUND COMPLETION ${record.terminalResult.eventId}] coder task 1.1 completed and settled; ${LEGACY_CODER_SETTLEMENT_PENDING_ADVISORY_MARKER}; durable reconciliation will retry.`,
		createdAt,
	};
}

describe('Z43 round 4 — legacy abandonment corners', () => {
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

	test('dropping the legacy flag alone is appended: no step change, no advisory (an advisory of another event is held)', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r4-flag-only');
		fixtures.push(fx.cleanup);
		const seeded = mustJournal(fx.dir, fx.correlationId);
		const t0 = seeded.updatedAt;
		// An already-exhausted, fully settled journal: the give-up has no
		// pending step to fail and no ingestion to abandon.
		const steps: Journal['closeout']['steps'] = {};
		for (const [step, state] of Object.entries(seeded.closeout.steps)) {
			steps[step as TerminalCloseoutStep] =
				state.state === 'pending'
					? { state: 'completed', completedAt: t0, updatedAt: t0 }
					: state;
		}
		const foreignInbox = {
			...interimAdvisory(seeded, t0),
			eventId: 'bgc1:z43-round4-superseded-terminal-event',
		};
		const { ingestion: _noIngestion, ...rest } = seeded;
		overwriteRecordPayload(fx.dir, fx.correlationId, {
			...rest,
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'coder',
			status: 'ingestion_error',
			advisoryInbox: foreignInbox,
			legacyCoderSettlementTransfer: LEGACY_TRANSFER,
			closeout: {
				...seeded.closeout,
				steps,
				redriveAttempts: MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
				lastRedriveAt: t0,
			},
		});
		const before = mustJournal(fx.dir, fx.correlationId);
		expect(before.legacyCoderSettlementTransfer).toBeDefined();
		const events = countCoordinationEvents(fx.dir);

		// The legacy pass's exhausted branch charges a settled journal.
		expect(
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: t0 + 1,
				chargeSettledJournal: true,
			}),
		).toBe('exhausted');

		expect(countCoordinationEvents(fx.dir)).toBe(events + 1);
		const after = mustJournal(fx.dir, fx.correlationId);
		expect(after.legacyCoderSettlementTransfer).toBeUndefined();
		expect(after.advisoryInbox).toEqual(foreignInbox);
		expect(after.closeout.steps).toEqual(before.closeout.steps);
		expect(after.closeout.redriveAttempts).toBe(MAX_CLOSEOUT_REDRIVE_ATTEMPTS);

		// Nothing is left to change: a further charge appends nothing.
		await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
			now: t0 + 2,
			chargeSettledJournal: true,
		});
		expect(countCoordinationEvents(fx.dir)).toBe(events + 1);
	});

	test('a consumed record abandons the legacy transfer with the manual-recovery outcome, not the re-dispatch one', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r4-consumed');
		fixtures.push(fx.cleanup);
		const seeded = mustJournal(fx.dir, fx.correlationId);
		const t0 = seeded.updatedAt;
		expect(seeded.terminalResult.status).toBe('completed');
		// `status: 'consumed'` with no ingestion record: only the record
		// status says the result was consumed.
		const { ingestion: _noIngestion, ...rest } = seeded;
		overwriteRecordPayload(fx.dir, fx.correlationId, {
			...rest,
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'coder',
			status: 'consumed',
			advisoryInbox: interimAdvisory(seeded, t0),
			legacyCoderSettlementTransfer: LEGACY_TRANSFER,
		});
		expect(mustJournal(fx.dir, fx.correlationId).ingestion).toBeUndefined();

		let outcome = '';
		for (let i = 0; i < MAX_CLOSEOUT_REDRIVE_ATTEMPTS; i += 1) {
			outcome = await noteTerminalCloseoutRedriveAttempt(
				fx.dir,
				fx.correlationId,
				{ now: t0 + 1 + i * CLOSEOUT_REDRIVE_MIN_INTERVAL_MS },
			);
		}
		expect(outcome).toBe('exhausted');

		const givenUp = mustJournal(fx.dir, fx.correlationId);
		expect(givenUp.status).toBe('consumed');
		expect(givenUp.legacyCoderSettlementTransfer).toBeUndefined();
		expect(givenUp.advisoryInbox?.message).toContain(
			LEGACY_CODER_SETTLEMENT_ABANDONED_OUTCOME,
		);
		expect(givenUp.advisoryInbox?.message).not.toContain(ABANDONED);
		expect(givenUp.advisoryInbox?.message).not.toContain(
			LEGACY_CODER_SETTLEMENT_PENDING_ADVISORY_MARKER,
		);
	});
});
