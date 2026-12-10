/**
 * #4128 adversarial hardening of the terminal re-drive hold:
 *
 * 1. An ORPHANED closeout journal (its `terminalEventId` no longer matches the
 *    record's terminal event) is retired by the re-drive, never replayed, so it
 *    must NOT hold the record against either liveness give-up. A mutant that
 *    lets `terminalRedriveOwnsRecord` treat `orphaned` as owned would pin the
 *    record (and its advisory slot / settlement) forever.
 * 2. The give-ups must judge the ingestion lease against the INJECTED `now`,
 *    not the wall clock. The wall clock (frozen here at an instant different
 *    from the injected `now`) is deliberately far from the injected instant in
 *    both directions, so a `Date.now()` substitution anywhere on the
 *    expiry / abandonment -> terminalRedriveOwnsRecord -> hasDrivable chain
 *    flips the verdict.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	abandonUnclaimableCoderSettlements,
	type BackgroundDelegationRecord,
	CODER_SETTLEMENT_ABANDON_TTL_MS,
	expireStaleTerminalAdvisories,
	findByCorrelationId,
	MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
	MAX_INGESTION_REDRIVE_ATTEMPTS,
	STALE_TERMINAL_ADVISORY_TTL_MS,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { resetSwarmState } from '../../../src/state';
import { freezeClock } from '../../helpers/test-clock.js';
import {
	DAY_MS,
	NOW_4128,
	patchRecord,
	seedAdvisory,
	settlementFor,
} from './_checkpoint-compaction-unblock-4128-helpers';
import {
	seedTerminalRecordWithPendingCloseout,
	type Z43Fixture,
} from './_terminal-closeout-redrive-z43-helpers';

const STALE_AT = NOW_4128 - STALE_TERMINAL_ADVISORY_TTL_MS - DAY_MS;
const OLD_SETTLEMENT = NOW_4128 - CODER_SETTLEMENT_ABANDON_TTL_MS - DAY_MS;
/** Wall clock far AFTER the injected `now`: a live lease reads as expired. */
const WALL_LATER = NOW_4128 + 30 * DAY_MS;
/** Wall clock far BEFORE the injected `now`: an expired lease reads as live. */
const WALL_EARLIER = NOW_4128 - 30 * DAY_MS;

function requireClosed(fx: Z43Fixture) {
	const record = findByCorrelationId(fx.dir, fx.correlationId);
	if (!record?.closeout || !record.terminalResult) {
		throw new Error('record missing its terminal or journal');
	}
	return record as BackgroundDelegationRecord & {
		closeout: NonNullable<BackgroundDelegationRecord['closeout']>;
	};
}

describe('#4128 — orphaned journals and the injected clock', () => {
	let fixtures: Array<() => void>;
	let restoreClock: (() => void) | null = null;

	function freezeWallAt(instant: number): void {
		restoreClock?.();
		restoreClock = freezeClock({ fixedNow: instant });
	}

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

	/** Orphan the pending journal: its terminal event id no longer matches. */
	function orphanJournal(fx: Z43Fixture): void {
		const current = requireClosed(fx);
		patchRecord(fx, fx.correlationId, {
			closeout: { ...current.closeout, terminalEventId: 'evt-superseded' },
		});
		expect(requireClosed(fx).closeout.terminalEventId).not.toBe(
			requireClosed(fx).terminalResult.eventId,
		);
	}

	/**
	 * Un-consumed, completed-terminal ingestion with a claim lease on a record
	 * whose pending closeout journal has spent its re-drive budget, so the
	 * closeout hold is released and ONLY the ingestion hold (which requires a
	 * pending journal to own the record) can keep it. The ingestion attempt
	 * budget is spent too, so the lease alone decides exhaustion.
	 */
	function seedLeasedIngestion(fx: Z43Fixture, leaseExpiresAt: number): void {
		const record = requireClosed(fx);
		patchRecord(fx, fx.correlationId, {
			status: 'completed',
			closeout: {
				...record.closeout,
				redriveAttempts: MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
			},
			ingestion: {
				state: 'claimed',
				attempt: MAX_INGESTION_REDRIVE_ATTEMPTS,
				updatedAt: STALE_AT,
				claimToken: 'tok',
				leaseExpiresAt,
			},
		});
		expect(findByCorrelationId(fx.dir, fx.correlationId)?.ingestion).toEqual(
			expect.objectContaining({ state: 'claimed', leaseExpiresAt }),
		);
	}

	test('an orphaned journal does not hold the advisory slot (control: a live journal does)', async () => {
		const fx = await seed('orphan-expiry');
		const cid = fx.correlationId;
		await seedAdvisory(fx, cid, 'orphan-body', STALE_AT);

		// Control: the matching, pending journal is still owned by the re-drive.
		const held = await expireStaleTerminalAdvisories(fx.dir, {
			now: NOW_4128,
		});
		expect(held.expired).toBe(0);

		orphanJournal(fx);
		const released = await expireStaleTerminalAdvisories(fx.dir, {
			now: NOW_4128,
		});
		expect(released.correlationIds).toEqual([cid]);
		expect(findByCorrelationId(fx.dir, cid)?.advisoryInbox).toBeUndefined();
	});

	test('an orphaned journal does not hold the settlement (control: a live journal does)', async () => {
		const fx = await seed('orphan-abandon');
		const cid = fx.correlationId;
		patchRecord(fx, cid, {
			status: 'error',
			coderSettlement: settlementFor(fx, cid, 'pending', OLD_SETTLEMENT),
		});

		const held = await abandonUnclaimableCoderSettlements(fx.dir, {
			now: NOW_4128,
		});
		expect(held.abandoned).toBe(0);

		orphanJournal(fx);
		const released = await abandonUnclaimableCoderSettlements(fx.dir, {
			now: NOW_4128,
		});
		expect(released.correlationIds).toEqual([cid]);
		expect(findByCorrelationId(fx.dir, cid)?.coderSettlement).toBeUndefined();
	});

	test('expiry: a lease live at the injected now holds the slot even when the wall clock says expired', async () => {
		const fx = await seed('lease-live-expiry');
		const cid = fx.correlationId;
		seedLeasedIngestion(fx, NOW_4128 + 60_000);
		await seedAdvisory(fx, cid, 'live-lease-body', STALE_AT);
		freezeWallAt(WALL_LATER);

		const outcome = await expireStaleTerminalAdvisories(fx.dir, {
			now: NOW_4128,
		});
		expect(outcome.expired).toBe(0);
		expect(findByCorrelationId(fx.dir, cid)?.advisoryInbox?.state).toBe(
			'pending',
		);
	});

	test('expiry: a lease expired at the injected now releases the slot even when the wall clock says live', async () => {
		const fx = await seed('lease-dead-expiry');
		const cid = fx.correlationId;
		seedLeasedIngestion(fx, NOW_4128 - 1);
		await seedAdvisory(fx, cid, 'dead-lease-body', STALE_AT);
		freezeWallAt(WALL_EARLIER);

		const outcome = await expireStaleTerminalAdvisories(fx.dir, {
			now: NOW_4128,
		});
		expect(outcome.correlationIds).toEqual([cid]);
	});

	function seedLeasedAbandonment(fx: Z43Fixture, leaseExpiresAt: number): void {
		seedLeasedIngestion(fx, leaseExpiresAt);
		patchRecord(fx, fx.correlationId, {
			status: 'error',
			coderSettlement: settlementFor(
				fx,
				fx.correlationId,
				'pending',
				OLD_SETTLEMENT,
			),
		});
		// A completed terminal on an `error` record: the claim gate refuses it.
		expect(requireClosed(fx).terminalResult.status).toBe('completed');
	}

	test('abandonment: a live ingestion lease no longer holds a settlement on an error record (the claim gate refuses it)', async () => {
		const fx = await seed('lease-live-abandon');
		seedLeasedAbandonment(fx, NOW_4128 + 60_000);
		freezeWallAt(WALL_LATER);

		const outcome = await abandonUnclaimableCoderSettlements(fx.dir, {
			now: NOW_4128,
		});
		expect(outcome.correlationIds).toEqual([fx.correlationId]);
		expect(
			findByCorrelationId(fx.dir, fx.correlationId)?.coderSettlement,
		).toBeUndefined();
	});

	test('abandonment: a lease expired at the injected now releases the settlement even when the wall clock says live', async () => {
		const fx = await seed('lease-dead-abandon');
		seedLeasedAbandonment(fx, NOW_4128 - 1);
		freezeWallAt(WALL_EARLIER);

		const outcome = await abandonUnclaimableCoderSettlements(fx.dir, {
			now: NOW_4128,
		});
		expect(outcome.correlationIds).toEqual([fx.correlationId]);
	});
});
