/**
 * Negative twin of `background-coder-admission-stale-owner.test.ts`.
 *
 * Only a POST-COMPLETION `stale` owner (trusted `completed` terminalResult,
 * then a post-claim `stale` flip) frees admission capacity. A sweep-produced
 * `stale` (terminalResult.status 'stale') merely presumes death after a
 * timeout, so it keeps the base holds: a worktree descriptor still counts as
 * an active owner, and the reservation is released only on the lease-gated
 * 'owner-swept-stale' maintenance arm after the lease expires. A `running`
 * owner always keeps its slot.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	appendDelegationTransition,
	BACKGROUND_CODER_RESERVATION_LEASE_MS,
	type BackgroundWorktreeDescriptor,
	bindBackgroundCoderReservation,
	maintainBackgroundDelegations,
	type RecordPendingInput,
	readDelegations,
	recordPendingDelegation,
	reserveBackgroundCoderSlot,
	scanBackgroundCoderReservationsForAdmission,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { safeRmRecursive } from '../../helpers/safe-test-dir.js';
import { freezeClock } from '../../helpers/test-clock.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const NOW = 1_000_000;
const STALE_TIMEOUT_MS = 5 * 60_000;

function makeTempProject(): string {
	const dir = canonicalMkdtemp('swarm-bg-stale-owner-neg-');
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
	return dir;
}

function pendingInput(
	over: Partial<RecordPendingInput> = {},
): RecordPendingInput {
	return {
		correlationId: 'child-1',
		jobId: 'job-1',
		subagentSessionId: 'child-1',
		parentSessionId: 'parent-1',
		callID: 'call-1',
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		planTaskId: '1.9',
		evidenceTaskId: '1.9',
		...over,
	};
}

function worktreeDescriptor(dir: string): BackgroundWorktreeDescriptor {
	const lanePath = path.join(dir, '.swarm', 'worktrees', 'lane-1');
	return {
		callID: 'call-1',
		parentSessionId: 'parent-1',
		taskId: '1.9',
		planTaskId: '1.9',
		worktreePath: lanePath,
		branchName: 'swarm/lane-1',
		worktreeId: 'wt-1',
		worktreeSessionId: 'child-1',
		mergeStrategy: 'merge',
		laneIndex: 0,
		worktreeDir: lanePath,
	};
}

/** Reserve + bind + record a still-`pending` coder owner at NOW. */
async function seedOwner(
	dir: string,
	worktree?: BackgroundWorktreeDescriptor,
): Promise<string> {
	const claim = await reserveBackgroundCoderSlot(dir, {
		parentSessionId: 'parent-1',
		planTaskId: '1.9',
		callID: 'call-1',
		maxConcurrent: 1,
		now: NOW,
	});
	if (!claim.ok) throw new Error('test setup failed to reserve');
	const bound = await bindBackgroundCoderReservation(dir, {
		reservationId: claim.reservation.reservationId,
		parentSessionId: 'parent-1',
		planTaskId: '1.9',
		callID: 'call-1',
		correlationId: 'child-1',
		now: NOW,
	});
	if (!bound) throw new Error('test setup failed to bind');
	await recordPendingDelegation(
		dir,
		pendingInput({
			coderReservationId: claim.reservation.reservationId,
			worktree,
		}),
	);
	return claim.reservation.reservationId;
}

function nextClaim(now: number) {
	return {
		parentSessionId: 'parent-1',
		planTaskId: '1.10',
		callID: 'call-next',
		maxConcurrent: 1,
		now,
	};
}

describe('non-post-completion owners keep admission capacity', () => {
	let dir: string;
	let restoreClock: () => void;

	beforeEach(() => {
		restoreClock = freezeClock({ fixedNow: NOW });
		dir = makeTempProject();
	});

	afterEach(() => {
		restoreClock();
		closeAllProjectDbs();
		safeRmRecursive(dir);
	});

	it('a sweep-produced stale worktree-holding owner still blocks admission at maxConcurrent=1', async () => {
		await seedOwner(dir, worktreeDescriptor(dir));
		const swept = await maintainBackgroundDelegations(dir, {
			now: NOW + 2 * STALE_TIMEOUT_MS,
			staleTimeoutMs: STALE_TIMEOUT_MS,
		});
		expect(swept.sweptStale).toBe(1);

		const record = readDelegations(dir).find(
			(entry) => entry.correlationId === 'child-1',
		);
		expect(record?.status).toBe('stale');
		// The discriminator: the sweep's own typed terminal, not 'completed'.
		expect(record?.terminalResult?.status).toBe('stale');
		expect(record?.worktree).toBeDefined();

		const result = await reserveBackgroundCoderSlot(
			dir,
			nextClaim(NOW + 2 * STALE_TIMEOUT_MS),
		);
		expect(result.ok).toBe(false);
		expect(result).toMatchObject({ ok: false, reason: 'capacity' });
	});

	it('a sweep-produced stale owner with an UNEXPIRED lease keeps its reservation through maintenance', async () => {
		const reservationId = await seedOwner(dir);
		// Sweep past the stale timeout but strictly inside the 15 min lease.
		const sweepNow = NOW + STALE_TIMEOUT_MS + 1_000;
		expect(sweepNow).toBeLessThan(NOW + BACKGROUND_CODER_RESERVATION_LEASE_MS);

		const result = await maintainBackgroundDelegations(dir, {
			now: sweepNow,
			staleTimeoutMs: STALE_TIMEOUT_MS,
		});
		expect(result.sweptStale).toBe(1);
		expect(
			readDelegations(dir).find((e) => e.correlationId === 'child-1')
				?.terminalResult?.status,
		).toBe('stale');
		expect(result.released).toEqual([]);
		const scan = scanBackgroundCoderReservationsForAdmission(dir);
		expect(scan.status).toBe('ok');
		if (scan.status === 'ok') {
			expect(scan.reservations.map((r) => r.reservationId)).toEqual([
				reservationId,
			]);
		}

		// Contrast: once the lease expires the same record is released through
		// the lease-gated 'owner-swept-stale' arm.
		const later = await maintainBackgroundDelegations(dir, {
			now: NOW + BACKGROUND_CODER_RESERVATION_LEASE_MS + 1_000,
			staleTimeoutMs: STALE_TIMEOUT_MS,
		});
		expect(later.released).toEqual([
			{ reservationId, generation: 1, reason: 'owner-swept-stale' },
		]);
	});

	it('a running owner keeps its slot', async () => {
		// No reservation: only the admission predicate can count this owner,
		// so dropping 'running' from it fails this test.
		await recordPendingDelegation(dir, pendingInput({}));
		await appendDelegationTransition(dir, 'child-1', { status: 'running' });
		const record = readDelegations(dir).find(
			(entry) => entry.correlationId === 'child-1',
		);
		expect(record?.status).toBe('running');
		const result = await reserveBackgroundCoderSlot(
			dir,
			nextClaim(NOW + 1_000),
		);
		expect(result).toMatchObject({ ok: false, reason: 'capacity' });
	});
});
