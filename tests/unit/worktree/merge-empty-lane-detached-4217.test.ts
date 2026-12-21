/**
 * Issue #4217 follow-up (PR #4235 review F2/F3): the empty-lane probe must
 * key on the lane worktree PATH, not only on the lane branch.
 *
 * F2 data-loss path pinned here with real git: a lane worktree on a DETACHED
 * HEAD prints `detached` in `git worktree list --porcelain`, so a probe that
 * only looked for `branch refs/heads/<lane>` found no lane worktree and
 * reported "clean". The lane BRANCH has zero commits, the empty-range guard
 * reported `merged`, and the success cleanup force-removed the worktree,
 * losing the commits made on the detached HEAD. At base (5df5fe414) the empty
 * cherry-pick exited 128 and the lane was preserved.
 *
 * The remaining cases pin the probe's other fail-closed edges: a lane path on
 * disk that git does not list as a worktree, a lane branch that moved since
 * the recorded provenance, and that the empty-lane gate leaves a NON-empty
 * landed lane alone (its staged extras are the documented known limit).
 */

import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	type MergeOperationProvenance,
	mergeLaneBranch,
	reconcileLandedMerge,
} from '../../../src/worktree/merge';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	type LaneFixture,
	mergeBack4217,
} from './_merge-empty-lane-4217-helpers';

const UNMERGED_WORK_CODE = 'EMPTY_LANE_UNMERGED_WORK';

afterEach(() => {
	cleanupLaneFixtures4217();
});

/** Detach the lane worktree and commit on the detached HEAD. */
function commitOnDetachedLaneHead(f: LaneFixture): string {
	git(f.worktreePath, 'checkout', '--detach');
	fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), 'detached work\n');
	git(f.worktreePath, 'add', 'result.txt');
	git(f.worktreePath, 'commit', '-m', 'work on a detached lane HEAD');
	return git(f.worktreePath, 'rev-parse', 'HEAD');
}

function emptyLaneProvenance(
	f: LaneFixture,
	base: string,
): MergeOperationProvenance {
	return {
		operationId: `op-${f.dispatch.callID}`,
		sourceHead: base,
		targetHeadBefore: base,
		branchName: f.branchName,
		strategy: 'cherry-pick',
	};
}

describe('#4217 follow-up — regression: detached-HEAD lane reported merged (F2)', () => {
	test('merge-back preserves a detached lane whose commits are not on the lane branch', async () => {
		// Previous code: the branch-keyed probe matched no worktree, returned
		// clean, the guard returned merged, and cleanup force-removed the lane.
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'f2-detached',
			trustedBase: true,
		});
		const base = git(f.root, 'rev-parse', 'HEAD');
		const detachedCommit = commitOnDetachedLaneHead(f);

		const { result } = await mergeBack4217(f);

		// Data-loss assertions first, so a regression reports the lost lane.
		expect(fs.existsSync(f.worktreePath)).toBe(true);
		expect(git(f.worktreePath, 'rev-parse', 'HEAD')).toBe(detachedCommit);
		expect(result.outcome).toBe('failed');
		const message = 'message' in result ? String(result.message) : '';
		expect(message).toContain(UNMERGED_WORK_CODE);
		expect(message).toContain(f.worktreePath);
		expect(message).toContain('is not on lane branch');
		expect(git(f.root, 'rev-parse', 'HEAD')).toBe(base);
	});

	test('recovery reconcile does not report the detached lane landed', async () => {
		// Previous code: ancestry (base is an ancestor of HEAD) answered landed.
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'f2-reconcile',
		});
		const base = git(f.root, 'rev-parse', 'HEAD');
		commitOnDetachedLaneHead(f);

		const reconciled = await reconcileLandedMerge(
			f.root,
			emptyLaneProvenance(f, base),
			{ laneWorktreePath: f.worktreePath },
		);

		expect(reconciled.landed).toBe(false);
		expect('error' in reconciled ? reconciled.error : '').toContain(
			'is not on lane branch',
		);
	});
});

describe('#4217 follow-up: empty-lane probe edges', () => {
	test('a lane path on disk that git does not list as a worktree is not clean', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'unregistered',
		});
		// Drop only the registration; the directory (and its files) stay.
		fs.rmSync(path.join(f.worktreePath, '.git'));
		git(f.root, 'worktree', 'prune');

		const result = await mergeLaneBranch(
			f.root,
			f.branchName,
			'cherry-pick',
			undefined,
			{ laneWorktreePath: f.worktreePath },
		);

		expect('error' in result ? result.error : '').toContain(
			'is not a registered worktree',
		);
	});

	test('a lane branch that moved past the recorded source is not reported landed', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'moved',
		});
		const base = git(f.root, 'rev-parse', 'HEAD');
		// The user committed the lane work after the provenance was recorded.
		fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), 'committed\n');
		git(f.worktreePath, 'commit', '-am', 'commit the staged lane work');

		const reconciled = await reconcileLandedMerge(
			f.root,
			emptyLaneProvenance(f, base),
			{ laneWorktreePath: f.worktreePath },
		);

		expect(reconciled.landed).toBe(false);
		expect('error' in reconciled ? reconciled.error : '').toContain(
			'moved from the recorded source',
		);
	});

	test('a clean empty lane still reconciles landed with the lane path supplied', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'clean-path',
		});
		const base = git(f.root, 'rev-parse', 'HEAD');

		expect(
			await reconcileLandedMerge(f.root, emptyLaneProvenance(f, base), {
				laneWorktreePath: f.worktreePath,
			}),
		).toEqual({ landed: true, method: 'ancestry' });
	});

	test('a gone lane worktree (F0b) with its branch still reconciles landed', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'gone',
		});
		const base = git(f.root, 'rev-parse', 'HEAD');
		// Directory deleted, registration left stale: nothing on disk to lose.
		fs.rmSync(f.worktreePath, { recursive: true, force: true });

		expect(
			await reconcileLandedMerge(f.root, emptyLaneProvenance(f, base), {
				laneWorktreePath: f.worktreePath,
			}),
		).toEqual({ landed: true, method: 'ancestry' });
	});

	test('a NON-empty landed lane with staged work is refused and preserved', async () => {
		const f = createLaneFixture4217('merge', {
			laneCommit: true,
			label: 'non-empty',
		});
		const targetHeadBefore = git(f.root, 'rev-parse', 'HEAD');
		const sourceHead = git(f.root, 'rev-parse', f.branchName);
		git(f.root, 'merge', '--no-edit', f.branchName);
		fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), 'extra\n');
		git(f.worktreePath, 'add', 'result.txt');

		const reconciliation = await reconcileLandedMerge(
			f.root,
			{
				operationId: 'op-non-empty',
				sourceHead,
				targetHeadBefore,
				branchName: f.branchName,
				strategy: 'merge',
			},
			{ laneWorktreePath: f.worktreePath },
		);

		expect(reconciliation.landed).toBe(false);
		if (!reconciliation.landed) {
			expect(reconciliation.error ?? '').toContain(
				'EMPTY_LANE_UNMERGED_WORK',
			);
		}
		expect(fs.existsSync(f.worktreePath)).toBe(true);
		expect(fs.readFileSync(path.join(f.worktreePath, 'result.txt'), 'utf8')).toBe(
			'extra\n',
		);
	});
});
