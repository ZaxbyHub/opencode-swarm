/**
 * #4128 — the SQLite coordination-row reaper
 * (`pruneCoordinationDelegationRows`, run before every record append) shares
 * `isCheckpointLiveRecord` with checkpoint compaction, so the new
 * "drivable un-consumed ingestion" hold also decides which coordination rows
 * may be hard-deleted once the bounded terminal history (2048) is full.
 *
 * Shape: the store holds 2048 + 3 reapable terminal rows plus two rows that
 * are live ONLY through a hold (an un-consumed completed ingestion, and a
 * pending advisory slot), both older than every reapable row. One append
 * triggers the reaper, which must delete exactly the 3 oldest REAPABLE rows
 * and never the held ones:
 *  - a reaper that treats every row as reapable deletes the two older held
 *    rows (oldest-first) instead;
 *  - a reaper that treats every row as live deletes nothing.
 */

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import {
	type BackgroundDelegationRecord,
	findByCorrelationId,
	MAX_CHECKPOINT_RECORDS,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { resetSwarmState } from '../../../src/state';
import { freezeClock } from '../../helpers/test-clock.js';
import {
	NOW_4128,
	seedAdvisory,
} from './_checkpoint-compaction-unblock-4128-helpers';
import {
	recordZ43Delegation,
	seedTerminalRecordWithPendingCloseout,
	type Z43Fixture,
} from './_terminal-closeout-redrive-z43-helpers';

const EXTRA = 3;
const BASE_TS = Date.UTC(2026, 0, 1, 0, 0, 0);
const NAMESPACE = 'background.pending-delegation';

const plainId = (i: number) => `plain-${i}`;
const iso = (offsetSeconds: number) =>
	new Date(BASE_TS + offsetSeconds * 1000).toISOString();

describe('#4128 — coordination-row reaper honors the ingestion hold', () => {
	let cleanup: (() => void) | null = null;
	let restoreClock: (() => void) | null = null;

	beforeEach(() => {
		restoreClock = freezeClock({ fixedNow: NOW_4128 });
		resetSwarmState();
		resetStartupLedgerCheck();
	});

	afterEach(() => {
		restoreClock?.();
		restoreClock = null;
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		cleanup?.();
		cleanup = null;
	});

	function rowDb(dir: string): Database {
		closeAllProjectDbs();
		return new Database(path.join(dir, '.swarm', 'swarm.db'));
	}

	test('deletes only the oldest reapable terminal rows; held rows survive', async () => {
		const fx: Z43Fixture = await seedTerminalRecordWithPendingCloseout('prune');
		cleanup = fx.cleanup;
		const seeded = findByCorrelationId(fx.dir, fx.correlationId);
		if (!seeded?.terminalResult) throw new Error('seed failed');
		// Row L: held by a pending advisory slot.
		await seedAdvisory(fx, fx.correlationId, 'prune-slot', NOW_4128);

		const {
			closeout: _closeout,
			advisoryInbox: _inbox,
			ingestion: _ingestion,
			coderSettlement: _settlement,
			closeoutAdvisories: _advisories,
			...bare
		} = findByCorrelationId(
			fx.dir,
			fx.correlationId,
		) as BackgroundDelegationRecord;
		const clone = (
			correlationId: string,
			extra: Partial<BackgroundDelegationRecord> = {},
		) =>
			JSON.stringify({ ...bare, correlationId, status: 'completed', ...extra });

		const heldId = 'held-ingestion';
		const insertCount = MAX_CHECKPOINT_RECORDS + EXTRA;
		const db = rowDb(fx.dir);
		try {
			const insert = db.query(
				`INSERT INTO coordination_state
				 (namespace, entity_key, revision, generation, status, payload, updated_at)
				 VALUES (?, ?, 1, 1, 'completed', ?, ?)`,
			);
			db.transaction(() => {
				// Held by an un-consumed, drivable, completed-terminal ingestion.
				insert.run(
					NAMESPACE,
					heldId,
					clone(heldId, {
						ingestion: {
							state: 'retryable',
							attempt: 1,
							updatedAt: BASE_TS,
							claimToken: 'tok',
							lastReason: 'apply failed',
						},
					}),
					iso(1),
				);
				for (let i = 0; i < insertCount; i++) {
					insert.run(NAMESPACE, plainId(i), clone(plainId(i)), iso(100 + i));
				}
			})();
			// The pending-slot row is the oldest of all.
			expect(
				db
					.query(
						'UPDATE coordination_state SET updated_at = ? WHERE namespace = ? AND entity_key = ?',
					)
					.run(iso(0), NAMESPACE, fx.correlationId).changes,
			).toBe(1);
		} finally {
			db.close();
		}

		// Any append runs the reaper first.
		await recordZ43Delegation(fx.dir, 'ses_prune_trigger', fx.generation);

		expect(
			findByCorrelationId(fx.dir, fx.correlationId)?.advisoryInbox?.state,
		).toBe('pending');
		expect(findByCorrelationId(fx.dir, heldId)?.ingestion?.state).toBe(
			'retryable',
		);
		// Exactly the EXTRA oldest reapable rows were deleted.
		for (let i = 0; i < EXTRA; i++) {
			expect(findByCorrelationId(fx.dir, plainId(i))).toBeNull();
		}
		expect(findByCorrelationId(fx.dir, plainId(EXTRA))).not.toBeNull();
		expect(
			findByCorrelationId(fx.dir, plainId(insertCount - 1)),
		).not.toBeNull();
		expect(findByCorrelationId(fx.dir, 'ses_prune_trigger')).not.toBeNull();
	}, 120_000);
});
