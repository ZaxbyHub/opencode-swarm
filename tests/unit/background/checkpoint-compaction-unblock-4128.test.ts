/**
 * #4128 regression (checkpoint compaction unblock, consumer field evidence
 * 2026-11-30..12-10): every one of 439 ledger records stayed checkpoint-live
 * through a pending `advisoryInbox` slot (plus a small unclaimable-settlement
 * tail), so the serialized checkpoint stayed over its byte budget and
 * compaction skipped forever (`lastUncertainty` since 2026-11-30,
 * `closedSummaries: 0`). The maintenance liveness-expiry phase gives both
 * reasons a bounded, visible disposition:
 *
 * 1. STALE ADVISORY SLOT: pending beyond STALE_TERMINAL_ADVISORY_TTL_MS with
 *    no live delivery lease → the body is rehomed into the bounded
 *    `closeoutAdvisories` list (still deliverable, dedupe by eventId, cap 4)
 *    and the slot is cleared, so `isCheckpointLiveRecord` releases the
 *    record.
 * 2. UNCLAIMABLE SETTLEMENT: a coder settlement on a record that left the
 *    live completion pipeline (stale/error/cancelled/consumed — never
 *    `completed`, where the F-001 hold keeps the pipeline claimable and
 *    `isActiveCoderOwner` holds liveness anyway), worktree-less, no pending
 *    legacy transfer, untouched for the whole TTL → the settlement is
 *    dropped with a durable closeout-advisory announcement naming manual
 *    recovery.
 *
 * The AC3 over-budget end-to-end (compaction completes, closedSummaries
 * grows) lives in checkpoint-compaction-unblock-4128-ac3.test.ts.
 *
 * Falsification (git-stash): without the fix these tests cannot load (the
 * store API is new); with only expireStaleTerminalAdvisories reverted, the
 * advisory tests are red; with only abandonUnclaimableCoderSettlements
 * reverted, the settlement tests are red.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readDelegationHealthArtifact } from '../../../src/background/delegation-health';
import {
	abandonUnclaimableCoderSettlements,
	type BackgroundDelegationRecord,
	CODER_SETTLEMENT_ABANDONED_REASON,
	expireStaleTerminalAdvisories,
	findByCorrelationId,
	maintainBackgroundDelegations,
	preparePendingBackgroundAdvisories,
	putPendingBackgroundAdvisory,
	TERMINAL_ADVISORY_EXPIRED_REASON,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { resetSwarmState } from '../../../src/state';
import { freezeClock } from '../../helpers/test-clock';
import {
	deliverZ43Completion,
	overwriteRecordPayload,
	recordZ43Delegation,
	seedTerminalRecordWithPendingCloseout,
	Z43_PARENT,
	type Z43Fixture,
} from './_terminal-closeout-redrive-z43-helpers';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Frozen reference (issue #2094): deterministic seed ages, no real clock. */
const FROZEN_NOW = 1_755_000_000_000;

/**
 * Let the completion observer's async continuations drain before injecting
 * field shapes: a late consumption flip (written from the observer's
 * pre-injection snapshot) would otherwise clobber the injection — the
 * coordination row is last-transition-wins.
 */
async function drainObserver(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 150));
}

/** Drop the closeout journal so the recovery-set machinery stays out of the way. */
function dropCloseout(fx: Z43Fixture, cid: string): void {
	const record = findByCorrelationId(fx.dir, cid);
	if (!record) throw new Error('dropCloseout: record missing');
	const { closeout: _closeout, ...rest } = record;
	overwriteRecordPayload(fx.dir, cid, {
		...rest,
		updatedAt: record.updatedAt + 1,
	});
}

/** A schema-valid preserved settlement (the claim-first-flip field shape). */
function preservedSettlement(fx: Z43Fixture, cid: string, updatedAt: number) {
	const record = findByCorrelationId(fx.dir, cid);
	if (!record?.workspace)
		throw new Error('settlement seed: no workspace snapshot');
	return {
		state: 'preserved' as const,
		provenance: {
			correlationId: cid,
			parentSessionId: Z43_PARENT,
			callID: `call-${cid}`,
			planTaskId: '1.1',
			baseline: record.workspace,
			worktree: null,
		},
		operationId: `op-${cid}`,
		observedFiles: null,
		outcome: { kind: 'shared-root' as const, result: 'failed' as const },
		updatedAt,
	};
}

function injectSettlement(
	fx: Z43Fixture,
	cid: string,
	status: BackgroundDelegationRecord['status'],
	updatedAt: number,
): void {
	const record = findByCorrelationId(fx.dir, cid);
	if (!record) throw new Error('injectSettlement: record missing');
	overwriteRecordPayload(fx.dir, cid, {
		...record,
		status,
		coderSettlement: preservedSettlement(fx, cid, updatedAt),
		updatedAt: record.updatedAt + 2,
	});
}

describe('#4128 — checkpoint compaction unblock (liveness expiry)', () => {
	let fixtures: Array<() => void>;
	let restoreClock: (() => void) | null = null;

	beforeEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		restoreClock = freezeClock({ fixedNow: FROZEN_NOW });
		fixtures = [];
	});

	afterEach(() => {
		restoreClock?.();
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		for (const cleanup of fixtures) cleanup();
	});

	test('a stale pending advisory slot is cleared and its body rehomed (still deliverable)', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('adv');
		fixtures.push(fx.cleanup);
		dropCloseout(fx, fx.correlationId);
		const before = findByCorrelationId(fx.dir, fx.correlationId);
		if (!before?.terminalResult) throw new Error('seed failed: no terminal');
		const advisory = await putPendingBackgroundAdvisory(
			fx.dir,
			fx.correlationId,
			{
				eventId: before.terminalResult.eventId,
				parentSessionId: Z43_PARENT,
				message: '[BACKGROUND COMPLETION] reviewer task 1.1 completed.',
				createdAt: Date.now() - 8 * DAY_MS,
			},
		);
		expect(advisory?.state).toBe('pending');

		const outcome = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(outcome.expired).toBe(1);
		expect(outcome.rehomed).toBe(1);
		expect(outcome.droppedAtCap).toBe(0);
		expect(outcome.correlationIds).toContain(fx.correlationId);

		const after = findByCorrelationId(fx.dir, fx.correlationId);
		expect(after?.advisoryInbox).toBeUndefined();
		// The seed's observer already established the terminal's own closeout
		// advisory; the expiry adds exactly one rehomed entry for the expired
		// slot — find it by eventId, do not assume list position.
		const rehomedEntry = after?.closeoutAdvisories?.find(
			(entry) => entry.eventId === before.terminalResult.eventId,
		);
		expect(rehomedEntry?.state).toBe('pending');
		expect(rehomedEntry?.message).toContain('reviewer task 1.1 completed');

		// The rehomed body is still deliverable: the prepare pass leases one
		// entry per transaction, so subsequent turns (distinct preparation
		// ids) drain the remaining entries — the rehomed advisory must be
		// among them for the same parent.
		const leasedAll: string[] = [];
		for (let i = 0; i < 6; i++) {
			const batch = await preparePendingBackgroundAdvisories(
				fx.dir,
				Z43_PARENT,
				{
					preparationId: `prep-${i}`,
				},
			);
			if (batch.length === 0) break;
			for (const entry of batch) leasedAll.push(entry.message);
		}
		expect(leasedAll.some((m) => m.includes('reviewer task 1.1'))).toBe(true);

		// Idempotent: nothing left to expire, no further appends.
		const again = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(again.expired).toBe(0);
	});

	test('a live delivery lease and a fresh advisory are never expired', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('lease');
		fixtures.push(fx.cleanup);
		const cid2 = 'ses_z43_lease2';
		await recordZ43Delegation(fx.dir, cid2, fx.generation);
		await deliverZ43Completion(fx.observer, cid2);
		for (const cid of [fx.correlationId, cid2]) {
			dropCloseout(fx, cid);
			const record = findByCorrelationId(fx.dir, cid);
			if (!record?.terminalResult) throw new Error(`seed failed for ${cid}`);
			await putPendingBackgroundAdvisory(fx.dir, cid, {
				eventId: record.terminalResult.eventId,
				parentSessionId: Z43_PARENT,
				message: 'advisory-body',
				createdAt: Date.now() - 8 * DAY_MS,
			});
		}
		// Record 1: live preparation lease. Record 2: fresh advisory.
		const leased = findByCorrelationId(fx.dir, fx.correlationId);
		if (!leased?.advisoryInbox) throw new Error('lease seed failed');
		overwriteRecordPayload(fx.dir, fx.correlationId, {
			...leased,
			advisoryInbox: {
				...leased.advisoryInbox,
				preparation: {
					id: 'prep-live',
					preparedAt: Date.now(),
					leaseExpiresAt: Date.now() + 60_000,
				},
			},
			updatedAt: leased.updatedAt + 1,
		});
		const fresh = findByCorrelationId(fx.dir, cid2);
		if (!fresh?.advisoryInbox) throw new Error('fresh seed failed');
		overwriteRecordPayload(fx.dir, cid2, {
			...fresh,
			advisoryInbox: { ...fresh.advisoryInbox, createdAt: Date.now() },
			updatedAt: fresh.updatedAt + 1,
		});

		const outcome = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(outcome.expired).toBe(0);
		expect(
			findByCorrelationId(fx.dir, fx.correlationId)?.advisoryInbox?.state,
		).toBe('pending');
		expect(findByCorrelationId(fx.dir, cid2)?.advisoryInbox?.state).toBe(
			'pending',
		);
	});

	test('the cap-4 case drops the slot without a fifth list entry', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('cap');
		fixtures.push(fx.cleanup);
		dropCloseout(fx, fx.correlationId);
		const record = findByCorrelationId(fx.dir, fx.correlationId);
		if (!record?.terminalResult) throw new Error('seed failed');
		await putPendingBackgroundAdvisory(fx.dir, fx.correlationId, {
			eventId: record.terminalResult.eventId,
			parentSessionId: Z43_PARENT,
			message: 'stale-advisory-body',
			createdAt: Date.now() - 8 * DAY_MS,
		});
		const seeded = findByCorrelationId(fx.dir, fx.correlationId);
		if (!seeded?.advisoryInbox) throw new Error('advisory seed failed');
		overwriteRecordPayload(fx.dir, fx.correlationId, {
			...seeded,
			closeoutAdvisories: [1, 2, 3, 4].map((i) => ({
				eventId: `bgc1:cap-${i}`,
				parentSessionId: Z43_PARENT,
				state: 'pending' as const,
				message: `cap-${i}`,
				createdAt: Date.now() - 9 * DAY_MS,
			})),
			updatedAt: seeded.updatedAt + 1,
		});

		const outcome = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(outcome.expired).toBe(1);
		expect(outcome.rehomed).toBe(0);
		expect(outcome.droppedAtCap).toBe(1);
		const after = findByCorrelationId(fx.dir, fx.correlationId);
		expect(after?.advisoryInbox).toBeUndefined();
		expect(after?.closeoutAdvisories?.length).toBe(4);
	});

	test('an already-rehomed eventId is not duplicated', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('dedup');
		fixtures.push(fx.cleanup);
		dropCloseout(fx, fx.correlationId);
		const record = findByCorrelationId(fx.dir, fx.correlationId);
		if (!record?.terminalResult) throw new Error('seed failed');
		const eventId = record.terminalResult.eventId;
		await putPendingBackgroundAdvisory(fx.dir, fx.correlationId, {
			eventId,
			parentSessionId: Z43_PARENT,
			message: 'same-body',
			createdAt: Date.now() - 8 * DAY_MS,
		});
		const seeded = findByCorrelationId(fx.dir, fx.correlationId);
		if (!seeded?.advisoryInbox) throw new Error('advisory seed failed');
		overwriteRecordPayload(fx.dir, fx.correlationId, {
			...seeded,
			closeoutAdvisories: [
				{
					eventId,
					parentSessionId: Z43_PARENT,
					state: 'pending' as const,
					message: 'same-body',
					createdAt: Date.now() - 9 * DAY_MS,
				},
			],
			updatedAt: seeded.updatedAt + 1,
		});

		const outcome = await expireStaleTerminalAdvisories(fx.dir, {});
		expect(outcome.expired).toBe(1);
		expect(outcome.rehomed).toBe(1);
		const after = findByCorrelationId(fx.dir, fx.correlationId);
		expect(after?.advisoryInbox).toBeUndefined();
		expect(after?.closeoutAdvisories?.length).toBe(1);
	});

	test('an unclaimable preserved settlement is abandoned with a visible announcement', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('settle');
		fixtures.push(fx.cleanup);
		await drainObserver();
		dropCloseout(fx, fx.correlationId);
		injectSettlement(fx, fx.correlationId, 'stale', Date.now() - 8 * DAY_MS);
		const seeded = findByCorrelationId(fx.dir, fx.correlationId);
		if (!seeded?.coderSettlement)
			throw new Error('settlement seed lost (race)');

		const outcome = await abandonUnclaimableCoderSettlements(fx.dir, {});
		expect(outcome.abandoned).toBe(1);
		expect(outcome.correlationIds).toContain(fx.correlationId);

		const after = findByCorrelationId(fx.dir, fx.correlationId);
		expect(after?.coderSettlement).toBeUndefined();
		const announcement = after?.closeoutAdvisories?.find(
			(entry) =>
				entry.eventId === `bgc1:settlement-abandoned:${fx.correlationId}`,
		);
		expect(announcement?.message).toBe(CODER_SETTLEMENT_ABANDONED_REASON);
	});

	test('the F-001 hold keeps completed records, fresh settlements, worktree owners, and pending legacy transfers', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('hold');
		fixtures.push(fx.cleanup);
		const completed = fx.correlationId;
		const fresh = 'ses_z43_hold_fresh';
		const owner = 'ses_z43_hold_wt';
		const legacy = 'ses_z43_hold_leg';
		for (const cid of [fresh, owner, legacy]) {
			await recordZ43Delegation(fx.dir, cid, fx.generation);
			await deliverZ43Completion(fx.observer, cid);
			dropCloseout(fx, cid);
		}
		await drainObserver();
		dropCloseout(fx, completed);
		injectSettlement(fx, completed, 'completed', Date.now() - 8 * DAY_MS);
		injectSettlement(fx, fresh, 'stale', Date.now() - 1 * DAY_MS);
		injectSettlement(fx, owner, 'stale', Date.now() - 8 * DAY_MS);
		injectSettlement(fx, legacy, 'stale', Date.now() - 8 * DAY_MS);
		// The injections must survive the drained observer (seed verification
		// fails loudly on any residual race instead of rotting the asserts).
		for (const cid of [completed, fresh, owner, legacy]) {
			const check = findByCorrelationId(fx.dir, cid);
			if (!check?.coderSettlement)
				throw new Error(`settlement seed lost for ${cid}`);
		}
		const ownerRecord = findByCorrelationId(fx.dir, owner);
		if (!ownerRecord) throw new Error('owner seed failed');
		overwriteRecordPayload(fx.dir, owner, {
			...ownerRecord,
			worktree: {
				callID: `call-${owner}`,
				parentSessionId: Z43_PARENT,
				taskId: owner,
				planTaskId: '1.1',
				worktreePath: '/tmp/opencode/wt-holder',
				branchName: 'wt-holder',
				worktreeId: `wt-${owner}`,
				worktreeSessionId: owner,
				mergeStrategy: 'merge' as const,
				laneIndex: 0,
				worktreeDir: null,
			},
			updatedAt: ownerRecord.updatedAt + 3,
		});
		const legacyRecord = findByCorrelationId(fx.dir, legacy);
		if (!legacyRecord) throw new Error('legacy seed failed');
		overwriteRecordPayload(fx.dir, legacy, {
			...legacyRecord,
			legacyCoderSettlementTransfer: {
				taskId: '1.1',
				transitionId: `coder:call-${legacy}`,
				updatedAt: legacyRecord.updatedAt + 3,
			},
			updatedAt: legacyRecord.updatedAt + 3,
		});

		const outcome = await abandonUnclaimableCoderSettlements(fx.dir, {});
		expect(outcome.abandoned).toBe(0);
		for (const cid of [completed, fresh, owner, legacy]) {
			expect(findByCorrelationId(fx.dir, cid)?.coderSettlement).toBeDefined();
		}
	});

	test('the maintenance pass counts both give-ups and records the new fact kinds', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('pass');
		fixtures.push(fx.cleanup);
		const advisoryCid = fx.correlationId;
		const settlementCid = 'ses_z43_pass_settle';
		await recordZ43Delegation(fx.dir, settlementCid, fx.generation);
		await deliverZ43Completion(fx.observer, settlementCid);
		for (const cid of [advisoryCid, settlementCid]) {
			dropCloseout(fx, cid);
		}
		const record = findByCorrelationId(fx.dir, advisoryCid);
		if (!record?.terminalResult) throw new Error('seed failed');
		await putPendingBackgroundAdvisory(fx.dir, advisoryCid, {
			eventId: record.terminalResult.eventId,
			parentSessionId: Z43_PARENT,
			message: 'pass-advisory-body',
			createdAt: Date.now() - 8 * DAY_MS,
		});
		injectSettlement(fx, settlementCid, 'stale', Date.now() - 8 * DAY_MS);

		const result = await maintainBackgroundDelegations(fx.dir, {
			reason: 'test-4128',
		});
		expect(result.status).toBe('ok');
		expect(result.expiredTerminalAdvisories).toBe(1);
		expect(result.abandonedSettlements).toBe(1);

		const health = readDelegationHealthArtifact(fx.dir);
		const kinds = health?.maintenance?.facts.map((fact) => fact.kind) ?? [];
		expect(kinds).toContain('advisory-expired');
		expect(kinds).toContain('settlement-abandoned');
		const advisoryFact = health?.maintenance?.facts.find(
			(fact) => fact.kind === 'advisory-expired',
		);
		expect(advisoryFact?.reason).toBe(TERMINAL_ADVISORY_EXPIRED_REASON);
		expect(advisoryFact?.correlationId).toBe(advisoryCid);
	});
});
