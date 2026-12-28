/**
 * #4220 AC8: git commands the plugin runs can fire project hooks, so the hook
 * process carries `SWARM_AGENT_SHELL=1` and no `SWARM_ALLOW_HUMAN_ONLY_CLI`.
 *
 * Each row installs one hook in a throwaway repository and calls the plugin's
 * own git runner; the hook writes what it saw. The parent holds the override
 * and no mark, and must be left as it was. Red at base, green after the fix.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import { gitExecOnce } from '../../../src/epic/git-once';
import { commitChanges, stageAll } from '../../../src/git/branch';
import { commitAndPush } from '../../../src/git/pr';
import { preserveDirtyWorktreeAtPath } from '../../../src/hooks/delegation-gate/worktree-isolation';
import { checkpoint } from '../../../src/tools/checkpoint';
import { _internals as checkoutInternals } from '../../../src/tools/prepare-pr-workflow-checkout';
import { provisionWorktree } from '../../../src/worktree/core';
import { mergeLaneBranch } from '../../../src/worktree/merge';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const VARS = [
	'SWARM_AGENT_SHELL',
	'OPENCODE_SESSION_ID',
	'SWARM_ALLOW_HUMAN_ONLY_CLI',
] as const;

const saved = new Map<string, string | undefined>();
let root = '';
let repo = '';

const git = (...args: string[]) =>
	execFileSync('git', args, {
		cwd: repo,
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 30_000,
	}).toString();

beforeEach(() => {
	for (const name of VARS) {
		saved.set(name, process.env[name]);
		delete process.env[name];
	}
	process.env.SWARM_ALLOW_HUMAN_ONLY_CLI = '1';
	root = canonicalMkdtemp('agent-mark-git-');
	repo = path.join(root, 'repo');
	mkdirSync(repo);
	git('init', '-q', '-b', 'work');
	for (const [key, value] of [
		['user.name', 'Pin'],
		['user.email', 'pin@example.invalid'],
		['commit.gpgsign', 'false'],
		['core.autocrlf', 'false'],
		['core.hooksPath', '.git/hooks'],
	]) {
		git('config', key, value);
	}
	writeFileSync(path.join(repo, '.gitignore'), '.swarm/\n');
	writeFileSync(path.join(repo, 'a.txt'), 'one\n');
	git('add', '.');
	git('commit', '-q', '-m', 'base');
});

afterEach(() => {
	for (const name of VARS) {
		const value = saved.get(name);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	removeTreeWithRetry(root);
});

const outFile = () => path.join(root, 'hook-env.txt');

/** Install one hook that records what it sees. Call after fixture git work. */
function installHook(name: string): void {
	const out = outFile().replace(/\\/g, '/');
	const file = path.join(repo, '.git', 'hooks', name);
	writeFileSync(
		file,
		`#!/bin/sh\nprintf 'mark=%s override=%s' "\${SWARM_AGENT_SHELL-unset}" "\${SWARM_ALLOW_HUMAN_ONLY_CLI}" > '${out}'\nexit 0\n`,
	);
	chmodSync(file, 0o755);
}

/** `AC8 MARKED <site>`, or what the hook and the parent held instead. */
function markVerdict(site: string, result: unknown): string {
	if (!existsSync(outFile())) {
		throw new Error(
			`fixture: the ${site} hook did not run: ${JSON.stringify(result)}`,
		);
	}
	// The parent's own environment must not be edited to get there.
	const parent = `${process.env.SWARM_AGENT_SHELL ?? 'none'}/${process.env.SWARM_ALLOW_HUMAN_ONLY_CLI ?? 'none'}`;
	const got = `${readFileSync(outFile(), 'utf8')} parent=${parent}`;
	const want = 'mark=1 override= parent=none/1';
	return got === want
		? `AC8 MARKED ${site}`
		: `AC8 UNMARKED ${site}: got ${got} want ${want}`;
}

const dirty = () => writeFileSync(path.join(repo, 'a.txt'), 'two\n');

describe('#4220 AC8 git hooks see the mark', () => {
	test('G01 git/branch.ts commit', () => {
		dirty();
		stageAll(repo);
		installHook('pre-commit');
		const result = commitChanges(repo, 'pin');
		expect(markVerdict('G01 git/branch.ts', result)).toBe(
			'AC8 MARKED G01 git/branch.ts',
		);
	}, 60_000);

	test('G02 git/pr.ts push', async () => {
		const bare = path.join(root, 'origin.git');
		execFileSync('git', ['init', '-q', '--bare', bare], { timeout: 30_000 });
		git('remote', 'add', 'origin', bare);
		dirty();
		installHook('pre-push');
		const result = await commitAndPush(repo, 'pin');
		expect(markVerdict('G02 git/pr.ts', result)).toBe(
			'AC8 MARKED G02 git/pr.ts',
		);
	}, 60_000);

	test('G03 epic/git-once.ts', () => {
		installHook('pre-commit');
		const result = gitExecOnce(['commit', '--allow-empty', '-m', 'pin'], repo);
		expect(markVerdict('G03 epic/git-once.ts', result)).toBe(
			'AC8 MARKED G03 epic/git-once.ts',
		);
	}, 60_000);

	test('G04 tools/checkpoint.ts save', async () => {
		dirty();
		installHook('pre-commit');
		const result = await checkpoint.execute({ action: 'save', label: 'pin' }, {
			directory: repo,
		} as unknown as Parameters<typeof checkpoint.execute>[1]);
		expect(markVerdict('G04 tools/checkpoint.ts', result)).toBe(
			'AC8 MARKED G04 tools/checkpoint.ts',
		);
	}, 60_000);

	test('G05 worktree/core.ts provision', async () => {
		installHook('post-checkout');
		const result = await provisionWorktree(repo, 'task-1', 'ses_4220', {
			purpose: 'lane',
			worktreeDir: path.join(root, 'lanes'),
		});
		expect(markVerdict('G05 worktree/core.ts', result)).toBe(
			'AC8 MARKED G05 worktree/core.ts',
		);
	}, 60_000);

	test('G06 worktree/merge.ts merge', async () => {
		git('checkout', '-q', '-b', 'side');
		writeFileSync(path.join(repo, 'side.txt'), 'side\n');
		git('add', '.');
		git('commit', '-q', '-m', 'side');
		git('checkout', '-q', 'work');
		installHook('post-merge');
		const result = await mergeLaneBranch(repo, 'side', 'merge');
		expect(markVerdict('G06 worktree/merge.ts', result)).toBe(
			'AC8 MARKED G06 worktree/merge.ts',
		);
	}, 60_000);

	test('G07 delegation-gate/worktree-isolation.ts preserve commit', async () => {
		dirty();
		installHook('pre-commit');
		const result = await preserveDirtyWorktreeAtPath(
			repo,
			'work',
			'denied',
			repo,
		);
		expect(markVerdict('G07 worktree-isolation.ts', result)).toBe(
			'AC8 MARKED G07 worktree-isolation.ts',
		);
	}, 60_000);

	test('G08 tools/prepare-pr-workflow-checkout.ts', async () => {
		installHook('post-checkout');
		const result = await checkoutInternals.runGit(repo, [
			'checkout',
			'-b',
			'probe',
		]);
		expect(markVerdict('G08 prepare-pr-workflow-checkout.ts', result)).toBe(
			'AC8 MARKED G08 prepare-pr-workflow-checkout.ts',
		);
	}, 60_000);
});
