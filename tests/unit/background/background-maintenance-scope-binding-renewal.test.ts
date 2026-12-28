/**
 * Dispatch-liveness scope-binding renewal — field class 2.23 / 3.18
 * (2026-11-25 / 2026-11-28).
 *
 * A delegated coder round's claimed binding carries a hard wall-clock TTL
 * that only verified in-scope FILE mutations re-arm (scope-lease-renewal).
 * A verification phase that legitimately performs none for longer than the
 * TTL — strict serial test runs, replays, background shells — let the
 * binding lapse MID-ROUND: the next write/shell was refused with
 * SCOPE_BINDING_EXPIRED. The delegation maintenance pass now re-arms the
 * claimed binding of the exact still-running launch it renews, outside the
 * store locks, best-effort: the binding TTL and the authorization gate's
 * bounded idle-revival (#2271) remain the authority.
 *
 * This file pins the core path on the AUTHORITATIVE row (PR #3971 review
 * FB-005: the clock both layers read is advanced) plus the identity and
 * liveness refusals of the helper. Fence regressions (revocation wins,
 * committed write, running launch, child activity) live in
 * background-maintenance-scope-binding-renewal-fences.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as path from 'node:path';
import {
	_noteChildSessionEventAtForTesting,
	_resetChildActivityForTesting,
} from '../../../src/background/child-activity';
import {
	maintainBackgroundDelegations,
	scanBackgroundCoderReservationsForAdmission,
} from '../../../src/background/pending-delegations';
import type { Plan } from '../../../src/config/plan-schema';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import {
	clearScopeBindings,
	MAX_SCOPE_BINDING_AGE_MS,
} from '../../../src/scope/scope-binding';
import {
	flushScopeBindingMaintenance,
	renewClaimedScopeBindingForDelegation,
	resolveAuthorizedScopeBindingDetailed,
} from '../../../src/scope/scope-persistence';
import { lockfile } from '../../../src/utils/safe-lockfile';
import { safeRmRecursive } from '../../helpers/safe-test-dir.js';
import {
	authoritativeRow,
	CALL,
	CHILD,
	createClock,
	MINUTE,
	makeProject,
	NOW,
	patchDurableBinding,
	renewalReasons,
	seedClaimedBinding,
	seedLiveRound,
	seedPendingRecord,
	TASK,
} from './scope-binding-renewal-fixtures';

const STALE_TIMEOUT_MS = 30 * MINUTE;

describe('dispatch-liveness scope-binding renewal (field class 2.23/3.18)', () => {
	let dir = '';
	let plan: Plan;
	const clock = createClock();

	/** Advance BOTH layers' clock, record child activity there, maintain. */
	async function maintainAt(at: number) {
		clock.set(at);
		_noteChildSessionEventAtForTesting(CHILD, 'event', at);
		return maintainBackgroundDelegations(dir, {
			staleTimeoutMs: STALE_TIMEOUT_MS,
		});
	}

	beforeEach(() => {
		clock.set(NOW);
		_resetChildActivityForTesting();
		({ dir, plan } = makeProject());
	});

	afterEach(() => {
		clearScopeBindings();
		_resetChildActivityForTesting();
		clock.restore();
		closeAllProjectDbs();
		safeRmRecursive(dir);
	});

	it('moves the authoritative row deadline past the original one for a live round (FB-005)', async () => {
		const claimed = await seedClaimedBinding(dir, plan);
		const reservationId = await seedLiveRound(dir);
		await seedPendingRecord(dir, reservationId);
		const originalDeadline = claimed.expiresAt;
		// Mid-verification, 20 min in: reservation lease (15 min) expired, no
		// file mutations, child events still flowing.
		const renewalAt = NOW + 20 * MINUTE;
		const result = await maintainAt(renewalAt);
		expect(result.status).toBe('ok');
		expect(result.renewed).toEqual([{ reservationId, generation: 1 }]);

		const row = authoritativeRow(dir, claimed.generationId);
		expect(row).not.toBeNull();
		expect(row?.generationId).toBe(claimed.generationId);
		expect(row?.revision).toBe(claimed.revision + 1);
		expect(row?.lifecycleState).toBe('live');
		expect(row?.leaseStartedAt).toBe(renewalAt);
		expect(row?.expiresAt).toBe(renewalAt + 60 * MINUTE);
		expect(row?.expiresAt ?? 0).toBeGreaterThan(originalDeadline);
		expect(renewalReasons(dir, reservationId)).toContain(
			'claimed binding lease re-armed',
		);

		// After the ORIGINAL deadline the same generation is still unexpired
		// on the authoritative row — not merely revivable by the gate (#2271).
		clock.set(originalDeadline + 5 * MINUTE);
		const later = authoritativeRow(dir, claimed.generationId);
		expect(later?.generationId).toBe(claimed.generationId);
		expect(later?.lifecycleState).toBe('live');
		expect(later?.expiresAt ?? 0).toBeGreaterThan(
			originalDeadline + 5 * MINUTE,
		);
		expect(
			resolveAuthorizedScopeBindingDetailed({
				directory: dir,
				taskId: TASK,
				activeSessionId: CHILD,
			}),
		).toMatchObject({
			status: 'found',
			binding: { generationId: claimed.generationId },
		});
	});

	it('refuses a binding already expired at the renewal clock and leaves the row untouched', async () => {
		const claimed = await seedClaimedBinding(dir, plan);
		const reservationId = await seedLiveRound(dir);
		await seedPendingRecord(dir, reservationId);
		const result = await maintainAt(claimed.expiresAt + MINUTE);
		expect(result.renewed).toEqual([{ reservationId, generation: 1 }]);
		const row = authoritativeRow(dir, claimed.generationId);
		expect(row?.revision).toBe(claimed.revision);
		expect(row?.expiresAt).toBe(claimed.expiresAt);
		expect(row?.leaseStartedAt).toBe(claimed.leaseStartedAt);
		expect(
			renewalReasons(dir, reservationId).some((reason) =>
				reason.startsWith('renewal refused: SCOPE_BINDING_EXPIRED'),
			),
		).toBe(true);
	});

	it('never re-arms a generation past the 24 h declaration age cap', async () => {
		// Lease still unexpired, but the generation was declared just over
		// MAX_SCOPE_BINDING_AGE_MS before the renewal clock.
		const claimed = await seedClaimedBinding(dir, plan);
		const reservationId = await seedLiveRound(dir);
		await seedPendingRecord(dir, reservationId);
		const renewalAt = NOW + 20 * MINUTE;
		const declaredAt = renewalAt - MAX_SCOPE_BINDING_AGE_MS - 1;
		patchDurableBinding(dir, claimed.generationId, { declaredAt });
		await maintainAt(renewalAt);
		const row = authoritativeRow(dir, claimed.generationId);
		expect(row?.declaredAt).toBe(declaredAt);
		expect(row?.revision).toBe(claimed.revision);
		expect(row?.expiresAt).toBe(claimed.expiresAt);
		expect(row?.expiresAt ?? 0).toBeGreaterThan(renewalAt);
		expect(renewalReasons(dir, reservationId)).toEqual([
			'renewal refused: SCOPE_BINDING_EXPIRED (Renewal refused: the generation exceeded the declaration age cap (MAX_SCOPE_BINDING_AGE_MS).)',
		]);
	});

	it('control: a generation just under the declaration age cap still renews', async () => {
		const claimed = await seedClaimedBinding(dir, plan);
		const reservationId = await seedLiveRound(dir);
		await seedPendingRecord(dir, reservationId);
		const renewalAt = NOW + 20 * MINUTE;
		patchDurableBinding(dir, claimed.generationId, {
			declaredAt: renewalAt - MAX_SCOPE_BINDING_AGE_MS + MINUTE,
		});
		await maintainAt(renewalAt);
		const row = authoritativeRow(dir, claimed.generationId);
		expect(row?.revision).toBe(claimed.revision + 1);
		expect(row?.expiresAt).toBe(renewalAt + 60 * MINUTE);
		expect(renewalReasons(dir, reservationId)).toEqual([
			'claimed binding lease re-armed',
		]);
	});

	it('records a skip fact when the dispatch has no claimed binding', async () => {
		const reservationId = await seedLiveRound(dir);
		await seedPendingRecord(dir, reservationId);
		const result = await maintainAt(NOW + 20 * MINUTE);
		expect(result.renewed).toEqual([{ reservationId, generation: 1 }]);
		expect(renewalReasons(dir, reservationId)).toEqual([
			'no claimed binding for this dispatch',
		]);
	});

	it('does not renew a revoked or superseded (non-live) durable row (FB-014)', async () => {
		for (const lifecycleState of ['revoked', 'superseded'] as const) {
			const claimed = await seedClaimedBinding(dir, plan);
			const reservationId = await seedLiveRound(dir);
			await seedPendingRecord(dir, reservationId);
			// Maintenance collects a non-live row that has no deny-ledger entry,
			// which is what the patch creates. Drain the pass that declaration
			// scheduled, then hold the pruner's lock so later passes collect nothing.
			// Move the clock first: a lock stamped before the jump looks stale to
			// the pruner, which would take it over.
			await flushScopeBindingMaintenance(dir);
			const renewalAt = NOW + 20 * MINUTE;
			clock.set(renewalAt);
			const release = await lockfile.lock(
				path.join(dir, '.swarm', 'scopes', 'maintenance.lock-target'),
				{ realpath: false },
			);
			try {
				patchDurableBinding(dir, claimed.generationId, { lifecycleState });
				await maintainAt(renewalAt);
				await flushScopeBindingMaintenance(dir);
				const row = authoritativeRow(dir, claimed.generationId);
				expect(row?.lifecycleState).toBe(lifecycleState);
				expect(row?.revision).toBe(claimed.revision);
				expect(row?.expiresAt).toBe(claimed.expiresAt);
				expect(renewalReasons(dir, reservationId)).toEqual([
					'no claimed binding for this dispatch',
				]);
			} finally {
				await release();
			}
			// Fresh project for the next lifecycle state.
			clearScopeBindings();
			_resetChildActivityForTesting();
			closeAllProjectDbs();
			safeRmRecursive(dir);
			clock.set(NOW);
			({ dir, plan } = makeProject());
		}
	});

	it('renews a null-correlation reservation proven by reservation id through the primary record (FB-003)', async () => {
		const claimed = await seedClaimedBinding(dir, plan);
		// Reserved but never bound: correlationId stays null and Phase B
		// proves the owner by coderReservationId on the primary record.
		const reservationId = await seedLiveRound(dir, { bind: false });
		await seedPendingRecord(dir, reservationId);
		const before = scanBackgroundCoderReservationsForAdmission(dir);
		expect(before.status).toBe('ok');
		if (before.status === 'ok') {
			expect(
				before.reservations.find((r) => r.reservationId === reservationId)
					?.correlationId,
			).toBeNull();
		}
		const renewalAt = NOW + 20 * MINUTE;
		const result = await maintainAt(renewalAt);
		expect(result.renewed).toEqual([{ reservationId, generation: 1 }]);
		expect(renewalReasons(dir, reservationId)).toEqual([
			'claimed binding lease re-armed',
		]);
		const row = authoritativeRow(dir, claimed.generationId);
		expect(row?.revision).toBe(claimed.revision + 1);
		expect(row?.expiresAt).toBe(renewalAt + 60 * MINUTE);
	});

	it('the helper refuses a foreign dispatch, child session, or task (FB-014)', async () => {
		const claimed = await seedClaimedBinding(dir, plan);
		const foreign = [
			{ childSessionId: CHILD, taskId: TASK, dispatchCallId: 'call_other' },
			{ childSessionId: 'ses_other', taskId: TASK, dispatchCallId: CALL },
			{ childSessionId: CHILD, taskId: '1.2', dispatchCallId: CALL },
		];
		for (const identity of foreign) {
			expect(
				await renewClaimedScopeBindingForDelegation({
					directory: dir,
					...identity,
				}),
			).toBeNull();
		}
		const row = authoritativeRow(dir, claimed.generationId);
		expect(row?.revision).toBe(claimed.revision);
		expect(row?.expiresAt).toBe(claimed.expiresAt);
	});

	it('a reservation lease that is still unexpired is not renewed — and neither is its binding', async () => {
		const claimed = await seedClaimedBinding(dir, plan);
		const reservationId = await seedLiveRound(dir);
		await seedPendingRecord(dir, reservationId);
		const result = await maintainAt(NOW + 5 * MINUTE);
		expect(result.renewed).toEqual([]);
		expect(renewalReasons(dir, reservationId)).toEqual([]);
		expect(authoritativeRow(dir, claimed.generationId)?.revision).toBe(
			claimed.revision,
		);
	});
});
