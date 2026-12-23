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
	recordCoderMergeProvenance,
	recoverCoderSettlement,
	releaseCoderDispatchOwnership,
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

// `standard` is publication's own fallback identity. The `foreground` shapes are
// what standard dispatch records: a per-call reservation carried by the WAL
// descriptor either directly or only through its provisioning owner.
for (const shape of [
	'standard',
	'foreground',
	'foreground-owner-only',
] as const) {
	test(`verified settlement recovery retires its preserved authority after removing the lane (${shape})`, async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label: 'authority',
			trustedBase: true,
		});
		const taskId = '1.1';
		const reservationId = `foreground:${lane.dispatch.parentSessionID}:${taskId}:${lane.dispatch.callID}`;
		const owner = { reservationId, generation: 2, branchName: lane.branchName };
		const dispatch = {
			...lane.dispatch,
			taskId,
			planTaskId: taskId,
			// Production value: standard dispatch records the project root.
			canonicalPath: lane.root,
			...(shape === 'standard'
				? {}
				: { reservationId, generation: 2, provisioningOwner: owner }),
		};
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
			...(shape === 'standard' ? {} : { provisioningOwner: owner }),
			...(shape === 'foreground' ? { reservationId, generation: 2 } : {}),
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
			...(shape === 'standard' ? {} : owner),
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

		expect(fs.existsSync(lane.worktreePath)).toBe(false);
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
}
