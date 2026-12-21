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

describe('removeLandedWorktree late writer race (#4239)', () => {
	test('preserves an ignored file created after the final Git inventory', async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label: 'late-writer-4239',
			trustedBase: true,
		});
		const commonDir = git(lane.root, 'rev-parse', '--git-common-dir');
		const excludes = path.resolve(lane.root, commonDir, 'info', 'exclude');
		fs.appendFileSync(excludes, '\nlate-ignored-4239.txt\n');

		const originalRename = _internals.renameLandedWorktreePath;
		let injected = false;
		const lateFile = path.join(lane.worktreePath, 'late-ignored-4239.txt');
		_internals.renameLandedWorktreePath = (sourcePath, destinationPath) => {
			if (!injected && sourcePath.includes('swarm-landed-stage-')) {
				fs.writeFileSync(
					path.join(sourcePath, 'late-ignored-4239.txt'),
					'late writer data must survive\n',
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
		expect(fs.readFileSync(lateFile, 'utf8')).toBe(
			'late writer data must survive\n',
		);
		expect(
			git(lane.worktreePath, 'check-ignore', 'late-ignored-4239.txt'),
		).toContain('late-ignored-4239.txt');
		expect(git(lane.root, 'branch', '--list', lane.branchName)).toContain(
			lane.branchName,
		);
	});

	test('preserves a tracked write that lands after staged Git status validation', async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label: 'late-tracked-write-4239',
			trustedBase: true,
		});
		const originalRename = _internals.renameLandedWorktreePath;
		let injected = false;
		const trackedFile = path.join(lane.worktreePath, 'result.txt');
		_internals.renameLandedWorktreePath = (sourcePath, destinationPath) => {
			if (
				!injected &&
				sourcePath.includes('swarm-landed-stage-') &&
				destinationPath.includes('swarm-landed-cleanup-')
			) {
				fs.writeFileSync(
					path.join(sourcePath, 'result.txt'),
					'late tracked write\n',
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
		expect(fs.readFileSync(trackedFile, 'utf8')).toBe('late tracked write\n');
		expect(git(lane.root, 'branch', '--list', lane.branchName)).toContain(
			lane.branchName,
		);
	});

	test('restores the .git link and tracked files when a root file races the final rmdir', async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label: 'late-root-file-4239',
			trustedBase: true,
		});
		const commonDir = git(lane.root, 'rev-parse', '--git-common-dir');
		const excludes = path.resolve(lane.root, commonDir, 'info', 'exclude');
		fs.appendFileSync(excludes, '\nlate-root-ignored-4239.txt\n');
		const originalRename = _internals.renameLandedWorktreePath;
		let injected = false;
		_internals.renameLandedWorktreePath = (sourcePath, destinationPath) => {
			if (
				!injected &&
				path.basename(sourcePath) === '.git' &&
				path
					.basename(path.dirname(destinationPath))
					.startsWith('.swarm-landed-files-')
			) {
				fs.writeFileSync(
					path.join(path.dirname(sourcePath), 'late-root-ignored-4239.txt'),
					'late root data must survive\n',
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
		expect(
			fs.readFileSync(
				path.join(lane.worktreePath, 'late-root-ignored-4239.txt'),
				'utf8',
			),
		).toBe('late root data must survive\n');
		expect(
			fs.readFileSync(path.join(lane.worktreePath, 'result.txt'), 'utf8'),
		).toBe('base\n');
		expect(git(lane.root, 'branch', '--list', lane.branchName)).toContain(
			lane.branchName,
		);
	});

	test('removes a clean landed worktree after moving its registered path away', async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label: 'clean-4239',
			trustedBase: true,
		});
		const expectedTip = git(lane.worktreePath, 'rev-parse', 'HEAD');

		const result = await removeLandedWorktree(lane.worktreePath, lane.root, {
			branchName: lane.branchName,
			expectedTip,
		});

		expect(result).toEqual({ success: true });
		expect(fs.existsSync(lane.worktreePath)).toBe(false);
		expect(git(lane.root, 'branch', '--list', lane.branchName)).toBe('');
	});
});
