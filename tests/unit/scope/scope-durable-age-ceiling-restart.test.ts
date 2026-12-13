/**
 * AC2 (#3992) — the durable declaration-age ceiling across a process restart.
 *
 * RED at base, GREEN after the fix.
 *
 * The in-memory admission map and the tombstone overlays die with the process;
 * the durable coordination row does not. After a restart (or in a second
 * plugin process sharing the project) the durable row is re-read and may be
 * re-admitted, revived or authorized again. At base a generation whose
 * ORIGINAL declaration is older than MAX_SCOPE_BINDING_AGE_MS survives that
 * round trip: an unexpired over-age row resolves `found`, and an over-age row
 * that lapsed a few minutes ago is revived by the idle-revival window.
 *
 * The desired contract: an over-age generation is never re-admitted, revived
 * or authorized after a restart. The owner's recorded expectation is the same
 * class as the maintenance renewer's refusal — SCOPE_BINDING_EXPIRED with a
 * fresh-`declare_scope` remedy — so the resolution status must be `expired`
 * (the write gate renders that as SCOPE_BINDING_EXPIRED), never `found`,
 * `overloaded`, `store_unreadable` or `ambiguous`.
 *
 * The third test is the in-window control: a 23 h-old generation is still
 * authorized after the same restart, so the ceiling cannot be satisfied by
 * refusing everything.
 *
 * Real stores only (no mock.module): a temp project with a durably claimed
 * child binding, an injected clock, and the shared renewal fixtures. The
 * restart is simulated exactly as the production code observes it —
 * `clearScopeBindings()` (in-memory admission map + tombstones) and
 * `closeAllProjectDbs()` (durable handles).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Plan } from '../../../src/config/plan-schema';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { clearScopeBindings } from '../../../src/scope/scope-binding';
import { resolveAuthorizedScopeBindingDetailed } from '../../../src/scope/scope-persistence';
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
const TEST_TIMEOUT_MS = 20_000;

describe('durable scope-binding declaration age ceiling — restart (AC2)', () => {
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

	async function seedClaimedGeneration() {
		const claimed = await seedClaimedBinding(dir, plan);
		const reservationId = await seedLiveRound(dir);
		await seedPendingRecord(dir, reservationId);
		return claimed;
	}

	/** Simulated process restart: no in-memory state, only what is durable. */
	function restartProcess(): void {
		clearScopeBindings();
		closeAllProjectDbs();
	}

	function resolveAfterRestart() {
		return resolveAuthorizedScopeBindingDetailed({
			directory: dir,
			taskId: TASK,
			activeSessionId: CHILD,
		});
	}

	test(
		'AC2: an over-age durable row that is still unexpired is not re-admitted after a restart',
		async () => {
			const claimed = await seedClaimedGeneration();
			// Re-armed shape: the lease was renewed recently, but the ORIGINAL
			// declaration is 25 h old.
			patchDurableBinding(dir, claimed.generationId, {
				declaredAt: NOW - 25 * HOUR_MS,
				updatedAt: NOW,
				leaseStartedAt: NOW,
				expiresAt: NOW + HOUR_MS,
			});

			restartProcess();
			const resolution = resolveAfterRestart();

			expect(
				resolution.status,
				'AC2: an over-age durable generation must not be authorized again after a restart (the write gate must see SCOPE_BINDING_EXPIRED, not a live binding)',
			).toBe('expired');

			const row = authoritativeRow(dir, claimed.generationId);
			expect(
				row?.revision,
				'AC2: the restart must not re-arm the over-age durable row',
			).toBe(claimed.revision);
			expect(
				row?.expiresAt,
				'AC2: the restart must not move the over-age durable lease deadline',
			).toBe(NOW + HOUR_MS);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'AC2: an over-age durable row that lapsed inside the idle-revival window is not revived after a restart',
		async () => {
			const claimed = await seedClaimedGeneration();
			// Lapsed 5 minutes ago — well inside the 24 h idle-revival window —
			// but declared 25 h ago.
			patchDurableBinding(dir, claimed.generationId, {
				declaredAt: NOW - 25 * HOUR_MS,
				updatedAt: NOW - 5 * MINUTE,
				leaseStartedAt: NOW - 5 * MINUTE,
				expiresAt: NOW - 5 * MINUTE,
			});

			restartProcess();
			const resolution = resolveAfterRestart();

			expect(
				resolution.status,
				'AC2: an over-age lapsed generation must not be revived by the idle-revival window after a restart',
			).toBe('expired');

			const row = authoritativeRow(dir, claimed.generationId);
			expect(
				row?.revision,
				'AC2: the idle revival must not advance the over-age durable revision',
			).toBe(claimed.revision);
			expect(
				row?.expiresAt,
				'AC2: the idle revival must not move the over-age durable lease deadline',
			).toBe(NOW - 5 * MINUTE);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'AC2 control: an in-window durable row is still authorized after the same restart',
		async () => {
			const claimed = await seedClaimedGeneration();
			// 23 h old: inside the declaration-age ceiling.
			patchDurableBinding(dir, claimed.generationId, {
				declaredAt: NOW - 23 * HOUR_MS,
				updatedAt: NOW,
				leaseStartedAt: NOW,
				expiresAt: NOW + HOUR_MS,
			});

			restartProcess();
			const resolution = resolveAfterRestart();

			expect(
				resolution.status,
				'AC2 control: a generation younger than the declaration-age ceiling must still resolve after a restart',
			).toBe('found');
			if (resolution.status !== 'found')
				throw new Error('AC2 control: expected a live binding');
			expect(resolution.binding.generationId).toBe(claimed.generationId);
		},
		TEST_TIMEOUT_MS,
	);
});
