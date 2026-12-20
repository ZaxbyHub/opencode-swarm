/**
 * #4217 follow-up (PR #4235 round 2): empty-lane gate legs not covered
 * elsewhere.
 * - The target moved on after the lane was cut (sourceHead !=
 *   targetHeadBefore, lane head still an ancestor): fresh merge-back and
 *   recovery reconcile.
 * - The default 'merge' landing (#2508 squash-unstaged, no commitLanding).
 * - The fresh-landing reconcile uses the same lane identity as the gate that
 *   allowed the merge.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	attemptMergeBackFromDirty,
	reconcileLandedMerge,
} from '../../../src/worktree/merge';
import {
	preserveSettlementSource,
	settlementBackupRef,
} from '../../../src/worktree/settlement-source-recovery';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	installRejectingPreCommitHook,
	type LaneFixture,
	mergeBack4217,
} from './_merge-empty-lane-4217-helpers';

const CODE = 'EMPTY_LANE_UNMERGED_WORK';
const MERGE_BACK_TIMEOUT_MS = 30_000;
const LANE_EDIT = 'lane edit\n';
const realBunSpawn = _internals.bunSpawn;

afterEach(() => {
	_internals.bunSpawn = realBunSpawn;
	cleanupLaneFixtures4217();
});

function messageOf(result: unknown): string {
	const r = result as { message?: string };
	return r.message ?? '';
}

/** Commit on the primary after the lane was cut; returns the new HEAD. */
function moveTarget(f: LaneFixture): string {
	fs.writeFileSync(path.join(f.root, 'other.txt'), 'main moved\n');
	git(f.root, 'add', 'other.txt');
	git(f.root, 'commit', '-m', 'main moved on');
	return git(f.root, 'rev-parse', 'HEAD');
}

/** A failed auto-commit leaves the lane edit STAGED. */
function leaveStagedWork(f: LaneFixture): void {
	installRejectingPreCommitHook(f);
	fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), LANE_EDIT);
}

describe('#4217 empty lane after the target moved on', () => {
	test(
		'fresh merge-back refuses staged work, and recovery reconcile refuses it too',
		async () => {
			const f = createLaneFixture4217('cherry-pick', {
				laneCommit: false,
				label: 'moved-staged',
				trustedBase: true,
			});
			const base = git(f.root, 'rev-parse', 'HEAD');
			const moved = moveTarget(f);
			leaveStagedWork(f);

			const { result, provenance } = await mergeBack4217(f);

			expect(fs.existsSync(f.worktreePath)).toBe(true);
			expect(result.outcome).toBe('failed');
			expect(messageOf(result)).toContain(CODE);
			expect(provenance?.sourceHead).toBe(base);
			expect(provenance?.targetHeadBefore).toBe(moved);
			if (!provenance) throw new Error('provenance was not recorded');

			const landed = await reconcileLandedMerge(f.root, provenance, {
				laneWorktreePath: f.worktreePath,
			});
			expect(landed.landed).toBe(false);
			expect(landed.landed ? '' : landed.error).toContain(
				'holds uncommitted tracked or staged changes',
			);
			expect(git(f.worktreePath, 'diff', '--cached', '--name-only')).toBe(
				'result.txt',
			);
		},
		MERGE_BACK_TIMEOUT_MS,
	);

	test(
		'a clean lane merges, and its recovery reconcile is landed',
		async () => {
			const f = createLaneFixture4217('cherry-pick', {
				laneCommit: false,
				label: 'moved-clean',
			});
			const base = git(f.root, 'rev-parse', 'HEAD');
			const moved = moveTarget(f);
			const landed = await reconcileLandedMerge(
				f.root,
				{
					operationId: 'op-moved-clean',
					sourceHead: base,
					targetHeadBefore: moved,
					branchName: f.branchName,
					strategy: 'cherry-pick',
				},
				{ laneWorktreePath: f.worktreePath },
			);
			expect(landed).toEqual({ landed: true, method: 'ancestry' });

			const { result } = await mergeBack4217(f);
			expect(result.outcome).toBe('merged');
		},
		MERGE_BACK_TIMEOUT_MS,
	);
});

describe('#4217 empty lane on the default merge landing (squash-unstaged)', () => {
	test(
		'staged work is refused by the gate before the landing runs',
		async () => {
			const f = createLaneFixture4217('merge', {
				laneCommit: false,
				label: 'squash-staged',
				trustedBase: true,
			});
			leaveStagedWork(f);

			const { result } = await mergeBack4217(f, { commitLanding: false });

			expect(fs.existsSync(f.worktreePath)).toBe(true);
			expect(result.outcome).toBe('failed');
			expect(messageOf(result)).toContain(CODE);
			expect(messageOf(result)).toContain(
				'holds uncommitted tracked or staged changes',
			);
		},
		MERGE_BACK_TIMEOUT_MS,
	);

	test(
		'a clean empty lane passes the gate; the squash landing itself then has nothing to apply',
		async () => {
			const f = createLaneFixture4217('merge', {
				laneCommit: false,
				label: 'squash-clean',
				trustedBase: true,
			});

			const { result, provenance } = await mergeBack4217(f, {
				commitLanding: false,
			});

			// Pinned so the release note stays true: the first merge-back of a
			// clean empty lane on the default landing does not settle; recovery
			// reconcile does (merge-empty-lane-recovery-4217.test.ts).
			expect(result.outcome).toBe('failed');
			expect(messageOf(result)).not.toContain(CODE);
			expect(messageOf(result)).toContain('No parsable incoming paths');
			expect(provenance).toBeDefined();
			expect(fs.existsSync(f.worktreePath)).toBe(true);
		},
		MERGE_BACK_TIMEOUT_MS,
	);
});

describe('#4217 fresh-landing reconcile uses the gate lane identity', () => {
	test(
		'a lane detached during the landing keeps the settlement backup ref',
		async () => {
			const f = createLaneFixture4217('rebase', {
				laneCommit: false,
				label: 'fresh-identity',
			});
			const base = git(f.root, 'rev-parse', 'HEAD');
			await preserveSettlementSource(f.root, base);
			// The lane leaves its branch while the (no-op) rebase runs, after the
			// gate passed. Only a path-keyed reconcile can see it.
			_internals.bunSpawn = ((cmd: string[], opts: never) => {
				const proc = realBunSpawn(cmd as never, opts);
				if (cmd[1] !== 'rebase') return proc;
				const exited = proc.exited.then((code: number) => {
					git(f.worktreePath, 'checkout', '--detach');
					return code;
				});
				return new Proxy(proc, {
					get: (target, key) =>
						key === 'exited' ? exited : Reflect.get(target, key),
				});
			}) as typeof _internals.bunSpawn;

			const result = await attemptMergeBackFromDirty(
				f.worktreePath,
				f.branchName,
				f.root,
				'rebase',
				{ operationId: 'op-fresh-identity', onBeforeMerge: async () => {} },
			);

			expect('merged' in result && result.merged).toBe(true);
			expect(git(f.root, 'for-each-ref', settlementBackupRef(base))).toContain(
				base,
			);
		},
		MERGE_BACK_TIMEOUT_MS,
	);
});
