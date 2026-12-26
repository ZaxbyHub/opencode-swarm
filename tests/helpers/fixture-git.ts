import { spawnSync } from 'node:child_process';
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

/** Git for a fixture repository: bounded, and blind to an inherited GIT_DIR. */
export function fixtureGit(
	directory: string,
	args: readonly string[],
	timeoutMs: number,
): string {
	const started = performance.now();
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		env: envWithoutGitRedirects(),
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
