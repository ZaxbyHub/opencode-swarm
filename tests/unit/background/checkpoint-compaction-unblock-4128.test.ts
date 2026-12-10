/**
 * #4128 regression (checkpoint compaction unblock, consumer field evidence
 * 2026-11-30..12-10): every one of 439 ledger records stayed checkpoint-live
 * through a pending `advisoryInbox` slot, so the serialized checkpoint stayed
 * over its byte budget and compaction skipped forever. This suite pins the
 * STALE ADVISORY SLOT give-up (`expireStaleTerminalAdvisories`): pending
 * beyond STALE_TERMINAL_ADVISORY_TTL_MS with no live delivery lease → the
 * body is rehomed into the bounded `closeoutAdvisories` list (still
 * deliverable, dedupe by eventId, cap 4) and the slot is cleared, so
 * `isCheckpointLiveRecord` releases the record.
 *
 * Sibling suites: -settlement (unclaimable settlement abandonment),
 * -failopen (store/validation fail-open branches and the maintenance-pass
 * facts), -ac3 (the over-budget end-to-end), -young (compaction completes in
 * the same pass after a disposal burst, review F-3).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	expireStaleTerminalAdvisories,
	findByCorrelationId,
	MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
	preparePendingBackgroundAdvisories,
	STALE_TERMINAL_ADVISORY_TTL_MS,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { resetSwarmState } from '../../../src/state';
import { freezeClock } from '../../helpers/test-clock.js';
import {
	DAY_MS,
	fullCloseoutAdvisoryList,
	NOW_4128,
	patchRecord,
	seedAdvisory,
	settleCloseoutJournal,
} from './_checkpoint-compaction-unblock-4128-helpers';
import {
	deliverZ43Completion,
	recordZ43Delegation,
	seedTerminalRecordWithPendingCloseout,
	Z43_PARENT,
	type Z43Fixture,
} from './_terminal-closeout-redrive-z43-helpers';

const STALE_AT = NOW_4128 - STALE_TERMINAL_ADVISORY_TTL_MS - DAY_MS;

describe('#4128 — stale terminal advisory slot expiry', () => {
	let fixtures: Array<() => void>;
	let restoreClock: (() => void) | null = null;

	beforeEach(() => {
		restoreClock = freezeClock({ fixedNow: NOW_4128 });
		resetSwarmState();
		resetStartupLedgerCheck();
		fixtures = [];
	});

	afterEach(() => {
		restoreClock?.();
		restoreClock = null;
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		for (const cleanup of fixtures) cleanup();
	});

	async function seed(prefix: string): Promise<Z43Fixture> {
		const fx = await seedTerminalRecordWithPendingCloseout(prefix);
		fixtures.push(fx.cleanup);
		return fx;
	}

	async function sibling(fx: Z43Fixture, cid: string): Promise<void> {
		await recordZ43Delegation(fx.dir, cid, fx.generation);
		await deliverZ43Completion(fx.observer, cid);
	}

	test('a stale slot is cleared, its body rehomed and still deliverable, its age kept', async () => {
		const fx = await seed('adv');
		settleCloseoutJournal(fx, fx.correlationId);
		const eventId = await seedAdvisory(
			fx,
			fx.correlationId,
			'[BACKGROUND COMPLETION] reviewer task 1.1 completed.',
			STALE_AT,
		);
		const before = findByCorrelationId(fx.dir, fx.correlationId);
		if (!before) throw new Error('seed failed');

		const outcome = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(outcome).toMatchObject({
			expired: 1,
			rehomed: 1,
			droppedAtCap: 0,
			skippedInvalid: 0,
			appendFailures: 0,
			correlationIds: [fx.correlationId],
			rehomedCorrelationIds: [fx.correlationId],
			droppedAtCapCorrelationIds: [],
		});

		const after = findByCorrelationId(fx.dir, fx.correlationId);
		expect(after?.advisoryInbox).toBeUndefined();
		const rehomed = after?.closeoutAdvisories?.find(
			(entry) => entry.eventId === eventId,
		);
		expect(rehomed?.state).toBe('pending');
		expect(rehomed?.message).toContain('reviewer task 1.1 completed');
		expect(rehomed?.createdAt).toBe(STALE_AT);
		// Review F-3: the give-up is not fresh activity — the record keeps its
		// pre-disposal age (strictly newer than its own snapshot, never `now`).
		expect(after?.updatedAt).toBe(before.updatedAt + 1);
		expect(after?.updatedAt).toBeLessThan(NOW_4128 - DAY_MS);

		// Still deliverable: the prepare pass leases one entry per transaction.
		const leased: string[] = [];
		for (let i = 0; i < 6; i++) {
			const batch = await preparePendingBackgroundAdvisories(
				fx.dir,
				Z43_PARENT,
				{ preparationId: `prep-${i}` },
			);
			if (batch.length === 0) break;
			for (const entry of batch) leased.push(entry.message);
		}
		expect(leased.some((m) => m.includes('reviewer task 1.1'))).toBe(true);

		// Idempotent: nothing left to expire.
		expect((await expireStaleTerminalAdvisories(fx.dir, {})).expired).toBe(0);
	});

	test('the TTL boundary: exactly ttl old expires, ttl - 1 ms does not', async () => {
		const fx = await seed('ttl');
		const younger = 'ses_z43_ttl_younger';
		await sibling(fx, younger);
		const ttlMs = 5_000;
		for (const [cid, createdAt] of [
			[fx.correlationId, NOW_4128 - ttlMs],
			[younger, NOW_4128 - ttlMs + 1],
		] as const) {
			settleCloseoutJournal(fx, cid);
			await seedAdvisory(fx, cid, `body-${cid}`, createdAt);
		}

		const outcome = await expireStaleTerminalAdvisories(fx.dir, {
			now: NOW_4128,
			ttlMs,
		});
		expect(outcome.correlationIds).toEqual([fx.correlationId]);
		expect(
			findByCorrelationId(fx.dir, fx.correlationId)?.advisoryInbox,
		).toBeUndefined();
		expect(findByCorrelationId(fx.dir, younger)?.advisoryInbox?.state).toBe(
			'pending',
		);
	});

	test('a live delivery lease, a fresh slot, and a non-terminal record are never expired', async () => {
		const fx = await seed('lease');
		const fresh = 'ses_z43_lease_fresh';
		const running = 'ses_z43_lease_running';
		await sibling(fx, fresh);
		await recordZ43Delegation(fx.dir, running, fx.generation);
		settleCloseoutJournal(fx, fx.correlationId);
		settleCloseoutJournal(fx, fresh);
		await seedAdvisory(fx, fx.correlationId, 'leased-body', STALE_AT);
		await seedAdvisory(fx, fresh, 'fresh-body', NOW_4128 - DAY_MS);
		const leased = findByCorrelationId(fx.dir, fx.correlationId);
		if (!leased?.advisoryInbox) throw new Error('lease seed failed');
		patchRecord(fx, fx.correlationId, {
			advisoryInbox: {
				...leased.advisoryInbox,
				preparation: {
					id: 'prep-live',
					preparedAt: NOW_4128,
					leaseExpiresAt: NOW_4128 + 60_000,
				},
			},
		});
		// A non-terminal record carrying a stale pending slot: the expiry only
		// ever disposes of TERMINAL records.
		patchRecord(fx, running, {
			advisoryInbox: {
				eventId: 'bgc1:running-slot',
				parentSessionId: Z43_PARENT,
				state: 'pending',
				message: 'running-body',
				createdAt: STALE_AT,
			},
		});
		expect(findByCorrelationId(fx.dir, running)?.status).toBe('pending');

		const outcome = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(outcome.expired).toBe(0);
		for (const cid of [fx.correlationId, fresh, running]) {
			expect(findByCorrelationId(fx.dir, cid)?.advisoryInbox?.state).toBe(
				'pending',
			);
		}
	});

	test('at the cap the slot is dropped WITHOUT a rehome and reported as such', async () => {
		const fx = await seed('cap');
		settleCloseoutJournal(fx, fx.correlationId);
		await seedAdvisory(fx, fx.correlationId, 'stale-advisory-body', STALE_AT);
		patchRecord(fx, fx.correlationId, {
			closeoutAdvisories: fullCloseoutAdvisoryList(STALE_AT),
		});

		const outcome = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(outcome).toMatchObject({
			expired: 1,
			rehomed: 0,
			droppedAtCap: 1,
			rehomedCorrelationIds: [],
			droppedAtCapCorrelationIds: [fx.correlationId],
		});
		const after = findByCorrelationId(fx.dir, fx.correlationId);
		expect(after?.advisoryInbox).toBeUndefined();
		expect(after?.closeoutAdvisories?.map((e) => e.message)).toEqual([
			'cap-1',
			'cap-2',
			'cap-3',
			'cap-4',
		]);
	});

	test('an already-rehomed eventId is not duplicated (counts as rehomed)', async () => {
		const fx = await seed('dedup');
		settleCloseoutJournal(fx, fx.correlationId);
		const eventId = await seedAdvisory(
			fx,
			fx.correlationId,
			'same-body',
			STALE_AT,
		);
		patchRecord(fx, fx.correlationId, {
			closeoutAdvisories: [
				{
					eventId,
					parentSessionId: Z43_PARENT,
					state: 'pending',
					message: 'same-body',
					createdAt: STALE_AT,
				},
			],
		});

		const outcome = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(outcome).toMatchObject({ expired: 1, rehomed: 1, droppedAtCap: 0 });
		const after = findByCorrelationId(fx.dir, fx.correlationId);
		expect(after?.advisoryInbox).toBeUndefined();
		expect(after?.closeoutAdvisories?.length).toBe(1);
	});

	test('review F-7: a slot the closeout re-drive could re-establish stays until the re-drive gives up', async () => {
		// The seed's journal keeps parent_advisory pending (the field shape the
		// re-drive replays: its put would write a FRESH slot after an expiry).
		const fx = await seed('redrive');
		const noJournal = 'ses_z43_redrive_nojournal';
		await sibling(fx, noJournal);
		await seedAdvisory(fx, fx.correlationId, 'redrive-body', STALE_AT);
		await seedAdvisory(fx, noJournal, 'nojournal-body', STALE_AT);
		const record = findByCorrelationId(fx.dir, fx.correlationId);
		expect(record?.closeout?.steps.parent_advisory?.state).toBe('pending');
		patchRecord(fx, noJournal, { closeout: undefined });

		const held = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(held.expired).toBe(0);
		for (const cid of [fx.correlationId, noJournal]) {
			expect(findByCorrelationId(fx.dir, cid)?.advisoryInbox?.state).toBe(
				'pending',
			);
		}

		// Budget spent (Z43 exhausted): the re-drive never replays the journal
		// again, so the slot is released to the expiry.
		const current = findByCorrelationId(fx.dir, fx.correlationId);
		if (!current?.closeout) throw new Error('journal missing');
		patchRecord(fx, fx.correlationId, {
			closeout: {
				...current.closeout,
				redriveAttempts: MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
			},
		});
		const released = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(released.correlationIds).toEqual([fx.correlationId]);
		expect(findByCorrelationId(fx.dir, noJournal)?.advisoryInbox?.state).toBe(
			'pending',
		);
	});
});
