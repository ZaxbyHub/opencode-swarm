import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { envWithoutGitRedirects } from './hermetic-git-env';

export function spawnFailure(
	label: string,
	result: ReturnType<typeof spawnSync>,
	startedMs: number,
): Error {
	const elapsed = Math.round(performance.now() - startedMs);
	return new Error(
		`${label} failed: status=${result.status} signal=${result.signal} error=${result.error?.message} elapsed=${elapsed}ms ${result.stderr || result.stdout || ''}`,
	);
}

/** Git env for a fixture repository: no inherited GIT_DIR, no host git config. */
export function fixtureGitEnv(directory: string): NodeJS.ProcessEnv {
	return {
		...envWithoutGitRedirects(),
		// A missing file is ignored by git; Windows cannot open NUL here.
		GIT_CONFIG_GLOBAL: path.join(directory, '__no_global_gitconfig__'),
		GIT_CONFIG_NOSYSTEM: '1',
		LC_ALL: 'C',
	};
}

/** Git for a fixture repository: bounded, with the environment above. */
export function fixtureGit(
	directory: string,
	args: readonly string[],
	timeoutMs: number,
): string {
	const started = performance.now();
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		env: fixtureGitEnv(directory),
		stdio: ['ignore', 'pipe', 'pipe'],
		encoding: 'utf8',
		timeout: timeoutMs,
		maxBuffer: 256 * 1024,
		windowsHide: true,
	});
	if (result.status !== 0) {
		throw spawnFailure(`git ${args.join(' ')}`, result, started);
	}
	return result.stdout;
}
