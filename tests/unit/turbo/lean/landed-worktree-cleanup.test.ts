import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'node:fs';
import path from 'node:path';
import type { LeanTurboConfig } from '../../../../src/config/schema';
import {
	listRecoveryRecords,
	writeRecoveryRecord,
} from '../../../../src/turbo/lean/recovery';
import {
	type LaneResult,
	LeanTurboRunner,
	type MergeBackFailureInfo,
} from '../../../../src/turbo/lean/runner';
import { withFrozenClockAsync } from '../../../helpers/test-clock';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';

const SESSION_ID = 'lean-landed-cleanup-session';
const LANE_ID = 'lane-1';
const BRANCH_NAME = `swarm-lane/${SESSION_ID}/${LANE_ID}`;
const SOURCE_TIP = 'a'.repeat(40);
const TARGET_TIP = 'b'.repeat(40);
const config = { worktree_isolation: true } as LeanTurboConfig;

type RunnerCleanupAccess = {
	_laneStatuses: Map<string, unknown>;
	_sequentialWorktreeCleanup: (
		lanes: LaneResult[],
		leanConfig: LeanTurboConfig,
	) => Promise<MergeBackFailureInfo[]>;
	_updateDurableStateLaneStatus: (
		laneId: string,
		status: 'failed',
	) => Promise<void>;
};

function runnerInternals(runner: LeanTurboRunner): RunnerCleanupAccess {
	return runner as unknown as RunnerCleanupAccess;
}

function completedLane(): LaneResult {
	return {
		laneId: LANE_ID,
		status: 'completed',
		taskIds: ['1.1'],
		agent: 'coder',
		sessionId: 'child-session',
	};
}

function worktreePathFor(directory: string): string {
	return path.join(directory, 'lane-worktree');
}

function makeRunner(directory: string): LeanTurboRunner {
	const runner = new LeanTurboRunner({ directory, sessionID: SESSION_ID });
	const internal = runnerInternals(runner);
	internal._laneStatuses.set(LANE_ID, {
		laneId: LANE_ID,
		status: 'completed',
		taskIds: ['1.1'],
		worktreePath: worktreePathFor(directory),
		branchName: BRANCH_NAME,
	});
	internal._updateDurableStateLaneStatus = async () => {};
	return runner;
}

function callCleanup(
	runner: LeanTurboRunner,
	lane: LaneResult,
): Promise<MergeBackFailureInfo[]> {
	return runnerInternals(runner)._sequentialWorktreeCleanup.call(
		runner,
		[lane],
		config,
	);
}

function successfulMergeResult() {
	return {
		merged: true as const,
		strategy: 'merge' as const,
		autoCommitted: false,
		cleaned: true,
		provenance: {
			operationId: `lean:${SESSION_ID}:${LANE_ID}`,
			sourceHead: SOURCE_TIP,
			targetHeadBefore: TARGET_TIP,
			branchName: BRANCH_NAME,
			strategy: 'merge' as const,
		},
	};
}

describe('Lean Turbo landed worktree cleanup', () => {
	let tempDir = '';
	let originalInternals: typeof LeanTurboRunner._internals;

	beforeEach(() => {
		tempDir = canonicalMkdtemp('lean-landed-cleanup-');
		originalInternals = { ...LeanTurboRunner._internals };
		LeanTurboRunner._internals.getMergeStrategy = mock(() => 'merge') as never;
		LeanTurboRunner._internals.removeLaneProfileFromDisk = mock(
			async () => {},
		) as never;
		LeanTurboRunner._internals.attemptMergeBackFromDirty = mock(async () =>
			successfulMergeResult(),
		) as never;
		LeanTurboRunner._internals.removeWorktree = mock(async () => ({
			success: true,
		})) as never;
	});

	afterEach(() => {
		Object.assign(LeanTurboRunner._internals, originalInternals);
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	test('removes a landed lane only through the strict landed cleanup path', async () => {
		const remove = LeanTurboRunner._internals.removeWorktree;
		const mergeBack = LeanTurboRunner._internals.attemptMergeBackFromDirty;
		const runner = makeRunner(tempDir);
		const worktreePath = worktreePathFor(tempDir);

		await expect(callCleanup(runner, completedLane())).resolves.toEqual([]);

		expect(mergeBack).toHaveBeenCalledWith(
			worktreePath,
			BRANCH_NAME,
			tempDir,
			'merge',
			{
				commitLanding: true,
				operationId: `lean:${SESSION_ID}:${LANE_ID}`,
			},
		);
		expect(remove).toHaveBeenCalledWith(worktreePath, tempDir, {
			landed: true,
			branchName: BRANCH_NAME,
			expectedTip: SOURCE_TIP,
			worktreeDir: undefined,
		});
		expect(listRecoveryRecords(tempDir)).toEqual([]);
	});

	test('records cleanup debt and preserves recovery when strict removal fails', async () => {
		LeanTurboRunner._internals.removeWorktree = mock(async () => ({
			error: 'ignored source file prevents safe removal',
		})) as never;
		const runner = makeRunner(tempDir);
		const worktreePath = worktreePathFor(tempDir);
		const lane = completedLane();

		const failures = await callCleanup(runner, lane);

		expect(failures).toHaveLength(1);
		expect(failures[0]?.status).toBe('partial');
		expect(failures[0]?.reason).toContain('LANDED_CLEANUP_PENDING:');
		expect(lane.status).toBe('failed');
		expect(listRecoveryRecords(tempDir)).toEqual([
			expect.objectContaining({
				laneId: LANE_ID,
				branchName: BRANCH_NAME,
				worktreePath,
				status: 'partial',
				reason: expect.stringContaining('LANDED_CLEANUP_PENDING:'),
			}),
		]);
	});

	test('retries landed cleanup from the record itself, without merging again', async () => {
		await withFrozenClockAsync(async () => {
			const branchName = `swarm-lane/previous-session/${LANE_ID}`;
			const worktreePath = path.join(tempDir, 'previous-lane-worktree');
			writeRecoveryRecord(tempDir, {
				laneId: LANE_ID,
				sessionId: 'previous-session',
				branchName,
				worktreePath,
				status: 'partial',
				reason: `LANDED_CLEANUP_PENDING:${SOURCE_TIP} cleanup failed: prior removal was blocked`,
				recordedAt: Date.now(),
				replayHint: 'The merge is already landed; retry cleanup only.',
			});
			const merge = LeanTurboRunner._internals.attemptMergeBackFromDirty;
			const remove = LeanTurboRunner._internals.removeWorktree;
			const runner = makeRunner(tempDir);

			await (
				runner as unknown as {
					_settleLandedCleanupDebt: (dir?: string) => Promise<void>;
				}
			)._settleLandedCleanupDebt(undefined);

			expect(merge).not.toHaveBeenCalled();
			expect(remove).toHaveBeenCalledWith(worktreePath, tempDir, {
				landed: true,
				branchName,
				expectedTip: SOURCE_TIP,
				worktreeDir: undefined,
			});
			expect(listRecoveryRecords(tempDir)).toEqual([]);
		});
	});

	test('an earlier cleanup record cannot skip the current lane landing', async () => {
		await withFrozenClockAsync(async () => {
			const worktreePath = worktreePathFor(tempDir);
			writeRecoveryRecord(tempDir, {
				laneId: LANE_ID,
				sessionId: 'previous-session',
				branchName: BRANCH_NAME,
				worktreePath,
				status: 'partial',
				reason: `LANDED_CLEANUP_PENDING:${SOURCE_TIP} cleanup failed: prior removal was blocked`,
				recordedAt: Date.now(),
				replayHint: 'The merge is already landed; retry cleanup only.',
			});
			const merge = LeanTurboRunner._internals.attemptMergeBackFromDirty;
			const remove = LeanTurboRunner._internals.removeWorktree;
			const runner = makeRunner(tempDir);

			await expect(callCleanup(runner, completedLane())).resolves.toEqual([]);

			expect(merge).toHaveBeenCalledTimes(1);
			expect(remove).toHaveBeenCalledWith(worktreePath, tempDir, {
				landed: true,
				branchName: BRANCH_NAME,
				expectedTip: SOURCE_TIP,
				worktreeDir: undefined,
			});
			expect(listRecoveryRecords(tempDir)).toEqual([
				expect.objectContaining({
					sessionId: 'previous-session',
					worktreePath,
				}),
			]);
		});
	});
});
