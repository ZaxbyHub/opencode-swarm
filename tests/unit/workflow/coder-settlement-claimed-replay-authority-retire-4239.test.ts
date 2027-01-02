import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackgroundWorktreeDescriptor } from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import {
	_internals as epicStartInternals,
	findInFlightCoderWork,
} from '../../../src/epic/start';
import { recordWorktreeProvisioningOwner } from '../../../src/hooks/delegation-gate/worktree-provisioning-owner';
import {
	claimWorktreeRecoveryAuthority,
	publishWorktreeRecoveryAuthority,
	releaseWorktreeRecoveryClaim,
	scanWorktreeRecoveryAuthoritiesForRecovery,
} from '../../../src/hooks/delegation-gate/worktree-recovery-authority';
import {
	beginCoderSettlement,
	recoverCoderSettlement,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { commitWorkflowWalHead } from '../../../src/workflow/workflow-wal-file';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
} from '../worktree/_merge-empty-lane-4217-helpers';

afterEach(() => {
	settlementInternals.liveDispatches.clear();
	cleanupLaneFixtures4217();
});

for (const [releaseClaim, distinctCanonical] of [
	[false, false],
	[true, false],
	[false, true],
] as const) {
	test(`committed claimant WAL replay finalizes its ${releaseClaim ? 'released' : 'active'} exact claim after lane cleanup${distinctCanonical ? ' using the descriptor canonical values' : ''}`, async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: true,
			label: 'claimed-replay-retire',
			trustedBase: true,
		});
		const taskId = '1.1';
		const originalHead = git(lane.root, 'rev-parse', 'HEAD');
		const sourceHead = git(lane.worktreePath, 'rev-parse', 'HEAD');
		fs.writeFileSync(path.join(lane.root, 'target-only.txt'), 'target work\n');
		git(lane.root, 'add', 'target-only.txt');
		git(lane.root, 'commit', '-m', 'advance target before recovery');
		const targetHead = git(lane.root, 'rev-parse', 'HEAD');

		// Neither the lane values nor the project root, so only the descriptor's
		// canonical fields can match the authority.
		const canonical = distinctCanonical
			? {
					canonicalBranch: 'swarm/canonical',
					canonicalPath: path.join(lane.root, '.swarm', 'canonical'),
				}
			: undefined;

		const published = publishWorktreeRecoveryAuthority(lane.root, {
			originalCallID: lane.dispatch.callID,
			parentSessionId: lane.dispatch.parentSessionID,
			taskId,
			reservationId: 'claimed-replay-reservation',
			generation: 1,
			canonicalBranch: canonical?.canonicalBranch ?? lane.branchName,
			canonicalPath: canonical?.canonicalPath ?? lane.root,
			laneBranch: lane.branchName,
			lanePath: lane.worktreePath,
			expectedPrimaryHead: originalHead,
			sourceBaseOid: originalHead,
			sourceHeadOid: sourceHead,
			targetHeadOid: targetHead,
			strategy: 'merge',
		});
		if (!published.ok) throw new Error(published.code);
		const claim = await claimWorktreeRecoveryAuthority(lane.root, {
			authorityDigest: published.authority.authorityDigest,
			claimantCallID: 'claimed-replay-call',
			claimantSessionId: 'claimed-replay-session',
			leaseMs: 60_000,
			createChildSession: () => 'claimed-replay-child',
		});
		if (!claim.ok) throw new Error(claim.code);

		const transitionId = 'coder:claimed-replay-call';
		const descriptor: BackgroundWorktreeDescriptor = {
			callID: 'claimed-replay-call',
			parentSessionId: 'claimed-replay-session',
			taskId,
			planTaskId: taskId,
			worktreePath: lane.worktreePath,
			branchName: lane.branchName,
			worktreeId: lane.dispatch.handle.id,
			worktreeSessionId: 'claimed-replay-child',
			mergeStrategy: 'merge',
			laneIndex: lane.dispatch.laneIndex,
			worktreeDir: null,
			reservationId: 'claimed-replay-reservation',
			generation: 1,
			...canonical,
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
			callID: descriptor.callID,
			parentSessionId: descriptor.parentSessionId,
			worktreeSessionId: descriptor.worktreeSessionId,
			taskId,
			reservationId: descriptor.reservationId,
			generation: descriptor.generation,
			branchName: descriptor.branchName,
		});

		git(lane.root, 'merge', '--no-edit', sourceHead);
		git(lane.root, 'worktree', 'remove', lane.worktreePath);
		git(lane.root, 'branch', '-d', lane.branchName);
		const walPath = path.join(
			lane.root,
			'.swarm',
			'coder-settlements',
			`${taskId}.json`,
		);
		const wal = JSON.parse(fs.readFileSync(walPath, 'utf8'));
		const serialized = JSON.stringify({
			...wal,
			state: 'COMMITTED',
			cleanupComplete: false,
			mergeProvenance: {
				operationId: transitionId,
				sourceHead,
				targetHeadBefore: targetHead,
				branchName: lane.branchName,
				strategy: 'merge',
			},
		});
		fs.writeFileSync(walPath, serialized);
		// #4240: re-seal the head over the patched WAL bytes.
		commitWorkflowWalHead(
			'coder-settlement',
			walPath,
			taskId,
			Buffer.from(serialized),
		);
		if (releaseClaim) {
			if (!claim.authority.claim) throw new Error('claim state missing');
			const released = releaseWorktreeRecoveryClaim(lane.root, {
				authorityDigest: published.authority.authorityDigest,
				claimantCallID: 'claimed-replay-call',
				claimRevision: claim.authority.claim.claimRevision,
				rawToken: claim.rawToken,
			});
			if (!released.ok) throw new Error(released.code);
		}
		const before = scanWorktreeRecoveryAuthoritiesForRecovery(lane.root);
		if (before.status !== 'ok') throw new Error(before.status);
		expect(before.authorities[0].status).toBe(
			releaseClaim ? 'preserved' : 'claimed',
		);

		expect(await recoverCoderSettlement(lane.root, taskId)).toBeNull();
		const after = scanWorktreeRecoveryAuthoritiesForRecovery(lane.root);
		if (after.status !== 'ok') throw new Error(after.status);
		expect(after.authorities[0].status).toBe('finalized');
		expect(fs.existsSync(claim.credentialPath)).toBe(false);
		expect(JSON.parse(fs.readFileSync(walPath, 'utf8')).cleanupComplete).toBe(
			true,
		);
		// The fixture keeps an unrelated in-memory dispatch registered until afterEach.
		// Isolate the durable gates that committed-WAL recovery must clear.
		const countDispatches = epicStartInternals.countTrackedWorktreeDispatches;
		epicStartInternals.countTrackedWorktreeDispatches = () => 0;
		try {
			expect(await findInFlightCoderWork(lane.root)).toEqual([]);
		} finally {
			epicStartInternals.countTrackedWorktreeDispatches = countDispatches;
		}
	}, 45_000);
}
