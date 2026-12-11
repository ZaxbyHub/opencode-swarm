/**
 * #4128 — UNCLAIMABLE SETTLEMENT give-up (`abandonUnclaimableCoderSettlements`):
 * a coder settlement on a record that left the live completion pipeline
 * (stale/error/cancelled/consumed — never `completed`, where the F-001 hold
 * keeps the pipeline claimable and `isActiveCoderOwner` holds liveness
 * anyway), worktree-less, no pending legacy transfer, untouched for the
 * whole TTL → the settlement is dropped with a durable closeout-advisory
 * announcement naming manual recovery (and a `preserved` settlement's
 * recorded outcome, review F-12). At the closeout-advisory cap the
 * abandonment is still applied but reported as unannounced (review F-4).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	abandonUnclaimableCoderSettlements,
	CODER_SETTLEMENT_ABANDON_TTL_MS,
	CODER_SETTLEMENT_ABANDONED_REASON,
	findByCorrelationId,
	MAX_BACKGROUND_ADVISORY_CHARS,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { resetSwarmState } from '../../../src/state';
import { freezeClock } from '../../helpers/test-clock.js';
import {
	DAY_MS,
	fullCloseoutAdvisoryList,
	injectSettlement,
	NOW_4128,
	patchRecord,
	settlementFor,
} from './_checkpoint-compaction-unblock-4128-helpers';
import {
	deliverZ43Completion,
	recordZ43Delegation,
	seedTerminalRecordWithPendingCloseout,
	Z43_PARENT,
	type Z43Fixture,
} from './_terminal-closeout-redrive-z43-helpers';

const OLD = NOW_4128 - CODER_SETTLEMENT_ABANDON_TTL_MS - DAY_MS;
const announcementId = (cid: string) => `bgc1:settlement-abandoned:${cid}`;

describe('#4128 — unclaimable coder settlement abandonment', () => {
	let fixtures: Array<() => void>;
	let restoreClock: () => void;

	beforeEach(() => {
		restoreClock = freezeClock({ fixedNow: NOW_4128 });
		resetSwarmState();
		resetStartupLedgerCheck();
		fixtures = [];
	});

	afterEach(() => {
		restoreClock();
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		for (const cleanup of fixtures) cleanup();
	});

	async function seed(prefix: string, siblings: string[] = []) {
		const fx = await seedTerminalRecordWithPendingCloseout(prefix);
		fixtures.push(fx.cleanup);
		for (const cid of siblings) {
			await recordZ43Delegation(fx.dir, cid, fx.generation);
			await deliverZ43Completion(fx.observer, cid);
		}
		return fx;
	}

	function announcementOf(fx: Z43Fixture, cid: string) {
		return findByCorrelationId(fx.dir, cid)?.closeoutAdvisories?.find(
			(entry) => entry.eventId === announcementId(cid),
		);
	}

	test('a preserved settlement is abandoned; the announcement carries its recorded outcome', async () => {
		const fx = await seed('settle');
		const cid = fx.correlationId;
		injectSettlement(
			fx,
			cid,
			'stale',
			settlementFor(
				fx,
				cid,
				'preserved',
				OLD,
				'shared-root attribution failed',
			),
		);
		const before = findByCorrelationId(fx.dir, cid);
		if (!before) throw new Error('seed failed');

		const outcome = await abandonUnclaimableCoderSettlements(fx.dir, {});
		expect(outcome).toMatchObject({
			abandoned: 1,
			announced: 1,
			unannounced: 0,
			correlationIds: [cid],
			announcedCorrelationIds: [cid],
		});
		const after = findByCorrelationId(fx.dir, cid);
		expect(after?.coderSettlement).toBeUndefined();
		// Review F-3: the record keeps its pre-disposal age.
		expect(after?.updatedAt).toBe(before.updatedAt + 1);
		const message = announcementOf(fx, cid)?.message ?? '';
		expect(message.startsWith(CODER_SETTLEMENT_ABANDONED_REASON)).toBe(true);
		expect(message).toContain(cid);
		expect(message).toContain('settlement state preserved');
		// Review F-12: the attribution-failure outcome survives the abandonment.
		expect(message).toContain(
			'outcome shared-root/failed: shared-root attribution failed',
		);
		expect(announcementOf(fx, cid)?.parentSessionId).toBe(Z43_PARENT);
	});

	test('a long preserved reason stays within the advisory message bound', async () => {
		const fx = await seed('long');
		const cid = fx.correlationId;
		injectSettlement(
			fx,
			cid,
			'stale',
			settlementFor(fx, cid, 'preserved', OLD, 'r'.repeat(2_000)),
		);
		const outcome = await abandonUnclaimableCoderSettlements(fx.dir, {});
		expect(outcome.announced).toBe(1);
		const message = announcementOf(fx, cid)?.message ?? '';
		expect(message.length).toBeGreaterThan(2_000);
		expect(message.length).toBeLessThanOrEqual(MAX_BACKGROUND_ADVISORY_CHARS);
	});

	test('pending settlements on error and cancelled records are abandoned', async () => {
		const errored = 'ses_z43_err';
		const cancelled = 'ses_z43_cnl';
		const fx = await seed('errcnl', [errored, cancelled]);
		injectSettlement(
			fx,
			errored,
			'error',
			settlementFor(fx, errored, 'pending', OLD),
		);
		injectSettlement(
			fx,
			cancelled,
			'cancelled',
			settlementFor(fx, cancelled, 'pending', OLD),
		);

		const outcome = await abandonUnclaimableCoderSettlements(fx.dir, {});
		expect([...outcome.correlationIds].sort()).toEqual(
			[cancelled, errored].sort(),
		);
		for (const cid of [errored, cancelled]) {
			expect(findByCorrelationId(fx.dir, cid)?.coderSettlement).toBeUndefined();
			expect(announcementOf(fx, cid)?.message).toContain(
				'settlement state pending',
			);
		}
	});

	test('the TTL boundary: exactly ttl untouched abandons, ttl - 1 ms does not', async () => {
		const younger = 'ses_z43_ttl_settle_younger';
		const fx = await seed('ttlsettle', [younger]);
		const ttlMs = 5_000;
		injectSettlement(
			fx,
			fx.correlationId,
			'stale',
			settlementFor(fx, fx.correlationId, 'pending', NOW_4128 - ttlMs),
		);
		injectSettlement(
			fx,
			younger,
			'stale',
			settlementFor(fx, younger, 'pending', NOW_4128 - ttlMs + 1),
		);

		const outcome = await abandonUnclaimableCoderSettlements(fx.dir, {
			now: NOW_4128,
			ttlMs,
		});
		expect(outcome.correlationIds).toEqual([fx.correlationId]);
		expect(findByCorrelationId(fx.dir, younger)?.coderSettlement).toBeDefined();
	});

	test('holds: completed, fresh, worktree owner, legacy transfer, settled, and non-terminal records', async () => {
		const fresh = 'ses_z43_hold_fresh';
		const owner = 'ses_z43_hold_wt';
		const legacy = 'ses_z43_hold_leg';
		const settled = 'ses_z43_hold_settled';
		const running = 'ses_z43_hold_running';
		const fx = await seed('hold', [fresh, owner, legacy, settled]);
		await recordZ43Delegation(fx.dir, running, fx.generation);
		const completed = fx.correlationId;
		injectSettlement(
			fx,
			completed,
			'completed',
			settlementFor(fx, completed, 'preserved', OLD),
		);
		injectSettlement(
			fx,
			fresh,
			'stale',
			settlementFor(fx, fresh, 'pending', NOW_4128 - DAY_MS),
		);
		for (const cid of [owner, legacy]) {
			injectSettlement(
				fx,
				cid,
				'stale',
				settlementFor(fx, cid, 'pending', OLD),
			);
		}
		injectSettlement(fx, settled, 'stale', {
			...settlementFor(fx, settled, 'preserved', OLD),
			state: 'settled',
		});
		patchRecord(fx, running, {
			coderSettlement: settlementFor(fx, running, 'pending', OLD),
		});
		patchRecord(fx, owner, {
			worktree: {
				callID: `call-${owner}`,
				parentSessionId: Z43_PARENT,
				taskId: owner,
				planTaskId: '1.1',
				worktreePath: '/tmp/opencode/wt-holder',
				branchName: 'wt-holder',
				worktreeId: `wt-${owner}`,
				worktreeSessionId: owner,
				mergeStrategy: 'merge',
				laneIndex: 0,
				worktreeDir: null,
			},
		});
		patchRecord(fx, legacy, {
			legacyCoderSettlementTransfer: {
				taskId: '1.1',
				transitionId: `coder:call-${legacy}`,
				updatedAt: OLD,
			},
		});

		const outcome = await abandonUnclaimableCoderSettlements(fx.dir, {});
		expect(outcome.abandoned).toBe(0);
		for (const cid of [completed, fresh, owner, legacy, settled, running]) {
			expect(findByCorrelationId(fx.dir, cid)?.coderSettlement).toBeDefined();
		}
	});

	test('review F-4: at the cap the settlement is abandoned but reported as unannounced', async () => {
		const longParent = 'ses_z43_longparent';
		const fx = await seed('capsettle', [longParent]);
		const cid = fx.correlationId;
		injectSettlement(fx, cid, 'stale', settlementFor(fx, cid, 'pending', OLD));
		patchRecord(fx, cid, { closeoutAdvisories: fullCloseoutAdvisoryList(OLD) });
		// The announcement would not validate (parentSessionId over the
		// advisory schema's 256-char bound; the record schema has none).
		injectSettlement(
			fx,
			longParent,
			'stale',
			settlementFor(fx, longParent, 'pending', OLD),
		);
		patchRecord(fx, longParent, { parentSessionId: 'p'.repeat(300) });

		const outcome = await abandonUnclaimableCoderSettlements(fx.dir, {});
		expect(outcome).toMatchObject({
			abandoned: 2,
			announced: 0,
			unannounced: 2,
		});
		expect([...outcome.unannouncedCorrelationIds].sort()).toEqual(
			[cid, longParent].sort(),
		);
		const capped = findByCorrelationId(fx.dir, cid);
		expect(capped?.coderSettlement).toBeUndefined();
		expect(capped?.closeoutAdvisories?.map((e) => e.message)).toEqual([
			'cap-1',
			'cap-2',
			'cap-3',
			'cap-4',
		]);
		const long = findByCorrelationId(fx.dir, longParent);
		expect(long?.coderSettlement).toBeUndefined();
		expect(announcementOf(fx, longParent)).toBeUndefined();
	});
});
