/**
 * `scan-deferred.sh` (issue #4156): the stages that run after the NUL count.
 * Each one that fails must end the scan with exit 2 and a `scan-deferred: `
 * line, on the tracked and on the untracked path. Also pins an untracked file
 * named `-`, an original \001 byte and the one-line-one-hit rule.
 *
 * The real script runs against throwaway repositories. A stand-in for `tr`,
 * `sed`, `grep` and `awk` comes first on PATH and fails one chosen call,
 * picked by tool, arguments and call number. The marker is assembled from two
 * halves so this file never carries a contiguous marker token.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBash } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/scan-deferred.sh',
);
const MARK = 'TO' + 'DO';
const CLEAN_LINE = 'scan-deferred: clean';
// A UTF-16 string after a NUL-terminated one, as in a Windows version resource.
const RESOURCE = Buffer.from(`CompanyName\0${MARK}\0`, 'utf16le');

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function run(cmd: string[], cwd?: string, env = process.env) {
	const p = Bun.spawnSync({
		cmd,
		cwd,
		env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
	});
	if (p.exitCode === null) throw new Error(`${cmd.join(' ')} was killed`);
	const [out, err] = [p.stdout.toString(), p.stderr.toString()];
	return { code: p.exitCode, out, err };
}

function git(cwd: string, ...args: string[]): string {
	const result = run(['git', ...args], cwd);
	if (result.code !== 0)
		throw new Error(`git ${args.join(' ')} failed: ${result.err}`);
	return result.out;
}

function temp(prefix: string): string {
	const dir = canonicalMkdtemp(prefix);
	roots.push(dir);
	return dir;
}

/** A repository with one base commit, then `staged` and `untracked` files. */
function repo(
	staged: Record<string, Buffer | string>,
	untracked: Record<string, Buffer | string> = {},
): string {
	const dir = temp('p4156-stage-repo-');
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'stage@example.invalid');
	git(dir, 'config', 'user.name', 'Stage');
	git(dir, 'config', 'core.autocrlf', 'false');
	fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	for (const [name, content] of Object.entries(staged))
		fs.writeFileSync(path.join(dir, name), content);
	git(dir, 'add', '-A');
	for (const [name, content] of Object.entries(untracked))
		fs.writeFileSync(path.join(dir, name), content);
	return dir;
}

/** The spelling of a native path inside the shell under test. */
function toShellPath(native: string): string {
	if (process.platform !== 'win32') return native;
	const cygpath = '/usr/bin/cygpath -u "$1"';
	const p = run([resolveBash(), '-c', cygpath, 'bash', native]);
	if (p.code !== 0) throw new Error(`cygpath failed for ${native}`);
	return p.out.trim();
}

/**
 * One stand-in body under four names. A call of tool SF_TOOL whose arguments
 * contain SF_ARGS is counted; call number SF_NTH is written to `fired` and
 * fails, or (SF_BLOCK) runs and then puts a directory where the script will
 * write a search result. Every other call is the real tool.
 */
function standIn(): string {
	const dir = temp('p4156-stage-tool-');
	const script = [
		'#!/usr/bin/env bash',
		'name=${0##*/}',
		'if [ "$name" = "${SF_TOOL:-}" ] && [[ "$*" == *"${SF_ARGS:-}"* ]]; then',
		'  echo x >> "$SF_DIR/count"',
		'  if [ "$(/usr/bin/wc -l < "$SF_DIR/count")" -eq "$SF_NTH" ]; then',
		'    echo "$name $*" > "$SF_DIR/fired"',
		'    [ -n "${SF_BLOCK:-}" ] || exit 2',
		'    "/usr/bin/$name" "$@" || exit 3',
		'    for work in "$TMPDIR"/scan-deferred.*; do mkdir "$work/$SF_BLOCK"; done',
		'    exit 0',
		'  fi',
		'fi',
		'exec "/usr/bin/$name" "$@"',
		'',
	].join('\n');
	for (const name of ['tr', 'sed', 'grep', 'awk'])
		fs.writeFileSync(path.join(dir, name), script, { mode: 0o755 });
	return dir;
}

interface Failure {
	tool: string;
	args: string;
	nth: number;
	block?: string;
}

/** Scan `dir` with the stand-in first on PATH; `fired` is the failed call. */
function scan(dir: string, failure?: Failure) {
	const shim = standIn();
	const state = temp('p4156-stage-state-');
	const shellState = toShellPath(state);
	const launch = 'export PATH="$1:/usr/bin:/bin:$PATH"; shift; exec bash "$@"';
	const result = run(
		[
			resolveBash(),
			'-c',
			launch,
			'bash',
			toShellPath(shim),
			toShellPath(SCRIPT),
			'main',
		],
		dir,
		{
			...process.env,
			TMPDIR: shellState,
			SF_DIR: shellState,
			SF_TOOL: failure?.tool ?? 'none',
			SF_ARGS: failure?.args ?? '',
			SF_NTH: String(failure?.nth ?? 1),
			SF_BLOCK: failure?.block ?? '',
		},
	);
	const log = path.join(state, 'fired');
	const fired = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim() : '';
	// The script's temporary folder must be gone on every way out.
	const left = fs
		.readdirSync(state)
		.filter((name) => name.startsWith('scan-deferred.'));
	return { ...result, fired, left };
}

const hitLines = (text: string, needle: string): string[] =>
	text
		.split('\n')
		.filter((line) =>
			line.replaceAll('\0', '').replaceAll(' ', '').includes(needle),
		);

describe('a failing stage after the NUL count', () => {
	const fixtures = { tracked: '', untracked: '' };
	const plain = {} as Record<keyof typeof fixtures, ReturnType<typeof scan>>;

	beforeAll(() => {
		fixtures.tracked = repo({ 'version.res': RESOURCE });
		fixtures.untracked = repo({}, { 'version.res': RESOURCE });
		plain.tracked = scan(fixtures.tracked);
		plain.untracked = scan(fixtures.untracked);
	}, 60_000);

	// `nth` differs by path for grep: with no staged change, the untracked run
	// makes one grep call for the empty tracked diff before the three views.
	const stages: Array<[string, Failure, number?]> = [
		['the encoding tr', { tool: 'tr', args: '\\000\\001', nth: 1 }],
		['the space view', { tool: 'tr', args: '\\001  ', nth: 1 }],
		['the delete view', { tool: 'tr', args: '-d \\001', nth: 1 }],
		['the sed of the third view', { tool: 'sed', args: '', nth: 1 }],
		[
			'the final delete of the third view',
			{ tool: 'tr', args: '-d \\001', nth: 2 },
		],
		['grep', { tool: 'grep', args: '-naE', nth: 1 }, 2],
		['the merging awk', { tool: 'awk', args: 'seen[number]', nth: 1 }],
		[
			'writing a search result',
			{ tool: 'tr', args: '-d \\001', nth: 2, block: 'hits.2' },
		],
	];
	const cases = stages.flatMap(([stage, failure, untrackedNth]) =>
		(['tracked', 'untracked'] as const).map((kind) => ({
			stage,
			kind,
			failure:
				kind === 'untracked' && untrackedNth
					? { ...failure, nth: untrackedNth }
					: failure,
		})),
	);

	for (const { stage, kind, failure } of cases) {
		test(`${stage} fails on the ${kind} path`, () => {
			expect(
				{
					code: plain[kind].code,
					hits: hitLines(plain[kind].err, `CompanyName${MARK}`).length,
				},
				'fixture: the transparent stand-in did not report the marker',
			).toEqual({ code: 1, hits: 1 });

			const result = scan(fixtures[kind], failure);

			expect(
				result.fired.split(' ')[0],
				'fixture: the chosen call was never reached',
			).toBe(failure.tool);
			expect(
				{
					code: result.code,
					diagnosed: /^scan-deferred: /m.test(result.err),
					clean: result.out.includes(CLEAN_LINE),
				},
				`${stage} failed on the ${kind} path and was not refused (${result.fired})`,
			).toEqual({ code: 2, diagnosed: true, clean: false });
		}, 30_000);
	}
});

describe('untracked files and NUL-bearing lines', () => {
	test('a clean file named - does not swallow the later files', () => {
		const dir = repo({}, { '-': 'ordinary\n', 'later.ts': `// ${MARK}\n` });
		expect(
			git(dir, 'ls-files', '--others', '--exclude-standard'),
			'fixture: - is not listed first',
		).toBe('-\nlater.ts\n');

		const result = scan(dir);

		expect(
			{ code: result.code, clean: result.out.includes(CLEAN_LINE) },
			'the marker in the later file was lost',
		).toEqual({ code: 1, clean: false });
		expect(result.err, 'the later file was not named').toContain(
			`later.ts:1:// ${MARK}`,
		);
	}, 30_000);

	test('a marker in a file named - is reported', () => {
		const dir = repo({}, { '-': `// ${MARK}: dash\n` });

		const result = scan(dir);

		expect(result.code, 'the file named - was not scanned').toBe(1);
		expect(result.err, 'the file named - was not named').toMatch(
			new RegExp(`^(\\./)?-:1:// ${MARK}: dash$`, 'm'),
		);
	}, 30_000);

	test('a \\001 byte before the marker in a NUL-bearing file', () => {
		const dir = repo({
			'ctrl.bin': Buffer.from(`a\0b\nword\x01${MARK} after-ctrl\n`),
		});

		const result = scan(dir);

		expect(result.code, 'the marker after \\001 was missed').toBe(1);
		expect(
			hitLines(result.err, `${MARK}after-ctrl`).length,
			'the marker line was not reported',
		).toBe(1);
	}, 30_000);

	test('a line with the marker and a NUL is printed once', () => {
		const dir = repo({
			'once.ts': Buffer.from(`const a = "\0"; // ${MARK}: once\n`),
		});

		const result = scan(dir);

		expect(result.code, 'the marker was not reported').toBe(1);
		expect(
			hitLines(result.err, `${MARK}:once`).length,
			'the line was not printed exactly once',
		).toBe(1);
	}, 30_000);
});

describe('the temporary scan folder', () => {
	for (const [name, content, failure, code] of [
		['a clean run', 'ordinary\n', undefined, 0],
		['a run with hits', `// ${MARK}\n`, undefined, 1],
		['a failed stage', RESOURCE, { tool: 'tr', args: '-d \\001', nth: 1 }, 2],
	] as const) {
		test(`does not stay after ${name}`, () => {
			const result = scan(repo({}, { 'file.txt': content }), failure);

			expect(result.code, result.err).toBe(code);
			expect(result.left, 'the temporary folder stayed').toEqual([]);
		}, 30_000);
	}
});
