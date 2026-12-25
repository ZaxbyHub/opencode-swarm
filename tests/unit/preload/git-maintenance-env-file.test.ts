/**
 * Pins `.env.test`: a git child of a test starts no detached auto-maintenance,
 * and git config that the caller put into the environment is not replaced.
 *
 * The spawns without `env` matter most. Many fixtures use them, and a preload
 * that sets process.env would not reach them.
 *
 * The spawns run in a Bun child with a known start environment, so the result
 * does not depend on the git config or environment of the developer.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const BUN_COMPAT = pathToFileURL(
	path.join(REPO_ROOT, 'src/utils/bun-compat.ts'),
).href;
const AUTO_MAINTENANCE = /run_command:.*maintenance run --auto/;
const COMMIT = [
	...['-c', 'user.name=T', '-c', 'user.email=t@example.com'],
	// Keeps the maintenance of the control run in the foreground.
	...['-c', 'commit.gpgsign=false', '-c', 'gc.autoDetach=false'],
	...['commit', '--allow-empty', '-m', 'x'],
];
const READ = ['config', '--get', 'maintenance.auto'];

let repo: string;
/** No git config but that of the fixture, and none of `.env.test`. */
let cleanEnv: NodeJS.ProcessEnv;

beforeEach(() => {
	repo = canonicalMkdtemp('git-maintenance-off-');
	cleanEnv = {
		...envWithoutGitRedirects(),
		// Never created: git treats a missing global config file as empty.
		GIT_CONFIG_GLOBAL: path.join(repo, 'absent.gitconfig'),
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_TRACE: '1',
	};
	execFileSync('git', ['init'], bounded());
});

afterEach(() => {
	safeRmRecursive(repo);
});

function bounded() {
	return {
		cwd: repo,
		env: cleanEnv,
		timeout: 10_000,
		stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
		encoding: 'utf8' as const,
		windowsHide: true,
		maxBuffer: 256 * 1024,
	};
}

/**
 * Evaluate `expression` in a Bun process that starts like `bun test`: in the
 * repository root with NODE_ENV=test. `git` holds the options for a spawn in
 * the fixture without `env`.
 */
function inTestProcess(
	expression: string,
	callerEnv: Record<string, string> = {},
) {
	const { env: _, ...git } = bounded();
	const script = `
const { spawnSync, execFileSync, execSync } = require('node:child_process');
const { bunSpawnSync } = await import(${JSON.stringify(BUN_COMPAT)});
const git = ${JSON.stringify(git)};
console.log(JSON.stringify(${expression}));`;
	const result = spawnSync(process.execPath, ['-e', script], {
		...bounded(),
		cwd: REPO_ROOT,
		env: { ...cleanEnv, NODE_ENV: 'test', ...callerEnv },
		timeout: 30_000,
	});
	expect(result.status, result.stderr).toBe(0);
	return JSON.parse(result.stdout);
}

describe('.env.test turns git auto-maintenance off', () => {
	test('bun test loads it, or keeps the config of the caller', () => {
		expect(process.env.GIT_CONFIG_COUNT).toBeDefined();
	});

	test('a commit starts no auto-maintenance, but does without the setting', () => {
		const commit = inTestProcess(
			`spawnSync('git', ${JSON.stringify(COMMIT)}, git)`,
		);
		expect(commit.status, commit.stderr).toBe(0);
		expect(commit.stderr).toContain('commit --allow-empty');
		expect(commit.stderr).not.toMatch(AUTO_MAINTENANCE);

		const control = spawnSync('git', COMMIT, bounded());
		expect(control.status, control.stderr).toBe(0);
		expect(control.stderr).toMatch(AUTO_MAINTENANCE);
	});

	test('spawns without an env option get it, and it wins over the fixture config', () => {
		execFileSync('git', ['config', 'maintenance.auto', 'true'], bounded());
		const read = JSON.stringify(READ);
		expect(
			inTestProcess(`{
	spawnSync: spawnSync('git', ${read}, git).stdout.trim(),
	execFileSync: execFileSync('git', ${read}, git).trim(),
	execSync: execSync('git ${READ.join(' ')}', git).trim(),
	bunSpawnSync: bunSpawnSync(['git', ...${read}], {
		cwd: git.cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: git.timeout,
	}).stdout.toString().trim(),
}`),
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
		const gitConfig =
			'Object.fromEntries(Object.entries(process.env).filter(([k]) => /^GIT_CONFIG_(COUNT|KEY|VALUE)/.test(k)))';
		expect(inTestProcess(gitConfig)).toMatchObject({
			GIT_CONFIG_KEY_0: 'maintenance.auto',
		});
		expect(inTestProcess(gitConfig, caller)).toEqual(caller);
	});
});
