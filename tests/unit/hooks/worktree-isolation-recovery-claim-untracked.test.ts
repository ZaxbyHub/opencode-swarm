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

test('refuses a no-op claimed lane that still holds a non-ignored source file', async () => {
	const lane = createLaneFixture4217('merge', {
		laneCommit: false,
		label: 'untracked',
		trustedBase: true,
	});
	const base = git(lane.root, 'rev-parse', 'HEAD');
	const file = path.join(lane.worktreePath, 'recovery-source.ts');
	fs.writeFileSync(file, 'export const restored = true;\n');

	const result = await recoverMergeBackFromImmutableCoordinates(
		lane.root,
		{
			sourceBaseOid: base,
			sourceHeadOid: base,
			targetHeadOid: base,
			strategy: 'merge',
		},
		{
			emptyLaneGuard: {
				branchName: lane.branchName,
				laneWorktreePath: lane.worktreePath,
			},
		},
	);

	expect(result).toHaveProperty('error');
	expect(fs.readFileSync(file, 'utf8')).toBe('export const restored = true;\n');
	expect(
		git(lane.worktreePath, 'status', '--porcelain', '--', 'recovery-source.ts'),
	).toBe('?? recovery-source.ts');
	expect(git(lane.root, 'rev-parse', 'HEAD')).toBe(base);
}, 30_000);
