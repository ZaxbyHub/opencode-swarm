/**
 * Z43 round 2 (PR #4127 closeout critic, item 4): the completion observer's
 * REGISTERED legacy coder-settlement replay is bounded like every other
 * maintenance replay path. It is charged against the closeout re-drive budget
 * when it runs, and resolves `'skipped'` (free) when the observer's
 * single-flight replay slot is busy or the record is in flight in this
 * observer — the same skip rules as the registered terminal-closeout
 * reconciler.
 *
 * Clock discipline: every pass takes an explicit `now` derived from durable
 * record timestamps (no raw wall clock in the test).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	type BackgroundDelegationRecord,
	CLOSEOUT_REDRIVE_MIN_INTERVAL_MS,
	findByCorrelationId,
	initializeTerminalCloseout,
	maintainBackgroundDelegations,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { resetSwarmState } from '../../../src/state';
import {
	deliverZ43Completion,
	overwriteRecordPayload,
	seedTerminalRecordWithPendingCloseout,
} from './_terminal-closeout-redrive-z43-helpers';

function mustJournal(dir: string, correlationId: string) {
	const record = findByCorrelationId(dir, correlationId);
	if (!record?.terminalResult || !record.closeout) {
		throw new Error(`record ${correlationId} lost its terminal/journal`);
	}
	return { ...record, closeout: record.closeout };
}

/** Make the seeded record a legacy-transfer coder replay candidate. */
function markLegacyTransferCandidate(
	dir: string,
	correlationId: string,
): number {
	const seeded = mustJournal(dir, correlationId);
	const next: BackgroundDelegationRecord = {
		...seeded,
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		legacyCoderSettlementTransfer: {
			taskId: '1.1',
			transitionId: 'coder:z43-legacy-observer',
			updatedAt: seeded.updatedAt,
		},
	};
	overwriteRecordPayload(dir, correlationId, next);
	return seeded.updatedAt;
}

describe('Z43 round 2 — the registered legacy settlement replay is bounded', () => {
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

	test('a registered legacy replay that runs is charged, and the floor throttles the next pass', async () => {
		let replays = 0;
		let seeded = false;
		const fx = await seedTerminalRecordWithPendingCloseout('legacy-observer', {
			initializeTerminalCloseoutImpl: async (...args) => {
				if (seeded) replays += 1;
				return initializeTerminalCloseout(...args);
			},
		});
		fixtures.push(fx.cleanup);
		seeded = true;
		const t0 = markLegacyTransferCandidate(fx.dir, fx.correlationId);
		// Only the legacy path may replay: the closeout recovery pass is
		// pinned to a skip so every replay below is the registered legacy one.
		const pass = (now: number) =>
			maintainBackgroundDelegations(fx.dir, {
				maxRecords: 8,
				reason: 'z43-legacy-observer-pass',
				now,
				onTerminalCloseoutPending: async () => 'skipped',
			});

		await pass(t0);
		expect(replays).toBe(1);
		expect(mustJournal(fx.dir, fx.correlationId).closeout.redriveAttempts).toBe(
			1,
		);

		await pass(t0 + 1);
		expect(replays).toBe(1);
		await pass(t0 + CLOSEOUT_REDRIVE_MIN_INTERVAL_MS);
		expect(replays).toBe(2);
		expect(mustJournal(fx.dir, fx.correlationId).closeout.redriveAttempts).toBe(
			2,
		);
	});

	test('a pass nested inside a running replay is skipped by both registered reconcilers and not charged', async () => {
		let replays = 0;
		let seeded = false;
		let nestedAt: number | null = null;
		const fx = await seedTerminalRecordWithPendingCloseout('legacy-nested', {
			initializeTerminalCloseoutImpl: async (...args) => {
				if (seeded) {
					replays += 1;
					if (nestedAt !== null) {
						const now = nestedAt;
						nestedAt = null;
						// The observer's single-flight slot is held right now:
						// both registered reconcilers must resolve 'skipped'.
						await maintainBackgroundDelegations(args[0], {
							maxRecords: 8,
							reason: 'z43-nested-pass',
							now,
						});
					}
				}
				return initializeTerminalCloseout(...args);
			},
		});
		fixtures.push(fx.cleanup);
		seeded = true;
		const t0 = markLegacyTransferCandidate(fx.dir, fx.correlationId);

		nestedAt = t0;
		await maintainBackgroundDelegations(fx.dir, {
			maxRecords: 8,
			reason: 'z43-outer-legacy-pass',
			now: t0,
			onTerminalCloseoutPending: async () => 'skipped',
		});
		// Exactly the outer replay ran, and exactly it was charged.
		expect(nestedAt).toBeNull();
		expect(replays).toBe(1);
		expect(mustJournal(fx.dir, fx.correlationId).closeout.redriveAttempts).toBe(
			1,
		);
	});

	test('a live redelivery does not re-enter its own in-flight record through the legacy replay', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('legacy-inflight');
		fixtures.push(fx.cleanup);
		markLegacyTransferCandidate(fx.dir, fx.correlationId);

		// The host redelivers the completion: the live handler holds the record
		// in flight while its trusted-terminal maintenance pass runs. The
		// registered legacy replay must resolve 'skipped' for it (free) instead
		// of replaying the same record underneath its own live closeout. The
		// legacy replay is the only maintenance path here that charges a
		// settled-or-pending journal, so an absent budget proves it never ran.
		await deliverZ43Completion(fx.observer, fx.correlationId);
		const after = mustJournal(fx.dir, fx.correlationId);
		expect(after.closeout.redriveAttempts).toBeUndefined();
		expect(after.legacyCoderSettlementTransfer).toBeDefined();
	});
});
