import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { recoverMergeBackFromImmutableCoordinates } from '../../../src/worktree/merge';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
} from '../worktree/_merge-empty-lane-4217-helpers';

afterEach(cleanupLaneFixtures4217);

for (const strategy of ['cherry-pick', 'rebase', 'merge'] as const) {
	for (const change of ['staged', 'unstaged', 'advanced'] as const) {
		test(`${strategy} preserves ${change} recovery work outside the captured source`, async () => {
			const lane = createLaneFixture4217(strategy, {
				laneCommit: true,
				label: change,
				trustedBase: true,
			});
			const base = git(lane.root, 'rev-parse', 'HEAD');
			const source = git(lane.worktreePath, 'rev-parse', 'HEAD');
			const recoveryBytes = 'new work from recovery child\n';
			const file = path.join(lane.worktreePath, 'result.txt');
			fs.writeFileSync(file, recoveryBytes);
			if (change !== 'unstaged') git(lane.worktreePath, 'add', 'result.txt');
			if (change === 'advanced')
				git(lane.worktreePath, 'commit', '-m', 'recovery child');
			const childHead = git(lane.worktreePath, 'rev-parse', 'HEAD');

			const result = await recoverMergeBackFromImmutableCoordinates(
				lane.root,
				{
					sourceBaseOid: base,
					sourceHeadOid: source,
					targetHeadOid: base,
					strategy,
				},
				{
					emptyLaneGuard: {
						branchName: lane.branchName,
						laneWorktreePath: lane.worktreePath,
					},
				},
			);

			expect(result).toHaveProperty('error');
			expect(git(lane.root, 'rev-parse', 'HEAD')).toBe(base);
			expect(git(lane.worktreePath, 'rev-parse', 'HEAD')).toBe(childHead);
			expect(git(lane.worktreePath, 'diff', '--cached', '--name-only')).toBe(
				change === 'staged' ? 'result.txt' : '',
			);
			expect(fs.readFileSync(file, 'utf8')).toBe(recoveryBytes);
		}, 30_000);
	}
}
