/**
 * Which spellings `checkpoint` accepts for a new pair, and what an interrupted
 * run still does when its cleanup fails once.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBash } from '../../helpers/bash';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/repro-check.sh',
);

// Puts a stand-in directory (when given) in front of the tools.
const LAUNCH =
	'export PATH="/usr/bin:/bin:$PATH"; d="$1"; shift; if [ -n "$d" ]; then if command -v cygpath >/dev/null 2>&1; then d="$(cygpath -u "$d")"; fi; export PATH="$d:$PATH"; fi; exec bash "$@"';

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) safeRmRecursive(root);
});

function spawn(cwd: string, cmd: string[], env: Record<string, string> = {}) {
	const p = Bun.spawnSync({
		cmd,
		cwd,
		env: { ...process.env, ...env },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60_000,
	});
	if (p.exitCode === null) throw new Error(`killed: ${cmd.join(' ')}`);
	return {
		code: p.exitCode,
		out: p.stdout.toString(),
		err: p.stderr.toString(),
	};
}

function git(cwd: string, ...args: string[]): string {
	const result = spawn(cwd, ['git', ...args]);
	if (result.code !== 0) throw new Error(result.err);
	return result.out.trim();
}

function fixture() {
	const repo = canonicalMkdtemp('repro-paths-');
	roots.push(repo);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 't@example.invalid');
	git(repo, 'config', 'user.name', 'T');
	fs.mkdirSync(path.join(repo, 'tests'));
	fs.writeFileSync(path.join(repo, 'tests', 'a.txt'), 'a\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	const base = git(repo, 'rev-parse', 'HEAD');
	const manifest = path.join(
		repo,
		'.agents/issue-traces/issue-1/repro/checkpoint.manifest',
	);
	const run = (
		args: string[],
		{ shims = '', env = {} as Record<string, string> } = {},
	) =>
		spawn(
			repo,
			[resolveBash(), '-c', LAUNCH, 'bash', shims, SCRIPT, ...args],
			env,
		);
	const checkpointArgs = (file: string, ...extra: string[]) => [
		'checkpoint',
		'--slug',
		'issue-1',
		'--id',
		'C1',
		'--argv',
		'true',
		'--expect',
		'-',
		'--base',
		base,
		...extra,
		file,
	];
	const checkpoint = (file: string, ...extra: string[]) =>
		run(checkpointArgs(file, ...extra));
	return { repo, base, manifest, run, checkpoint, checkpointArgs };
}

describe('repro-check.sh checkpoint path spelling', () => {
	test('a doubled slash is refused for a new pair', () => {
		const box = fixture();
		const result = box.checkpoint('tests//a.txt');

		expect(result.code).toBe(2);
		expect(result.err).toContain(
			'checkpoint path cannot contain //: tests//a.txt',
		);
		expect(fs.existsSync(box.manifest)).toBe(false);
	}, 90_000);

	test('a pair frozen with a doubled slash can still be amended', () => {
		const box = fixture();
		expect(box.checkpoint('tests/a.txt').code).toBe(0);
		fs.writeFileSync(
			box.manifest,
			fs
				.readFileSync(box.manifest, 'utf8')
				.replace('\ttests/a.txt\t', '\ttests//a.txt\t'),
		);
		const result = box.checkpoint('tests//a.txt', '--reason', 'CHECK_WRONG');

		expect(result.code, result.err).toBe(0);
		expect(result.out).toContain('checkpoint: AMEND tests//a.txt');
	}, 90_000);

	// Which half runs depends on whether the file system ignores case.
	test('case is judged by the base tree, not by the folder on disk', () => {
		const box = fixture();
		if (!fs.existsSync(path.join(box.repo, 'TESTS', 'A.TXT'))) {
			// Two different files here: both spellings are legal.
			fs.mkdirSync(path.join(box.repo, 'Tests'));
			fs.writeFileSync(path.join(box.repo, 'Tests', 'a.txt'), 'other\n');
			const other = box.checkpoint('Tests/a.txt');
			expect(other.code, other.err).toBe(0);
			return;
		}
		// The folder on disk is spelled unlike the tree.
		fs.renameSync(path.join(box.repo, 'tests'), path.join(box.repo, 'tmp'));
		fs.renameSync(path.join(box.repo, 'tmp'), path.join(box.repo, 'Tests'));
		const wrong = box.checkpoint('Tests/a.txt');

		expect(wrong.code).toBe(2);
		expect(wrong.err).toContain(
			'use the base spelling tests/a.txt, not Tests/a.txt',
		);
		expect(fs.existsSync(box.manifest)).toBe(false);
		const right = box.checkpoint('tests/a.txt');
		expect(right.code, right.err).toBe(0);
	}, 90_000);
});

describe('repro-check.sh checkpoint when the base tree cannot be searched', () => {
	for (const [tool, match, message] of [
		['git', 'ls-tree -r', 'repro-check: could not list the base tree'],
		['awk', 'tolower', 'repro-check: could not search the base tree'],
	] as const) {
		test(`a failed ${tool} is refused and writes no manifest`, () => {
			const box = fixture();
			const shims = path.join(box.repo, 'shims');
			fs.mkdirSync(shims);
			// LAUNCH puts the stand-in first, so dropping one entry finds the tool.
			fs.writeFileSync(
				path.join(shims, tool),
				`#!/usr/bin/env bash\ncase "$*" in *"${match}"*) exit 2;; esac\nPATH="\${PATH#*:}"\nexec ${tool} "$@"\n`,
				{ mode: 0o755 },
			);

			const result = box.run(box.checkpointArgs('tests/a.txt'), { shims });

			expect(result.code, result.err).toBe(2);
			expect(result.err).toContain(message);
			expect(fs.existsSync(box.manifest)).toBe(false);
		}, 90_000);
	}
});

describe('repro-check.sh interrupted run with a failing cleanup', () => {
	for (const [name, failures] of [
		['the first removal', 1],
		['every removal', 99],
	] as const) {
		test(`${name} failing still ends in INTERRUPTED and exit 143`, () => {
			const box = fixture();
			const shims = path.join(box.repo, 'shims');
			fs.mkdirSync(shims);
			const mark = path.join(box.repo, 'rm-failed');
			// Fails removals of the disposable worktree.
			fs.writeFileSync(
				path.join(shims, 'rm'),
				'#!/usr/bin/env bash\ncase "$*" in *issue-tracer-repro.*) echo "$*" >> "$RM_MARK"; [ "$(wc -l < "$RM_MARK")" -gt "$RM_FAILS" ] || exit 1;; esac\nexec /bin/rm "$@"\n',
			);
			fs.chmodSync(path.join(shims, 'rm'), 0o755);
			const pidFile = path.join(box.repo, 'run.pid');
			const result = box.run(
				[
					'run',
					'--slug',
					'issue-1',
					'--id',
					'C1',
					'--class',
					'PRESERVING',
					'--base',
					box.base,
					'--deps',
					'none',
					'--',
					'bash',
					'-c',
					// The check signals the script that runs it.
					'kill -TERM "$(cat "$REPRO_RUN_PIDFILE")"; sleep 2',
				],
				{
					shims,
					env: {
						REPRO_RUN_PIDFILE: pidFile,
						RM_MARK: mark,
						RM_FAILS: `${failures}`,
					},
				},
			);

			expect(fs.existsSync(mark), 'the rm stand-in never failed').toBe(true);
			expect(result.err).toContain('repro-check.sh: INTERRUPTED (TERM)');
			expect(result.code).toBe(143);
			expect(git(box.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
			const calls = fs.readFileSync(mark, 'utf8').trim().split('\n');
			expect(calls, 'the removal was not retried').toHaveLength(2);
			const worktree = calls[0].split(' ').at(-1);
			const native =
				process.platform === 'win32'
					? spawn(box.repo, [
							resolveBash(),
							'-c',
							'/usr/bin/cygpath -w "$1"',
							'bash',
							worktree ?? '',
						]).out.trim()
					: (worktree ?? '');
			expect(fs.existsSync(native)).toBe(false);
		}, 90_000);
	}
});
