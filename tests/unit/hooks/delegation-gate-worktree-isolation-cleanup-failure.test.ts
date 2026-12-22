/**
 * FR-001a: Standard worktree cleanup when merge-back is partial or fails.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	_internals,
	awaitingMergeByCallID,
	resetStandardWorktreeIsolationState,
	type StandardWorktreeDispatch,
	standardWorktreeByCallID,
} from '../../../src/hooks/delegation-gate/worktree-isolation';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import type { WorktreeHandle } from '../../../src/worktree';
import { freezeClock } from '../../helpers/test-clock';

function makeTempProject(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
	const real = fs.realpathSync(dir);
	fs.mkdirSync(path.join(real, '.swarm'), { recursive: true });
	return real;
}

/** Makes a minimal StandardWorktreeDispatch for testing. */
function makeMockDispatch(
	callID: string,
	worktreePath: string,
	branchName: string,
): StandardWorktreeDispatch {
	return {
		callID,
		parentSessionID: 'test-session',
		taskId: '1.1',
		planTaskId: '1.1',
		handle: {
			worktreePath,
			branchName,
			purpose: 'lane',
			id: `wt-${callID}`,
			sessionId: 'test-session',
		} as WorktreeHandle,
		mergeStrategy: 'merge',
		laneIndex: 0,
		worktree_dir: undefined,
	};
}

describe('FR-001a: finishStandardWorktreeDispatch cleanup on partial/failed merge', () => {
	let tempDir: string;
	let originalAttemptMergeBackFromDirty: typeof _internals.attemptMergeBackFromDirty;
	let originalRemoveWorktree: typeof _internals.removeWorktree;
	let originalRemoveLandedWorktree: typeof _internals.removeLandedWorktree;
	let originalPostMergeCleanup: typeof _internals.postMergeCleanup;
	let restoreClock = (): void => {};

	beforeEach(() => {
		restoreClock = freezeClock({ fixedNow: 1_700_000_000_000 });
		resetStandardWorktreeIsolationState();
		resetSwarmState();
		tempDir = makeTempProject('finish-std-');
		ensureAgentSession('test-session');
		originalAttemptMergeBackFromDirty = _internals.attemptMergeBackFromDirty;
		originalRemoveWorktree = _internals.removeWorktree;
		originalRemoveLandedWorktree = _internals.removeLandedWorktree;
		originalPostMergeCleanup = _internals.postMergeCleanup;
	});

	afterEach(async () => {
		restoreClock();
		_internals.attemptMergeBackFromDirty = originalAttemptMergeBackFromDirty;
		_internals.removeWorktree = originalRemoveWorktree;
		_internals.removeLandedWorktree = originalRemoveLandedWorktree;
		_internals.postMergeCleanup = originalPostMergeCleanup;
		resetStandardWorktreeIsolationState();
		resetSwarmState();
		try {
			await fs.promises.rm(tempDir, { recursive: true, force: true });
		} catch {
			// best-effort
		}
	});

	it('F-C004: partial merge preserves the worktree and branch for recovery', async () => {
		const callID = 'call-finish-partial';
		const worktreePath = path.join(tempDir, 'wt-partial');
		const branchName = 'swarm-lane/test-session/lane-0';
		const dispatch = makeMockDispatch(callID, worktreePath, branchName);

		standardWorktreeByCallID.set(callID, dispatch);
		awaitingMergeByCallID.set(callID, {
			callID,
			parentSessionID: 'test-session',
			taskId: '1.1',
			planTaskId: '1.1',
			branch: branchName,
			worktreePath,
			mergeStrategy: 'merge',
			queuedAt: Date.now(),
		});
		// Production moves the dispatch to awaiting-merge before merge-back.
		standardWorktreeByCallID.delete(callID);

		const removeCalls: Array<{ worktreePath: string; projectRoot: string }> =
			[];
		const cleanupCalls: Array<{ directory: string; branchName: string }> = [];

		_internals.removeWorktree = mock(
			async (wtPath: string, projectRoot: string) => {
				removeCalls.push({ worktreePath: wtPath, projectRoot });
				return { success: true };
			},
		);

		_internals.postMergeCleanup = mock(
			async (directory: string, branch: string) => {
				cleanupCalls.push({ directory, branchName: branch });
				return { cleaned: true };
			},
		);
		_internals.removeLandedWorktree = (worktree, project) =>
			_internals.removeWorktree(worktree, project);

		// Simulate partial merge result
		_internals.attemptMergeBackFromDirty = mock(async () => ({
			partial: true,
			stage: 'merge',
			autoCommitted: true,
			cleaned: false,
			message: 'Merge conflict in src/index.ts',
		}));

		// Import finishStandardWorktreeDispatch after mocks are set
		const { finishStandardWorktreeDispatch } = await import(
			'../../../src/hooks/delegation-gate/worktree-isolation'
		);

		await finishStandardWorktreeDispatch(tempDir, dispatch, undefined, callID);

		// F-C004: a conflict can retain uncommitted state; do not force-remove it.
		expect(removeCalls).toHaveLength(0);
		expect(cleanupCalls).toHaveLength(0);

		// Maps should be cleared
		expect(standardWorktreeByCallID.has(callID)).toBe(false);
		expect(awaitingMergeByCallID.has(callID)).toBe(false);
	});

	it('F-C004: cleanup-stage failure preserves the worktree and branch for recovery', async () => {
		const callID = 'call-finish-failed';
		const worktreePath = path.join(tempDir, 'wt-failed');
		const branchName = 'swarm-lane/test-session/lane-1';
		const dispatch = makeMockDispatch(callID, worktreePath, branchName);

		standardWorktreeByCallID.set(callID, dispatch);
		awaitingMergeByCallID.set(callID, {
			callID,
			parentSessionID: 'test-session',
			taskId: '1.1',
			planTaskId: '1.1',
			branch: branchName,
			worktreePath,
			mergeStrategy: 'merge',
			queuedAt: Date.now(),
		});
		// Production moves the dispatch to awaiting-merge before merge-back.
		standardWorktreeByCallID.delete(callID);

		const removeCalls: Array<{ worktreePath: string; projectRoot: string }> =
			[];
		const cleanupCalls: Array<{ directory: string; branchName: string }> = [];

		_internals.removeWorktree = mock(
			async (wtPath: string, projectRoot: string) => {
				removeCalls.push({ worktreePath: wtPath, projectRoot });
				return { success: true };
			},
		);

		_internals.postMergeCleanup = mock(
			async (directory: string, branch: string) => {
				cleanupCalls.push({ directory, branchName: branch });
				return { cleaned: true };
			},
		);
		_internals.removeLandedWorktree = (worktree, project) =>
			_internals.removeWorktree(worktree, project);

		// Simulate failed merge result
		_internals.attemptMergeBackFromDirty = mock(async () => ({
			failed: true,
			stage: 'cleanup',
			message: 'Auto-commit and clean both failed',
		}));

		const { finishStandardWorktreeDispatch } = await import(
			'../../../src/hooks/delegation-gate/worktree-isolation'
		);

		await finishStandardWorktreeDispatch(tempDir, dispatch, undefined, callID);

		// F-C004: cleanup-stage failure may retain dirty work; do not force-remove it.
		expect(removeCalls).toHaveLength(0);
		expect(cleanupCalls).toHaveLength(0);

		// Maps should be cleared
		expect(standardWorktreeByCallID.has(callID)).toBe(false);
		expect(awaitingMergeByCallID.has(callID)).toBe(false);
	});
});
