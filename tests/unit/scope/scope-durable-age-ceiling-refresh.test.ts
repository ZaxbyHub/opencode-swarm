/**
 * AC1 (#3992) — the durable declaration-age ceiling on the shared refresh CAS.
 *
 * RED at base, GREEN after the fix.
 *
 * `refreshScopeBindingLease` is the shared compare-and-swap body behind every
 * durable lease renewal (the file-mutation tracker and the maintenance
 * renewer both go through it). At base it compares only the lifecycle state,
 * `expiresAt` and the expected revision, so a generation that was declared
 * long ago keeps chaining its lease forward indefinitely. The desired
 * contract: a generation older than MAX_SCOPE_BINDING_AGE_MS is refused with
 * the typed SCOPE_BINDING_EXPIRED result and the durable row is left exactly
 * as it was — revision, expiresAt and updatedAt unchanged.
 *
 * The ceiling is strict (`age > cap` refuses, `age === cap` still renews) —
 * the same comparison the in-memory sweep already uses — so both sides of
 * the boundary are pinned here.
 *
 * Real stores only (no mock.module): a temp project with a durably claimed
 * child binding, an injected clock, and the shared renewal fixtures.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Plan } from '../../../src/config/plan-schema';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import {
	clearScopeBindings,
	MAX_SCOPE_BINDING_AGE_MS,
} from '../../../src/scope/scope-binding';
import { refreshScopeBindingLease } from '../../../src/scope/scope-persistence';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import {
	authoritativeRow,
	CHILD,
	createClock,
	MINUTE,
	makeProject,
	NOW,
	patchDurableBinding,
	seedClaimedBinding,
	seedLiveRound,
	seedPendingRecord,
	TASK,
} from '../background/scope-binding-renewal-fixtures';

const HOUR_MS = 60 * MINUTE;
/** The default durable lease TTL (DEFAULT_SCOPE_BINDING_TTL_MS). */
const LEASE_TTL_MS = 60 * MINUTE;
/** Every test in this file stays far below the 30 s command-line budget. */
const TEST_TIMEOUT_MS = 20_000;

describe('durable scope-binding declaration age ceiling — refresh CAS (AC1)', () => {
	let dir = '';
	let plan: Plan;
	const clock = createClock();

	beforeEach(() => {
		clock.set(NOW);
		({ dir, plan } = makeProject());
	});

	afterEach(() => {
		clearScopeBindings();
		clock.restore();
		closeAllProjectDbs();
		safeRmRecursive(dir);
	});

	/** A live, durably claimed child generation (the renewal CAS target). */
	async function seedClaimedGeneration() {
		const claimed = await seedClaimedBinding(dir, plan);
		const reservationId = await seedLiveRound(dir);
		await seedPendingRecord(dir, reservationId);
		return claimed;
	}

	test(
		'AC1: a generation older than the declaration age cap is refused and the durable row is left unchanged',
		async () => {
			const claimed = await seedClaimedGeneration();
			// A live generation whose ORIGINAL declaration is 25 h old: the
			// lease is still in the future, so only the declaration age can
			// refuse it.
			patchDurableBinding(dir, claimed.generationId, {
				declaredAt: NOW - 25 * HOUR_MS,
				updatedAt: NOW,
				leaseStartedAt: NOW,
				expiresAt: NOW + HOUR_MS,
			});
			const before = authoritativeRow(dir, claimed.generationId);
			expect(
				before,
				'premise: the durable binding row must exist before the renewal',
			).not.toBeNull();

			const refreshed = await refreshScopeBindingLease({
				directory: dir,
				bindingId: claimed.bindingId,
				generationId: claimed.generationId,
				expectedRevision: claimed.revision,
				activeSessionId: CHILD,
				taskId: TASK,
			});

			expect(
				refreshed.ok,
				'AC1: a durable generation older than MAX_SCOPE_BINDING_AGE_MS must be refused, not re-armed',
			).toBe(false);
			if (refreshed.ok) throw new Error('AC1: expected a typed refusal');
			expect(
				refreshed.code,
				'AC1: the refusal must carry the typed SCOPE_BINDING_EXPIRED code',
			).toBe('SCOPE_BINDING_EXPIRED');

			const after = authoritativeRow(dir, claimed.generationId);
			expect(
				after?.revision,
				'AC1: the refused renewal must not advance the durable revision',
			).toBe(before?.revision);
			expect(
				after?.expiresAt,
				'AC1: the refused renewal must not move the durable lease deadline',
			).toBe(before?.expiresAt);
			expect(
				after?.updatedAt,
				'AC1: the refused renewal must not touch the durable row at all',
			).toBe(before?.updatedAt);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'AC1 boundary: a generation declared exactly at the cap still renews',
		async () => {
			const claimed = await seedClaimedGeneration();
			patchDurableBinding(dir, claimed.generationId, {
				declaredAt: NOW - MAX_SCOPE_BINDING_AGE_MS,
				updatedAt: NOW,
				leaseStartedAt: NOW,
				expiresAt: NOW + HOUR_MS,
			});

			const refreshed = await refreshScopeBindingLease({
				directory: dir,
				bindingId: claimed.bindingId,
				generationId: claimed.generationId,
				expectedRevision: claimed.revision,
				activeSessionId: CHILD,
				taskId: TASK,
			});

			expect(
				refreshed.ok,
				'AC1 boundary: a generation declared exactly MAX_SCOPE_BINDING_AGE_MS ago must still renew (the ceiling comparison is strict)',
			).toBe(true);
			if (!refreshed.ok) throw new Error('AC1 boundary: expected a renewal');
			expect(refreshed.value.revision).toBe(claimed.revision + 1);
			expect(refreshed.value.expiresAt).toBe(NOW + LEASE_TTL_MS);
			expect(refreshed.value.declaredAt).toBe(NOW - MAX_SCOPE_BINDING_AGE_MS);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'AC1 boundary: a generation declared one millisecond past the cap is refused',
		async () => {
			const claimed = await seedClaimedGeneration();
			patchDurableBinding(dir, claimed.generationId, {
				declaredAt: NOW - MAX_SCOPE_BINDING_AGE_MS - 1,
				updatedAt: NOW,
				leaseStartedAt: NOW,
				expiresAt: NOW + HOUR_MS,
			});

			const refreshed = await refreshScopeBindingLease({
				directory: dir,
				bindingId: claimed.bindingId,
				generationId: claimed.generationId,
				expectedRevision: claimed.revision,
				activeSessionId: CHILD,
				taskId: TASK,
			});

			expect(
				refreshed.ok,
				'AC1 boundary: a generation declared MAX_SCOPE_BINDING_AGE_MS + 1 ms ago must be refused',
			).toBe(false);
			if (refreshed.ok) throw new Error('AC1 boundary: expected a refusal');
			expect(refreshed.code).toBe('SCOPE_BINDING_EXPIRED');
		},
		TEST_TIMEOUT_MS,
	);
});
