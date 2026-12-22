/**
 * Merge-queue behavior of the pending-fragment gate.
 *
 * On `merge_group` the gate must judge one queue entry: the diff starts at
 * `merge_group.base_sha`, not at the merge-base with origin/main (which also
 * contains every entry ahead). Each test builds a real queue in a scratch
 * repository (origin/main stays at the first commit, as it does while a group
 * is checked) and runs the real CLI on the last entry.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { _internals, main } from '../../../scripts/check-pending-fragment';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import { type CliResult, runCli } from './_check-pending-fragment-cli-helpers';

const PENDING = 'docs/releases/pending';
const TEST_TIMEOUT_MS = 60_000;

interface Identity {
	name: string;
	email: string;
}
const HUMAN: Identity = { name: 'Dev', email: 'dev@example.com' };
const GITHUB: Identity = { name: 'GitHub', email: 'noreply@github.com' };
const BOT: Identity = {
	name: 'github-actions[bot]',
	email: '41898282+github-actions[bot]@users.noreply.github.com',
};

interface QueuedPr {
	branch: string;
	subject: string;
	author?: Identity;
	/** Repo-relative path to content; null deletes the file. */
	files: Record<string, string | null>;
	/** Branch from the queue entry ahead instead of from main (stacked PR). */
	stacked?: boolean;
	/** The queue entry is one commit, not a merge commit. */
	direct?: boolean;
}

const temps: string[] = [];
afterEach(() => {
	for (const dir of temps.splice(0)) safeRmRecursive(dir);
});

function tempDir(prefix: string): string {
	const dir = canonicalMkdtemp(prefix);
	temps.push(dir);
	return dir;
}

function git(
	dir: string,
	args: string[],
	author: Identity = HUMAN,
	committer: Identity = author,
): string {
	const proc = Bun.spawnSync({
		cmd: ['git', '-c', 'commit.gpgsign=false', ...args],
		cwd: dir,
		env: {
			...envWithoutGitRedirects(),
			GIT_AUTHOR_NAME: author.name,
			GIT_AUTHOR_EMAIL: author.email,
			GIT_COMMITTER_NAME: committer.name,
			GIT_COMMITTER_EMAIL: committer.email,
		},
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	if (proc.exitCode !== 0) {
		throw new Error(`git ${args.join(' ')}: ${proc.stderr.toString()}`);
	}
	return proc.stdout.toString().trim();
}

function commitFiles(dir: string, pr: Omit<QueuedPr, 'branch'>): void {
	for (const [file, content] of Object.entries(pr.files)) {
		const target = path.join(dir, file);
		if (content === null) {
			rmSync(target);
			continue;
		}
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, content);
	}
	git(dir, ['add', '-A']);
	git(dir, ['commit', '-q', '-m', pr.subject], pr.author);
}

const packageJson = (version: string, dep = '1.0.0'): string =>
	`{\n  "version": "${version}",\n  "dependencies": { "d": "${dep}" }\n}\n`;

const release = (extra: Partial<QueuedPr> = {}): QueuedPr => ({
	branch: 'release-please--branches--main',
	subject: 'chore(main): release 1.1.0',
	author: BOT,
	files: {
		'package.json': packageJson('1.1.0'),
		'CHANGELOG.md': '# 1.1.0\n',
	},
	...extra,
});
const withFragment: QueuedPr = {
	branch: 'with-fragment',
	subject: 'feat: x',
	files: { 'src/x.ts': 'export const x = 1;\n', [`${PENDING}/x.md`]: '# x\n' },
};
const withoutFragment: QueuedPr = {
	branch: 'without-fragment',
	subject: 'feat: y',
	files: { 'src/y.ts': 'export const y = 1;\n' },
};
const testsOnly: QueuedPr = {
	branch: 'tests-only',
	subject: 'test: t',
	files: { 'tests/t.test.ts': '// t\n' },
};
const fragmentCleanup: QueuedPr = {
	branch: 'cleanup',
	subject: 'chore(release): materialize v1.1.0 fragment history',
	files: { [`${PENDING}/old.md`]: null, 'docs/releases/v1.1.0.md': '# v1\n' },
};

interface Queue {
	dir: string;
	/** First commit; origin/main and main stay here. */
	main: string;
	/** Commit of the entry ahead of the last one (main for a queue of one). */
	base: string;
	/** Commit of the last entry; HEAD of the scratch repository. */
	head: string;
}

function buildQueue(prs: QueuedPr[]): Queue {
	const dir = tempDir('cpf-queue-');
	git(dir, ['init', '-q', '-b', 'main']);
	commitFiles(dir, {
		subject: 'base',
		files: {
			'package.json': packageJson('1.0.0'),
			'src/a.ts': 'export const a = 1;\n',
			[`${PENDING}/old.md`]: '# old\n',
		},
	});
	const main = git(dir, ['rev-parse', 'HEAD']);
	git(dir, ['update-ref', 'refs/remotes/origin/main', main]);

	let base = main;
	let head = main;
	for (const [index, pr] of prs.entries()) {
		base = head;
		git(dir, ['checkout', '-q', '-b', pr.branch, pr.stacked ? base : main]);
		commitFiles(dir, pr);
		git(dir, ['checkout', '-q', '--detach', base]);
		const author = pr.author ?? HUMAN;
		if (pr.direct) {
			git(dir, ['cherry-pick', pr.branch], author, GITHUB);
		} else {
			const subject = `Merge pull request #${index + 1} from ZaxbyHub/${pr.branch}`;
			git(
				dir,
				['merge', '-q', '--no-ff', '-m', subject, pr.branch],
				HUMAN,
				GITHUB,
			);
		}
		head = git(dir, ['rev-parse', 'HEAD']);
	}
	return { dir, main, base, head };
}

function runGate(
	queue: Queue,
	mergeGroup: Record<string, string> = {
		base_sha: queue.base,
		head_sha: queue.head,
	},
	env: Record<string, string> = {},
): CliResult {
	const eventPath = path.join(tempDir('cpf-event-'), 'event.json');
	writeFileSync(eventPath, JSON.stringify({ merge_group: mergeGroup }));
	return runCli({
		args: [],
		stdin: '',
		cwd: queue.dir,
		env: {
			GITHUB_EVENT_NAME: 'merge_group',
			GITHUB_EVENT_PATH: eventPath,
			GITHUB_REPOSITORY: 'ZaxbyHub/opencode-swarm',
			FRAGMENT_CHECK_ENFORCE: '',
			...env,
		},
	});
}

function expectOk(result: CliResult): void {
	expect(result.stderr).toBe('');
	expect(result.stdout).toContain('[check-pending-fragment] OK');
	expect(result.exitCode).toBe(0);
}

function expectViolation(result: CliResult): void {
	expect(result.stderr).toContain('[check-pending-fragment] VIOLATION');
	expect(result.exitCode).toBe(1);
}

function expectInfraFailure(result: CliResult, reason: string): void {
	expect(result.stderr).toContain(reason);
	expect(result.stderr).toContain('the diff cannot be determined');
	expect(result.stderr).not.toContain('VIOLATION');
	expect(result.exitCode).toBe(1);
}

describe('pending-fragment gate on merge_group: entries that must pass', () => {
	const passing: Array<[string, QueuedPr[]]> = [
		['a release alone (merge commit)', [release()]],
		['a release alone (single commit)', [release({ direct: true })]],
		['a release behind a PR that needs no fragment', [testsOnly, release()]],
		['a PR that needs no fragment behind a release', [release(), testsOnly]],
		['the fragment cleanup PR behind a release', [release(), fragmentCleanup]],
		[
			'a PR with its fragment behind one without',
			[withoutFragment, withFragment],
		],
	];
	for (const [name, prs] of passing) {
		test(name, () => expectOk(runGate(buildQueue(prs))), TEST_TIMEOUT_MS);
	}
});

describe('pending-fragment gate on merge_group: entries that must fail', () => {
	const failing: Array<[string, QueuedPr[]]> = [
		[
			'a fragmentless PR behind a PR with a fragment',
			[withFragment, withoutFragment],
		],
		[
			'a stacked PR that relies on the fragment of the PR ahead',
			[withFragment, { ...withoutFragment, stacked: true }],
		],
		['a release-looking merge of a human commit', [release({ author: HUMAN })]],
		[
			'a release-looking single commit by a human',
			[release({ author: HUMAN, direct: true })],
		],
		[
			'a bot release that also changes src/',
			[
				release({
					files: {
						'package.json': packageJson('1.1.0'),
						'src/extra.ts': 'export const e = 1;\n',
					},
				}),
			],
		],
		[
			'a bot release whose only visible change is in src/',
			[release({ files: { 'src/a.ts': 'export const a = 2;\n' } })],
		],
		[
			'a bot package.json change that is not a release',
			[
				release({
					branch: 'dep-bump--d',
					subject: 'chore(deps): bump d',
					files: { 'package.json': packageJson('1.0.0', '2.0.0') },
				}),
			],
		],
	];
	for (const [name, prs] of failing) {
		test(
			name,
			() => expectViolation(runGate(buildQueue(prs))),
			TEST_TIMEOUT_MS,
		);
	}
});

describe('pending-fragment gate on merge_group: the release check reads HEAD', () => {
	test(
		'a payload head_sha that names a release does not exempt another HEAD',
		() => {
			const queue = buildQueue([
				release(),
				release({
					branch: 'dep-bump--d',
					subject: 'chore(deps): bump d',
					stacked: true,
					files: { 'package.json': packageJson('1.1.0', '2.0.0') },
				}),
			]);
			expectViolation(
				runGate(queue, { base_sha: queue.base, head_sha: queue.base }),
			);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'a git failure while HEAD is read is reported as such, not as a VIOLATION',
		() => {
			const queue = buildQueue([release()]);
			const eventPath = path.join(tempDir('cpf-event-'), 'event.json');
			writeFileSync(
				eventPath,
				JSON.stringify({
					merge_group: { base_sha: queue.base, head_sha: queue.head },
				}),
			);
			const env: Record<string, string> = {
				GITHUB_EVENT_NAME: 'merge_group',
				GITHUB_EVENT_PATH: eventPath,
				GITHUB_REPOSITORY: 'ZaxbyHub/opencode-swarm',
				FRAGMENT_CHECK_ENFORCE: '',
			};
			const saved = Object.keys(env).map(
				(name) => [name, process.env[name]] as const,
			);
			const realSpawn = _internals.spawnSync;
			const realError = console.error;
			const errors: string[] = [];
			let headReads = 0;
			let rc = -1;
			try {
				Object.assign(process.env, env);
				console.error = (...args: unknown[]) => {
					errors.push(args.map(String).join(' '));
				};
				_internals.spawnSync = ((options: { cmd: string[] }) => {
					if (!options.cmd.join(' ').endsWith('rev-parse HEAD')) {
						return realSpawn(options as Parameters<typeof realSpawn>[0]);
					}
					headReads++;
					return {
						exitCode: 128,
						stdout: Buffer.from(''),
						stderr: Buffer.from('fatal: injected'),
					};
				}) as typeof _internals.spawnSync;
				rc = main(queue.dir);
			} finally {
				_internals.spawnSync = realSpawn;
				console.error = realError;
				for (const [name, value] of saved) {
					if (value === undefined) delete process.env[name];
					else process.env[name] = value;
				}
			}
			expect(headReads).toBe(1);
			expect(errors.join('\n')).toContain('could not read HEAD');
			expect(errors.join('\n')).not.toContain('VIOLATION');
			expect(rc).toBe(1);
		},
		TEST_TIMEOUT_MS,
	);
});

describe('pending-fragment gate on merge_group: unusable event range', () => {
	test(
		'a payload without base_sha fails closed',
		() => {
			const queue = buildQueue([testsOnly]);
			expectInfraFailure(
				runGate(queue, { head_sha: queue.head }),
				'missing its immutable base_sha/head_sha range',
			);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'a base_sha that is not an ancestor of HEAD fails closed',
		() => {
			const queue = buildQueue([testsOnly]);
			git(queue.dir, ['checkout', '-q', '-b', 'sibling', queue.main]);
			git(queue.dir, ['commit', '-q', '--allow-empty', '-m', 'sibling']);
			const sibling = git(queue.dir, ['rev-parse', 'HEAD']);
			git(queue.dir, ['checkout', '-q', '--detach', queue.head]);
			expectInfraFailure(
				runGate(queue, { base_sha: sibling, head_sha: queue.head }),
				`merge_group base_sha ${sibling} is not an ancestor of HEAD`,
			);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'a base_sha that is not in the repository fails closed as unchecked',
		() => {
			const queue = buildQueue([testsOnly]);
			const absent = '1'.repeat(40);
			expectInfraFailure(
				runGate(queue, { base_sha: absent, head_sha: queue.head }),
				`could not check merge_group base_sha ${absent} against HEAD`,
			);
		},
		TEST_TIMEOUT_MS,
	);
});

describe('pending-fragment gate outside the merge queue', () => {
	test(
		'a pull_request event ignores a merge_group payload and its release exemption',
		() => {
			const queue = buildQueue([release()]);
			expectViolation(
				runGate(queue, undefined, { GITHUB_EVENT_NAME: 'pull_request' }),
			);
		},
		TEST_TIMEOUT_MS,
	);
});
