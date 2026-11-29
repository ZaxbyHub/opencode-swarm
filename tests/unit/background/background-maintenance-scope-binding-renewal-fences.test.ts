/**
 * Maintenance scope-binding renewal — fences (PR #3971 review regressions).
 *
 * Phase C of maintainBackgroundDelegations re-arms a coder child's claimed
 * scope binding (write authority). Renewal must never widen or resurrect
 * authority. Each block below pins one fence and fails if it is removed:
 *   FB-001 local revocation wins over renewal (failed teardown overlay);
 *   FB-002 only a COMMITTED reservation renewal may re-arm scope;
 *   FB-003 only the exact still-running launch (not a completed worktree
 *          holder) may re-arm scope;
 *   FB-004 a tracked child must have an observed event inside the binding
 *          TTL — a stuck open tool call does not count; an untracked child
 *          renews only while the store-age stale sweep keeps its record live;
 *   FB-014 a binding claimed by a foreign child is never touched.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
	_noteChildSessionEventAtForTesting,
	_resetChildActivityForTesting,
} from '../../../src/background/child-activity';
import {
	_internals,
	buildBackgroundCompletionEventId,
	claimTerminalResult,
	maintainBackgroundDelegations,
	scanBackgroundCoderReservationsForAdmission,
} from '../../../src/background/pending-delegations';
import type { Plan } from '../../../src/config/plan-schema';
import { closeAllProjectDbs, getProjectDb } from '../../../src/db/project-db';
import {
	clearScopeBindings,
	installScopeBindingTombstone,
} from '../../../src/scope/scope-binding';
import {
	clearScopeBindingFromDisk,
	refreshScopeBindingLease,
	resolveAuthorizedScopeBindingDetailed,
} from '../../../src/scope/scope-persistence';
import { safeRmRecursive } from '../../helpers/safe-test-dir.js';
import {
	authoritativeRow,
	CHILD,
	createClock,
	MINUTE,
	makeProject,
	NOW,
	renewalReasons,
	seedClaimedBinding,
	seedLiveRound,
	seedPendingRecord,
	TASK,
	worktreeDescriptor,
} from './scope-binding-renewal-fixtures';

const STALE_TIMEOUT_MS = 30 * MINUTE;

describe('maintenance scope-binding renewal fences (PR #3971)', () => {
	let dir = '';
	let plan: Plan;
	const clock = createClock();
	const originalRowLimit = _internals.reservationCoordinationRowLimit;

	async function maintainAt(at: number, activity = true) {
		clock.set(at);
		if (activity) _noteChildSessionEventAtForTesting(CHILD, 'event', at);
		return maintainBackgroundDelegations(dir, {
			staleTimeoutMs: STALE_TIMEOUT_MS,
		});
	}

	function authorization() {
		return resolveAuthorizedScopeBindingDetailed({
			directory: dir,
			taskId: TASK,
			activeSessionId: CHILD,
		}).status;
	}

	beforeEach(() => {
		clock.set(NOW);
		_resetChildActivityForTesting();
		({ dir, plan } = makeProject());
	});

	afterEach(() => {
		_internals.reservationCoordinationRowLimit = originalRowLimit;
		clearScopeBindings();
		_resetChildActivityForTesting();
		clock.restore();
		closeAllProjectDbs();
		safeRmRecursive(dir);
	});

	describe('regression: renewal undid a failed revocation (FB-001)', () => {
		it('repeated maintenance after a failed teardown never advances revision or deadline, and never authorizes', async () => {
			// Previous code: teardown installs an in-memory revoked overlay at
			// revision+1 before durable retirement; the overlay only denies while
			// tombstone.revision >= row.revision. Each renewal bumped the row,
			// so the second pass escaped the overlay and the revoked generation
			// resolved 'found' again for the same child and files.
			const claimed = await seedClaimedBinding(dir, plan);
			const reservationId = await seedLiveRound(dir);
			await seedPendingRecord(dir, reservationId);
			const db = getProjectDb(dir);
			db.run(
				`CREATE TRIGGER fail_scope_retirement BEFORE DELETE ON coordination_state
				 WHEN OLD.namespace = 'scope-binding'
				 BEGIN SELECT RAISE(ABORT, 'injected retirement fault'); END`,
			);
			const teardown = clearScopeBindingFromDisk({
				directory: dir,
				binding: claimed,
			});
			expect(teardown.ok).toBe(false);
			// Storage recovers; the durable row is still live at the old revision.
			db.run('DROP TRIGGER fail_scope_retirement');
			expect(authoritativeRow(dir, claimed.generationId)).toMatchObject({
				lifecycleState: 'live',
				revision: claimed.revision,
			});

			for (const minutes of [20, 40, 55]) {
				const result = await maintainAt(NOW + minutes * MINUTE);
				expect(result.renewed).toEqual([{ reservationId, generation: 1 }]);
				const row = authoritativeRow(dir, claimed.generationId);
				expect(row?.revision).toBe(claimed.revision);
				expect(row?.expiresAt).toBe(claimed.expiresAt);
				expect(authorization()).not.toBe('found');
			}
			const reasons = renewalReasons(dir, reservationId);
			expect(reasons).toHaveLength(3);
			// Round-4 durable layering (New-2): the failed teardown now commits
			// a terminal deny-ledger entry BEFORE the delete attempt, so the
			// row is filtered out of every authorization view — the renewal
			// helper finds no claimable binding and records that, instead of
			// the round-3 in-memory overlay refusal. The outcome this fence
			// pins is unchanged: no renewal, no deadline movement, no
			// authorization, at any revision and past expiry.
			expect(reasons).toEqual([
				'no claimed binding for this dispatch',
				'no claimed binding for this dispatch',
				'no claimed binding for this dispatch',
			]);
			// And the deny is durable: it survives a restart (no in-memory
			// overlay, fresh store handles) — the round-4 acceptance shape.
			clearScopeBindings();
			closeAllProjectDbs();
			expect(authorization()).not.toBe('found');
			clock.set(claimed.expiresAt + MINUTE);
			expect(authorization()).not.toBe('found');
		});

		it('control: a successful retirement leaves nothing to renew', async () => {
			const claimed = await seedClaimedBinding(dir, plan);
			const reservationId = await seedLiveRound(dir);
			await seedPendingRecord(dir, reservationId);
			expect(
				clearScopeBindingFromDisk({ directory: dir, binding: claimed }).ok,
			).toBe(true);
			expect(authoritativeRow(dir, claimed.generationId)).toBeNull();
			await maintainAt(NOW + 20 * MINUTE);
			expect(authoritativeRow(dir, claimed.generationId)).toBeNull();
			expect(renewalReasons(dir, reservationId)).toEqual([
				'no claimed binding for this dispatch',
			]);
			expect(authorization()).not.toBe('found');
		});
	});

	describe('regression: scope re-armed although the reservation write failed (FB-002)', () => {
		it('a reservation renewal that did not commit re-arms nothing', async () => {
			// Previous code queued the reservation for scope renewal before the
			// write and re-armed the binding even when the write returned false.
			const claimed = await seedClaimedBinding(dir, plan);
			const reservationId = await seedLiveRound(dir);
			await seedPendingRecord(dir, reservationId);
			const before = scanBackgroundCoderReservationsForAdmission(dir);
			// Fault: the reservation transaction exceeds its row safety bound.
			_internals.reservationCoordinationRowLimit = 0;
			const result = await maintainAt(NOW + 20 * MINUTE);
			_internals.reservationCoordinationRowLimit = originalRowLimit;
			expect(result.status).toBe('failure');
			expect(scanBackgroundCoderReservationsForAdmission(dir)).toEqual(before);
			const row = authoritativeRow(dir, claimed.generationId);
			expect(row?.revision).toBe(claimed.revision);
			expect(row?.expiresAt).toBe(claimed.expiresAt);
			expect(renewalReasons(dir, reservationId)).toEqual([
				'skipped: reservation renewal did not commit',
			]);
		});
	});

	describe('regression: a completed worktree holder kept write authority alive (FB-003)', () => {
		it('a completed record that still holds its worktree renews its reservation but never its binding', async () => {
			// Previous code: isAdmissionActiveCoderOwner admits any non-consumed
			// worktree holder, so a finished launch re-armed the binding forever.
			const claimed = await seedClaimedBinding(dir, plan);
			const reservationId = await seedLiveRound(dir);
			await seedPendingRecord(dir, reservationId, {
				worktree: worktreeDescriptor(dir),
			});
			const terminal = await claimTerminalResult(dir, CHILD, {
				eventId: buildBackgroundCompletionEventId({
					correlationId: CHILD,
					jobId: 'job_a',
					status: 'completed',
					resultDigest: 'digest',
				}),
				status: 'completed',
				recordedAt: NOW,
				result: { chars: 0, truncated: false, digest: 'digest' },
			});
			expect(terminal?.record.status).toBe('completed');
			const result = await maintainAt(NOW + 20 * MINUTE);
			expect(result.renewed).toEqual([{ reservationId, generation: 1 }]);
			const row = authoritativeRow(dir, claimed.generationId);
			expect(row?.revision).toBe(claimed.revision);
			expect(row?.expiresAt).toBe(claimed.expiresAt);
			expect(renewalReasons(dir, reservationId)).toEqual([
				"skipped: owner launch is no longer running (status 'completed')",
			]);
		});
	});

	describe('regression: a stuck open tool call kept write authority alive (FB-004)', () => {
		const shapes: Array<{
			name: string;
			seed: () => void;
		}> = [
			{
				name: 'last child event older than the binding TTL',
				seed: () =>
					_noteChildSessionEventAtForTesting(CHILD, 'event', NOW - 61 * MINUTE),
			},
			{
				name: 'an open tool call whose last event is older than the binding TTL',
				seed: () =>
					_noteChildSessionEventAtForTesting(
						CHILD,
						'tool_open',
						NOW - 61 * MINUTE,
					),
			},
		];
		for (const shape of shapes) {
			it(`does not renew with ${shape.name}`, async () => {
				const claimed = await seedClaimedBinding(dir, plan);
				const reservationId = await seedLiveRound(dir);
				await seedPendingRecord(dir, reservationId);
				shape.seed();
				// The stale sweep honours the open tool call, so the reservation
				// itself still renews; only scope renewal is refused.
				const result = await maintainAt(NOW + 20 * MINUTE, false);
				expect(result.renewed).toEqual([{ reservationId, generation: 1 }]);
				const row = authoritativeRow(dir, claimed.generationId);
				expect(row?.revision).toBe(claimed.revision);
				expect(row?.expiresAt).toBe(claimed.expiresAt);
				expect(renewalReasons(dir, reservationId)).toEqual([
					'skipped: no child activity observed within the binding TTL',
				]);
			});
		}
	});

	describe('untracked child session (FB-004)', () => {
		// No v2 event pump, a plugin restart, or an evicted registry entry: the
		// child is unknown, not stale. Renewal proceeds because Phase A's
		// store-age stale sweep already bounds it — sweepStaleLocked flips a
		// pending/running record whose updatedAt is older than staleTimeoutMs
		// (childBlocksStaleSweep never blocks an unknown session), Phase B then
		// releases the reservation, and Phase C refuses the stale record.
		it('renews while the delegation record is within the stale-sweep window', async () => {
			const claimed = await seedClaimedBinding(dir, plan);
			const reservationId = await seedLiveRound(dir);
			await seedPendingRecord(dir, reservationId);
			const renewalAt = NOW + 20 * MINUTE;
			const result = await maintainAt(renewalAt, false);
			expect(result.renewed).toEqual([{ reservationId, generation: 1 }]);
			const row = authoritativeRow(dir, claimed.generationId);
			expect(row?.revision).toBe(claimed.revision + 1);
			expect(row?.expiresAt).toBe(renewalAt + 60 * MINUTE);
			expect(renewalReasons(dir, reservationId)).toEqual([
				'claimed binding lease re-armed',
			]);
		});

		it('still renews a TRACKED recent child whose record is past the stale cutoff (New-1 companion)', async () => {
			// The Phase C store-age bound (New-1) is deliberately UNTRACKED-only.
			// A tracked child with an observed host event blocks the sweep
			// itself (childBlocksStaleSweep), so its overdue store record is
			// not stale evidence — renewal must still re-arm the binding (the
			// original 2.23/3.18 field class: a quiet verification phase with
			// live host events). A bound applied to tracked children too would
			// re-introduce the mid-round wedge this whole feature closes.
			const claimed = await seedClaimedBinding(dir, plan);
			const reservationId = await seedLiveRound(dir);
			await seedPendingRecord(dir, reservationId);
			// 31 minutes: the record's store age is past the 30-minute cutoff,
			// but the child shows a host event at the renewal instant.
			const renewalAt = NOW + 31 * MINUTE;
			const result = await maintainAt(renewalAt);
			expect(result.sweptStale).toBe(0);
			expect(result.renewed).toEqual([{ reservationId, generation: 1 }]);
			const row = authoritativeRow(dir, claimed.generationId);
			expect(row?.revision).toBe(claimed.revision + 1);
			expect(row?.expiresAt).toBe(renewalAt + 60 * MINUTE);
			expect(renewalReasons(dir, reservationId)).toEqual([
				'claimed binding lease re-armed',
			]);
		});

		it('stops once the store-age sweep marks the record stale', async () => {
			const claimed = await seedClaimedBinding(dir, plan);
			const reservationId = await seedLiveRound(dir);
			await seedPendingRecord(dir, reservationId);
			const result = await maintainAt(NOW + STALE_TIMEOUT_MS + MINUTE, false);
			expect(result.sweptStale).toBe(1);
			expect(result.renewed).toEqual([]);
			const row = authoritativeRow(dir, claimed.generationId);
			expect(row?.revision).toBe(claimed.revision);
			expect(row?.expiresAt).toBe(claimed.expiresAt);
			expect(renewalReasons(dir, reservationId)).toEqual([]);
		});
	});

	describe('regression: a time-based sweep tombstone must not become a permanent deny (New-2 companion)', () => {
		it('a swept-expired tombstone outrun by another process renewal still authorizes', async () => {
			// New-2 made DELIBERATE revocation tombstones outrun-proof on the
			// authorization side. The purely time-based 'expired' class must
			// keep its revision-compared semantics: once another process's
			// committed renewals advance the durable row past the tombstone
			// revision, the live row is the authority — a local sweep
			// observation from before the renewal must not deny forever.
			const claimed = await seedClaimedBinding(dir, plan);
			// A sweep-signature tombstone at revision+1, as sweepExpired
			// stamps it for a lapsed generation.
			installScopeBindingTombstone({
				...claimed,
				revision: claimed.revision + 1,
				lifecycleState: 'expired',
			});
			// Another process (no tombstone of its own) renews the durable
			// row past the tombstone revision through the plain durable CAS.
			for (let i = 0; i < 2; i++) {
				const current = authoritativeRow(dir, claimed.generationId);
				const renewal = await refreshScopeBindingLease({
					directory: dir,
					bindingId: claimed.bindingId,
					generationId: claimed.generationId,
					expectedRevision: current!.revision,
					activeSessionId: CHILD,
					taskId: TASK,
				});
				expect(renewal.ok).toBe(true);
			}
			expect(authoritativeRow(dir, claimed.generationId)?.revision).toBe(
				claimed.revision + 2,
			);
			expect(authorization()).toBe('found');
		});
	});

	describe('foreign child binding (FB-014)', () => {
		it('a binding claimed by another child session is never re-armed for this launch', async () => {
			const foreign = await seedClaimedBinding(dir, plan, 'ses_foreign');
			const reservationId = await seedLiveRound(dir);
			await seedPendingRecord(dir, reservationId);
			await maintainAt(NOW + 20 * MINUTE);
			const row = authoritativeRow(dir, foreign.generationId);
			expect(row?.ownerSessionId).toBe('ses_foreign');
			expect(row?.revision).toBe(foreign.revision);
			expect(row?.expiresAt).toBe(foreign.expiresAt);
			expect(renewalReasons(dir, reservationId)).toEqual([
				'no claimed binding for this dispatch',
			]);
		});
	});
});
