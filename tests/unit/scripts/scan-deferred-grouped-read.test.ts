/**
 * `scan-deferred.sh` (issue #4156): untracked files without a NUL byte are read
 * in groups of 100, and printed hits are masked and cut.
 *
 * The real script runs against throwaway repositories. A stand-in for `grep`,
 * `cat`, `tr` or `awk` logs its calls and can fail one. The marker is assembled
 * from two halves so this file never carries it.
 */
import { afterAll, describe, expect, test } from 'bun:test';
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
		timeout: 90_000,
	});
	if (p.exitCode === null) throw new Error(`${cmd.join(' ')} was killed`);
	const [out, err] = [p.stdout.toString(), p.stderr.toString()];
	return { code: p.exitCode, out, err };
}

function git(cwd: string, ...args: string[]): void {
	const result = run(['git', ...args], cwd);
	if (result.code !== 0)
		throw new Error(`git ${args.join(' ')} failed: ${result.err}`);
}

function temp(prefix: string): string {
	const dir = canonicalMkdtemp(prefix);
	roots.push(dir);
	return dir;
}

function repo(untracked: Record<string, string>): string {
	const dir = temp('p4156-group-repo-');
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'group@example.invalid');
	git(dir, 'config', 'user.name', 'Group');
	git(dir, 'config', 'core.autocrlf', 'false');
	git(dir, 'config', 'core.longpaths', 'true');
	fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'base');
	for (const [name, content] of Object.entries(untracked)) {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), content);
	}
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
 * Scan `dir` with a stand-in for `tool` first on PATH. A call whose arguments
 * contain `args` is logged; call number `nth` fails (0: none does).
 */
function scan(dir: string, tool = 'grep', args = '', nth = 0) {
	const shim = temp('p4156-group-tool-');
	const log = path.join(shim, 'calls');
	const script = [
		'#!/usr/bin/env bash',
		'if [[ "$*" == *"$GR_ARGS"* ]]; then',
		'  echo x >> "$GR_LOG"',
		'  [ "$(/usr/bin/wc -l < "$GR_LOG")" -ne "$GR_NTH" ] || exit 2',
		'fi',
		// Not /usr/bin/<tool>: macOS has cat in /bin.
		`PATH=/usr/bin:/bin; exec ${tool} "$@"`,
		'',
	].join('\n');
	fs.writeFileSync(path.join(shim, tool), script, { mode: 0o755 });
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
			GR_LOG: toShellPath(log),
			GR_ARGS: args,
			GR_NTH: String(nth),
		},
	);
	const calls = fs.existsSync(log)
		? fs.readFileSync(log, 'utf8').trim().split('\n').length
		: 0;
	return { ...result, calls };
}

/** The printed hit that starts with `prefix`. */
const hit = (text: string, prefix: string) =>
	text.split('\n').find((line) => line.startsWith(prefix));

describe('grouped reading', () => {
	test('one more file than a group: the marker in the last one is found', () => {
		const files: Record<string, string> = {};
		for (let i = 0; i <= 100; i++)
			files[`f${String(i).padStart(3, '0')}.txt`] = 'ordinary\n';
		files['f100.txt'] = `// ${MARK}: last\n`;

		const result = scan(repo(files));

		expect(result.code, result.err).toBe(1);
		expect(result.err).toContain(`f100.txt:1:// ${MARK}: last`);
		// The empty tracked diff and one call for each of the two groups.
		expect(result.calls, 'the files were not read in groups').toBe(3);
	}, 120_000);

	test('a marker that ends a file is not merged with the next file', () => {
		const dir = repo({ 'a.txt': `see ${MARK}`, 'b.txt': 'word\n' });

		const result = scan(dir);

		expect(result.code, result.err).toBe(1);
		expect(result.err).toContain(`a.txt:1:see ${MARK}`);
		expect(result.calls, 'the files were not read in one group').toBe(2);
	}, 100_000);

	test('a NUL file in the middle of a group hides nothing', () => {
		const dir = repo({
			'a.txt': 'ordinary\n',
			'b.bin': `x\0y\n// ${MARK}: binary\n`,
			'c.txt': `// ${MARK}: later\n`,
		});

		const result = scan(dir);

		expect(result.code, result.err).toBe(1);
		expect(result.err).toContain(`b.bin:2:// ${MARK}: binary`);
		expect(result.err).toContain(`c.txt:1:// ${MARK}: later`);
	}, 100_000);

	for (const [stage, tool, args, nth, message] of [
		['joining', 'cat', '-- ', 1, 'could not read untracked files'],
		['the NUL count', 'tr', '-dc', 2, 'could not read untracked files'],
		['the search', 'grep', '-naE', 2, 'could not read untracked files'],
		['printing', 'awk', '[cut]', 1, 'could not print hits'],
		['reading the hits', 'cat', '/hits', 1, 'could not search untracked files'],
	] as const) {
		test(`a failure of ${stage} is refused`, () => {
			const dir = repo({ 'a.txt': `// ${MARK}\n` });

			const result = scan(dir, tool, args, nth);

			expect(result.calls, 'the stand-in did not fail').toBe(nth);
			expect(result.code, result.err).toBe(2);
			expect(result.err).toContain(`scan-deferred: ${message}`);
			expect(result.out).not.toContain(CLEAN_LINE);
		}, 100_000);
	}
});

describe('printed hits', () => {
	test('control bytes are masked, a final CR dropped and UTF-8 kept', () => {
		const dir = repo({
			'e.txt': `${MARK} \x1b[31mred\x07\x7f\there é ✓\r\n`,
		});

		const result = scan(dir);

		expect(result.code, result.err).toBe(1);
		expect(hit(result.err, 'e.txt:')).toBe(
			`e.txt:1:${MARK} ?[31mred??\there é ✓`,
		);
	}, 100_000);

	test('a 3 MB line is cut, also when the marker is after the cut', () => {
		const dir = repo({
			'big.txt': `${'x'.repeat(3 * 1024 * 1024)} ${MARK} :12: end\n`,
		});

		const result = scan(dir);

		expect(result.code, 'the marker after the cut did not count').toBe(1);
		expect(hit(result.err, 'big.txt:')).toBe(
			`${`big.txt:1:${'x'.repeat(300)}`.slice(0, 300)} [cut]`,
		);
	}, 100_000);

	test('a cut keeps the whole path and line number', () => {
		const name = `${'d'.repeat(150)}/${'e'.repeat(150)}/long.txt`;
		const dir = repo({ [name]: `// ${MARK}: deep\n` });

		const result = scan(dir);

		expect(result.code, result.err).toBe(1);
		expect(hit(result.err, 'd')).toBe(`${name}:1: [cut]`);
	}, 100_000);
});
