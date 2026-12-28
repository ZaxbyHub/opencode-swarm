/** Git fixtures shared by the worktree-link-suggestion tests. */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env.js';

/** The caller's git variables and config must not change what a fixture does. */
function gitEnv(cwd: string): NodeJS.ProcessEnv {
	return {
		...envWithoutGitRedirects(),
		// A missing file is an empty config; Windows git cannot open NUL.
		GIT_CONFIG_GLOBAL: path.join(cwd, '__no_global_gitconfig__'),
		GIT_CONFIG_NOSYSTEM: '1',
	};
}

export function git(cwd: string, args: string[]): void {
	let lastError: unknown;
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			execFileSync('git', args, {
				cwd,
				env: gitEnv(cwd),
				stdio: 'ignore',
				timeout: 30_000,
			});
			return;
		} catch (error) {
			lastError = error;
			const code =
				typeof error === 'object' && error !== null && 'code' in error
					? String((error as { code?: unknown }).code)
					: '';
			if (!['ETIMEDOUT', 'EBUSY', 'EPERM'].includes(code)) break;
		}
	}
	throw lastError;
}

export function initRepo(dir: string): void {
	git(dir, ['init', '-q']);
	fs.writeFileSync(path.join(dir, 'f.txt'), 'x');
	git(dir, ['add', '.']);
	git(dir, [
		'-c',
		'user.email=t@t.t',
		'-c',
		'user.name=t',
		'commit',
		'-q',
		'-m',
		'init',
	]);
}

/** Count that git itself reports, so the in-process count is checked against it. */
export function gitWorktreeCount(cwd: string): number {
	const stdout = execFileSync('git', ['worktree', 'list', '--porcelain'], {
		cwd,
		env: gitEnv(cwd),
		encoding: 'utf-8',
		stdio: ['ignore', 'pipe', 'ignore'],
		timeout: 30_000,
	});
	return stdout.split('\n').filter((line) => line.startsWith('worktree '))
		.length;
}
