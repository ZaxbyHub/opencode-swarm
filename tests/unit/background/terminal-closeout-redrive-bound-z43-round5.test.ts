/**
 * Z43 round 5 (PR #4127 closeout critic F1): the wall-clock floor of the
 * bounded terminal-closeout re-drive is re-checked UNDER the store lock.
 *
 * The pass-level gate (`closeoutRedriveGate`) reads a snapshot taken before
 * the lock, so two concurrent maintenance passes could both replay inside one
 * floor window and both charge the budget (the critic reached
 * `redriveAttempts = 2` with two passes started 5 ms apart). The charge
 * itself now refuses a second count inside the window (`'throttled'`, no
 * increment, no append), while an exhausted journal's give-up still
 * (re)applies inside the window.
 *
 * Clock discipline: every call takes an explicit `now` derived from durable
 * record timestamps (no raw wall clock in the test).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	CLOSEOUT_REDRIVE_EXHAUSTED_REASON,
	CLOSEOUT_REDRIVE_MIN_INTERVAL_MS,
	findByCorrelationId,
	MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
	maintainBackgroundDelegations,
	noteTerminalCloseoutRedriveAttempt,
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

/**
 * Two maintenance passes with their own `now`, both past the pre-lock gate
 * before either charges; the `firstNow` pass charges (and finishes) before
 * the `secondNow` pass's replay returns.
 */
async function raceCharges(dir: string, firstNow: number, secondNow: number) {
	let entered = 0;
	let bothIn: () => void = () => {};
	const both = new Promise<void>((resolve) => {
		bothIn = resolve;
	});
	let firstDone: () => void = () => {};
	const afterFirst = new Promise<void>((resolve) => {
		firstDone = resolve;
	});
	const replay = (waitFor: Promise<void>) => async () => {
		entered += 1;
		if (entered === 2) bothIn();
		await both;
		await waitFor;
		return 'replayed';
	};
	const pass = (now: number, reconciler: () => Promise<string>) =>
		maintainBackgroundDelegations(dir, {
			maxRecords: 8,
			reason: `z43-r6-race-${now}`,
			now,
			skipLegacyCoderSettlementReconciliation: true,
			onTerminalCloseoutPending: reconciler,
		});
	const first = pass(firstNow, replay(Promise.resolve())).then(() =>
		firstDone(),
	);
	const second = pass(secondNow, replay(afterFirst));
	await Promise.all([first, second]);
	return entered;
}

describe('Z43 round 5 — the re-drive floor holds under the store lock', () => {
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

	test('a second charge inside the floor window is throttled: no increment, no append', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r5-note');
		fixtures.push(fx.cleanup);
		const t0 = mustJournal(fx.dir, fx.correlationId).updatedAt + 1;

		expect(
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: t0,
			}),
		).toBe('continue');
		const first = mustJournal(fx.dir, fx.correlationId).closeout;
		expect(first.redriveAttempts).toBe(1);
		expect(first.lastRedriveAt).toBe(t0);

		const events = countCoordinationEvents(fx.dir);
		for (const at of [t0, t0 + 1, t0 + FLOOR - 1]) {
			expect(
				await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
					now: at,
				}),
			).toBe('throttled');
		}
		expect(countCoordinationEvents(fx.dir)).toBe(events);
		expect(mustJournal(fx.dir, fx.correlationId).closeout).toEqual(first);

		// The window has elapsed: the next charge counts again.
		expect(
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: t0 + FLOOR,
			}),
		).toBe('continue');
		expect(mustJournal(fx.dir, fx.correlationId).closeout.redriveAttempts).toBe(
			2,
		);
	});

	test('two concurrent passes that both clear the pre-lock gate charge the budget once', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r5-concurrent');
		fixtures.push(fx.cleanup);
		const now = mustJournal(fx.dir, fx.correlationId).updatedAt + 1;

		// Each replay waits until both passes are inside their replay (both
		// past the snapshot gate) before either charges — the critic's race,
		// made deterministic.
		let entered = 0;
		let releaseBoth: () => void = () => {};
		const bothInside = new Promise<void>((resolve) => {
			releaseBoth = resolve;
		});
		const reconciler = async () => {
			entered += 1;
			if (entered === 2) releaseBoth();
			await bothInside;
			return 'replayed';
		};
		const pass = (reason: string) =>
			maintainBackgroundDelegations(fx.dir, {
				maxRecords: 8,
				reason,
				now,
				skipLegacyCoderSettlementReconciliation: true,
				onTerminalCloseoutPending: reconciler,
			});
		await Promise.all([pass('z43-r5-pass-a'), pass('z43-r5-pass-b')]);

		expect(entered).toBe(2);
		const journal = mustJournal(fx.dir, fx.correlationId).closeout;
		expect(journal.redriveAttempts).toBe(1);
		expect(journal.lastRedriveAt).toBe(now);
	});

	test('an exhausted journal is not throttled: its give-up still applies inside the window', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r5-exhausted');
		fixtures.push(fx.cleanup);
		const seeded = mustJournal(fx.dir, fx.correlationId);
		const t0 = seeded.updatedAt + 1;
		const leaseExpiresAt = t0 + (MAX_CLOSEOUT_REDRIVE_ATTEMPTS - 1) * FLOOR + 1;
		overwriteRecordPayload(fx.dir, fx.correlationId, {
			...seeded,
			closeout: {
				...seeded.closeout,
				steps: {
					...seeded.closeout.steps,
					parent_advisory: {
						state: 'pending',
						updatedAt: seeded.updatedAt,
						leaseClaimant: 'z43-r5-holder',
						leaseToken: 'z43-r5-token',
						leaseExpiresAt,
					},
				},
			},
		});
		let outcome = '';
		for (let i = 0; i < MAX_CLOSEOUT_REDRIVE_ATTEMPTS; i += 1) {
			outcome = await noteTerminalCloseoutRedriveAttempt(
				fx.dir,
				fx.correlationId,
				{ now: t0 + i * FLOOR },
			);
		}
		expect(outcome).toBe('exhausted');
		const deferred = mustJournal(fx.dir, fx.correlationId).closeout;
		const exhaustedAt = t0 + (MAX_CLOSEOUT_REDRIVE_ATTEMPTS - 1) * FLOOR;
		expect(deferred.lastRedriveAt).toBe(exhaustedAt);
		expect(deferred.steps.parent_advisory?.state).toBe('pending');

		// One millisecond after the lease expired — well inside the floor
		// window of the last charge — the give-up fails the step.
		expect(
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: leaseExpiresAt + 1,
			}),
		).toBe('exhausted');
		const failed = mustJournal(fx.dir, fx.correlationId).closeout;
		expect(failed.steps.parent_advisory).toMatchObject({
			state: 'failed',
			reason: CLOSEOUT_REDRIVE_EXHAUSTED_REASON,
		});
		expect(failed.redriveAttempts).toBe(MAX_CLOSEOUT_REDRIVE_ATTEMPTS);
	});

	test('round 6: two concurrent passes with different `now` charge once in either order, and the stamp never moves back', async () => {
		for (const later of [true, false]) {
			const fx = await seedTerminalRecordWithPendingCloseout(
				`r6-order-${later ? 'later-first' : 'earlier-first'}`,
			);
			fixtures.push(fx.cleanup);
			const start = mustJournal(fx.dir, fx.correlationId).updatedAt + 1;
			// Pass A starts at `start`, pass B 5 ms later; `first` charges first.
			const [firstNow, secondNow] = later
				? [start + 5, start]
				: [start, start + 5];
			const entered = await raceCharges(fx.dir, firstNow, secondNow);
			expect(entered).toBe(2);
			const journal = mustJournal(fx.dir, fx.correlationId).closeout;
			expect(journal.redriveAttempts).toBe(1);
			expect(journal.lastRedriveAt).toBe(firstNow);
		}
	});

	test('round 6: a charge with an earlier `now` (one floor back) counts but never moves the stamp back', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r6-monotonic');
		fixtures.push(fx.cleanup);
		const t0 = mustJournal(fx.dir, fx.correlationId).updatedAt + 1;
		// The later charge lands first; anything within one floor of it, on
		// either side, is throttled.
		for (const [now, expected] of [
			[t0 + FLOOR, 'continue'],
			[t0 + 1, 'throttled'],
			[t0 + 2 * FLOOR - 1, 'throttled'],
		] as const) {
			expect(
				await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
					now,
				}),
			).toBe(expected);
		}
		// Exactly one floor back is outside the symmetric window: it counts,
		// and the stamp stays at the later charge.
		expect(
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: t0,
			}),
		).toBe('continue');
		const journal = mustJournal(fx.dir, fx.correlationId).closeout;
		expect(journal.redriveAttempts).toBe(2);
		expect(journal.lastRedriveAt).toBe(t0 + FLOOR);
	});

	test('round 6: the pass-level gate is symmetric too — a pass whose `now` lags a fresh stamp does not replay', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('r6-gate');
		fixtures.push(fx.cleanup);
		const t0 = mustJournal(fx.dir, fx.correlationId).updatedAt + 1;
		let replays = 0;
		const pass = (now: number) =>
			maintainBackgroundDelegations(fx.dir, {
				maxRecords: 8,
				reason: 'z43-r6-gate',
				now,
				skipLegacyCoderSettlementReconciliation: true,
				onTerminalCloseoutPending: async () => {
					replays += 1;
					return 'replayed';
				},
			});
		await pass(t0 + 30_000);
		expect(replays).toBe(1);
		const events = countCoordinationEvents(fx.dir);
		await pass(t0);
		expect(replays).toBe(1);
		expect(countCoordinationEvents(fx.dir)).toBe(events);
		// One floor past the stamp the record is replayed again.
		await pass(t0 + 30_000 + FLOOR);
		expect(replays).toBe(2);
	});
});
