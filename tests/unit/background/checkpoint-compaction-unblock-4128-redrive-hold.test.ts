/**
 * #4128 closeout-critic A/B — a liveness give-up must never take a record
 * away from a terminal re-drive that still owns it.
 *
 * A (reproduced): a completed gate-bearing record whose durable ingestion
 * never committed (Layer 23: parent_advisory done, ingestion_commit pending,
 * ingestion `retryable`) was expired by `expireStaleTerminalAdvisories`; the
 * expired slot was its last checkpoint hold, so compaction summarized it
 * (`buildClosedSummary` drops the result body) and the closeout re-drive then
 * ingested an empty summary — a durable `rejected` "no valid structured
 * verdict". The same body loss happened WITHOUT this PR for a Layer-23 record
 * that simply had no slot: `isCheckpointLiveRecord` never held an un-consumed
 * ingestion. Both holds are pinned here, plus their bounded release.
 *
 * B: `abandonUnclaimableCoderSettlements` dropped a settlement the closeout
 * re-drive's `claimCoderSettlement` would re-create on its next replay.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	abandonUnclaimableCoderSettlements,
	type BackgroundDelegationRecord,
	CODER_SETTLEMENT_ABANDON_TTL_MS,
	compactBackgroundDelegations,
	expireStaleTerminalAdvisories,
	findByCorrelationId,
	MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
	MAX_INGESTION_REDRIVE_ATTEMPTS,
	maintainBackgroundDelegations,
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
	deliverZ43Completion,
	recordZ43Delegation,
	seedTerminalRecordWithPendingCloseout,
	type Z43Fixture,
} from './_terminal-closeout-redrive-z43-helpers';

const STALE_AT = NOW_4128 - STALE_TERMINAL_ADVISORY_TTL_MS - DAY_MS;
const OLD_SETTLEMENT = NOW_4128 - CODER_SETTLEMENT_ABANDON_TTL_MS - DAY_MS;

type Step = NonNullable<
	BackgroundDelegationRecord['closeout']
>['steps'][keyof NonNullable<BackgroundDelegationRecord['closeout']>['steps']];

function requireRecord(fx: Z43Fixture, cid: string) {
	const record = findByCorrelationId(fx.dir, cid);
	if (!record?.closeout || !record.terminalResult) {
		throw new Error(`record ${cid} missing its terminal or journal`);
	}
	return record as BackgroundDelegationRecord & {
		closeout: NonNullable<BackgroundDelegationRecord['closeout']>;
	};
}

/**
 * Layer-23 shape: every journaled step but `ingestion_commit` acked, and a
 * durable ingestion that has not committed. `ingestionCommit` and
 * `ingestion` override the field shape for the release cases.
 */
function seedLayer23(
	fx: Z43Fixture,
	cid: string,
	options: {
		ingestionCommit?: Step;
		ingestion?: Partial<NonNullable<BackgroundDelegationRecord['ingestion']>>;
	} = {},
): void {
	const record = requireRecord(fx, cid);
	const done = {
		state: 'completed' as const,
		completedAt: record.updatedAt,
		updatedAt: record.updatedAt,
	};
	const steps = Object.fromEntries(
		Object.entries(record.closeout.steps).map(([name, step]) => [
			name,
			step?.state === 'pending' ? done : step,
		]),
	);
	patchRecord(fx, cid, {
		status: 'completed',
		closeout: {
			...record.closeout,
			steps: {
				...steps,
				ingestion_commit: options.ingestionCommit ?? {
					state: 'pending',
					updatedAt: record.updatedAt,
				},
			},
		},
		ingestion: {
			state: 'retryable',
			attempt: 1,
			updatedAt: STALE_AT,
			claimToken: 'tok',
			lastReason: 'apply failed',
			...options.ingestion,
		},
	});
}

describe('#4128 — a terminal re-drive owns the record (closeout-critic A/B)', () => {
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

	function bodyLength(fx: Z43Fixture, cid: string) {
		const record = findByCorrelationId(fx.dir, cid);
		return {
			result: record?.result?.text?.length ?? 0,
			terminal: record?.terminalResult?.result?.text?.length ?? 0,
		};
	}

	test('A: a Layer-23 record keeps its slot, survives compaction with its body, and ingests accepted', async () => {
		const fx = await seed('l23');
		const cid = fx.correlationId;
		seedLayer23(fx, cid);
		await seedAdvisory(fx, cid, 'l23-body', STALE_AT);
		const body = bodyLength(fx, cid);
		expect(body.result).toBeGreaterThan(0);

		const outcome = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(outcome.expired).toBe(0);
		expect(findByCorrelationId(fx.dir, cid)?.advisoryInbox?.state).toBe(
			'pending',
		);

		const compaction = await compactBackgroundDelegations(fx.dir, {
			force: true,
		});
		expect(compaction.status).toBe('compacted');
		expect(bodyLength(fx, cid)).toEqual(body);

		await maintainBackgroundDelegations(fx.dir, { reason: 'test' });
		const after = findByCorrelationId(fx.dir, cid);
		expect(after?.ingestion?.state).toBe('consumed');
		expect(after?.ingestion?.outcome).toBe('accepted');
	});

	test('A (pre-existing gap): a Layer-23 record WITHOUT a slot is held live by compaction', async () => {
		const fx = await seed('l23noslot');
		const cid = fx.correlationId;
		seedLayer23(fx, cid);
		expect(findByCorrelationId(fx.dir, cid)?.advisoryInbox).toBeUndefined();
		const body = bodyLength(fx, cid);
		expect(body.result).toBeGreaterThan(0);

		const compaction = await compactBackgroundDelegations(fx.dir, {
			force: true,
		});
		expect(compaction.status).toBe('compacted');
		expect(bodyLength(fx, cid)).toEqual(body);

		await maintainBackgroundDelegations(fx.dir, { reason: 'test' });
		expect(findByCorrelationId(fx.dir, cid)?.ingestion?.outcome).toBe(
			'accepted',
		);
	});

	test('release: a driverless shape (journal settled, ingestion retryable) is not held', async () => {
		const fx = await seed('ingonly');
		const cid = fx.correlationId;
		// A settled ingestion_commit step takes the record out of the closeout
		// recovery set: no re-drive owns it and nothing would ever charge the
		// ingestion budget, so the un-consumed ingestion must not hold it.
		seedLayer23(fx, cid, {
			ingestionCommit: {
				state: 'completed',
				completedAt: STALE_AT,
				updatedAt: STALE_AT,
			},
		});
		await seedAdvisory(fx, cid, 'ingonly-body', STALE_AT);
		expect((await expireStaleTerminalAdvisories(fx.dir, {})).expired).toBe(1);
		await compactBackgroundDelegations(fx.dir, { force: true });
		expect(bodyLength(fx, cid).result).toBe(0);
	});

	test('release: a lane record (batchId) with an un-consumed ingestion is not held', async () => {
		const fx = await seed('lane');
		const cid = fx.correlationId;
		seedLayer23(fx, cid);
		patchRecord(fx, cid, { batchId: 'batch-4128-lane' });
		await seedAdvisory(fx, cid, 'lane-body', STALE_AT);
		expect((await expireStaleTerminalAdvisories(fx.dir, {})).expired).toBe(1);
		await compactBackgroundDelegations(fx.dir, { force: true });
		expect(bodyLength(fx, cid).result).toBe(0);
	});

	test('release: a stale record with a completed terminal is not held (the claim gate refuses it)', async () => {
		const fx = await seed('stale');
		const cid = fx.correlationId;
		seedLayer23(fx, cid);
		const current = requireRecord(fx, cid);
		// Pending journal whose re-drive budget is spent: only the ingestion
		// hold could still keep the record, and the claim gate refuses `stale`.
		patchRecord(fx, cid, {
			status: 'stale',
			closeout: {
				...current.closeout,
				redriveAttempts: MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
			},
		});
		expect(findByCorrelationId(fx.dir, cid)?.terminalResult?.status).toBe(
			'completed',
		);
		await seedAdvisory(fx, cid, 'stale-body', STALE_AT);
		expect((await expireStaleTerminalAdvisories(fx.dir, {})).expired).toBe(1);
		await compactBackgroundDelegations(fx.dir, { force: true });
		expect(bodyLength(fx, cid).result).toBe(0);
	});

	test('release: an exhausted or given-up ingestion no longer holds the record, so it compacts', async () => {
		const fx = await seed('released');
		const exhausted = fx.correlationId;
		const givenUp = 'ses_z43_released_givenup';
		await recordZ43Delegation(fx.dir, givenUp, fx.generation);
		await deliverZ43Completion(fx.observer, givenUp);
		// Exhausted ingestion budget, journal otherwise settled.
		seedLayer23(fx, exhausted, {
			ingestionCommit: {
				state: 'completed',
				completedAt: STALE_AT,
				updatedAt: STALE_AT,
			},
			ingestion: { attempt: MAX_INGESTION_REDRIVE_ATTEMPTS },
		});
		// The Z43 give-up abandoned the ingestion (ingestion_commit failed).
		seedLayer23(fx, givenUp, {
			ingestionCommit: {
				state: 'failed',
				reason: 'closeout re-drive exhausted',
				updatedAt: STALE_AT,
			},
		});
		for (const cid of [exhausted, givenUp]) {
			await seedAdvisory(fx, cid, `${cid}-body`, STALE_AT);
		}

		const outcome = await expireStaleTerminalAdvisories(fx.dir, {});
		expect([...outcome.correlationIds].sort()).toEqual(
			[exhausted, givenUp].sort(),
		);
		await compactBackgroundDelegations(fx.dir, { force: true });
		for (const cid of [exhausted, givenUp]) {
			expect(bodyLength(fx, cid).result).toBe(0);
		}
	});

	test('release: a non-completed terminal is never held by its leftover ingestion', async () => {
		const fx = await seed('noncompleted');
		const cid = fx.correlationId;
		seedLayer23(fx, cid, {
			ingestionCommit: {
				state: 'completed',
				completedAt: STALE_AT,
				updatedAt: STALE_AT,
			},
		});
		const record = requireRecord(fx, cid);
		patchRecord(fx, cid, {
			status: 'cancelled',
			terminalResult: {
				...record.terminalResult,
				status: 'cancelled',
			} as BackgroundDelegationRecord['terminalResult'],
		});
		expect(findByCorrelationId(fx.dir, cid)?.terminalResult?.status).toBe(
			'cancelled',
		);
		await seedAdvisory(fx, cid, 'cancelled-body', STALE_AT);
		expect(
			(await expireStaleTerminalAdvisories(fx.dir, {})).correlationIds,
		).toEqual([cid]);
	});

	test('B: a settlement the closeout re-drive would re-create is not abandoned until the re-drive gives up', async () => {
		const fx = await seed('settle-redrive');
		const cid = fx.correlationId;
		// The seed's journal keeps parent_advisory pending: the replay that
		// follows would run claimCoderSettlement again.
		patchRecord(fx, cid, {
			status: 'error',
			coderSettlement: settlementFor(fx, cid, 'pending', OLD_SETTLEMENT),
		});
		expect(requireRecord(fx, cid).closeout.steps.parent_advisory?.state).toBe(
			'pending',
		);

		const held = await abandonUnclaimableCoderSettlements(fx.dir, {});
		expect(held.abandoned).toBe(0);
		expect(findByCorrelationId(fx.dir, cid)?.coderSettlement).toBeDefined();

		const current = requireRecord(fx, cid);
		patchRecord(fx, cid, {
			closeout: {
				...current.closeout,
				redriveAttempts: MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
			},
		});
		const released = await abandonUnclaimableCoderSettlements(fx.dir, {});
		expect(released.correlationIds).toEqual([cid]);
		expect(findByCorrelationId(fx.dir, cid)?.coderSettlement).toBeUndefined();
	});
});
