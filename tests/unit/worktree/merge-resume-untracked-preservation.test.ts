import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { attemptMergeBackFromDirty } from '../../../src/worktree/merge';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
} from './_merge-empty-lane-4217-helpers';

afterEach(() => cleanupLaneFixtures4217());

test('resumed merge preserves an untracked source file before git clean', async () => {
	const lane = createLaneFixture4217('merge', {
		laneCommit: true,
		label: 'resume-untracked-source',
		trustedBase: true,
	});
	const sourceHead = git(lane.worktreePath, 'rev-parse', 'HEAD');
	const targetHeadBefore = git(lane.root, 'rev-parse', 'HEAD');
	const sourceFile = path.join(lane.worktreePath, 'src', 'debug.log');
	fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
	fs.writeFileSync(sourceFile, 'user source work\n');
	const resume = {
		operationId: 'resume-untracked-source',
		sourceHead,
		targetHeadBefore,
		branchName: lane.branchName,
		strategy: 'merge' as const,
	};

	const result = await attemptMergeBackFromDirty(
		lane.worktreePath,
		lane.branchName,
		lane.root,
		'merge',
		{
			commitLanding: true,
			resume,
		},
	);

	expect('failed' in result && result.failed).toBe(true);
	expect(fs.readFileSync(sourceFile, 'utf8')).toBe('user source work\n');
	expect(git(lane.root, 'rev-parse', 'HEAD')).toBe(targetHeadBefore);

	// Removing the blocking file must leave this exact operation retryable.
	fs.rmSync(sourceFile);
	fs.rmdirSync(path.dirname(sourceFile));
	const retry = await attemptMergeBackFromDirty(
		lane.worktreePath,
		lane.branchName,
		lane.root,
		'merge',
		{ commitLanding: true, resume },
	);
	expect(retry).toMatchObject({ merged: true });
	expect(git(lane.root, 'rev-parse', 'HEAD')).not.toBe(targetHeadBefore);
});
