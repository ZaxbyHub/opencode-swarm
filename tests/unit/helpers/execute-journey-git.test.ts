import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
	commitWorkingTree,
	createJourneyProject,
	hasStagedChanges,
} from '../../helpers/execute-journey-driver';
import { fixtureGit, spawnFailure } from '../../helpers/fixture-git';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

function git(directory: string, args: string[]): string {
	return fixtureGit(directory, args, 15_000).trim();
}

/**
 * Run `body` against the driver in a child that inherits GIT_DIR, as inside a
 * git hook. Bun does not pass a process.env change on to a spawn without `env`,
 * so setting it in this process would prove nothing.
 */
function runWithDecoyGitDir(
	body: string,
	globalConfig = '',
): { out: string; commits: string } {
	const { dir, cleanup } = createSafeTestDir('journey-git-decoy-');
	try {
		git(dir, ['init']);
		const helper = (name: string) =>
			pathToFileURL(path.resolve(import.meta.dir, '../../helpers', name)).href;
		const script = path.join(dir, 'child.ts');
		const config = path.join(dir, 'host.gitconfig');
		writeFileSync(config, globalConfig);
		writeFileSync(
			script,
			`import * as d from '${helper('execute-journey-driver.ts')}';\nimport * as f from '${helper('fixture-git.ts')}';\n${body}\n`,
		);
		const started = performance.now();
		const child = spawnSync(process.execPath, [script], {
			cwd: dir,
			env: {
				...envWithoutGitRedirects(),
				GIT_DIR: path.join(dir, '.git'),
				GIT_CONFIG_GLOBAL: config,
			},
			stdio: ['ignore', 'pipe', 'pipe'],
			encoding: 'utf8',
			timeout: 25_000,
			maxBuffer: 256 * 1024,
			windowsHide: true,
		});
		if (child.status !== 0) {
			throw spawnFailure('decoy child', child, started);
		}
		return {
			out: child.stdout,
			commits: git(dir, ['rev-list', '--all', '--count']),
		};
	} finally {
		cleanup();
	}
}

/** A `.git` file pointing nowhere: git exits 128, never 0 or 1. */
function withBrokenRepo(run: (dir: string) => void): void {
	const { dir, cleanup } = createSafeTestDir('journey-git-');
	try {
		writeFileSync(`${dir}/.git`, 'gitdir: missing\n');
		run(dir);
	} finally {
		cleanup();
	}
}

describe('execute-journey staged-change probe', () => {
	test("a git child that did not answer is an error with git's reason", () => {
		withBrokenRepo((dir) => {
			expect(() => hasStagedChanges(dir)).toThrow(
				/status=128 signal=null .*(?:not a git repository|does not point to a valid repository)/s,
			);
			expect(() => fixtureGit(dir, ['status'], 15_000)).toThrow(
				/git status failed: status=128 signal=null .*elapsed=\d+ms .*(?:not a git repository|does not point to a valid repository)/s,
			);
		});
	});

	test('exit 0 reads as nothing staged and exit 1 as staged', () => {
		const project = createJourneyProject('journey-git-');
		try {
			expect(hasStagedChanges(project.directory)).toBe(false);
			writeFileSync(
				path.join(project.directory, 'src', 'feature.ts'),
				'export const feature = 2;\n',
			);
			git(project.directory, ['add', 'src/feature.ts']);
			expect(hasStagedChanges(project.directory)).toBe(true);
		} finally {
			project.cleanup();
		}
	});

	test('a killed git child is an error, not "changes staged"', () => {
		const { dir, cleanup } = createSafeTestDir('journey-git-');
		try {
			// Stands in for git: it outlives the timeout, then ends by itself.
			const hang = `${dir}/hang.js`;
			writeFileSync(hang, 'setTimeout(() => {}, 30_000);\n');
			expect(() =>
				hasStagedChanges(dir, [process.execPath, hang], 1_000),
			).toThrow(/status=null signal=SIGTERM .*ETIMEDOUT elapsed=\d+ms/);
		} finally {
			cleanup();
		}
	});

	test('commitWorkingTree does not commit on an unanswered probe', () => {
		const project = createJourneyProject('journey-git-');
		try {
			// Without HEAD's tree, `git add` still exits 0 and the probe 128.
			const tree = git(project.directory, ['rev-parse', 'HEAD^{tree}']);
			const object = path.join(
				project.directory,
				'.git',
				'objects',
				tree.slice(0, 2),
				tree.slice(2),
			);
			expect(existsSync(object)).toBe(true);
			chmodSync(object, 0o600);
			rmSync(object);
			writeFileSync(
				path.join(project.directory, 'src', 'feature.ts'),
				'export const feature = 2;\n',
			);
			expect(() => commitWorkingTree(project.directory, 'test: no')).toThrow(
				/git diff --cached --quiet failed: status=128 .*bad tree object HEAD/s,
			);
		} finally {
			project.cleanup();
		}
	});

	test('an inherited GIT_DIR does not redirect the probe', () => {
		withBrokenRepo((dir) => {
			const { out } = runWithDecoyGitDir(
				`try { console.log('answered', d.hasStagedChanges(${JSON.stringify(dir)})); } catch (e) { console.log(e.message); }`,
			);
			expect(out).toContain('status=128');
		});
	});

	test('an inherited GIT_DIR does not redirect the fixture commits', () => {
		const { commits } = runWithDecoyGitDir(
			`d.createJourneyProject('journey-git-').cleanup();`,
		);
		expect(commits).toBe('0');
	});

	test('an inherited GIT_DIR does not redirect fixtureGit', () => {
		const { dir, cleanup } = createSafeTestDir('journey-git-fixture-');
		try {
			const at = `f.fixtureGit(${JSON.stringify(dir)},`;
			const { commits } = runWithDecoyGitDir(
				`${at} ['init'], 15_000);\n${at} ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-m', 'x'], 15_000);`,
			);
			expect(commits).toBe('0');
			expect(git(dir, ['rev-list', '--all', '--count'])).toBe('1');
		} finally {
			cleanup();
		}
	});

	test('host git config does not reach the fixture git or the probe', () => {
		const { dir, cleanup } = createSafeTestDir('journey-git-config-');
		try {
			const at = JSON.stringify(dir);
			const { out } = runWithDecoyGitDir(
				`f.fixtureGit(${at}, ['init'], 15_000);
f.fixtureGit(${at}, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-m', 'x'], 15_000);
console.log('staged', d.hasStagedChanges(${at}));`,
				// Any git that reads this file exits 128.
				'[broken\n',
			);
			expect(out).toContain('staged false');
			expect(git(dir, ['rev-list', '--all', '--count'])).toBe('1');
		} finally {
			cleanup();
		}
	});
});
