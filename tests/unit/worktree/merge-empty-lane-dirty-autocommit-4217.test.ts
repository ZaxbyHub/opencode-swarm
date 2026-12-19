/**
 * Issue #4217 follow-up (PR #4235 review): the empty-range guard in the
 * cherry-pick arm of `mergeLaneBranch` must not report a lane as merged while
 * the lane worktree still holds tracked or staged work.
 *
 * Data-loss path pinned here: `attemptMergeBackFromDirty` runs
 * `autoCommitDirty` (`git add -A` then `git commit`). When a pre-commit hook
 * rejects the commit, the lane work is left STAGED, `cleanUntrackedFiles`
 * succeeds, and the abandon rule (auto-commit AND clean failed) does not fire.
 * The lane branch has zero commits, so without the worktree check the guard
 * returned `{ merged: true }` and callers force-removed the worktree, losing
 * the staged work. At base the empty-range cherry-pick exited 128 and the lane
 * was preserved; the fix restores that fail-closed outcome for a dirty lane
 * while a clean zero-commit lane still settles as merged.
 *
 * Real temp git repos (hermetic fixture git, see the helper). The fall-through
 * tests override single git invocations through `_internals.bunSpawn`.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	attemptMergeBackFromDirty,
	mergeLaneBranch,
} from '../../../src/worktree/merge';
import {
	cleanupLaneFixtures4217,
	createLaneFixture4217,
	git,
	type LaneFixture,
	toGitConfigPath,
} from './_merge-empty-lane-4217-helpers';

const realBunSpawn = _internals.bunSpawn;
const LANE_EDIT = 'LANE WORK (uncommitted)\n';

afterEach(() => {
	_internals.bunSpawn = realBunSpawn;
	cleanupLaneFixtures4217();
});

/** Repo-local (shared by the lane worktree) pre-commit hook that rejects. */
function installRejectingPreCommitHook(f: LaneFixture): void {
	const hooksDir = path.join(f.root, '.git', 'swarm-rejecting-hooks');
	fs.mkdirSync(hooksDir);
	const hook = path.join(hooksDir, 'pre-commit');
	// LF + sh shebang: Git for Windows runs hooks through its bundled sh.
	fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n');
	// POSIX git silently skips a non-executable hook.
	fs.chmodSync(hook, 0o755);
	git(f.root, 'config', 'core.hooksPath', toGitConfigPath(hooksDir));
}

/** Fail one git invocation (matched on argv) and pass the rest through. */
function failGitWhen(match: (args: string[]) => boolean): string[][] {
	const calls: string[][] = [];
	_internals.bunSpawn = ((cmd: string[], opts: never) => {
		const args = cmd.slice(1);
		calls.push(args);
		if (!match(args)) return realBunSpawn(cmd as never, opts);
		return {
			exited: Promise.resolve(128),
			stdout: new Response('').body,
			stderr: new Response('fatal: forced failure').body,
		};
	}) as typeof _internals.bunSpawn;
	return calls;
}

describe('#4217 follow-up: empty cherry-pick lane with work left staged by a failed auto-commit', () => {
	test('a rejected auto-commit is NOT reported merged and the lane keeps its staged edit', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'dirty-hook',
		});
		const mainBefore = git(f.root, 'rev-parse', 'HEAD');
		installRejectingPreCommitHook(f);
		fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), LANE_EDIT);

		const result = await attemptMergeBackFromDirty(
			f.worktreePath,
			f.branchName,
			f.root,
			'cherry-pick',
			{ commitLanding: true },
		);

		// The hook really blocked the commit: the lane branch is still empty.
		expect(git(f.worktreePath, 'rev-parse', 'HEAD')).toBe(mainBefore);
		expect('merged' in result && result.merged).toBe(false);
		expect(
			fs.readFileSync(path.join(f.worktreePath, 'result.txt'), 'utf8'),
		).toBe(LANE_EDIT);
		expect(git(f.worktreePath, 'diff', '--cached', '--name-only')).toBe(
			'result.txt',
		);
		expect(git(f.root, 'rev-parse', 'HEAD')).toBe(mainBefore);
	});

	test('a clean zero-commit lane still settles as a merged no-op', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'clean',
		});
		const mainBefore = git(f.root, 'rev-parse', 'HEAD');

		const result = await attemptMergeBackFromDirty(
			f.worktreePath,
			f.branchName,
			f.root,
			'cherry-pick',
			{ commitLanding: true },
		);

		expect(result).toEqual({
			merged: true,
			strategy: 'cherry-pick',
			autoCommitted: false,
			cleaned: true,
		});
		expect(git(f.root, 'rev-parse', 'HEAD')).toBe(mainBefore);
	});
});

describe('#4217 follow-up: the empty-range guard fails closed on the worktree check', () => {
	test('staged work in the lane worktree falls through to the cherry-pick', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'staged',
		});
		fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), LANE_EDIT);
		git(f.worktreePath, 'add', 'result.txt');
		const calls = failGitWhen(() => false);

		const result = await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');

		expect(calls.some((a) => a[0] === 'cherry-pick')).toBe(true);
		expect('error' in result).toBe(true);
	});

	test('an unstaged tracked edit also falls through', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'unstaged',
		});
		fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), LANE_EDIT);

		const result = await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');

		expect('error' in result).toBe(true);
	});

	test('an untracked-only lane is still a merged no-op (untracked files are out of scope)', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'untracked',
		});
		fs.writeFileSync(path.join(f.worktreePath, 'scratch.tmp'), 'x\n');

		const result = await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');

		expect(result).toEqual({ merged: true, strategy: 'cherry-pick' });
	});

	for (const [name, match] of [
		['worktree list', (a: string[]) => a.includes('worktree')],
		['lane status', (a: string[]) => a.includes('status')],
	] as const) {
		test(`a failed ${name} on a clean lane falls through instead of claiming merged`, async () => {
			const f = createLaneFixture4217('cherry-pick', {
				laneCommit: false,
				label: `fail-${name.replace(' ', '-')}`,
			});
			const calls = failGitWhen(match);

			const result = await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');

			expect(calls.some(match)).toBe(true);
			expect(calls.some((a) => a[0] === 'cherry-pick')).toBe(true);
			expect('merged' in result && result.merged).toBe(false);
		});
	}

	test('the status probe runs in the lane worktree, read-only and tracked-only', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'argv',
		});
		const statusCalls: { args: string[]; cwd: string }[] = [];
		_internals.bunSpawn = ((cmd: string[], opts: { cwd: string }) => {
			if (cmd.includes('status')) {
				statusCalls.push({ args: cmd.slice(1), cwd: opts.cwd });
			}
			return realBunSpawn(cmd as never, opts as never);
		}) as typeof _internals.bunSpawn;

		const result = await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');

		expect(result).toEqual({ merged: true, strategy: 'cherry-pick' });
		expect(statusCalls.map((c) => c.args)).toEqual([
			['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no'],
		]);
		expect(path.resolve(statusCalls[0].cwd)).toBe(path.resolve(f.worktreePath));
	});

	test('a branch checked out in no registered worktree has no work to lose and stays merged', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'no-worktree',
		});
		git(f.root, 'worktree', 'remove', '--force', f.worktreePath);

		const result = await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');

		expect(result).toEqual({ merged: true, strategy: 'cherry-pick' });
	});
});

describe('#4217 fixture hermeticity', () => {
	test('fixture git reads only repo-local config, with signing off and an empty hooks dir', () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'hermetic',
		});
		const scopes = git(f.worktreePath, 'config', '--show-scope', '--list')
			.split('\n')
			.map((line) => line.split('\t')[0]);
		expect(scopes.length).toBeGreaterThan(0);
		expect(scopes.filter((s) => s !== 'local' && s !== 'worktree')).toEqual([]);
		expect(git(f.worktreePath, 'config', 'commit.gpgsign')).toBe('false');
		const hooksDir = git(f.worktreePath, 'config', 'core.hooksPath');
		expect(fs.readdirSync(hooksDir)).toEqual([]);
	});
});
