/**
 * PR 4254: a `deps_strategy: link` node_modules link is never committed, even
 * when `.gitignore` says `node_modules/` (which does not match a link).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { autoCommitDirty } from '../../../src/worktree/core';
import { mergeLaneBranch } from '../../../src/worktree/merge';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
} from './_merge-empty-lane-4217-helpers';

afterEach(() => cleanupLaneFixtures4217());

describe('dependency link and lane auto-commit', () => {
	test('commits lane work but not the link, and keeps host dependencies', async () => {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label: 'deplink',
			trustedBase: true,
		});
		const host = path.join(lane.root, 'node_modules', 'pkg.js');
		fs.mkdirSync(path.dirname(host), { recursive: true });
		fs.writeFileSync(host, 'host\n');
		const link = path.join(lane.worktreePath, 'node_modules');
		fs.symlinkSync(path.dirname(host), link, 'junction');
		fs.writeFileSync(
			path.join(lane.worktreePath, '.gitignore'),
			'node_modules/\n',
		);

		const result = await autoCommitDirty(lane.worktreePath);

		expect(result.committed).toBe(true);
		const files = git(lane.worktreePath, 'ls-tree', '--name-only', 'HEAD');
		expect(files.split('\n')).toContain('.gitignore');
		expect(files.split('\n')).not.toContain('node_modules');
		expect(fs.existsSync(link)).toBe(false);
		expect(fs.readFileSync(host, 'utf8')).toBe('host\n');
	});

	function linkedLane(label: string) {
		const lane = createLaneFixture4217('merge', {
			laneCommit: false,
			label,
			trustedBase: true,
		});
		const host = path.join(lane.root, 'node_modules', 'pkg.js');
		fs.mkdirSync(path.dirname(host), { recursive: true });
		fs.writeFileSync(host, 'host\n');
		fs.writeFileSync(
			path.join(lane.worktreePath, '.gitignore'),
			'node_modules/\n',
		);
		const link = path.join(lane.worktreePath, 'node_modules');
		fs.symlinkSync(path.dirname(host), link, 'junction');
		return { lane, host, link };
	}

	test('drops a link the coder only staged', async () => {
		const { lane, host } = linkedLane('staged');
		git(lane.worktreePath, 'add', '-A');

		expect((await autoCommitDirty(lane.worktreePath)).committed).toBe(true);

		const files = git(lane.worktreePath, 'ls-tree', '--name-only', 'HEAD');
		expect(files.split('\n')).not.toContain('node_modules');
		expect(fs.readFileSync(host, 'utf8')).toBe('host\n');
	});

	test.each([
		['merge', false],
		['squash-unstaged', false],
		['cherry-pick', true],
		['rebase', true],
	] as const)('%s refuses a link the coder committed', async (strategy, drop) => {
		const { lane, host } = linkedLane(`committed-${strategy}`);
		git(lane.worktreePath, 'add', '-A');
		git(lane.worktreePath, 'commit', '-qm', 'coder commit with link');
		if (drop) {
			// Replayed strategies still apply the adding commit.
			git(lane.worktreePath, 'rm', '-q', '--cached', 'node_modules');
			git(lane.worktreePath, 'commit', '-qm', 'remove link');
		}

		const result = await mergeLaneBranch(lane.root, lane.branchName, strategy);

		expect((result as { error?: string }).error).toContain(
			'node_modules symlink',
		);
		expect(fs.lstatSync(path.dirname(host)).isDirectory()).toBe(true);
		expect(fs.readFileSync(host, 'utf8')).toBe('host\n');
	});
});
