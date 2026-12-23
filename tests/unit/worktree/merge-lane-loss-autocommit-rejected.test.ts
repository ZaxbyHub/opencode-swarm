import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { attemptMergeBackFromDirty } from '../../../src/worktree/merge';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	installRejectingPreCommitHook,
} from './_merge-empty-lane-4217-helpers';

afterEach(cleanupLaneFixtures4217);

for (const commitLanding of [false, true]) {
	test(`preserves a rejected edit on a nonempty lane (commit landing: ${commitLanding})`, async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: true,
			label: String(commitLanding),
			trustedBase: true,
		});
		const targetBefore = git(lane.root, 'rev-parse', 'HEAD');
		const laneBefore = git(lane.worktreePath, 'rev-parse', 'HEAD');
		const file = path.join(lane.worktreePath, 'result.txt');
		installRejectingPreCommitHook(lane);
		fs.writeFileSync(file, 'edit rejected by pre-commit\n');

		const result = await attemptMergeBackFromDirty(
			lane.worktreePath,
			lane.branchName,
			lane.root,
			'merge',
			{ commitLanding },
		);

		expect(result).toMatchObject({ failed: true });
		expect(git(lane.worktreePath, 'rev-parse', 'HEAD')).toBe(laneBefore);
		expect(git(lane.worktreePath, 'diff', '--cached', '--name-only')).toBe(
			'result.txt',
		);
		expect(fs.readFileSync(file, 'utf8')).toBe('edit rejected by pre-commit\n');
		expect(git(lane.root, 'rev-parse', 'HEAD')).toBe(targetBefore);
		expect(
			git(lane.root, 'status', '--porcelain', '--untracked-files=no'),
		).toBe('');
	}, 30_000);
}
