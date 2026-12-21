import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackgroundWorktreeDescriptor } from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { findInFlightCoderWork } from '../../../src/epic/start';
import { finishStandardWorktreeDispatch } from '../../../src/hooks/delegation-gate/worktree-isolation';
import { recordWorktreeProvisioningOwner } from '../../../src/hooks/delegation-gate/worktree-provisioning-owner';
import { scanWorktreeRecoveryAuthoritiesForRecovery } from '../../../src/hooks/delegation-gate/worktree-recovery-authority';
import { ensureAgentSession } from '../../../src/state';
import {
	_internals as settlementInternals,
	beginCoderSettlement,
	recordCoderMergeProvenance,
	recoverCoderSettlement,
	releaseCoderDispatchOwnership,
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

test('verified settlement recovery retires its preserved authority after removing the lane', async () => {
	const lane = createLaneFixture4217('merge', {
		laneCommit: false,
		label: 'authority',
		trustedBase: true,
	});
	// Match provisioning's runtime-state exclusion before recovery may stage files.
	const commonDir = git(lane.root, 'rev-parse', '--git-common-dir');
	fs.appendFileSync(
		path.resolve(lane.root, commonDir, 'info', 'exclude'),
		'\n.swarm/\n',
	);
	const taskId = '1.1';
	const dispatch = { ...lane.dispatch, taskId, planTaskId: taskId };
	const transitionId = `coder:${dispatch.callID}`;
	const base = git(lane.root, 'rev-parse', 'HEAD');
	const descriptor: BackgroundWorktreeDescriptor = {
		callID: dispatch.callID,
		parentSessionId: dispatch.parentSessionID,
		taskId,
		planTaskId: taskId,
		worktreePath: lane.worktreePath,
		branchName: lane.branchName,
		worktreeId: dispatch.handle.id,
		worktreeSessionId: dispatch.handle.sessionId,
		mergeStrategy: 'merge',
		laneIndex: dispatch.laneIndex,
		worktreeDir: null,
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
		callID: dispatch.callID,
		parentSessionId: dispatch.parentSessionID,
		worktreeSessionId: dispatch.handle.sessionId,
		taskId,
	});

	const failed = await finishStandardWorktreeDispatch(
		lane.root,
		dispatch,
		undefined,
		dispatch.callID,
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
	const before = scanWorktreeRecoveryAuthoritiesForRecovery(lane.root);
	if (before.status !== 'ok') throw new Error(before.status);
	expect(before.authorities).toHaveLength(1);
	expect(before.authorities[0].status).toBe('preserved');
	expect(await findInFlightCoderWork(lane.root)).toEqual(
		expect.arrayContaining([
			expect.stringContaining('preserved/claimed worktree recovery lane'),
		]),
	);

	releaseCoderDispatchOwnership(lane.root, taskId, transitionId);
	expect(await recoverCoderSettlement(lane.root, taskId)).not.toBeNull();

	const cleanupAdvisories = ensureAgentSession(
		dispatch.parentSessionID,
		'architect',
		lane.root,
	).pendingAdvisoryMessages;
	expect(fs.existsSync(lane.worktreePath), cleanupAdvisories?.join('\n')).toBe(
		false,
	);
	expect(git(lane.root, 'rev-parse', 'HEAD')).toBe(base);
	const wal = JSON.parse(
		fs.readFileSync(
			path.join(lane.root, '.swarm', 'coder-settlements', `${taskId}.json`),
			'utf8',
		),
	);
	expect(wal.state).toBe('COMMITTED');
	expect(await findInFlightCoderWork(lane.root)).toEqual([]);
}, 30_000);
