import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { envWithoutGitRedirects } from '../../../helpers/hermetic-git-env';
import { safeRmRecursive } from '../../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';
import {
	loadCiJobs,
	runStepScript,
	type StepRun,
	stepNamed,
} from '../../../helpers/workflow-step';

/*
 * detect-paths selects the unit matrix of a pull request. A diff that cannot
 * be read must select the full matrix: before this pin a failed `git diff`
 * and a diff with no platform path gave the same answer, the Ubuntu-only one.
 */

const SCRIPT =
	stepNamed(
		loadCiJobs()['detect-paths'],
		'Detect platform-sensitive path changes',
	).run ?? '';

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) safeRmRecursive(root);
});

function git(cwd: string, ...args: string[]): string {
	const result = spawnSync('git', args, {
		cwd,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 30_000,
		env: {
			...envWithoutGitRedirects(),
			GIT_AUTHOR_NAME: 'Dev',
			GIT_AUTHOR_EMAIL: 'dev@example.com',
			GIT_COMMITTER_NAME: 'Dev',
			GIT_COMMITTER_EMAIL: 'dev@example.com',
			GIT_CONFIG_NOSYSTEM: '1',
		},
	});
	if (result.status !== 0) {
		throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
	}
	return result.stdout.trim();
}

function commitFile(repo: string, file: string): string {
	const target = path.join(repo, file);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, `${file}\n`);
	git(repo, 'add', '-A');
	git(repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', file);
	return git(repo, 'rev-parse', 'HEAD');
}

interface Fixture {
	root: string;
	repo: string;
	base: string;
	head: string;
}

function repoWithChange(file: string): Fixture {
	const root = canonicalMkdtemp('detect-paths-');
	roots.push(root);
	const repo = path.join(root, 'repo');
	fs.mkdirSync(repo);
	git(repo, 'init', '-q', '-b', 'main');
	const base = commitFile(repo, 'README.md');
	return { root, repo, base, head: commitFile(repo, file) };
}

function detect(
	fixture: Fixture,
	overrides: { event?: string; base?: string; head?: string } = {},
	script = SCRIPT,
): StepRun {
	return runStepScript(script, {
		cwd: fixture.repo,
		scratch: fixture.root,
		env: {
			EVENT: overrides.event ?? 'pull_request',
			BASE_SHA: overrides.base ?? fixture.base,
			HEAD_SHA: overrides.head ?? fixture.head,
		},
	});
}

describe('detect-paths fails toward the full matrix', () => {
	test('an unreadable base commit selects the full matrix and says so', () => {
		const fixture = repoWithChange('docs/note.md');
		for (const base of ['0123456789012345678901234567890123456789', '']) {
			const run = detect(fixture, { base });
			expect(run.status).toBe(0);
			expect(run.outputs).toEqual(['touches-platform-paths=true']);
			expect(run.stdout).toContain('::warning::');
			expect(run.stderr).toContain('fatal:');
		}
	});

	test('an inherited GIT_DIR does not reach the fixture or the step', () => {
		const bystander = repoWithChange('docs/bystander.md');
		const history = () => git(bystander.repo, 'rev-list', '--all');
		const before = history();
		const saved = process.env.GIT_DIR;
		let after = '';
		let run: StepRun | undefined;
		try {
			process.env.GIT_DIR = path.join(bystander.repo, '.git');
			run = detect(repoWithChange('src/worktree/merge.ts'));
		} finally {
			if (saved === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = saved;
			after = history();
		}
		expect(after).toBe(before);
		expect(run?.outputs).toEqual(['touches-platform-paths=true']);
		expect(run?.stdout).not.toContain('::warning::');
	});

	test('a search that errors selects the full matrix', () => {
		const run = detect(
			repoWithChange('docs/note.md'),
			{},
			`grep() { return 2; }\n${SCRIPT}`,
		);
		expect(run.status).toBe(0);
		expect(run.outputs).toEqual(['touches-platform-paths=true']);
		expect(run.stdout).toContain('::warning::');
	});

	test('a readable diff with no platform path stays on Ubuntu only', () => {
		const run = detect(repoWithChange('docs/note.md'));
		expect(run.status).toBe(0);
		expect(run.outputs).toEqual(['touches-platform-paths=false']);
		expect(run.stdout).not.toContain('::warning::');
	});

	// repro-check.sh stops processes in a different way on each system.
	for (const file of [
		'src/worktree/merge.ts',
		'.opencode/skills/issue-tracer/scripts/repro-check.sh',
		'tests/helpers/repro-deadline.ts',
		'tests/unit/scripts/repro-check-own-group-macos.test.ts',
	])
		test(`a readable diff with ${file} selects the full matrix`, () => {
			const run = detect(repoWithChange(file));
			expect(run.status).toBe(0);
			expect(run.outputs).toEqual(['touches-platform-paths=true']);
			expect(run.stdout).not.toContain('::warning::');
		});

	test('a move out of a platform path selects the full matrix', () => {
		const fixture = repoWithChange('src/worktree/merge.ts');
		git(fixture.repo, 'config', 'diff.renames', 'true');
		fs.mkdirSync(path.join(fixture.repo, 'lib'));
		git(fixture.repo, 'mv', 'src/worktree/merge.ts', 'lib/merge.ts');
		git(fixture.repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'move');
		const run = detect(fixture, {
			base: fixture.head,
			head: git(fixture.repo, 'rev-parse', 'HEAD'),
		});
		expect(run.status).toBe(0);
		expect(run.outputs).toEqual(['touches-platform-paths=true']);
		expect(run.stdout).not.toContain('::warning::');
	});

	test('a platform path that git would quote selects the full matrix', () => {
		const fixture = repoWithChange('src/worktree/caf\u00e9.ts');
		git(fixture.repo, 'config', 'core.quotePath', 'true');
		const run = detect(fixture);
		expect(run.status).toBe(0);
		expect(run.outputs).toEqual(['touches-platform-paths=true']);
		expect(run.stdout).not.toContain('::warning::');
	});

	test('other events make no claim about a pull request', () => {
		const fixture = repoWithChange('src/worktree/merge.ts');
		for (const event of ['merge_group', 'workflow_dispatch']) {
			const run = detect(fixture, { event, base: '', head: '' });
			expect(run.status).toBe(0);
			expect(run.outputs).toEqual(['touches-platform-paths=false']);
		}
	});
});
