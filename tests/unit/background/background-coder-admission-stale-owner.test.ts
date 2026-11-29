/**
 * Regression: a POST-COMPLETION durably `stale` coder owner must not hold
 * admission capacity.
 *
 * Wild failure (consumer project, 2026-11-29): two wedge-artifact records --
 * each a completed coder round whose shared-root settlement attribution
 * failed, so the completion observer marked the settlement `preserved` and
 * flipped the record terminal->terminal to `stale` (the disposition the 3.11
 * round-E and 3.18 round-12 wedges left behind) -- kept counting as ACTIVE
 * coder owners in admission capacity accounting. With max_concurrent_tasks=1,
 * `activeOwnerKeys.size (2) >= 1` denied every later coder dispatch with
 * PARALLEL_SLOTS_EXHAUSTED forever. The seeded shape here is exactly that:
 * a trusted `completed` terminalResult followed by a post-claim `stale` flip.
 *
 * Out of scope here: a sweep-produced `stale` (terminalResult.status
 * 'stale', a timeout that only presumes death) keeps the fail-closed holds;
 * that is pinned by the sibling
 * `background-coder-admission-stale-owner-negative.test.ts`. A `completed`
 * owner with a preserved settlement or worktree lane still occupies capacity
 * (pinned by `background-coder-admission-terminal-owner.test.ts`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	appendDelegationTransition,
	type BackgroundWorktreeDescriptor,
	bindBackgroundCoderReservation,
	buildBackgroundCompletionEventId,
	claimCoderSettlement,
	claimTerminalResult,
	type RecordPendingInput,
	readDelegations,
	recordPendingDelegation,
	reserveBackgroundCoderSlot,
	scanBackgroundCoderReservationsForAdmission,
	updateCoderSettlement,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { safeRmRecursive } from '../../helpers/safe-test-dir.js';
import { freezeClock } from '../../helpers/test-clock.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const NOW = 1_000_000;

function makeTempProject(): string {
	const dir = canonicalMkdtemp('swarm-bg-stale-owner-');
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
		taskChangeContext: {
			declaredFiles: ['doc/report.md'],
			baseline: {
				directory: '/repo',
				gitHead: 'base',
				dirtyHash: 'clean',
				changedFiles: [],
				prHeadSha: null,
				scope: '1.9',
			},
		},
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

/**
 * Seed the wild-failure shape: a coder child that completed, whose shared-root
 * settlement was preserved (failed attribution), and whose record was then
 * terminalized `stale`. The worktree variant skips the preserve step — a
 * worktree lane's settlement update path does not accept the shared-root
 * preserved outcome; the lane's record is terminalized stale with its
 * settlement still pending, which is the same capacity-relevant shape.
 */
async function seedStalePreservedOwner(
	dir: string,
	options: {
		worktree?: BackgroundWorktreeDescriptor;
		preserve?: boolean;
	} = {},
): Promise<void> {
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
			worktree: options.worktree,
		}),
	);
	const eventId = buildBackgroundCompletionEventId({
		correlationId: 'child-1',
		jobId: 'job-1',
		status: 'completed',
		resultDigest: 'digest',
	});
	const terminal = await claimTerminalResult(dir, 'child-1', {
		eventId,
		status: 'completed',
		recordedAt: NOW,
		result: { chars: 0, truncated: false, digest: 'digest' },
	});
	if (!terminal) throw new Error('test setup failed to claim terminal');
	const settling = await claimCoderSettlement(dir, 'child-1', eventId);
	if (!settling) throw new Error('test setup failed to claim settlement');
	if (options.preserve !== false) {
		const preserved = await updateCoderSettlement(dir, 'child-1', {
			operationId: eventId,
			state: 'preserved',
			observedFiles: ['doc/report.md'],
			outcome: { kind: 'shared-root', result: 'partial' },
		});
		if (!preserved) throw new Error('test setup failed to preserve settlement');
	}
	// The settle path's preserved arm terminalizes the record stale
	// (post-claim terminal→terminal flip, issue #2700 disposition).
	const flipped = await appendDelegationTransition(dir, 'child-1', {
		status: 'stale',
	});
	if (!flipped) throw new Error('test setup failed to flip the record stale');
}

describe('stale coder owners vs admission capacity (regression)', () => {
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

	it('a stale preserved-settlement owner does not block a dispatch at maxConcurrent=1', async () => {
		// Previous code counted the stale+preserved record as an active coder
		// owner: with maxConcurrent = 1, every later dispatch of the parent
		// died with PARALLEL_SLOTS_EXHAUSTED — the 2026-11-29 consumer wedge.
		await seedStalePreservedOwner(dir);

		const record = readDelegations(dir).find(
			(entry) => entry.correlationId === 'child-1',
		);
		expect(record?.status).toBe('stale');
		expect(record?.coderSettlement?.state).toBe('preserved');
		expect(record?.worktree).toBeUndefined();

		const result = await reserveBackgroundCoderSlot(dir, {
			parentSessionId: 'parent-1',
			planTaskId: '1.10',
			callID: 'call-next',
			maxConcurrent: 1,
			now: NOW + 60_000,
		});
		// activeCount 1 = the newly minted reservation itself (sibling
		// precedent); the stale wedge-artifact owner no longer counts.
		expect(result).toMatchObject({ ok: true, activeCount: 1 });
	});

	it('a stale worktree-holding owner does not block a dispatch either', async () => {
		// Same verdict, resource variant: the post-completion stale
		// status frees the slot even when a worktree descriptor remains on
		// the record (the worktree resource itself is tracked by the
		// orphan-worktree machinery, not by admission slots).
		await seedStalePreservedOwner(dir, {
			worktree: worktreeDescriptor(dir),
			preserve: false,
		});

		const record = readDelegations(dir).find(
			(entry) => entry.correlationId === 'child-1',
		);
		expect(record?.status).toBe('stale');
		expect(record?.worktree).toBeDefined();

		const result = await reserveBackgroundCoderSlot(dir, {
			parentSessionId: 'parent-1',
			planTaskId: '1.10',
			callID: 'call-next',
			maxConcurrent: 1,
			now: NOW + 60_000,
		});
		expect(result).toMatchObject({ ok: true, activeCount: 1 });
	});

	it('the post-completion stale owner reservation is released, leaving only the new reservation', async () => {
		await seedStalePreservedOwner(dir);
		const staleReservationId = readDelegations(dir).find(
			(entry) => entry.correlationId === 'child-1',
		)?.coderReservationId;
		expect(staleReservationId).toBeDefined();

		const result = await reserveBackgroundCoderSlot(dir, {
			parentSessionId: 'parent-1',
			planTaskId: '1.10',
			callID: 'call-next',
			maxConcurrent: 1,
			now: NOW + 60_000,
		});
		expect(result).toMatchObject({ ok: true });

		// The admission scan's reservation store holds only the NEW task's
		// reservation; the stale owner's claim was not resurrected.
		const scan = scanBackgroundCoderReservationsForAdmission(dir);
		expect(scan.status).toBe('ok');
		if (scan.status === 'ok') {
			expect(scan.reservations).toHaveLength(1);
			expect(scan.reservations[0]?.planTaskId).toBe('1.10');
			expect(scan.reservations[0]?.callID).toBe('call-next');
			expect(scan.reservations.map((r) => r.callID)).not.toContain('call-1');
			expect(scan.reservations.map((r) => r.reservationId)).not.toContain(
				staleReservationId,
			);
		}
	});
});
