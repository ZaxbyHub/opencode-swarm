/**
 * PR 4254: submodules, empty directories and dependency-tree names inside
 * tracked source directories during strict landed cleanup. Real git.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { removeLandedWorktree } from '../../../src/worktree/core';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	type LaneFixture,
} from './_merge-empty-lane-4217-helpers';

afterEach(() => cleanupLaneFixtures4217());

function fixture(label: string): LaneFixture {
	return createLaneFixture4217('merge', {
		laneCommit: false,
		label,
		trustedBase: true,
	});
}

function write(file: string, text = 'x\n'): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}

function remove(lane: LaneFixture) {
	return removeLandedWorktree(lane.worktreePath, lane.root, {
		branchName: lane.branchName,
		expectedTip: git(lane.worktreePath, 'rev-parse', 'HEAD'),
	});
}

/** Commit a gitlink in the lane without needing a real submodule remote. */
function addGitlink(lane: LaneFixture): string {
	const oid = git(lane.worktreePath, 'rev-parse', 'HEAD');
	git(
		lane.worktreePath,
		'update-index',
		'--add',
		'--cacheinfo',
		`160000,${oid},sub`,
	);
	git(lane.worktreePath, 'commit', '-qm', 'gitlink');
	const sub = path.join(lane.worktreePath, 'sub');
	fs.mkdirSync(sub);
	return sub;
}

describe('strict landed cleanup: tree shapes', () => {
	test('removes a lane with an uninitialised submodule', async () => {
		const lane = fixture('gitlink');
		addGitlink(lane);

		expect(await remove(lane)).toEqual({ success: true });
		expect(fs.existsSync(lane.worktreePath)).toBe(false);
	});

	test('refuses a populated submodule before moving lane state', async () => {
		const lane = fixture('populated');
		const sub = addGitlink(lane);
		write(path.join(sub, 'work.txt'));
		write(path.join(lane.worktreePath, '.swarm', 'plan.json'), '{}');

		const result = await remove(lane);

		expect(result.error).toContain('populated submodule must be preserved');
		expect(fs.existsSync(path.join(sub, 'work.txt'))).toBe(true);
		expect(
			fs.existsSync(path.join(lane.worktreePath, '.swarm', 'plan.json')),
		).toBe(true);
	});

	test('removes a lane holding empty untracked directories', async () => {
		const lane = fixture('emptydir');
		fs.mkdirSync(path.join(lane.worktreePath, 'emptydir', 'nested'), {
			recursive: true,
		});

		expect(await remove(lane)).toEqual({ success: true });
		expect(fs.existsSync(lane.worktreePath)).toBe(false);
	});

	test('keeps ignored files under a source directory named like a cache', async () => {
		const lane = fixture('srctarget');
		write(path.join(lane.worktreePath, '.gitignore'), '*.db\n');
		write(path.join(lane.worktreePath, 'src', 'target', 'main.ts'));
		git(lane.worktreePath, 'add', '.gitignore', 'src/target/main.ts');
		git(lane.worktreePath, 'commit', '-qm', 'source in target');
		const data = path.join(lane.worktreePath, 'src', 'target', 'local.db');
		write(data, 'user data\n');

		const result = await remove(lane);

		expect(result.error).toContain('src/target/local.db');
		expect(fs.readFileSync(data, 'utf8')).toBe('user data\n');
	});

	test('refuses a deinitialised real submodule before moving lane state', async () => {
		const lane = fixture('deinit');
		const library = path.join(path.dirname(lane.worktreePath), 'library');
		fs.mkdirSync(library);
		git(library, 'init', '-q');
		git(library, 'config', 'maintenance.auto', 'false');
		expect(git(library, 'config', '--local', '--get', 'maintenance.auto')).toBe(
			'false',
		);
		git(library, 'config', 'user.email', 't@example.com');
		git(library, 'config', 'user.name', 't');
		write(path.join(library, 'lib.txt'));
		git(library, 'add', 'lib.txt');
		git(library, 'commit', '-qm', 'lib');
		const allow = ['-c', 'protocol.file.allow=always'];
		git(lane.worktreePath, ...allow, 'submodule', 'add', '-q', library, 'sub');
		git(lane.worktreePath, 'commit', '-qm', 'add submodule');
		git(lane.worktreePath, 'submodule', 'deinit', '-f', 'sub');
		write(path.join(lane.worktreePath, '.swarm', 'plan.json'), '{}');

		const result = await remove(lane);

		expect(result.error).toContain(
			'lane submodule repositories must be preserved',
		);
		expect(
			fs.existsSync(path.join(lane.worktreePath, '.swarm', 'plan.json')),
		).toBe(true);
	});

	test('keeps ignored files under a tracked root output directory', async () => {
		const lane = fixture('trackeddist');
		write(path.join(lane.worktreePath, '.gitignore'), '*.db\n');
		write(path.join(lane.worktreePath, 'dist', 'main.js'));
		git(lane.worktreePath, 'add', '.gitignore', 'dist/main.js');
		git(lane.worktreePath, 'commit', '-qm', 'committed dist');
		const data = path.join(lane.worktreePath, 'dist', 'local.db');
		write(data, 'user data\n');

		const result = await remove(lane);

		expect(result.error).toContain('dist/local.db');
		expect(fs.existsSync(data)).toBe(true);
	});

	test.each([
		['a locked lane', 'lane worktree is locked'],
		['an empty modules directory', 'lane submodule repositories'],
	])('refuses %s before moving lane state', async (shape, message) => {
		const lane = fixture(shape.replaceAll(' ', '-'));
		if (shape === 'a locked lane') {
			git(lane.root, 'worktree', 'lock', lane.worktreePath);
		} else {
			fs.mkdirSync(
				path.join(git(lane.worktreePath, 'rev-parse', '--git-dir'), 'modules'),
			);
		}
		write(path.join(lane.worktreePath, '.swarm', 'plan.json'), '{}');

		const result = await remove(lane);

		expect(result.error).toContain(message);
		expect(
			fs.existsSync(path.join(lane.worktreePath, '.swarm', 'plan.json')),
		).toBe(true);
	});
});
