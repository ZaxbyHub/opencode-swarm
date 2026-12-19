/**
 * Shared git fixture for the issue #4217 frozen acceptance checks (empty
 * cherry-pick lanes). Mirrors createDispatchFixture of
 * tests/unit/worktree/merge-settlement-reconciliation.test.ts: a primary repo
 * on `main` with one base commit and a lane worktree on its own branch under
 * `.swarm/worktrees/session/<strategy>`, registered in awaitingMergeByCallID.
 * `laneCommit: false` leaves the lane with zero commits beyond its base.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	awaitingMergeByCallID,
	finishStandardWorktreeDispatch,
	resetStandardWorktreeIsolationState,
	type StandardWorktreeDispatch,
} from '../../../src/hooks/delegation-gate/worktree-isolation';
import type {
	MergeOperationProvenance,
	MergeStrategy,
} from '../../../src/worktree/merge';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 1024 * 1024;
/** Fixed queue timestamp: the merge path never compares it with the clock. */
const QUEUED_AT = 1_767_225_600_000;

const tempRoots: string[] = [];

export function git(cwd: string, ...args: string[]): string {
	return execFileSync('git', args, {
		cwd,
		encoding: 'utf8',
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: GIT_MAX_BUFFER,
		stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();
}

export interface LaneFixture {
	root: string;
	worktreePath: string;
	branchName: string;
	dispatch: StandardWorktreeDispatch;
}

export function createLaneFixture4217(
	strategy: MergeStrategy,
	options: { laneCommit: boolean; label: string },
): LaneFixture {
	const root = canonicalMkdtemp(`swarm-4217-${options.label}-${strategy}-`);
	tempRoots.push(root);
	git(root, 'init', '--initial-branch=main');
	git(root, 'config', 'user.email', 'swarm-test@example.invalid');
	git(root, 'config', 'user.name', 'Swarm Test');
	fs.writeFileSync(path.join(root, 'result.txt'), 'base\n');
	git(root, 'add', 'result.txt');
	git(root, 'commit', '-m', 'base');

	const worktreePath = path.join(
		root,
		'.swarm',
		'worktrees',
		'session',
		strategy,
	);
	fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
	const branchName = `swarm/lane/session/${strategy}`;
	git(root, 'worktree', 'add', '-b', branchName, worktreePath);
	if (options.laneCommit) {
		fs.writeFileSync(path.join(worktreePath, 'result.txt'), `${strategy}\n`);
		git(worktreePath, 'add', 'result.txt');
		git(worktreePath, 'commit', '-m', `lane ${strategy} change`);
	}

	const callID = `call-4217-${options.label}-${strategy}`;
	const dispatch: StandardWorktreeDispatch = {
		callID,
		parentSessionID: `parent-${strategy}`,
		taskId: `task-${strategy}`,
		handle: {
			worktreePath,
			branchName,
			purpose: 'lane',
			id: strategy,
			sessionId: 'session',
		},
		mergeStrategy: strategy,
		laneIndex: 0,
	};
	awaitingMergeByCallID.set(callID, {
		callID,
		parentSessionID: dispatch.parentSessionID,
		taskId: dispatch.taskId,
		branch: branchName,
		worktreePath,
		mergeStrategy: strategy,
		queuedAt: QUEUED_AT,
	});
	return { root, worktreePath, branchName, dispatch };
}

/** Run the real merge-back once; capture the provenance it publishes. */
export async function mergeBack4217(fixture: LaneFixture): Promise<{
	result: Awaited<ReturnType<typeof finishStandardWorktreeDispatch>>;
	provenance: MergeOperationProvenance | undefined;
}> {
	let provenance: MergeOperationProvenance | undefined;
	const result = await finishStandardWorktreeDispatch(
		fixture.root,
		fixture.dispatch,
		undefined,
		fixture.dispatch.callID,
		{
			operationId: `op-${fixture.dispatch.callID}`,
			commitLanding: true,
			onBeforeMerge: async (record) => {
				provenance = record;
			},
			onMerged: async () => {},
		},
	);
	return { result, provenance };
}

export function cleanupLaneFixtures4217(): void {
	resetStandardWorktreeIsolationState();
	for (const root of tempRoots.splice(0)) {
		try {
			if (fs.existsSync(path.join(root, '.git'))) {
				git(root, 'worktree', 'prune');
			}
		} catch {
			// best-effort: the tree removal below is the cleanup of record
		}
		removeTreeWithRetry(root);
	}
}
