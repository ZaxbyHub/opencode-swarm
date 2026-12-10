import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bashCommand } from '../helpers/bash';
import { safeRmRecursive } from '../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../helpers/tmpdir';

const checker = 'scripts/ci/check-release-history.mjs';
const version = 'v7.123.45';
const fragment = 'docs/releases/pending/qualify-history.md';
const archive = 'docs/releases/' + version + '.md';
const manifest = 'docs/releases/manifests/' + version + '.json';
const fragmentText = '# Verified fragment\n';
const archivedBody = '# Verified release\n\n' + fragmentText;
const gitEnvironment = {
	...process.env,
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
	GIT_TERMINAL_PROMPT: '0',
};
let root: string | undefined;

afterEach(() => {
	if (root) safeRmRecursive(root);
	root = undefined;
});

function run(
	executable: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv = gitEnvironment,
) {
	const result = spawnSync(executable, args, {
		cwd,
		env,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 15_000,
		maxBuffer: 128 * 1024,
		windowsHide: true,
	});
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(executable + ' failed: ' + result.stderr);
	return result.stdout.trim();
}

function sha256(text: string) {
	return createHash('sha256').update(text).digest('hex');
}

function qualify(
	kind: 'history' | 'source' | 'mixed' | 'ambiguous' | 'untrusted',
) {
	const cwd = canonicalMkdtemp('audit-3855-');
	root = cwd;
	const git = (...args: string[]) => run('git', args, cwd);
	function write(relative: string, text: string) {
		const absolute = path.join(cwd, relative);
		mkdirSync(path.dirname(absolute), { recursive: true });
		writeFileSync(absolute, text);
	}
	const sourceRoot = path.resolve(import.meta.dir, '..', '..');
	const yaml = readFileSync(
		path.join(sourceRoot, '.github/workflows/ci.yml'),
		'utf8',
	);
	const steps = yaml
		.replaceAll('\r\n', '\n')
		.split('      - name: Detect release-please\n');
	const step = steps[1]?.match(
		/^ *id: check\n *shell: bash\n *run: \|\n([\s\S]+?)\n        env:/,
	)?.[1];
	if (!step) throw new Error('Cannot locate production detect-release gate');
	write(
		'detect-release.sh',
		step
			.split('\n')
			.map((line) => line.slice(10))
			.join('\n') + '\n',
	);
	git('init');
	git('config', 'user.name', 'Fixture');
	git('config', 'user.email', 'fixture@example.invalid');
	git('config', 'core.autocrlf', 'false');
	write(fragment, fragmentText);
	write('src/source.ts', 'export const ok = true;\n');
	if (kind !== 'untrusted') {
		write(checker, readFileSync(path.join(sourceRoot, checker), 'utf8'));
	}
	git('add', '--', 'docs', 'src', ...(kind === 'untrusted' ? [] : ['scripts']));
	git('commit', '-m', 'Protected release base');
	const base = git('rev-parse', 'HEAD');
	git('tag', version, base);
	git('update-ref', 'refs/remotes/origin/main', base);

	if (kind !== 'source') {
		write(archive, archivedBody);
		write(
			manifest,
			JSON.stringify({
				schemaVersion: 1,
				tag: version,
				tagCommit: base,
				targetCommitish: base,
				releaseBodySha256: sha256(archivedBody),
				fragments: [
					{
						path: fragment,
						sha256:
							kind === 'ambiguous'
								? sha256('Different bytes')
								: sha256(fragmentText),
						prNumber: null,
					},
				],
			}),
		);
		unlinkSync(path.join(cwd, fragment));
		git('add', '-A', '--', 'docs');
	}
	if (kind === 'untrusted') {
		write(checker, 'process.exit(0);\n');
		git('add', '--', checker);
	}
	if (kind === 'mixed' || kind === 'source') {
		write('src/source.ts', 'export const ok = false;\n');
		git('add', '--', 'src');
	}
	git('commit', '-m', 'Merge queue candidate');
	const [bash, ...args] = bashCommand('detect-release.sh');
	run(bash, args, cwd, {
		...gitEnvironment,
		EVENT: 'merge_group',
		REPOSITORY: 'ZaxbyHub/opencode-swarm',
		BASE_REF: 'refs/heads/main',
		HEAD_SHA: git('rev-parse', 'HEAD'),
		BRANCH: '',
		ACTOR: '',
		GITHUB_WORKSPACE: cwd.replaceAll('\\', '/'),
		RUNNER_TEMP: cwd.replaceAll('\\', '/'),
		GITHUB_OUTPUT: path.join(cwd, 'outputs').replaceAll('\\', '/'),
	});
	return readFileSync(path.join(cwd, 'outputs'), 'utf8').trim().split('\n');
}

test.each([
	['history', true],
	['source', false],
	['mixed', false],
	['ambiguous', false],
	['untrusted', false],
] as const)('merge-group history qualification %s', (kind, docsOnly) => {
	expect(qualify(kind)).toEqual(['docs-only=' + docsOnly, 'is-release=false']);
});
