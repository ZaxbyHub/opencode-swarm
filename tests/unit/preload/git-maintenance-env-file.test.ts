/**
 * Pins `.env.test`: a git child of a test starts no detached auto-maintenance,
 * and git config that the caller put into the environment is not replaced.
 *
 * The spawns without `env` matter most. Many fixtures use them, and a preload
 * that sets process.env would not reach them.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { bunSpawnSync } from '../../../src/utils/bun-compat';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
/** The auto-maintenance child in the trace; `gc --auto` in old git versions. */
const AUTO_MAINTENANCE = /run_command:.*(maintenance run|gc) --auto/;
const COMMIT = [
	...['-c', 'user.name=T', '-c', 'user.email=t@example.com'],
	// Keeps the maintenance of the control run in the foreground.
	...['-c', 'commit.gpgsign=false', '-c', 'gc.autoDetach=false'],
	...['commit', '--allow-empty', '-m', 'x'],
];
const READ = ['config', '--get', 'maintenance.auto'];

let repo: string;
let bounded: {
	cwd: string;
	timeout: number;
	stdio: ['ignore', 'pipe', 'pipe'];
	encoding: 'utf8';
	windowsHide: true;
	maxBuffer: number;
};

beforeEach(() => {
	repo = canonicalMkdtemp('git-maintenance-off-');
	bounded = {
		cwd: repo,
		timeout: 10_000,
		stdio: ['ignore', 'pipe', 'pipe'],
		encoding: 'utf8',
		windowsHide: true,
		maxBuffer: 256 * 1024,
	};
	execFileSync('git', ['init'], bounded);
});

afterEach(() => {
	safeRmRecursive(repo);
});

function commitTrace(env: NodeJS.ProcessEnv): string {
	const result = spawnSync('git', COMMIT, {
		...bounded,
		env: { ...env, GIT_TRACE: '1' },
	});
	expect(result.status, result.stderr).toBe(0);
	return result.stderr;
}

describe('.env.test turns git auto-maintenance off', () => {
	test('a commit starts no auto-maintenance, but does without the setting', () => {
		expect(commitTrace(process.env)).not.toMatch(AUTO_MAINTENANCE);
		expect(commitTrace(envWithoutGitRedirects())).toMatch(AUTO_MAINTENANCE);
	});

	test('spawns without an env option get it, and it wins over the fixture config', () => {
		execFileSync('git', ['config', 'maintenance.auto', 'true'], bounded);
		const seen = {
			spawnSync: spawnSync('git', READ, bounded).stdout,
			execFileSync: execFileSync('git', READ, bounded),
			execSync: execSync(`git ${READ.join(' ')}`, bounded),
			bunSpawnSync: bunSpawnSync(['git', ...READ], {
				cwd: repo,
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 10_000,
			}).stdout.toString(),
		};
		expect(
			Object.fromEntries(
				Object.entries(seen).map(([api, value]) => [api, value.trim()]),
			),
		).toEqual({
			spawnSync: 'false',
			execFileSync: 'false',
			execSync: 'false',
			bunSpawnSync: 'false',
		});
	});

	test('config that the caller already put into the environment is kept', () => {
		const caller = {
			GIT_CONFIG_COUNT: '1',
			GIT_CONFIG_KEY_0: 'user.name',
			GIT_CONFIG_VALUE_0: 'Caller',
		};
		// Bun loads `.env.test` here for the same reason as in `bun test`.
		const child = (initial: Record<string, string>) => {
			const result = spawnSync(
				process.execPath,
				[
					'-e',
					'console.log(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => /^GIT_CONFIG_(COUNT|KEY|VALUE)/.test(k)))))',
				],
				{
					...bounded,
					cwd: REPO_ROOT,
					env: { ...envWithoutGitRedirects(), NODE_ENV: 'test', ...initial },
				},
			);
			expect(result.status, result.stderr).toBe(0);
			return JSON.parse(result.stdout);
		};
		expect(child({})).toMatchObject({ GIT_CONFIG_KEY_0: 'maintenance.auto' });
		expect(child(caller)).toEqual(caller);
	});
});
