import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackgroundWorktreeDescriptor } from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { findInFlightCoderWork } from '../../../src/epic/start';
import { finishStandardWorktreeDispatch } from '../../../src/hooks/delegation-gate/worktree-isolation';
import { recordWorktreeProvisioningOwner } from '../../../src/hooks/delegation-gate/worktree-provisioning-owner';
import { scanWorktreeRecoveryAuthoritiesForRecovery } from '../../../src/hooks/delegation-gate/worktree-recovery-authority';
import {
	beginCoderSettlement,
	completeCoderSettlementCleanup,
	recordCoderMergeProvenance,
	recoverCoderSettlement,
	releaseCoderDispatchOwnership,
	settleCoderDispatch,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
} from '../worktree/_merge-empty-lane-4217-helpers';

afterEach(() => {
	settlementInternals.liveDispatches.clear();
	cleanupLaneFixtures4217();
});

test('settlement retires authority published with the foreground dispatch identity', async () => {
	const lane = createLaneFixture4217('merge', {
		laneCommit: false,
		label: 'foreground-authority',
		trustedBase: true,
	});
	const taskId = '1.1';
	const { callID, parentSessionID, handle, laneIndex } = lane.dispatch;
	const transitionId = `coder:${callID}`;
	const reservationId = `foreground:${parentSessionID}:${taskId}:${callID}`;
	const generation = 2;
	const dispatch = {
		...lane.dispatch,
		taskId,
		planTaskId: taskId,
		reservationId,
		generation,
		canonicalPath: lane.root,
	};
	const descriptor: BackgroundWorktreeDescriptor = {
		callID,
		parentSessionId: parentSessionID,
		taskId,
		planTaskId: taskId,
		worktreePath: lane.worktreePath,
		branchName: lane.branchName,
		worktreeId: handle.id,
		worktreeSessionId: handle.sessionId,
		mergeStrategy: 'merge',
		laneIndex,
		worktreeDir: null,
		reservationId,
		generation,
		canonicalPath: lane.root,
	};
	await beginCoderSettlement({
		directory: lane.root,
		taskId,
		transitionId,
		actor: 'architect',
		expectedGeneration: 0,
		context: {
			declaredFiles: ['result.txt'],
			baseline: captureWorkspaceSnapshot(lane.worktreePath),
			workflowGeneration: 0,
		},
		worktree: descriptor,
	});
	recordWorktreeProvisioningOwner(lane.root, {
		callID,
		parentSessionId: parentSessionID,
		worktreeSessionId: handle.sessionId,
		taskId,
		reservationId,
		generation,
		branchName: lane.branchName,
	});

	const failed = await finishStandardWorktreeDispatch(
		lane.root,
		dispatch,
		undefined,
		callID,
		{
			operationId: transitionId,
			onBeforeMerge: (provenance) =>
				recordCoderMergeProvenance({
					directory: lane.root,
					taskId,
					transitionId,
					provenance,
					observedFiles: [],
				}),
		},
	);
	expect(failed.outcome).toBe('failed');
	const published = scanWorktreeRecoveryAuthoritiesForRecovery(lane.root);
	expect(published).toMatchObject({
		status: 'ok',
		authorities: [
			{
				status: 'preserved',
				immutable: { canonicalPath: lane.root, reservationId, generation },
			},
		],
	});

	releaseCoderDispatchOwnership(lane.root, taskId, transitionId);
	expect(await recoverCoderSettlement(lane.root, taskId)).not.toBeNull();
	expect(fs.existsSync(lane.worktreePath)).toBe(false);
	expect(await findInFlightCoderWork(lane.root)).toEqual([]);
}, 30_000);

test('a denied committed settlement preserves dirty work without treating it as landed', async () => {
	const lane = createLaneFixture4217('merge', {
		laneCommit: false,
		label: 'denied-authority',
		trustedBase: true,
	});
	const taskId = '1.1';
	const { callID, parentSessionID, handle, laneIndex } = lane.dispatch;
	const transitionId = `coder:${callID}`;
	const baseline = captureWorkspaceSnapshot(lane.worktreePath);
	await beginCoderSettlement({
		directory: lane.root,
		taskId,
		transitionId,
		actor: 'architect',
		expectedGeneration: 0,
		context: {
			declaredFiles: ['result.txt'],
			baseline,
			workflowGeneration: 0,
		},
		worktree: {
			callID,
			parentSessionId: parentSessionID,
			taskId,
			planTaskId: taskId,
			worktreePath: lane.worktreePath,
			branchName: lane.branchName,
			worktreeId: handle.id,
			worktreeSessionId: handle.sessionId,
			mergeStrategy: 'merge',
			laneIndex,
			worktreeDir: null,
		},
	});
	const contents = 'dirty result from the denied dispatch\n';
	fs.writeFileSync(path.join(lane.worktreePath, 'result.txt'), contents);
	await settleCoderDispatch({
		directory: lane.root,
		taskId,
		transitionId,
		accepted: false,
		observedFiles: ['result.txt'],
		testEngineerExempt: false,
	});
	await completeCoderSettlementCleanup(lane.root, taskId, transitionId);

	const tags = git(lane.root, 'tag', '--list', 'swarm-preserved-*')
		.split('\n')
		.filter(Boolean);
	expect(tags).toHaveLength(1);
	expect(git(lane.root, 'show', `${tags[0]}:result.txt`)).toBe(
		contents.trimEnd(),
	);
	expect(git(lane.root, 'show', 'HEAD:result.txt')).toBe('base');
	expect(fs.existsSync(lane.worktreePath)).toBe(false);
}, 30_000);
