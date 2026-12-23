/**
 * Issue #4217 follow-up (PR #4235 review F1): a zero-commit lane whose dirty
 * work was left STAGED by a rejected auto-commit must not be reported landed
 * by RECOVERY either.
 *
 * Path pinned here, end to end with real git: the first merge-back fails
 * closed (the empty-range guard sees the staged work), but it already ran
 * `onBeforeMerge`, so the real `recordCoderMergeProvenance` persisted
 * provenance with `sourceHead == targetHeadBefore == base` in the DISPATCHED
 * WAL. The next `recoverCoderSettlement` called `reconcileLandedMerge`, whose
 * ancestry check (`base` is an ancestor of HEAD) answered `landed`, so recovery
 * committed the settlement and force-removed the lane worktree, destroying the
 * staged work. The resume arm of `attemptMergeBackFromDirty` had the same flaw
 * (`merged: true, reconciled: true` before any worktree probe).
 *
 * The 'merge' case is the same loss at base (5df5fe414): an empty merge lane
 * fails its squash-unstaged landing ("No parsable incoming paths") and
 * recovery's ancestry check then reported it landed.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackgroundWorktreeDescriptor } from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import {
	awaitingMergeByCallID,
	finishStandardWorktreeDispatch,
	type StandardWorktreeDispatch,
	standardWorktreeByCallID,
	_internals as worktreeIsolationInternals,
} from '../../../src/hooks/delegation-gate/worktree-isolation';
import { recordWorktreeProvisioningOwner } from '../../../src/hooks/delegation-gate/worktree-provisioning-owner';
import { ensureAgentSession } from '../../../src/state';
import {
	beginCoderSettlement,
	completeCoderSettlementCleanup,
	recordCoderMergeProvenance,
	recoverCoderSettlement,
	releaseCoderDispatchOwnership,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import {
	attemptMergeBackFromDirty,
	type MergeOperationProvenance,
} from '../../../src/worktree/merge';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	installRejectingPreCommitHook,
	type LaneFixture,
} from './_merge-empty-lane-4217-helpers';

const TASK_ID = '1.1';
const LANE_EDIT = 'LANE WORK (uncommitted)\n';
/** Each case drives several real git subprocess chains; Windows CI is slow. */
const RECOVERY_TEST_TIMEOUT_MS = 30_000;

beforeEach(() => {
	settlementInternals.liveDispatches.clear();
	standardWorktreeByCallID.clear();
});

afterEach(() => {
	settlementInternals.liveDispatches.clear();
	standardWorktreeByCallID.clear();
	awaitingMergeByCallID.clear();
	cleanupLaneFixtures4217();
});

interface SettlementFixture {
	lane: LaneFixture;
	dispatch: StandardWorktreeDispatch;
	transitionId: string;
	base: string;
}

/** A DISPATCHED coder settlement WAL for an empty lane, with its owner. */
async function beginEmptyLaneSettlement(
	strategy: 'cherry-pick' | 'merge',
	label: string,
): Promise<SettlementFixture> {
	const lane = createLaneFixture4217(strategy, {
		laneCommit: false,
		label,
		trustedBase: true,
	});
	// Production excludes runtime state before dispatch. Match that here so
	// recovery's auto-commit cannot stage newly recreated .swarm files.
	const commonDir = git(lane.root, 'rev-parse', '--git-common-dir');
	fs.appendFileSync(
		path.resolve(lane.root, commonDir, 'info', 'exclude'),
		'\n.swarm/\n',
	);
	const dispatch: StandardWorktreeDispatch = {
		...lane.dispatch,
		taskId: TASK_ID,
		planTaskId: TASK_ID,
	};
	const transitionId = `coder:${dispatch.callID}`;
	const descriptor: BackgroundWorktreeDescriptor = {
		callID: dispatch.callID,
		parentSessionId: dispatch.parentSessionID,
		taskId: TASK_ID,
		planTaskId: TASK_ID,
		worktreePath: lane.worktreePath,
		branchName: lane.branchName,
		worktreeId: dispatch.handle.id,
		worktreeSessionId: dispatch.handle.sessionId,
		mergeStrategy: strategy,
		laneIndex: dispatch.laneIndex,
		worktreeDir: null,
	};
	await beginCoderSettlement({
		directory: lane.root,
		taskId: TASK_ID,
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
		taskId: TASK_ID,
	});
	return {
		lane,
		dispatch,
		transitionId,
		base: git(lane.root, 'rev-parse', 'HEAD'),
	};
}

/** The production first merge-back, with the real provenance persistence. */
async function firstMergeBack(fx: SettlementFixture) {
	let merged = false;
	const result = await finishStandardWorktreeDispatch(
		fx.lane.root,
		fx.dispatch,
		undefined,
		fx.dispatch.callID,
		{
			operationId: fx.transitionId,
			onBeforeMerge: (provenance) =>
				recordCoderMergeProvenance({
					directory: fx.lane.root,
					taskId: TASK_ID,
					transitionId: fx.transitionId,
					provenance,
					observedFiles: ['result.txt'],
				}),
			onMerged: async () => {
				merged = true;
			},
		},
	);
	return { result, merged };
}

function readWal(fx: SettlementFixture): {
	state: string;
	mergeProvenance?: MergeOperationProvenance;
} {
	return JSON.parse(
		fs.readFileSync(
			path.join(fx.lane.root, '.swarm', 'coder-settlements', `${TASK_ID}.json`),
			'utf8',
		),
	);
}

/** Rejected auto-commit: the lane edit is staged, the branch stays empty. */
async function failFirstMergeBackWithStagedWork(
	fx: SettlementFixture,
): Promise<void> {
	installRejectingPreCommitHook(fx.lane);
	fs.writeFileSync(path.join(fx.lane.worktreePath, 'result.txt'), LANE_EDIT);

	const first = await firstMergeBack(fx);

	expect(first.merged).toBe(false);
	expect(first.result.outcome).toBe('failed');
	expect(git(fx.lane.worktreePath, 'diff', '--cached', '--name-only')).toBe(
		'result.txt',
	);
	const wal = readWal(fx);
	expect(wal.state).toBe('DISPATCHED');
	expect(wal.mergeProvenance).toBeUndefined();
	// The foreground failure path releases ownership so recovery can retry
	// (delegation-gate.ts, issue #2214 settle-failure catch).
	releaseCoderDispatchOwnership(fx.lane.root, TASK_ID, fx.transitionId);
}

function expectLanePreservedWithStagedEdit(fx: SettlementFixture): void {
	expect(fs.existsSync(fx.lane.worktreePath)).toBe(true);
	expect(
		fs.readFileSync(path.join(fx.lane.worktreePath, 'result.txt'), 'utf8'),
	).toBe(LANE_EDIT);
	const staged = git(
		fx.lane.worktreePath,
		'diff',
		'--cached',
		'--name-only',
	).split('\n');
	expect(staged).toContain('result.txt');
	expect(
		staged.every((file) => file === 'result.txt' || file.startsWith('.swarm/')),
	).toBe(true);
	expect(git(fx.lane.root, 'rev-parse', 'HEAD')).toBe(fx.base);
	expect(git(fx.lane.root, 'rev-parse', fx.lane.branchName)).toBe(fx.base);
}

describe('#4217 follow-up — regression: recovery reported a dirty empty lane landed (F1)', () => {
	for (const strategy of ['cherry-pick', 'merge'] as const) {
		test(
			`${strategy}: recoverCoderSettlement fails closed and keeps the staged work`,
			async () => {
				// Previous code: reconcileLandedMerge answered landed via ancestry
				// (base is an ancestor of HEAD), recovery committed the settlement and
				// cleanupRecoveredWorktree force-removed the lane with the staged edit.
				const fx = await beginEmptyLaneSettlement(strategy, `f1-recover`);
				await failFirstMergeBackWithStagedWork(fx);

				let thrown: unknown;
				try {
					await recoverCoderSettlement(fx.lane.root, TASK_ID);
				} catch (error) {
					thrown = error;
				}

				// Data-loss assertions first, so a regression reports the lost lane.
				expectLanePreservedWithStagedEdit(fx);
				expect(readWal(fx).state).toBe('DISPATCHED');
				expect(thrown).toBeInstanceOf(Error);
				const message = (thrown as Error).message;
				expect(message).toContain('CODER_SETTLEMENT_MERGE_RECOVERY_REQUIRED');
				expect(message).toContain('Auto-commit failed');
				expect(message).toContain('do not remove the WAL by hand');
			},
			RECOVERY_TEST_TIMEOUT_MS,
		);
	}

	test(
		'resume arm: attemptMergeBackFromDirty does not report the dirty empty lane reconciled',
		async () => {
			// Previous code: the resume arm returned
			// `{ merged: true, reconciled: true }` on the ancestry answer before any
			// worktree probe, so its caller force-removed the lane.
			const fx = await beginEmptyLaneSettlement('cherry-pick', 'f1-resume');
			await failFirstMergeBackWithStagedWork(fx);

			const result = await attemptMergeBackFromDirty(
				fx.lane.worktreePath,
				fx.lane.branchName,
				fx.lane.root,
				'cherry-pick',
				{ operationId: fx.transitionId },
			);

			expect(result).toMatchObject({ failed: true, stage: 'cleanup' });
			expect('merged' in result).toBe(false);
			const message = 'message' in result ? result.message : '';
			expect(message).toContain('Auto-commit failed');
			expectLanePreservedWithStagedEdit(fx);
		},
		RECOVERY_TEST_TIMEOUT_MS,
	);

	test(
		'refusal exit 1: commit the work and merge the lane branch, then recovery settles',
		async () => {
			// The moved lane tip is then on the target, so recovery lands and
			// cleans up without losing anything.
			const fx = await beginEmptyLaneSettlement('cherry-pick', 'f1-exit-merge');
			await failFirstMergeBackWithStagedWork(fx);
			git(fx.lane.root, 'config', 'core.hooksPath', '');
			git(fx.lane.worktreePath, 'commit', '-m', 'commit the lane work');
			git(fx.lane.root, 'merge', '--no-edit', fx.lane.branchName);

			expect(
				await recoverCoderSettlement(fx.lane.root, TASK_ID),
			).not.toBeNull();
			expect(readWal(fx).state).toBe('COMMITTED');
			expect(git(fx.lane.root, 'show', 'HEAD:result.txt')).toBe(
				LANE_EDIT.trimEnd(),
			);
		},
		RECOVERY_TEST_TIMEOUT_MS,
	);

	describe('landed lane settlement cleanup - regression: untracked work is preserved (F2)', () => {
		test(
			'recovery refuses to remove a non-empty landed lane',
			async () => {
				// The committed source is on the target, but this later lane file
				// is outside that landing and must survive settlement cleanup.
				const fx = await beginEmptyLaneSettlement(
					'cherry-pick',
					'f2-landed-untracked',
				);
				await failFirstMergeBackWithStagedWork(fx);
				git(fx.lane.root, 'config', 'core.hooksPath', '');
				git(fx.lane.worktreePath, 'commit', '-m', 'commit the lane work');
				const targetHeadBefore = git(fx.lane.root, 'rev-parse', 'HEAD');
				const sourceHead = git(fx.lane.worktreePath, 'rev-parse', 'HEAD');
				git(fx.lane.root, 'merge', '--no-edit', fx.lane.branchName);
				await recordCoderMergeProvenance({
					directory: fx.lane.root,
					taskId: TASK_ID,
					transitionId: fx.transitionId,
					provenance: {
						operationId: fx.transitionId,
						sourceHead,
						targetHeadBefore,
						branchName: fx.lane.branchName,
						strategy: 'cherry-pick',
					},
					observedFiles: ['result.txt'],
				});
				expect(readWal(fx)).toMatchObject({
					state: 'DISPATCHED',
					mergeProvenance: { sourceHead, targetHeadBefore },
				});

				const untrackedPath = path.join(
					fx.lane.worktreePath,
					'recovery-untracked.txt',
				);
				const untrackedBytes = 'keep this lane work during recovery\n';
				fs.writeFileSync(untrackedPath, untrackedBytes);
				const noTipProbe =
					await worktreeIsolationInternals.verifyLaneWorktreeForLanding(
						fx.lane.root,
						fx.lane.worktreePath,
						fx.lane.branchName,
						undefined,
					);
				expect(noTipProbe).toMatchObject({ safe: false });
				if (noTipProbe.safe === false) {
					expect(noTipProbe.message).toContain('non-ignored untracked changes');
				}

				const verifyLaneWorktreeForLanding =
					worktreeIsolationInternals.verifyLaneWorktreeForLanding;
				const guardResults: Awaited<
					ReturnType<typeof verifyLaneWorktreeForLanding>
				>[] = [];
				worktreeIsolationInternals.verifyLaneWorktreeForLanding = async (
					...args
				) => {
					const result = await verifyLaneWorktreeForLanding(...args);
					guardResults.push(result);
					return result;
				};
				let recovered: Awaited<ReturnType<typeof recoverCoderSettlement>>;
				try {
					recovered = await recoverCoderSettlement(fx.lane.root, TASK_ID);
				} finally {
					worktreeIsolationInternals.verifyLaneWorktreeForLanding =
						verifyLaneWorktreeForLanding;
				}
				expect(recovered).not.toBeNull();
				expect(guardResults).toHaveLength(1);
				expect(guardResults[0]).toMatchObject({ safe: false });
				if (guardResults[0]?.safe === false) {
					expect(guardResults[0].message).toContain(
						'non-ignored untracked changes',
					);
				}

				expect(readWal(fx)).toMatchObject({
					state: 'COMMITTED',
					mergeProvenance: { sourceHead, targetHeadBefore },
				});
				expect(readWal(fx).cleanupComplete).not.toBe(true);
				expect(fs.existsSync(fx.lane.worktreePath)).toBe(true);
				expect(fs.readFileSync(untrackedPath, 'utf8')).toBe(untrackedBytes);
				expect(git(fx.lane.root, 'show', 'HEAD:result.txt')).toBe(
					LANE_EDIT.trimEnd(),
				);
				await expect(
					completeCoderSettlementCleanup(
						fx.lane.root,
						TASK_ID,
						fx.transitionId,
					),
				).resolves.toBeUndefined();
				expect(readWal(fx).cleanupComplete).not.toBe(true);
				expect(fs.readFileSync(untrackedPath, 'utf8')).toBe(untrackedBytes);
			},
			RECOVERY_TEST_TIMEOUT_MS,
		);
	});

	test(
		'refusal exit 2: discard the work, then recovery settles the empty lane',
		async () => {
			const fx = await beginEmptyLaneSettlement(
				'cherry-pick',
				'f1-exit-discard',
			);
			await failFirstMergeBackWithStagedWork(fx);
			git(fx.lane.worktreePath, 'reset', '--hard');
			git(fx.lane.worktreePath, 'clean', '-fd');
			// The hook only creates the initial refusal. Remove it before
			// retrying an otherwise clean lane: Git runs hooks before it reports
			// "nothing to commit" on Windows.
			git(fx.lane.root, 'config', '--unset', 'core.hooksPath');

			expect(
				await recoverCoderSettlement(fx.lane.root, TASK_ID),
			).not.toBeNull();
			expect(readWal(fx).state).toBe('COMMITTED');
			const cleanupAdvisories = ensureAgentSession(
				fx.dispatch.parentSessionID,
				'architect',
				fx.lane.root,
			).pendingAdvisoryMessages;
			expect(
				fs.existsSync(fx.lane.worktreePath),
				cleanupAdvisories?.join('\n'),
			).toBe(false);
		},
		RECOVERY_TEST_TIMEOUT_MS,
	);

	test(
		'a CLEAN empty lane with persisted provenance still recovers as landed and is cleaned up',
		async () => {
			// #4217 O4 through recovery: the probe must not wedge a lane that holds
			// nothing (it would otherwise stay CODER_SETTLEMENT_MERGE_RECOVERY_REQUIRED).
			const fx = await beginEmptyLaneSettlement('cherry-pick', 'f1-clean');
			await recordCoderMergeProvenance({
				directory: fx.lane.root,
				taskId: TASK_ID,
				transitionId: fx.transitionId,
				provenance: {
					operationId: fx.transitionId,
					sourceHead: fx.base,
					targetHeadBefore: fx.base,
					branchName: fx.lane.branchName,
					strategy: 'cherry-pick',
				},
				observedFiles: [],
			});
			releaseCoderDispatchOwnership(fx.lane.root, TASK_ID, fx.transitionId);

			const recovered = await recoverCoderSettlement(fx.lane.root, TASK_ID);

			expect(recovered).not.toBeNull();
			expect(readWal(fx).state).toBe('COMMITTED');
			expect(fs.existsSync(fx.lane.worktreePath)).toBe(false);
			expect(git(fx.lane.root, 'rev-parse', 'HEAD')).toBe(fx.base);
		},
		RECOVERY_TEST_TIMEOUT_MS,
	);

	test(
		'default merge landing: a CLEAN empty lane fails its first merge-back and settles through recovery',
		async () => {
			// Pins the release-note sentence: on the default (squash-unstaged)
			// landing the first merge-back has nothing to apply and fails; the
			// recorded provenance then reconciles as landed by ancestry.
			const fx = await beginEmptyLaneSettlement('merge', 'f1-squash-clean');

			const first = await firstMergeBack(fx);

			expect(first.merged).toBe(false);
			expect((first.result as { message?: string }).message).toContain(
				'No parsable incoming paths',
			);
			expect(readWal(fx).state).toBe('DISPATCHED');
			releaseCoderDispatchOwnership(fx.lane.root, TASK_ID, fx.transitionId);

			const recovered = await recoverCoderSettlement(fx.lane.root, TASK_ID);

			expect(recovered).not.toBeNull();
			expect(readWal(fx).state).toBe('COMMITTED');
			expect(fs.existsSync(fx.lane.worktreePath)).toBe(false);
			expect(git(fx.lane.root, 'rev-parse', 'HEAD')).toBe(fx.base);
		},
		RECOVERY_TEST_TIMEOUT_MS,
	);
});
