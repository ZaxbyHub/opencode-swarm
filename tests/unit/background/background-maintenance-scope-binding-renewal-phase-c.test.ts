/**
 * Maintenance scope-binding renewal — Phase C branch coverage (PR #3971
 * review FB-014 / FB-008).
 *
 * Phase C of maintainBackgroundDelegations re-reads Phase B's proven owner
 * record and only then re-arms the claimed binding. Phase B and Phase C run
 * in one maintenance pass with no observable point in between, so a record
 * that disappears, becomes unreadable, changes identity, or leaves the
 * running state between the two phases is driven through the
 * `_internals.readScopeRenewalOwner` seam (the real lock-free re-read,
 * wrapped). The catch path is driven through `_internals.renewClaimedScopeBinding`.
 * Both seams are restored in afterEach. Every test asserts the exact skip
 * reason and that the authoritative binding row was not touched.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
	_noteChildSessionEventAtForTesting,
	_resetChildActivityForTesting,
} from '../../../src/background/child-activity';
import { readDelegationHealthArtifact } from '../../../src/background/delegation-health';
import {
	_internals,
	type BackgroundDelegationRecord,
	bindBackgroundCoderReservation,
	maintainBackgroundDelegations,
	recordPendingDelegation,
	reserveBackgroundCoderSlot,
} from '../../../src/background/pending-delegations';
import type { Plan } from '../../../src/config/plan-schema';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import {
	clearScopeBindings,
	type ScopeBinding,
} from '../../../src/scope/scope-binding';
import { safeRmRecursive } from '../../helpers/safe-test-dir.js';
import {
	authoritativeRow,
	CALL,
	CHILD,
	createClock,
	MINUTE,
	makeProject,
	NOW,
	PARENT,
	renewalReasons,
	seedClaimedBinding,
	seedLiveRound,
	seedPendingRecord,
} from './scope-binding-renewal-fixtures';

const STALE_TIMEOUT_MS = 30 * MINUTE;
/** The DelegationMaintenanceFactSchema cap on `reason`. */
const FACT_REASON_MAX = 2_000;

describe('maintenance scope-binding renewal — Phase C branches (FB-014)', () => {
	let dir = '';
	let plan: Plan;
	const clock = createClock();
	const realReadOwner = _internals.readScopeRenewalOwner;
	const realRenew = _internals.renewClaimedScopeBinding;

	async function maintainAt(at: number) {
		clock.set(at);
		_noteChildSessionEventAtForTesting(CHILD, 'event', at);
		return maintainBackgroundDelegations(dir, {
			staleTimeoutMs: STALE_TIMEOUT_MS,
		});
	}

	/** Wrap the real re-read, rewriting the fresh owner record it returns. */
	function rewriteFreshOwner(
		rewrite: (record: BackgroundDelegationRecord) => BackgroundDelegationRecord,
	): void {
		_internals.readScopeRenewalOwner = (directory, correlationId) => {
			const fresh = realReadOwner(directory, correlationId);
			return fresh.status === 'ok' && fresh.value
				? { status: 'ok', value: rewrite(fresh.value) }
				: fresh;
		};
	}

	async function seedLiveDispatch(): Promise<{
		claimed: ScopeBinding;
		reservationId: string;
	}> {
		const claimed = await seedClaimedBinding(dir, plan);
		const reservationId = await seedLiveRound(dir);
		await seedPendingRecord(dir, reservationId);
		return { claimed, reservationId };
	}

	function expectRowUntouched(claimed: ScopeBinding): void {
		const row = authoritativeRow(dir, claimed.generationId);
		expect(row?.revision).toBe(claimed.revision);
		expect(row?.expiresAt).toBe(claimed.expiresAt);
		expect(row?.lifecycleState).toBe('live');
	}

	beforeEach(() => {
		clock.set(NOW);
		_resetChildActivityForTesting();
		({ dir, plan } = makeProject());
	});

	afterEach(() => {
		_internals.readScopeRenewalOwner = realReadOwner;
		_internals.renewClaimedScopeBinding = realRenew;
		clearScopeBindings();
		_resetChildActivityForTesting();
		clock.restore();
		closeAllProjectDbs();
		safeRmRecursive(dir);
	});

	it('a renewal that throws records a bounded "renewal failed" fact and the health write still lands (FB-008)', async () => {
		// Previous code put the raw error message in the fact; one over the
		// 2000-char schema cap made the whole health write fail silently.
		const { claimed, reservationId } = await seedLiveDispatch();
		_internals.renewClaimedScopeBinding = async () => {
			throw new Error(`renewal exploded: ${'x'.repeat(6_000)}`);
		};
		const result = await maintainAt(NOW + 20 * MINUTE);
		expect(result.status).toBe('ok');
		expect(result.renewed).toEqual([{ reservationId, generation: 1 }]);
		expect(readDelegationHealthArtifact(dir)?.maintenance).toBeDefined();
		const reasons = renewalReasons(dir, reservationId);
		expect(reasons).toHaveLength(1);
		expect(reasons[0]?.startsWith('renewal failed: renewal exploded: ')).toBe(
			true,
		);
		expect(reasons[0]?.length ?? Infinity).toBeLessThanOrEqual(FACT_REASON_MAX);
		expectRowUntouched(claimed);
	});

	it('an owner record that disappeared before Phase C is skipped', async () => {
		const { claimed, reservationId } = await seedLiveDispatch();
		_internals.readScopeRenewalOwner = () => ({ status: 'ok', value: null });
		await maintainAt(NOW + 20 * MINUTE);
		expect(renewalReasons(dir, reservationId)).toEqual([
			'skipped: owner record no longer present',
		]);
		expectRowUntouched(claimed);
	});

	it('an uncertain owner re-read is skipped, never read as absence or liveness', async () => {
		const { claimed, reservationId } = await seedLiveDispatch();
		_internals.readScopeRenewalOwner = () => ({
			status: 'uncertain',
			reason: 'injected coordination read failure',
			source: 'coordination-read',
			attempts: 1,
		});
		await maintainAt(NOW + 20 * MINUTE);
		expect(renewalReasons(dir, reservationId)).toEqual([
			'skipped: owner record re-read was uncertain',
		]);
		expectRowUntouched(claimed);
	});

	const identityChanges: Array<{
		name: string;
		rewrite: (r: BackgroundDelegationRecord) => BackgroundDelegationRecord;
	}> = [
		{
			name: 'child session',
			rewrite: (r) => ({ ...r, subagentSessionId: 'ses_relaunched' }),
		},
		{ name: 'launch generation', rewrite: (r) => ({ ...r, generation: 2 }) },
		{ name: 'dispatch call', rewrite: (r) => ({ ...r, callID: 'call_other' }) },
		{
			name: 'agent role',
			rewrite: (r) => ({ ...r, normalizedAgent: 'reviewer' }),
		},
		{
			name: 'parent session',
			rewrite: (r) => ({ ...r, parentSessionId: 'parent_other' }),
		},
		{ name: 'plan task', rewrite: (r) => ({ ...r, planTaskId: '1.2' }) },
		{
			name: 'correlation id on a correlation-bound reservation',
			rewrite: (r) => ({ ...r, correlationId: 'ses_other' }),
		},
	];
	for (const change of identityChanges) {
		it(`a changed ${change.name} between Phase B and Phase C is skipped`, async () => {
			const { claimed, reservationId } = await seedLiveDispatch();
			rewriteFreshOwner(change.rewrite);
			await maintainAt(NOW + 20 * MINUTE);
			expect(renewalReasons(dir, reservationId)).toEqual([
				'skipped: owner launch identity changed since renewal',
			]);
			expectRowUntouched(claimed);
		});
	}

	// A still-'running' status must not hide a finished or settled launch:
	// each of these clauses refuses on its own (FB-003).
	const finishedWhileRunning: Array<{
		name: string;
		rewrite: (r: BackgroundDelegationRecord) => BackgroundDelegationRecord;
	}> = [
		{
			name: 'a trusted terminal result',
			rewrite: (r) => ({
				...r,
				terminalResult: {
					eventId: 'evt_finished',
					status: 'completed',
					recordedAt: NOW,
					result: { chars: 0, truncated: false, digest: 'digest' },
				} as BackgroundDelegationRecord['terminalResult'],
			}),
		},
		{
			name: 'a coder settlement',
			rewrite: (r) => ({
				...r,
				coderSettlement: {
					state: 'settling',
				} as BackgroundDelegationRecord['coderSettlement'],
			}),
		},
	];
	for (const shape of finishedWhileRunning) {
		it(`a 'running' owner carrying ${shape.name} never renews (FB-003)`, async () => {
			const { claimed, reservationId } = await seedLiveDispatch();
			rewriteFreshOwner((r) => {
				expect(r.status === 'pending' || r.status === 'running').toBe(true);
				return shape.rewrite({ ...r, status: 'running' });
			});
			await maintainAt(NOW + 20 * MINUTE);
			expect(renewalReasons(dir, reservationId)).toEqual([
				"skipped: owner launch is no longer running (status 'running')",
			]);
			expectRowUntouched(claimed);
		});
	}

	it("a 'completed' owner with no terminal result or settlement never renews (FB-003)", async () => {
		// The status gate alone must refuse: no terminalResult/coderSettlement
		// is present to trip the other two clauses.
		const { claimed, reservationId } = await seedLiveDispatch();
		rewriteFreshOwner((r) => {
			expect(r.terminalResult).toBeUndefined();
			expect(r.coderSettlement).toBeUndefined();
			return { ...r, status: 'completed' };
		});
		await maintainAt(NOW + 20 * MINUTE);
		expect(renewalReasons(dir, reservationId)).toEqual([
			"skipped: owner launch is no longer running (status 'completed')",
		]);
		expectRowUntouched(claimed);
	});

	it('a reservation without a plan task identity is skipped', async () => {
		const claim = await reserveBackgroundCoderSlot(dir, {
			parentSessionId: PARENT,
			planTaskId: null,
			callID: CALL,
			maxConcurrent: 4,
			generation: 1,
			now: NOW,
		});
		if (!claim.ok) throw new Error('reservation fixture failed');
		const reservationId = claim.reservation.reservationId;
		expect(
			await bindBackgroundCoderReservation(dir, {
				reservationId,
				parentSessionId: PARENT,
				planTaskId: null,
				callID: CALL,
				correlationId: CHILD,
				generation: 1,
				now: NOW,
			}),
		).not.toBeNull();
		expect(
			await recordPendingDelegation(dir, {
				correlationId: CHILD,
				jobId: 'job_a',
				subagentSessionId: CHILD,
				parentSessionId: PARENT,
				callID: CALL,
				normalizedAgent: 'coder',
				swarmPrefixedAgent: 'coder',
				planTaskId: null,
				evidenceTaskId: null,
				coderReservationId: reservationId,
			}),
		).not.toBeNull();
		const result = await maintainAt(NOW + 20 * MINUTE);
		expect(result.renewed).toEqual([{ reservationId, generation: 1 }]);
		expect(renewalReasons(dir, reservationId)).toEqual([
			'skipped: reservation carries no plan task identity',
		]);
	});
});
