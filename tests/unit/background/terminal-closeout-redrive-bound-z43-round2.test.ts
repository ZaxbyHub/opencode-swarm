/**
 * Z43 round 2 (PR #4127 closeout critic): the bounded terminal-closeout
 * re-drive must also
 *
 * 1. hold a wall-clock floor between charged replays — event-driven
 *    maintenance passes are unthrottled, so without it the whole budget could
 *    burn in seconds;
 * 2. end the stale sweep's Layer-23 immunity once the give-up has abandoned an
 *    un-consumed ingestion, and publish the parent re-dispatch advisory
 *    exactly once (critic N-1);
 * 3. never let the stale sweep — the live non-batch writer that replaces a
 *    terminal — carry the superseded terminal's journal (orphan producer);
 * 4. bound the legacy coder-settlement replay by the same gate and budget.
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
	hasPendingTerminalCloseout,
	initializeTerminalCloseout,
	isIngestionCommitGivenUp,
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

function mustRecord(dir: string, correlationId: string) {
	const record = findByCorrelationId(dir, correlationId);
	if (!record?.terminalResult) {
		throw new Error(`record ${correlationId} lost its terminal`);
	}
	return { ...record, terminalResult: record.terminalResult };
}

function mustJournal(dir: string, correlationId: string) {
	const record = mustRecord(dir, correlationId);
	if (!record.closeout)
		throw new Error(`record ${correlationId} lost its journal`);
	return { ...record, closeout: record.closeout };
}

/**
 * Reshape the seeded reviewer record into an `ingestion_error` record whose
 * ingestion never committed (retryable, attempt below the ingestion budget)
 * and whose journal still has `ingestion_commit` pending.
 */
function shapeUncommittedIngestion(
	dir: string,
	correlationId: string,
	overrides: Partial<BackgroundDelegationRecord> = {},
): number {
	const seeded = mustJournal(dir, correlationId);
	const t0 = seeded.updatedAt;
	const steps = { ...seeded.closeout.steps };
	steps.ingestion_commit = { state: 'pending', updatedAt: t0 };
	const { advisoryInbox: _dropInbox, ...rest } = seeded;
	overwriteRecordPayload(dir, correlationId, {
		...rest,
		status: 'ingestion_error',
		closeout: { ...seeded.closeout, steps },
		ingestion: {
			state: 'retryable',
			attempt: 1,
			updatedAt: t0,
			claimToken: 'z43-round2-claim',
		},
		...overrides,
	});
	return t0;
}

describe('Z43 round 2 — floor, abandoned ingestion, sweep orphan, legacy replay', () => {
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

	test('floor: passes inside the minimum interval neither replay nor charge nor append; passes after it do', async () => {
		let replays = 0;
		let seeded = false;
		const fx = await seedTerminalRecordWithPendingCloseout('floor', {
			initializeTerminalCloseoutImpl: async (...args) => {
				if (seeded) replays += 1;
				return initializeTerminalCloseout(...args);
			},
		});
		fixtures.push(fx.cleanup);
		seeded = true;
		const t0 = mustJournal(fx.dir, fx.correlationId).updatedAt;
		const pass = (now: number, reason: string) =>
			maintainBackgroundDelegations(fx.dir, { maxRecords: 8, reason, now });

		await pass(t0, 'z43-floor-first');
		expect(replays).toBe(1);
		const first = mustJournal(fx.dir, fx.correlationId).closeout;
		expect(first.redriveAttempts).toBe(1);
		expect(first.lastRedriveAt).toBe(t0);

		// Inside the floor: no replay, no charge, no append.
		const eventsInside = countCoordinationEvents(fx.dir);
		await pass(t0 + 1, 'z43-floor-inside-1');
		await pass(t0 + FLOOR - 1, 'z43-floor-inside-2');
		expect(replays).toBe(1);
		expect(mustJournal(fx.dir, fx.correlationId).closeout.redriveAttempts).toBe(
			1,
		);
		expect(countCoordinationEvents(fx.dir)).toBe(eventsInside);

		// At the floor: replayed and charged again.
		await pass(t0 + FLOOR, 'z43-floor-elapsed');
		expect(replays).toBe(2);
		const second = mustJournal(fx.dir, fx.correlationId).closeout;
		expect(second.redriveAttempts).toBe(2);
		expect(second.lastRedriveAt).toBe(t0 + FLOOR);

		// A clock that moved backwards a full floor past the stamp does not
		// suppress the bounded re-drive: the window is symmetric and ends one
		// floor either side of the stamp, which never moves backwards.
		await pass(t0, 'z43-floor-clock-skew');
		expect(replays).toBe(3);
		expect(mustJournal(fx.dir, fx.correlationId).closeout.lastRedriveAt).toBe(
			t0 + FLOOR,
		);

		// The budget spans minutes: the remaining attempts each need a floor.
		await pass(t0 + 2 * FLOOR, 'z43-floor-4');
		await pass(t0 + 3 * FLOOR, 'z43-floor-5');
		expect(replays).toBe(MAX_CLOSEOUT_REDRIVE_ATTEMPTS);
		const exhausted = mustJournal(fx.dir, fx.correlationId);
		expect(exhausted.closeout.redriveAttempts).toBe(
			MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
		);
		expect(hasPendingTerminalCloseout(exhausted)).toBe(false);
	});

	test('N-1: the give-up on an un-consumed ingestion publishes one re-dispatch advisory and ends the sweep immunity', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('abandon');
		fixtures.push(fx.cleanup);
		const t0 = shapeUncommittedIngestion(fx.dir, fx.correlationId, {
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'coder',
		});
		const shaped = mustJournal(fx.dir, fx.correlationId);
		expect(shaped.ingestion?.attempt).toBeLessThan(
			MAX_INGESTION_REDRIVE_ATTEMPTS,
		);
		expect(shaped.advisoryInbox).toBeUndefined();
		const farFuture = t0 + 10 * STALE_TIMEOUT_MS;
		const quietPass = (now: number, reason: string) =>
			maintainBackgroundDelegations(fx.dir, {
				maxRecords: 8,
				reason,
				now,
				staleTimeoutMs: STALE_TIMEOUT_MS,
				skipLegacyCoderSettlementReconciliation: true,
				onTerminalCloseoutPending: async () => 'skipped',
			});

		// Before the give-up the Layer-23 immunity holds: an overdue pass does
		// not sweep a record whose ingestion is still recoverable.
		await quietPass(farFuture, 'z43-immune-pass');
		expect(mustRecord(fx.dir, fx.correlationId).status).toBe('ingestion_error');

		// The budget runs out with the ingestion never committed.
		let outcome = '';
		for (let i = 0; i < MAX_CLOSEOUT_REDRIVE_ATTEMPTS; i += 1) {
			outcome = await noteTerminalCloseoutRedriveAttempt(
				fx.dir,
				fx.correlationId,
				{
					now: t0 + 1 + i * FLOOR,
				},
			);
		}
		expect(outcome).toBe('exhausted');
		const givenUp = mustJournal(fx.dir, fx.correlationId);
		expect(givenUp.closeout.steps.ingestion_commit).toMatchObject({
			state: 'failed',
			reason: CLOSEOUT_REDRIVE_EXHAUSTED_REASON,
		});
		// The parent learns the outcome: one durable advisory, in the same
		// append, and the advisory step is discharged by it.
		expect(givenUp.advisoryInbox).toMatchObject({
			eventId: givenUp.terminalResult.eventId,
			parentSessionId: givenUp.parentSessionId,
			state: 'pending',
		});
		expect(givenUp.advisoryInbox?.message).toContain(ABANDONED);
		expect(givenUp.advisoryInbox?.message).toContain(
			`[BACKGROUND COMPLETION ${givenUp.terminalResult.eventId}] coder task`,
		);
		expect(givenUp.closeout.steps.parent_advisory?.state).toBe('completed');
		expect(hasPendingTerminalCloseout(givenUp)).toBe(false);
		expect(isIngestionCommitGivenUp(givenUp, t0 + 1)).toBe(true);

		// No duplicate on later passes: the record left the recovery set and
		// the advisory slot is immutable.
		const eventsAfterGiveUp = countCoordinationEvents(fx.dir);
		expect(
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: t0 + 2,
			}),
		).toBe('ignored');
		expect(countCoordinationEvents(fx.dir)).toBe(eventsAfterGiveUp);
		expect(mustRecord(fx.dir, fx.correlationId).advisoryInbox).toEqual(
			givenUp.advisoryInbox,
		);

		// Not yet overdue: the sweep still waits for the stale horizon.
		await quietPass(t0 + 2, 'z43-not-overdue-pass');
		expect(mustRecord(fx.dir, fx.correlationId).status).toBe('ingestion_error');

		// Overdue: the immunity has ended, so the stale sweep regains authority
		// and the coder record stops being an active (ingestion_error) owner.
		await quietPass(farFuture, 'z43-sweep-pass');
		const swept = mustRecord(fx.dir, fx.correlationId);
		expect(swept.status).toBe('stale');
		expect(swept.worktree).toBeUndefined();
		expect(swept.coderSettlement).toBeUndefined();
		// The give-up advisory is still the only one.
		expect(swept.advisoryInbox).toEqual(givenUp.advisoryInbox);
	});

	test('N-1: a live parent_advisory lease defers the advisory publication to the pass that fails it', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('abandon-lease');
		fixtures.push(fx.cleanup);
		const seeded = mustJournal(fx.dir, fx.correlationId);
		const leaseExpiresAt = seeded.updatedAt + 10 * FLOOR;
		const steps = { ...seeded.closeout.steps };
		steps.parent_advisory = {
			state: 'pending',
			updatedAt: seeded.updatedAt,
			leaseClaimant: 'z43-live-holder',
			leaseToken: 'z43-live-token',
			leaseExpiresAt,
		};
		const t0 = shapeUncommittedIngestion(fx.dir, fx.correlationId, {
			closeout: {
				...seeded.closeout,
				steps: {
					...steps,
					ingestion_commit: { state: 'pending', updatedAt: seeded.updatedAt },
				},
			},
		});
		for (let i = 0; i < MAX_CLOSEOUT_REDRIVE_ATTEMPTS; i += 1) {
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: t0 + 1 + i * FLOOR,
			});
		}
		const deferred = mustJournal(fx.dir, fx.correlationId);
		expect(deferred.closeout.steps.ingestion_commit?.state).toBe('failed');
		expect(deferred.closeout.steps.parent_advisory?.state).toBe('pending');
		expect(deferred.advisoryInbox).toBeUndefined();

		expect(
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: leaseExpiresAt + 1,
			}),
		).toBe('exhausted');
		const published = mustJournal(fx.dir, fx.correlationId);
		expect(published.closeout.steps.parent_advisory?.state).toBe('completed');
		expect(published.advisoryInbox?.message).toContain(ABANDONED);
		expect(hasPendingTerminalCloseout(published)).toBe(false);
	});

	test('N-1: a record that already holds an advisory keeps it (one advisory per record, never replaced)', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('abandon-inbox');
		fixtures.push(fx.cleanup);
		const seeded = mustJournal(fx.dir, fx.correlationId);
		const existing = {
			eventId: seeded.terminalResult.eventId,
			parentSessionId: seeded.parentSessionId,
			state: 'pending' as const,
			message: 'z43 earlier advisory for this event',
			createdAt: seeded.updatedAt,
		};
		const t0 = shapeUncommittedIngestion(fx.dir, fx.correlationId, {
			advisoryInbox: existing,
		});
		for (let i = 0; i < MAX_CLOSEOUT_REDRIVE_ATTEMPTS; i += 1) {
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: t0 + 1 + i * FLOOR,
			});
		}
		const givenUp = mustJournal(fx.dir, fx.correlationId);
		expect(givenUp.closeout.steps.ingestion_commit?.state).toBe('failed');
		expect(givenUp.advisoryInbox).toEqual(existing);
		expect(hasPendingTerminalCloseout(givenUp)).toBe(false);
	});

	test('stale sweep: the superseded terminal journal is dropped, and the stale terminal is re-driven under a fresh bounded journal', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('sweep');
		fixtures.push(fx.cleanup);
		// An ingestion whose own budget is spent: the sweep may flip it.
		const t0 = shapeUncommittedIngestion(fx.dir, fx.correlationId, {
			ingestion: {
				state: 'retryable',
				attempt: MAX_INGESTION_REDRIVE_ATTEMPTS,
				updatedAt: 0,
				claimToken: 'z43-round2-exhausted-claim',
			},
		});
		const before = mustJournal(fx.dir, fx.correlationId);
		const supersededEventId = before.terminalResult.eventId;
		expect(before.closeout.terminalEventId).toBe(supersededEventId);

		await maintainBackgroundDelegations(fx.dir, {
			maxRecords: 8,
			reason: 'z43-sweep-only',
			now: t0 + 10 * STALE_TIMEOUT_MS,
			staleTimeoutMs: STALE_TIMEOUT_MS,
			onTerminalCloseoutPending: async () => 'skipped',
		});
		const swept = mustRecord(fx.dir, fx.correlationId);
		expect(swept.status).toBe('stale');
		expect(swept.terminalResult.eventId).not.toBe(supersededEventId);
		// No orphan: the old journal did not ride along.
		expect(swept.closeout).toBeUndefined();
		expect(hasPendingTerminalCloseout(swept)).toBe(true);

		// The registered observer replays the stale terminal: its journal is
		// initialized for the CURRENT event and the replay is charged.
		await maintainBackgroundDelegations(fx.dir, {
			maxRecords: 8,
			reason: 'z43-stale-terminal-redrive',
			now: t0 + 10 * STALE_TIMEOUT_MS + 1,
		});
		const redriven = mustJournal(fx.dir, fx.correlationId);
		expect(redriven.closeout.terminalEventId).toBe(
			redriven.terminalResult.eventId,
		);
		expect(redriven.closeout.redriveAttempts).toBe(1);
	});

	test('legacy settlement replay: gated by the floor and the budget, charged only when it ran, settled journals included', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('legacy');
		fixtures.push(fx.cleanup);
		const seeded = mustJournal(fx.dir, fx.correlationId);
		const t0 = seeded.updatedAt;
		// A settled journal (every step closed) that still carries the
		// legacy-transfer flag: only that flag drives this replay.
		const steps: typeof seeded.closeout.steps = {};
		for (const [step, state] of Object.entries(seeded.closeout.steps)) {
			steps[step as TerminalCloseoutStep] =
				state.state === 'pending'
					? { state: 'completed', completedAt: t0, updatedAt: t0 }
					: state;
		}
		overwriteRecordPayload(fx.dir, fx.correlationId, {
			...seeded,
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'coder',
			closeout: { ...seeded.closeout, steps },
			legacyCoderSettlementTransfer: {
				taskId: '1.1',
				transitionId: 'coder:z43-legacy',
				updatedAt: t0,
			},
		});
		expect(
			hasPendingTerminalCloseout(mustRecord(fx.dir, fx.correlationId)),
		).toBe(false);

		let reply: boolean | 'skipped' = false;
		const replayed: number[] = [];
		const pass = (now: number) =>
			maintainBackgroundDelegations(fx.dir, {
				maxRecords: 8,
				reason: 'z43-legacy-pass',
				now,
				onLegacyCoderSettlementReconciled: async () => {
					replayed.push(now);
					return reply;
				},
				onTerminalCloseoutPending: async () => 'skipped',
			});
		const attempts = () =>
			mustJournal(fx.dir, fx.correlationId).closeout.redriveAttempts;

		// A deliberately skipped replay is free.
		reply = 'skipped';
		await pass(t0);
		expect(replayed).toEqual([t0]);
		expect(attempts()).toBeUndefined();

		// A replay that ran without settling is charged — even on a settled
		// journal — and the floor then throttles the next pass.
		reply = false;
		await pass(t0 + 1);
		expect(attempts()).toBe(1);
		await pass(t0 + 2);
		expect(replayed).toEqual([t0, t0 + 1]);
		expect(attempts()).toBe(1);

		for (let k = 1; k < MAX_CLOSEOUT_REDRIVE_ATTEMPTS; k += 1) {
			await pass(t0 + 1 + k * FLOOR);
		}
		expect(replayed.length).toBe(1 + MAX_CLOSEOUT_REDRIVE_ATTEMPTS);
		expect(attempts()).toBe(MAX_CLOSEOUT_REDRIVE_ATTEMPTS);

		// Exhausted: never replayed again, however much time passes.
		const eventsExhausted = countCoordinationEvents(fx.dir);
		await pass(t0 + 100 * FLOOR);
		expect(replayed.length).toBe(1 + MAX_CLOSEOUT_REDRIVE_ATTEMPTS);
		expect(countCoordinationEvents(fx.dir)).toBe(eventsExhausted);
	});
});
