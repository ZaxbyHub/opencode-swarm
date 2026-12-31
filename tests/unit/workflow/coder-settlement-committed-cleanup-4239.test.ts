import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackgroundWorktreeDescriptor } from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { resetStandardWorktreeIsolationState } from '../../../src/hooks/delegation-gate/worktree-isolation';
import {
	claimWorktreeRecoveryAuthority,
	publishWorktreeRecoveryAuthority,
	scanWorktreeRecoveryAuthoritiesForRecovery,
} from '../../../src/hooks/delegation-gate/worktree-recovery-authority';
import {
	beginCoderSettlement,
	completeCoderSettlementCleanup,
	releaseCoderDispatchOwnership,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { commitWorkflowWalHead } from '../../../src/workflow/workflow-wal-file';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	type LaneFixture,
} from '../worktree/_merge-empty-lane-4217-helpers';

afterEach(() => {
	settlementInternals.liveDispatches.clear();
	resetStandardWorktreeIsolationState();
	cleanupLaneFixtures4217();
});

const taskId = '1.1';

function lane4239(laneCommit: boolean): LaneFixture {
	return createLaneFixture4217('merge', {
		laneCommit,
		label: 'committed-cleanup',
		trustedBase: true,
	});
}

/** Open a settlement while the lane exists; `commit` rewrites it to COMMITTED. */
async function openWal(
	lane: LaneFixture,
	descriptorPatch: Partial<BackgroundWorktreeDescriptor> = {},
) {
	const callID = descriptorPatch.callID ?? lane.dispatch.callID;
	const transitionId = `coder:${callID}`;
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
		worktree: {
			callID,
			parentSessionId: lane.dispatch.parentSessionID,
			taskId,
			planTaskId: taskId,
			worktreePath: lane.worktreePath,
			branchName: lane.branchName,
			worktreeId: lane.dispatch.handle.id,
			worktreeSessionId: lane.dispatch.handle.sessionId,
			mergeStrategy: 'merge',
			laneIndex: 0,
			worktreeDir: null,
			...descriptorPatch,
		},
	});
	releaseCoderDispatchOwnership(lane.root, taskId, transitionId);
	const file = path.join(
		lane.root,
		'.swarm',
		'coder-settlements',
		`${taskId}.json`,
	);
	return {
		commit: (patch: Record<string, unknown> = {}): void => {
			const serialized = JSON.stringify({
				...JSON.parse(fs.readFileSync(file, 'utf8')),
				state: 'COMMITTED',
				accepted: false,
				cleanupComplete: false,
				...patch,
			});
			fs.writeFileSync(file, serialized);
			// #4240: re-seal the head over the patched WAL bytes.
			commitWorkflowWalHead(
				'coder-settlement',
				file,
				taskId,
				Buffer.from(serialized),
			);
		},
		cleanupComplete: (): unknown =>
			JSON.parse(fs.readFileSync(file, 'utf8')).cleanupComplete,
		run: () => completeCoderSettlementCleanup(lane.root, taskId, transitionId),
	};
}

const preservedTags = (lane: LaneFixture): string[] =>
	git(lane.root, 'tag', '--list', 'swarm-preserved-*')
		.split('\n')
		.filter(Boolean);
const laneBranchExists = (lane: LaneFixture): boolean =>
	git(lane.root, 'branch', '--list', lane.branchName) !== '';

describe('#4239 non-accepted COMMITTED settlement is not landing proof', () => {
	test('a denied dirty lane is preserved to a tag and cleanup converges', async () => {
		const lane = lane4239(false);
		fs.writeFileSync(path.join(lane.worktreePath, 'late.txt'), 'unsaved\n');
		const wal = await openWal(lane);
		wal.commit();

		await wal.run();

		expect(wal.cleanupComplete()).toBe(true);
		expect(fs.existsSync(lane.worktreePath)).toBe(false);
		expect(laneBranchExists(lane)).toBe(false);
		const [tag] = preservedTags(lane);
		expect(git(lane.root, 'show', `${tag}:late.txt`)).toBe('unsaved');
	}, 30_000);

	test('a denied committed lane keeps its unmerged tip and cleanup converges', async () => {
		const lane = lane4239(true);
		const tip = git(lane.worktreePath, 'rev-parse', 'HEAD');
		// A signing default must not turn the lightweight tag into a failure.
		git(lane.root, 'config', 'tag.gpgSign', 'true');
		const wal = await openWal(lane);
		wal.commit();

		await wal.run();

		expect(wal.cleanupComplete()).toBe(true);
		expect(fs.existsSync(lane.worktreePath)).toBe(false);
		expect(laneBranchExists(lane)).toBe(false);
		const tags = preservedTags(lane);
		expect(tags).toHaveLength(1);
		expect(git(lane.root, 'rev-parse', tags[0])).toBe(tip);
	}, 30_000);

	test('a lane directory already gone still tags the tip and converges', async () => {
		const lane = lane4239(true);
		const tip = git(lane.worktreePath, 'rev-parse', 'HEAD');
		const wal = await openWal(lane);
		git(lane.root, 'worktree', 'remove', lane.worktreePath);
		wal.commit();

		await wal.run();

		expect(wal.cleanupComplete()).toBe(true);
		expect(laneBranchExists(lane)).toBe(false);
		expect(git(lane.root, 'rev-parse', preservedTags(lane)[0])).toBe(tip);
	}, 30_000);

	test('an unwritable preservation tag leaves lane, branch and WAL untouched', async () => {
		const lane = lane4239(true);
		const tip = git(lane.worktreePath, 'rev-parse', 'HEAD');
		// A ref directory at the tag's name makes `git tag` fail.
		git(
			lane.root,
			'tag',
			`swarm-preserved-${lane.dispatch.callID}-${tip.slice(0, 8)}/block`,
		);
		const wal = await openWal(lane);
		wal.commit();

		await wal.run();

		expect(wal.cleanupComplete()).toBe(false);
		expect(fs.existsSync(lane.worktreePath)).toBe(true);
		expect(git(lane.root, 'rev-parse', lane.branchName)).toBe(tip);
	}, 30_000);
});

/** Publish an authority for the lane as a claimant of `call-A` would see it. */
function publish(lane: LaneFixture, sourceHead: string) {
	const head = git(lane.root, 'rev-parse', 'HEAD');
	const published = publishWorktreeRecoveryAuthority(lane.root, {
		originalCallID: 'call-A',
		parentSessionId: lane.dispatch.parentSessionID,
		taskId,
		reservationId: 'reservation-A',
		generation: 1,
		canonicalBranch: lane.branchName,
		canonicalPath: lane.root,
		laneBranch: lane.branchName,
		lanePath: lane.worktreePath,
		expectedPrimaryHead: head,
		sourceBaseOid: head,
		sourceHeadOid: sourceHead,
		targetHeadOid: head,
		strategy: 'merge',
	});
	if (!published.ok) throw new Error(published.code);
	return published.authority;
}

const authorityStatus = (lane: LaneFixture): string => {
	const scanned = scanWorktreeRecoveryAuthoritiesForRecovery(lane.root);
	if (scanned.status !== 'ok') throw new Error(scanned.status);
	return scanned.authorities[0].status;
};

/** Merge the lane, remove it, and describe that merge in the WAL patch. */
function landLane(lane: LaneFixture, operationId: string) {
	const targetHeadBefore = git(lane.root, 'rev-parse', 'HEAD');
	const sourceHead = git(lane.worktreePath, 'rev-parse', 'HEAD');
	git(lane.root, 'merge', '--no-edit', sourceHead);
	git(lane.root, 'worktree', 'remove', lane.worktreePath);
	git(lane.root, 'branch', '-d', lane.branchName);
	return {
		accepted: true,
		mergeProvenance: {
			operationId,
			sourceHead,
			targetHeadBefore,
			branchName: lane.branchName,
			strategy: 'merge',
		},
	};
}

describe('#4239 claimant that committed on top of the preserved head', () => {
	for (const related of [true, false]) {
		test(`${related ? 'retires an ancestor' : 'refuses an unrelated'} authority head`, async () => {
			const lane = lane4239(true);
			const preserved = related
				? git(lane.worktreePath, 'rev-parse', 'HEAD')
				: git(
						lane.root,
						'commit-tree',
						git(lane.root, 'rev-parse', 'HEAD^{tree}'),
						'-m',
						'unrelated',
					);
			const authority = publish(lane, preserved);
			const claim = await claimWorktreeRecoveryAuthority(lane.root, {
				authorityDigest: authority.authorityDigest,
				claimantCallID: 'call-B',
				claimantSessionId: lane.dispatch.parentSessionID,
				leaseMs: 60_000,
				createChildSession: () => 'child-B',
			});
			if (!claim.ok) throw new Error(claim.code);
			const wal = await openWal(lane, {
				callID: 'call-B',
				reservationId: 'reservation-A',
				generation: 1,
			});
			fs.writeFileSync(path.join(lane.worktreePath, 'more.txt'), 'more\n');
			git(lane.worktreePath, 'add', 'more.txt');
			git(lane.worktreePath, 'commit', '-m', 'claimant commit');
			wal.commit(landLane(lane, 'coder:call-B'));

			await wal.run();

			expect(authorityStatus(lane)).toBe(related ? 'finalized' : 'claimed');
			expect(wal.cleanupComplete()).toBe(related);
		}, 45_000);
	}
});

describe('#4239 COMMITTED settlement authority retirement without provenance', () => {
	test('retires nothing and completes cleanup', async () => {
		const lane = lane4239(true);
		publish(lane, git(lane.worktreePath, 'rev-parse', 'HEAD'));
		const wal = await openWal(lane, { callID: 'call-B' });
		wal.commit();

		await wal.run();

		expect(wal.cleanupComplete()).toBe(true);
		expect(authorityStatus(lane)).toBe('preserved');
	}, 30_000);

	test('stays pending when provenance exists but cannot be derived', async () => {
		const lane = lane4239(true);
		publish(lane, git(lane.worktreePath, 'rev-parse', 'HEAD'));
		const wal = await openWal(lane, { callID: 'call-B' });
		const landed = landLane(lane, 'coder:call-B');
		// An unknown revision makes the merge-base derivation fail.
		landed.mergeProvenance.targetHeadBefore = 'f'.repeat(40);
		wal.commit(landed);

		await wal.run();

		expect(wal.cleanupComplete()).toBe(false);
		expect(authorityStatus(lane)).toBe('preserved');
	}, 30_000);
});
