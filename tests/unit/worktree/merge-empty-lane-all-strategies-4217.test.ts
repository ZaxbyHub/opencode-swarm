/**
 * Issue #4217 follow-up (PR #4235 review): the empty-lane check covers every
 * merge strategy, not only cherry-pick.
 *
 * Data-loss path pinned here with real git: for a lane with no commits beyond
 * the target, `git merge --no-ff <lane>` ("Already up to date") and
 * `git rebase <lane>` ("Current branch main is up to date") both exit 0, so
 * merge-back reported `merged` and the success cleanup force-removed the lane
 * worktree with whatever it still held: work left staged by a rejected
 * auto-commit, or commits made on a detached lane HEAD. The cherry-pick-only
 * guard never saw these strategies.
 *
 * Clean empty merge and rebase lanes must keep settling as merged (#4217 AC8).
 */

import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	installRejectingPreCommitHook,
	mergeBack4217,
} from './_merge-empty-lane-4217-helpers';

const LANE_EDIT = 'LANE WORK (uncommitted)\n';
const UNMERGED_WORK_CODE = 'EMPTY_LANE_UNMERGED_WORK';
/** Each case runs a full real-git merge-back and cleanup; Windows CI is slow. */
const MERGE_BACK_TIMEOUT_MS = 30_000;

afterEach(() => {
	cleanupLaneFixtures4217();
});

describe('#4217 follow-up — regression: empty merge/rebase lane force-removed with its work', () => {
	for (const strategy of ['merge', 'rebase'] as const) {
		test(
			`${strategy}: work staged by a rejected auto-commit is preserved, not reported merged`,
			async () => {
				// Previous code: git exited 0 on the empty range, merge-back returned
				// merged, and cleanup force-removed the lane with the staged edit.
				const f = createLaneFixture4217(strategy, {
					laneCommit: false,
					label: 'all-staged',
					trustedBase: true,
				});
				const base = git(f.root, 'rev-parse', 'HEAD');
				installRejectingPreCommitHook(f);
				fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), LANE_EDIT);

				const { result, provenance } = await mergeBack4217(f);

				// Data-loss assertions first, so a regression reports the lost lane.
				expect(fs.existsSync(f.worktreePath)).toBe(true);
				expect(
					fs.readFileSync(path.join(f.worktreePath, 'result.txt'), 'utf8'),
				).toBe(LANE_EDIT);
				expect(git(f.worktreePath, 'diff', '--cached', '--name-only')).toBe(
					'result.txt',
				);
				expect(result).toMatchObject({ outcome: 'failed', stage: 'merge' });
				const message = 'message' in result ? String(result.message) : '';
				expect(message).toContain(UNMERGED_WORK_CODE);
				expect(message).toContain(f.worktreePath);
				expect(message).toContain('uncommitted tracked or staged changes');
				// Provenance was recorded before the refusal (resume needs it).
				expect(provenance?.sourceHead).toBe(base);
				expect(git(f.root, 'rev-parse', 'HEAD')).toBe(base);
			},
			MERGE_BACK_TIMEOUT_MS,
		);

		test(
			`${strategy}: commits on a detached lane HEAD are preserved, not reported merged`,
			async () => {
				const f = createLaneFixture4217(strategy, {
					laneCommit: false,
					label: 'all-detached',
					trustedBase: true,
				});
				git(f.worktreePath, 'checkout', '--detach');
				fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), 'detached\n');
				git(f.worktreePath, 'commit', '-am', 'work on a detached lane HEAD');
				const detachedCommit = git(f.worktreePath, 'rev-parse', 'HEAD');

				const { result } = await mergeBack4217(f);

				expect(fs.existsSync(f.worktreePath)).toBe(true);
				expect(git(f.worktreePath, 'rev-parse', 'HEAD')).toBe(detachedCommit);
				expect(result.outcome).toBe('failed');
				const message = 'message' in result ? String(result.message) : '';
				expect(message).toContain(UNMERGED_WORK_CODE);
				expect(message).toContain('is not on lane branch');
			},
			MERGE_BACK_TIMEOUT_MS,
		);

		test(
			`${strategy}: a clean empty lane still settles as merged and is cleaned up`,
			async () => {
				const f = createLaneFixture4217(strategy, {
					laneCommit: false,
					label: 'all-clean',
					trustedBase: true,
				});
				const base = git(f.root, 'rev-parse', 'HEAD');

				const { result } = await mergeBack4217(f);

				expect(result.outcome).toBe('merged');
				expect(fs.existsSync(f.worktreePath)).toBe(false);
				expect(git(f.root, 'rev-parse', 'HEAD')).toBe(base);
			},
			MERGE_BACK_TIMEOUT_MS,
		);
	}
});
