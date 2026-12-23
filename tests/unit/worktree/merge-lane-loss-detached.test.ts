import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	mergeBack4217,
} from './_merge-empty-lane-4217-helpers';

afterEach(cleanupLaneFixtures4217);

for (const detached of [true, false]) {
	test(`preserves commits outside the nonempty lane branch (detached: ${detached})`, async () => {
		const lane = createLaneFixture4217('cherry-pick', {
			laneCommit: true,
			label: String(detached),
			trustedBase: true,
		});
		const original = git(lane.root, 'rev-parse', 'HEAD');
		const branchTip = git(lane.worktreePath, 'rev-parse', 'HEAD');
		git(
			lane.worktreePath,
			'checkout',
			...(detached ? ['--detach'] : ['-b', 'other']),
		);
		const file = path.join(lane.worktreePath, 'result.txt');
		fs.writeFileSync(file, 'extra work outside the lane branch\n');
		git(lane.worktreePath, 'commit', '-am', 'extra work outside lane branch');
		const extraCommit = git(lane.worktreePath, 'rev-parse', 'HEAD');

		const { result } = await mergeBack4217(lane);

		expect(fs.existsSync(lane.worktreePath)).toBe(true);
		expect(result.outcome).toBe('failed');
		expect(git(lane.worktreePath, 'rev-parse', 'HEAD')).toBe(extraCommit);
		expect(git(lane.root, 'rev-parse', lane.branchName)).toBe(branchTip);
		expect(git(lane.root, 'rev-parse', 'HEAD')).toBe(original);
	}, 30_000);
}
