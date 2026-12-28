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
 * the staged work. A rejected auto-commit now stops before cleanup with a
 * cleanup-stage preservation failure. The empty-range guard separately
 * returns an explicit EMPTY_LANE_UNMERGED_WORK refusal naming the worktree
 * (never the misleading "empty commit set passed"), while a clean zero-commit
 * lane still settles as merged.
 *
 * Real temp git repos (hermetic fixture git, see the helper). The fail-closed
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
	installRejectingPreCommitHook,
	isStrippedGitEnvName,
} from './_merge-empty-lane-4217-helpers';

const realBunSpawn = _internals.bunSpawn;
const LANE_EDIT = 'LANE WORK (uncommitted)\n';
const UNMERGED_WORK_CODE = 'EMPTY_LANE_UNMERGED_WORK';

function errorText(result: object): string {
	return 'error' in result ? String(result.error) : '';
}

afterEach(() => {
	_internals.bunSpawn = realBunSpawn;
	cleanupLaneFixtures4217();
});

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

test('the lane fixture turns auto-maintenance off in its own config', () => {
	const f = createLaneFixture4217('cherry-pick', {
		laneCommit: false,
		label: 'maintenance',
	});
	// --local: a value from the environment must not satisfy this.
	expect(git(f.root, 'config', '--local', '--get', 'maintenance.auto')).toBe(
		'false',
	);
});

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
		expect(result).toMatchObject({ failed: true, stage: 'cleanup' });
		const message = 'message' in result ? result.message : '';
		expect(message).toContain('Auto-commit failed for lane worktree');
		expect(message).toContain('cleanup was stopped to preserve lane work');
		expect(message).toContain(f.worktreePath);
		expect(message).not.toContain('empty commit set passed');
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
	test('staged work in the lane worktree fails with the explicit error, without a cherry-pick', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'staged',
		});
		fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), LANE_EDIT);
		git(f.worktreePath, 'add', 'result.txt');
		const calls = failGitWhen(() => false);

		const result = await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');

		expect(calls.some((a) => a[0] === 'cherry-pick')).toBe(false);
		expect(errorText(result)).toContain(UNMERGED_WORK_CODE);
		expect(errorText(result)).toContain(
			'tracked, staged, or non-ignored untracked changes',
		);
	});

	test('an unstaged tracked edit also fails closed', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'unstaged',
		});
		fs.writeFileSync(path.join(f.worktreePath, 'result.txt'), LANE_EDIT);

		const result = await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');

		expect(errorText(result)).toContain(
			'tracked, staged, or non-ignored untracked changes',
		);
	});

	test('an untracked-only empty lane is preserved and refused', async () => {
		const f = createLaneFixture4217('cherry-pick', {
			laneCommit: false,
			label: 'untracked',
		});
		fs.writeFileSync(path.join(f.worktreePath, 'scratch.tmp'), 'x\n');

		const result = await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');

		expect('merged' in result && result.merged).toBe(false);
		expect(errorText(result)).toContain(UNMERGED_WORK_CODE);
		expect(fs.existsSync(f.worktreePath)).toBe(true);
		expect(fs.existsSync(path.join(f.worktreePath, 'scratch.tmp'))).toBe(true);
	});

	for (const [name, match] of [
		['worktree list', (a: string[]) => a.includes('worktree')],
		['lane status', (a: string[]) => a.includes('status')],
	] as const) {
		test(`a failed ${name} on a clean lane fails closed instead of claiming merged`, async () => {
			const f = createLaneFixture4217('cherry-pick', {
				laneCommit: false,
				label: `fail-${name.replace(' ', '-')}`,
			});
			const calls = failGitWhen(match);

			const result = await mergeLaneBranch(f.root, f.branchName, 'cherry-pick');

			expect(calls.some(match)).toBe(true);
			expect(calls.some((a) => a[0] === 'cherry-pick')).toBe(false);
			expect('merged' in result && result.merged).toBe(false);
			expect(errorText(result)).toContain(UNMERGED_WORK_CODE);
			expect(errorText(result)).toContain('fatal: forced failure');
		});
	}

	test('the status probe runs in the lane worktree and includes untracked work', async () => {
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
			[
				'--no-optional-locks',
				'status',
				'--porcelain=v1',
				'-z',
				'--untracked-files=all',
			],
		]);
		// git records the lane under its long path; compare real paths so a temp
		// root under an 8.3 short name (Windows CI: RUNNER~1) still matches.
		expect(fs.realpathSync.native(statusCalls[0].cwd)).toBe(
			fs.realpathSync.native(f.worktreePath),
		);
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

	test('inherited git redirection and env-injected config are stripped (case-insensitive)', () => {
		for (const name of [
			'GIT_DIR',
			'git_work_tree',
			'Git_Index_File',
			'GIT_COMMON_DIR',
			'GIT_OBJECT_DIRECTORY',
			'GIT_ALTERNATE_OBJECT_DIRECTORIES',
			'GIT_NAMESPACE',
			'GIT_CEILING_DIRECTORIES',
			'GIT_CONFIG_PARAMETERS',
			'GIT_CONFIG_COUNT',
			'GIT_CONFIG_KEY_0',
			'git_config_value_12',
		]) {
			expect(isStrippedGitEnvName(name)).toBe(true);
		}
		for (const name of ['GIT_AUTHOR_NAME', 'GIT_CONFIG_KEY_X', 'PATH']) {
			expect(isStrippedGitEnvName(name)).toBe(false);
		}

		const injected: Record<string, string> = {
			GIT_CONFIG_COUNT: '1',
			GIT_CONFIG_KEY_0: 'commit.gpgsign',
			GIT_CONFIG_VALUE_0: 'true',
			GIT_CONFIG_PARAMETERS: "'user.name'='Injected'",
		};
		const saved = Object.fromEntries(
			Object.keys(injected).map((key) => [key, process.env[key]]),
		);
		Object.assign(process.env, injected);
		try {
			const f = createLaneFixture4217('cherry-pick', {
				laneCommit: false,
				label: 'hermetic-env',
			});
			expect(git(f.worktreePath, 'config', 'commit.gpgsign')).toBe('false');
			expect(git(f.worktreePath, 'config', 'user.name')).toBe('Swarm Test');
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
});
