/**
 * AC4 (#3994 criterion 1) — the stale-revision retirement window, bound to
 * the cross-process outcome.
 *
 * RED at base, GREEN after the fix.
 *
 * The window: `renewClaimedScopeBindingForDelegation` consults the durable
 * launch record, then compare-and-swaps the durable lease, then re-reads the
 * launch and retires the just-renewed generation. Two things can land inside
 * that one call:
 *
 *   1. the launch's terminal commits between the pre-CAS consult and the CAS
 *      (another process commits it through the production terminalizer
 *      `claimTerminalResult`, under the real coordination-store lock), and
 *   2. the durable row's revision advances between the CAS and the post-CAS
 *      retirement (another process's committed `refreshScopeBindingLease`).
 *
 * With both in flight, the retirement's compare-and-swap sees a stale
 * revision. At base that branch returns `SCOPE_BINDING_STALE` and records
 * NOTHING: no durable deny-ledger entry, no in-memory overlay, the row stays
 * live with an extended lease — so the ended launch's renewed generation is
 * still authorized after a restart (a fresh process resolves it `found`).
 *
 * The desired contract: a retirement that hit a stale revision must never
 * leave the ended launch's renewed generation authorized in a fresh process.
 *
 * The "other process" is simulated exactly as in the reproduction probe: the
 * `_scopePersistenceInternals.consultLaunch` DI seam (restored in afterEach),
 * the production terminalizer, and the durable CAS entry point
 * `refreshScopeBindingLease`. The revision bump is queued with a thenable
 * plus a microtask so it commits AFTER the caller's continuation (the CAS)
 * and therefore lands between the CAS and the post-CAS retirement.
 *
 * Real stores only (no mock.module).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	buildBackgroundCompletionEventId,
	claimTerminalResult,
} from '../../../src/background/pending-delegations';
import type { Plan } from '../../../src/config/plan-schema';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { clearScopeBindings } from '../../../src/scope/scope-binding';
import {
	_scopePersistenceInternals,
	refreshScopeBindingLease,
	renewClaimedScopeBindingForDelegation,
	resolveAuthorizedScopeBindingDetailed,
} from '../../../src/scope/scope-persistence';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import {
	authoritativeRow,
	CALL,
	CHILD,
	createClock,
	MINUTE,
	makeProject,
	NOW,
	seedClaimedBinding,
	seedLiveRound,
	seedPendingRecord,
	TASK,
} from '../background/scope-binding-renewal-fixtures';

const TEST_TIMEOUT_MS = 20_000;

describe('scope-binding retirement at a stale revision — cross-process outcome (AC4)', () => {
	let dir = '';
	let plan: Plan;
	const clock = createClock();
	const realConsult = _scopePersistenceInternals.consultLaunch;

	beforeEach(() => {
		clock.set(NOW);
		({ dir, plan } = makeProject());
	});

	afterEach(() => {
		_scopePersistenceInternals.consultLaunch = realConsult;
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

	function terminalInput(recordedAt: number) {
		return {
			eventId: buildBackgroundCompletionEventId({
				correlationId: CHILD,
				jobId: 'job_a',
				status: 'completed',
				resultDigest: 'digest',
			}),
			status: 'completed' as const,
			recordedAt,
			result: { chars: 0, truncated: false, digest: 'digest' },
		};
	}

	/** Drain the microtask queue so the queued revision bump has committed. */
	async function flushMicrotasks(times = 8): Promise<void> {
		for (let index = 0; index < times; index += 1) await Promise.resolve();
	}

	test(
		'AC4: a retirement that hit a stale revision leaves the ended launch unauthorized in a fresh process',
		async () => {
			const claimed = await seedClaimedGeneration();
			let bump: { ok: boolean; revision?: number } | null = null;

			// The pre-CAS consult: the launch is still live here, and the
			// "other process" commits its terminal right after the consult
			// answers. The thenable queues the other process's committed
			// renewal so it lands after the caller's continuation (the CAS).
			_scopePersistenceInternals.consultLaunch = (async (input: unknown) => {
				expect(
					await realConsult(input as never),
					'premise: the launch must still be live when the pre-CAS consult answers',
				).toBeNull();
				const terminal = await claimTerminalResult(
					dir,
					CHILD,
					terminalInput(NOW + 5 * MINUTE),
				);
				expect(
					terminal?.record.status,
					'premise: the launch terminal must have committed through the production terminalizer',
				).toBe('completed');
				return {
					then(resolve: (value: null) => void) {
						resolve(null);
						queueMicrotask(() => {
							void refreshScopeBindingLease({
								directory: dir,
								bindingId: claimed.bindingId,
								generationId: claimed.generationId,
								expectedRevision: claimed.revision + 1,
								activeSessionId: CHILD,
								taskId: TASK,
							}).then((result) => {
								bump = result.ok
									? { ok: true, revision: result.value.revision }
									: { ok: false };
							});
						});
					},
				};
			}) as unknown as typeof realConsult;

			const renewal = await renewClaimedScopeBindingForDelegation({
				directory: dir,
				childSessionId: CHILD,
				taskId: TASK,
				dispatchCallId: CALL,
			});
			await flushMicrotasks();

			const rowAfter = authoritativeRow(dir, claimed.generationId);
			expect(
				bump?.ok,
				"premise: the other process's queued revision bump must commit successfully",
			).toBe(true);
			expect(
				rowAfter?.lifecycleState,
				'premise: the revision bump must leave a live authoritative row',
			).toBe('live');
			expect(
				rowAfter?.revision,
				'premise: the committed revision bump must advance the durable revision',
			).toBe(claimed.revision + 2);
			expect(
				renewal?.ok,
				'AC4: the renewal must be refused once the launch terminal has committed',
			).toBe(false);

			// A fresh process: no in-memory state, only what is durable.
			clearScopeBindings();
			closeAllProjectDbs();
			const resolution = resolveAuthorizedScopeBindingDetailed({
				directory: dir,
				taskId: TASK,
				activeSessionId: CHILD,
			});

			expect(
				resolution.status,
				"AC4: after the stale-revision retirement, no fresh process may authorize the ended launch's renewed generation",
			).not.toBe('found');
		},
		TEST_TIMEOUT_MS,
	);
});
