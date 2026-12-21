import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { _internals, removeLandedWorktree } from '../../../src/worktree/core';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
} from './_merge-empty-lane-4217-helpers';

const ORIGINAL = { ..._internals };

afterEach(() => {
	Object.assign(_internals, ORIGINAL);
	cleanupLaneFixtures4217();
});

describe('removeLandedWorktree lifecycle lock directory (#4239)', () => {
	test('removes the worktree when the released lock directory is empty', async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label: 'empty-lock-dir-4239',
			trustedBase: true,
		});
		fs.mkdirSync(path.join(lane.worktreePath, '.swarm', 'locks'), {
			recursive: true,
		});
		const expectedTip = git(lane.worktreePath, 'rev-parse', 'HEAD');

		const result = await removeLandedWorktree(lane.worktreePath, lane.root, {
			branchName: lane.branchName,
			expectedTip,
		});

		expect(result).toEqual({ success: true });
		expect(fs.existsSync(lane.worktreePath)).toBe(false);
	});

	test('preserves a late ignored file created inside the lock directory', async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label: 'late-lock-file-4239',
			trustedBase: true,
		});
		const locksRoot = path.join(lane.worktreePath, '.swarm', 'locks');
		fs.mkdirSync(locksRoot, { recursive: true });
		const commonDir = git(lane.root, 'rev-parse', '--git-common-dir');
		const excludes = path.resolve(lane.root, commonDir, 'info', 'exclude');
		fs.appendFileSync(excludes, '\n.swarm/\n');

		const originalRename = _internals.renameLandedWorktreePath;
		const foreignFileName = 'foreign-lock-entry-4239.json';
		const foreignFile = path.join(locksRoot, foreignFileName);
		let injected = false;
		_internals.renameLandedWorktreePath = (sourcePath, destinationPath) => {
			if (!injected && sourcePath.includes('swarm-landed-stage-')) {
				fs.writeFileSync(
					path.join(sourcePath, '.swarm', 'locks', foreignFileName),
					'preserve this file\n',
				);
				injected = true;
			}
			originalRename(sourcePath, destinationPath);
		};

		const expectedTip = git(lane.worktreePath, 'rev-parse', 'HEAD');
		const result = await removeLandedWorktree(lane.worktreePath, lane.root, {
			branchName: lane.branchName,
			expectedTip,
		});

		expect(injected).toBe(true);
		expect('error' in result).toBe(true);
		expect('error' in result ? result.error : '').toContain(
			`.swarm/locks/${foreignFileName}`,
		);
		expect(fs.readFileSync(foreignFile, 'utf8')).toBe('preserve this file\n');
		expect(fs.existsSync(lane.worktreePath)).toBe(true);
		expect(git(lane.root, 'branch', '--list', lane.branchName)).toContain(
			lane.branchName,
		);
	});
});
