/**
 * Dispatch-level pin for the stale coder owner admission fix: at
 * max_concurrent_tasks=1 a POST-COMPLETION stale+preserved owner (completion
 * observer flip) must not exhaust parallel slots for a new v1 background
 * coder, while a SWEEP-produced stale owner that still holds a worktree
 * descriptor must keep blocking with PARALLEL_SLOTS_EXHAUSTED.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	appendDelegationTransition,
	type BackgroundWorktreeDescriptor,
	bindBackgroundCoderReservation,
	buildBackgroundCompletionEventId,
	claimCoderSettlement,
	claimTerminalResult,
	maintainBackgroundDelegations,
	type RecordPendingInput,
	readDelegations,
	recordPendingDelegation,
	reserveBackgroundCoderSlot,
	updateCoderSettlement,
} from '../../../src/background/pending-delegations';
import type { PluginConfig } from '../../../src/config';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { freezeClock } from '../../helpers/test-clock.js';

const NOW = 1_000_000;
const PARENT = 'parent';

const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: {
		delegation_gate: true,
		background_subagents: true,
		background_pending_timeout_minutes: 30,
	},
	worktree: { policy: 'disabled' },
} as PluginConfig;

function pendingInput(
	over: Partial<RecordPendingInput> = {},
): RecordPendingInput {
	return {
		correlationId: 'stale-child',
		jobId: 'stale-job',
		subagentSessionId: 'stale-child',
		parentSessionId: PARENT,
		callID: 'stale-call',
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		planTaskId: '1.1',
		evidenceTaskId: '1.1',
		taskChangeContext: {
			declaredFiles: ['src/old.ts'],
			baseline: {
				directory: '/repo',
				gitHead: 'base',
				dirtyHash: 'clean',
				changedFiles: [],
				prHeadSha: null,
				scope: '1.1',
			},
		},
		...over,
	};
}

function worktreeDescriptor(dir: string): BackgroundWorktreeDescriptor {
	const lanePath = path.join(dir, '.swarm', 'worktrees', 'lane-1');
	return {
		callID: 'stale-call',
		parentSessionId: PARENT,
		taskId: '1.1',
		planTaskId: '1.1',
		worktreePath: lanePath,
		branchName: 'swarm/lane-1',
		worktreeId: 'wt-1',
		worktreeSessionId: 'stale-child',
		mergeStrategy: 'merge',
		laneIndex: 0,
		worktreeDir: lanePath,
	};
}

async function seedOwner(
	dir: string,
	worktree?: BackgroundWorktreeDescriptor,
): Promise<void> {
	const claim = await reserveBackgroundCoderSlot(dir, {
		parentSessionId: PARENT,
		planTaskId: '1.1',
		callID: 'stale-call',
		maxConcurrent: 1,
		now: NOW,
	});
	if (!claim.ok) throw new Error('test setup failed to reserve');
	const bound = await bindBackgroundCoderReservation(dir, {
		reservationId: claim.reservation.reservationId,
		parentSessionId: PARENT,
		planTaskId: '1.1',
		callID: 'stale-call',
		correlationId: 'stale-child',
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
}

/** Completed, then preserved, then stale flip (completion observer disposition). */
async function seedPostCompletionStalePreserved(dir: string): Promise<void> {
	await seedOwner(dir);
	const eventId = buildBackgroundCompletionEventId({
		correlationId: 'stale-child',
		jobId: 'stale-job',
		status: 'completed',
		resultDigest: 'digest',
	});
	const terminal = await claimTerminalResult(dir, 'stale-child', {
		eventId,
		status: 'completed',
		recordedAt: NOW,
		result: { chars: 0, truncated: false, digest: 'digest' },
	});
	if (!terminal) throw new Error('test setup failed to claim terminal');
	if (!(await claimCoderSettlement(dir, 'stale-child', eventId))) {
		throw new Error('test setup failed to claim settlement');
	}
	const preserved = await updateCoderSettlement(dir, 'stale-child', {
		operationId: eventId,
		state: 'preserved',
		observedFiles: ['src/old.ts'],
		outcome: { kind: 'shared-root', result: 'partial' },
	});
	if (!preserved) throw new Error('test setup failed to preserve');
	const flipped = await appendDelegationTransition(dir, 'stale-child', {
		status: 'stale',
	});
	if (!flipped) throw new Error('test setup failed to flip stale');
}

describe('stale coder owner vs dispatch slot cap (max_concurrent_tasks=1)', () => {
	let directory = '';
	let cleanup = (): void => {};
	let restoreClock: () => void;

	beforeEach(async () => {
		resetSwarmState();
		restoreClock = freezeClock({ fixedNow: NOW });
		const safe = createSafeTestDir('swarm-bg-stale-owner-gate-');
		directory = safe.dir;
		cleanup = safe.cleanup;
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
		await writeApprovedPlan(
			directory,
			[
				{ id: '1.1', files: ['src/old.ts'] },
				{ id: '1.2', files: ['src/new.ts'] },
			],
			{
				executionProfile: {
					parallelization_enabled: false,
					max_concurrent_tasks: 1,
					locked: true,
				},
			},
		);
	});

	afterEach(() => {
		restoreClock();
		resetSwarmState();
		closeAllProjectDbs();
		cleanup();
	});

	async function dispatchNew(): Promise<void> {
		const session = ensureAgentSession(PARENT, 'architect', directory);
		session.currentTaskId = '1.2';
		const hook = createDelegationGateHook(config, directory);
		const args = {
			subagent_type: 'coder',
			background: true,
			task_id: '1.2',
			prompt:
				'TASK: 1.2\nFILE: src/new.ts\nACCEPTANCE: new feature is implemented',
		};
		await hook.toolBefore(
			{ tool: 'Task', sessionID: PARENT, callID: 'new-call' },
			{ args },
		);
	}

	test('a post-completion stale+preserved owner does not exhaust slots', async () => {
		await seedPostCompletionStalePreserved(directory);
		const record = readDelegations(directory).find(
			(entry) => entry.correlationId === 'stale-child',
		);
		expect(record?.status).toBe('stale');
		expect(record?.terminalResult?.status).toBe('completed');
		expect(record?.coderSettlement?.state).toBe('preserved');

		await expect(dispatchNew()).resolves.toBeUndefined();
	});

	test('a sweep-produced stale owner holding a worktree still exhausts slots', async () => {
		await seedOwner(directory, worktreeDescriptor(directory));
		const swept = await maintainBackgroundDelegations(directory, {
			now: NOW + 10 * 60_000,
			staleTimeoutMs: 5 * 60_000,
		});
		expect(swept.sweptStale).toBe(1);
		const record = readDelegations(directory).find(
			(entry) => entry.correlationId === 'stale-child',
		);
		expect(record?.status).toBe('stale');
		expect(record?.terminalResult?.status).toBe('stale');
		expect(record?.worktree).toBeDefined();

		await expect(dispatchNew()).rejects.toThrow('PARALLEL_SLOTS_EXHAUSTED');
	});
});
