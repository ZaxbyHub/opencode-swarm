import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bashCommand } from '../helpers/bash';
import { safeRmRecursive } from '../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../helpers/tmpdir';

const sourceRoot = path.resolve(import.meta.dir, '..', '..');
const checkerPath = 'scripts/ci/check-release-history.mjs';
const fragment = 'docs/releases/pending/history.md';
const archive = 'docs/releases/v1.2.3.md';
const manifest = 'docs/releases/manifests/v1.2.3.json';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
let temporary: string | undefined;

afterEach(() => {
	if (temporary) safeRmRecursive(temporary);
	temporary = undefined;
});

function command(
	executable: string,
	args: string[],
	cwd: string,
	env = process.env,
) {
	const result = spawnSync(executable, args, {
		cwd,
		env,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 20_000,
		maxBuffer: 512 * 1024,
		windowsHide: true,
	});
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(executable + ' failed: ' + result.stderr);
	return result.stdout.trim();
}

type Scenario =
	| 'valid'
	| 'tag-before-base'
	| 'fragment-added-after-tag'
	| 'fragment-changed-after-tag'
	| 'missing-tag'
	| 'unmerged-tag'
	| 'wrong-commit'
	| 'wrong-body'
	| 'extra-path'
	| 'modified-fragment'
	| 'unclaimed-deletion'
	| 'source-before'
	| 'source-after'
	| 'protected-checker-missing'
	| 'protected-checker-modified'
	| 'manifest-missing'
	| 'archive-missing'
	| 'duplicate-claim'
	| 'fragment-absent';

function runScenario(scenario: Scenario) {
	const repo = canonicalMkdtemp('release-history-3855-');
	temporary = repo;
	const env = {
		...process.env,
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
		GIT_TERMINAL_PROMPT: '0',
	};
	const git = (...args: string[]) => command('git', args, repo, env);
	const write = (file: string, contents: string) => {
		const dest = path.join(repo, file);
		mkdirSync(path.dirname(dest), { recursive: true });
		writeFileSync(dest, contents);
	};
	git('init');
	git('config', 'user.name', 'Fixture');
	git('config', 'user.email', 'fixture@example.invalid');
	git('config', 'core.autocrlf', 'false');
	if (scenario !== 'fragment-added-after-tag') {
		write(
			fragment,
			scenario === 'fragment-changed-after-tag'
				? 'old fragment\n'
				: '# Fragment\n',
		);
	}
	if (scenario === 'unclaimed-deletion')
		write('docs/releases/pending/unclaimed.md', 'unclaimed\n');
	write('src/file.ts', 'export const value = 1;\n');
	if (scenario !== 'protected-checker-missing') {
		write(
			checkerPath,
			readFileSync(path.join(sourceRoot, checkerPath), 'utf8'),
		);
	}
	git('add', '-A');
	git('commit', '-m', 'protected base');
	const tagCommit = git('rev-parse', 'HEAD');
	if (scenario !== 'missing-tag') git('tag', 'v1.2.3', tagCommit);
	if (
		scenario === 'fragment-added-after-tag' ||
		scenario === 'fragment-changed-after-tag'
	) {
		write(fragment, '# Fragment\n');
		git('add', fragment);
		git('commit', '-m', 'fragment after tag');
	} else if (scenario === 'tag-before-base') {
		write('src/after-tag.ts', 'unrelated base change\n');
		git('add', 'src/after-tag.ts');
		git('commit', '-m', 'base after tag');
	}
	const base = git('rev-parse', 'HEAD');
	git('update-ref', 'refs/remotes/origin/main', base);
	if (scenario === 'source-before') {
		write('src/file.ts', 'export const value = 2;\n');
		git('add', 'src/file.ts');
		git('commit', '-m', 'source change');
	}
	if (scenario === 'unmerged-tag') {
		write('src/tagged.ts', 'not on protected base');
		git('add', 'src/tagged.ts');
		git('commit', '-m', 'unmerged tag');
		git('tag', '-f', 'v1.2.3', 'HEAD');
	}
	const body =
		scenario === 'fragment-absent'
			? '# Release without fragment\n'
			: '# Release\n\n# Fragment\n';
	const entry = {
		path: fragment,
		sha256: hash('# Fragment\n'),
		prNumber: null,
	};
	const data = {
		schemaVersion: 1,
		tag: 'v1.2.3',
		tagCommit:
			scenario === 'wrong-commit'
				? '0'.repeat(40)
				: scenario === 'unmerged-tag'
					? git('rev-parse', 'HEAD')
					: tagCommit,
		releaseBodySha256:
			scenario === 'wrong-body' ? hash('different') : hash(body),
		fragments: scenario === 'duplicate-claim' ? [entry, entry] : [entry],
	};
	if (scenario !== 'archive-missing') write(archive, body);
	if (scenario !== 'manifest-missing') write(manifest, JSON.stringify(data));
	if (scenario === 'modified-fragment') write(fragment, 'changed fragment\n');
	else unlinkSync(path.join(repo, fragment));
	if (scenario === 'extra-path')
		write('docs/releases/pending/extra.md', 'unexpected\n');
	if (scenario === 'unclaimed-deletion') {
		unlinkSync(path.join(repo, 'docs/releases/pending/unclaimed.md'));
	}
	if (scenario === 'protected-checker-modified')
		write(checkerPath, 'process.exit(0);\n');
	git('add', '-A');
	git('commit', '-m', 'materialize history');
	if (scenario === 'source-after') {
		write('src/file.ts', 'export const value = 2;\n');
		git('add', 'src/file.ts');
		git('commit', '-m', 'source change');
	}
	const head = git('rev-parse', 'HEAD');
	const workflow = readFileSync(
		path.join(sourceRoot, '.github/workflows/ci.yml'),
		'utf8',
	).replaceAll('\r\n', '\n');
	const block = workflow
		.split('      - name: Detect release-please\n')[1]
		?.match(
			/^ *id: check\n *shell: bash\n *run: \|\n([\s\S]+?)\n {8}env:/,
		)?.[1];
	if (!block) throw new Error('detect-release step missing');
	write(
		'detect.sh',
		block
			.split('\n')
			.map((line) => line.slice(10))
			.join('\n') + '\n',
	);
	const output = path.join(repo, 'output');
	const [bash, ...args] = bashCommand('detect.sh');
	command(bash, args, repo, {
		...env,
		EVENT: 'merge_group',
		REPOSITORY: 'ZaxbyHub/opencode-swarm',
		BASE_REF: 'refs/heads/main',
		HEAD_SHA: head,
		BRANCH: '',
		ACTOR: '',
		GITHUB_WORKSPACE: repo.replaceAll('\\', '/'),
		RUNNER_TEMP: repo.replaceAll('\\', '/'),
		GITHUB_OUTPUT: output.replaceAll('\\', '/'),
	});
	return readFileSync(output, 'utf8').trim().split('\n');
}

test.each([
	['valid', true],
	['tag-before-base', true],
	// FB-ARCHIVE: the old checker accepted a base fragment never present at the tag.
	['fragment-added-after-tag', false],
	['fragment-changed-after-tag', false],
	['missing-tag', false],
	['unmerged-tag', false],
	['wrong-commit', false],
	['wrong-body', false],
	['extra-path', false],
	['modified-fragment', false],
	['unclaimed-deletion', false],
	['source-before', false],
	['source-after', false],
	['protected-checker-missing', false],
	['protected-checker-modified', false],
	['manifest-missing', false],
	['archive-missing', false],
	['duplicate-claim', false],
	['fragment-absent', false],
] as const)('protected history qualification %s', (scenario, allowed) => {
	expect(runScenario(scenario)).toEqual([
		'docs-only=' + allowed,
		'is-release=false',
	]);
});

test('the workflow executes a self-contained protected-base checker after filtering', () => {
	const workflow = readFileSync(
		path.join(sourceRoot, '.github/workflows/ci.yml'),
		'utf8',
	);
	const prefilter = workflow.indexOf('done < "$GROUP_PATHS_FILE"');
	const extract = workflow.indexOf('show "$GROUP_BASE:$HISTORY_CHECKER_PATH"');
	const bounded = workflow.indexOf('timeout 30s node "$HISTORY_CHECKER"');
	expect(prefilter).toBeGreaterThan(0);
	expect(extract).toBeGreaterThan(prefilter);
	expect(bounded).toBeGreaterThan(extract);
	const checker = readFileSync(path.join(sourceRoot, checkerPath), 'utf8');
	expect(
		[...checker.matchAll(/^import .* from ['"]([^'"]+)['"]/gm)].map(
			(match) => match[1],
		),
	).toEqual(['node:child_process', 'node:crypto']);
});
