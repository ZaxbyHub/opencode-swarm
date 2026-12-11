/**
 * #4128 — the liveness-expiry phases' fail-open branches and the
 * maintenance-pass wiring:
 *
 * - review F-6/F-11: a give-up append that throws on one record never blocks
 *   the others, and a failed append does not occupy a batch slot; a record
 *   whose give-up would not validate is filtered BEFORE the batch is cut
 *   (no head-of-line starvation); a store-level throw is contained and the
 *   pass reports nothing done. Driven through the `_internals`
 *   `livenessExpiryStore` seam (restored in afterEach), never mock.module.
 * - review F-10: the maintenance pass records ONE summary fact per non-empty
 *   disposition per phase (count + capped ids in the reason), with distinct
 *   reasons for the at-cap dispositions (review F-4/F-5).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	MAX_MAINTENANCE_FACTS,
	readDelegationHealthArtifact,
} from '../../../src/background/delegation-health';
import {
	_internals,
	CODER_SETTLEMENT_ABANDONED_REASON,
	expireStaleTerminalAdvisories,
	findByCorrelationId,
	maintainBackgroundDelegations,
	STALE_TERMINAL_ADVISORY_TTL_MS,
	TERMINAL_ADVISORY_DROPPED_AT_CAP_REASON,
	TERMINAL_ADVISORY_EXPIRED_REASON,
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
	seedAdvisory,
	settleCloseoutJournal,
	settlementFor,
} from './_checkpoint-compaction-unblock-4128-helpers';
import {
	deliverZ43Completion,
	recordZ43Delegation,
	seedTerminalRecordWithPendingCloseout,
	type Z43Fixture,
} from './_terminal-closeout-redrive-z43-helpers';

const STALE_AT = NOW_4128 - STALE_TERMINAL_ADVISORY_TTL_MS - DAY_MS;
const realStore = { ..._internals.livenessExpiryStore };

describe('#4128 — liveness expiry fail-open branches and maintenance facts', () => {
	let fixtures: Array<() => void>;
	let restoreClock: () => void;

	beforeEach(() => {
		restoreClock = freezeClock({ fixedNow: NOW_4128 });
		resetSwarmState();
		resetStartupLedgerCheck();
		fixtures = [];
	});

	afterEach(() => {
		_internals.livenessExpiryStore.beforeAppend = realStore.beforeAppend;
		_internals.livenessExpiryStore.isValid = realStore.isValid;
		restoreClock();
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		for (const cleanup of fixtures) cleanup();
	});

	/**
	 * N stale advisory records (the seed plus siblings), journals settled.
	 * Every delegation (including `plain` ones that get no slot) is recorded
	 * BEFORE any slot is seeded: a completion delivery runs the observer's own
	 * maintenance pass, which would already dispose of stale slots.
	 */
	async function seedStale(
		prefix: string,
		extra: string[],
		plain: string[] = [],
	) {
		const fx = await seedTerminalRecordWithPendingCloseout(prefix);
		fixtures.push(fx.cleanup);
		for (const cid of [...extra, ...plain]) {
			await recordZ43Delegation(fx.dir, cid, fx.generation);
			await deliverZ43Completion(fx.observer, cid);
		}
		const all = [fx.correlationId, ...extra];
		for (const cid of all) {
			settleCloseoutJournal(fx, cid);
			await seedAdvisory(fx, cid, `body-${cid}`, STALE_AT);
		}
		return { fx, all };
	}

	const pending = (fx: Z43Fixture, cid: string) =>
		findByCorrelationId(fx.dir, cid)?.advisoryInbox?.state;

	test('an append that throws on one record blocks neither the others nor the batch', async () => {
		const { fx, all } = await seedStale('appendfail', ['ses_z43_af_2']);
		// The FIRST attempted append throws (whichever record the store
		// yields first), so the failure always precedes the healthy record.
		let failing: string | null = null;
		_internals.livenessExpiryStore.beforeAppend = (record) => {
			if (failing === null || failing === record.correlationId) {
				failing = record.correlationId;
				throw new Error('disk full');
			}
		};

		// maxRecords 1: the failed append must not consume the only slot.
		const outcome = await expireStaleTerminalAdvisories(fx.dir, {
			maxRecords: 1,
		});
		if (failing === null) throw new Error('no append was attempted');
		const healthy = all.find((cid) => cid !== failing);
		expect(outcome).toMatchObject({
			expired: 1,
			appendFailures: 1,
			correlationIds: [healthy],
		});
		expect(pending(fx, failing)).toBe('pending');
		expect(pending(fx, healthy ?? '')).toBeUndefined();

		// The store recovers: the next pass disposes of the failed record.
		_internals.livenessExpiryStore.beforeAppend = realStore.beforeAppend;
		const retry = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(retry.correlationIds).toEqual([failing]);
	});

	test('a record whose give-up would not validate never pins the batch (counted once)', async () => {
		const { fx, all } = await seedStale('invalid', ['ses_z43_inv_2']);
		const [invalid, healthy] = all;
		_internals.livenessExpiryStore.isValid = (record) =>
			record.correlationId !== invalid && realStore.isValid(record);

		for (let pass = 0; pass < 2; pass++) {
			const outcome = await expireStaleTerminalAdvisories(fx.dir, {
				maxRecords: 1,
			});
			expect(outcome.skippedInvalid).toBe(1);
			expect(outcome.correlationIds).toEqual(pass === 0 ? [healthy] : []);
		}
		expect(pending(fx, invalid)).toBe('pending');
	});

	test('a store-level throw is contained: nothing disposed, the maintenance pass still ok', async () => {
		const { fx, all } = await seedStale('outer', []);
		_internals.livenessExpiryStore.isValid = () => {
			throw new Error('store exploded');
		};
		const outcome = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(outcome).toMatchObject({ expired: 0, correlationIds: [] });

		const pass = await maintainBackgroundDelegations(fx.dir, {
			reason: 'test-4128-outer',
		});
		expect(pass.status).toBe('ok');
		expect(pass.expiredTerminalAdvisories).toBeUndefined();
		expect(pass.abandonedSettlements).toBeUndefined();
		expect(pending(fx, all[0])).toBe('pending');
	});

	test('the maintenance pass counts the give-ups and records ONE summary fact per disposition', async () => {
		const settle = 'ses_z43_pass_settle';
		const capped = 'ses_z43_pass_cap';
		const { fx, all } = await seedStale(
			'pass',
			['ses_z43_pass_2', 'ses_z43_pass_3', capped],
			[settle],
		);
		patchRecord(fx, capped, {
			closeoutAdvisories: fullCloseoutAdvisoryList(STALE_AT),
		});
		injectSettlement(
			fx,
			settle,
			'stale',
			settlementFor(fx, settle, 'pending', STALE_AT),
		);
		const rehomed = all.filter((cid) => cid !== capped);

		const result = await maintainBackgroundDelegations(fx.dir, {
			reason: 'test-4128',
		});
		expect(result.status).toBe('ok');
		expect(result.expiredTerminalAdvisories).toBe(4);
		expect(result.abandonedSettlements).toBe(1);

		const facts = readDelegationHealthArtifact(fx.dir)?.maintenance?.facts;
		if (!facts) throw new Error('maintenance facts missing');
		expect(facts.length).toBeLessThanOrEqual(MAX_MAINTENANCE_FACTS);
		const giveUps = facts.filter(
			(fact) =>
				fact.kind === 'advisory-expired' ||
				fact.kind === 'settlement-abandoned',
		);
		expect(giveUps).toHaveLength(3);
		const byReason = (prefix: string) =>
			giveUps.filter((fact) => fact.reason.startsWith(prefix));
		const [expiredFact] = byReason(TERMINAL_ADVISORY_EXPIRED_REASON);
		expect(expiredFact?.kind).toBe('advisory-expired');
		expect(expiredFact?.reason).toContain(`[${rehomed.length} this pass: `);
		for (const cid of rehomed) expect(expiredFact?.reason).toContain(cid);
		expect(rehomed).toContain(expiredFact?.correlationId ?? '');
		const [capFact] = byReason(TERMINAL_ADVISORY_DROPPED_AT_CAP_REASON);
		expect(capFact?.correlationId).toBe(capped);
		expect(capFact?.reason).toContain('[1 this pass: ');
		const [settleFact] = byReason(CODER_SETTLEMENT_ABANDONED_REASON);
		expect(settleFact?.kind).toBe('settlement-abandoned');
		expect(settleFact?.correlationId).toBe(settle);
	});
});
