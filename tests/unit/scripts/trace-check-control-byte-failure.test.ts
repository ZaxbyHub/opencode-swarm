/**
 * `trace-check.sh` (issue #4156): when the control-byte `grep` fails, the
 * argument is refused with exit 2. A failed check is not "no control bytes".
 *
 * A stand-in `grep` fails only the control-byte call whose input holds a chosen
 * token; every other call is the real tool.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBash } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path.resolve(
	import.meta.dir,
	'../../../.opencode/skills/issue-tracer/scripts/trace-check.sh',
);
const REFUSAL = 'trace-check: could not check an argument for control bytes';
const TOKEN = 'reasontoken';
const ESC = '\x1b';

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function temp(prefix: string): string {
	const dir = canonicalMkdtemp(prefix);
	roots.push(dir);
	return dir;
}

function run(cmd: string[], cwd: string, env = process.env) {
	const p = Bun.spawnSync({
		cmd,
		cwd,
		env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 35_000,
	});
	if (p.exitCode === null) throw new Error(`${cmd.join(' ')} was killed`);
	const [out, err] = [p.stdout.toString(), p.stderr.toString()];
	return { code: p.exitCode, out, err };
}

function git(cwd: string, ...args: string[]): string {
	const result = run(['git', ...args], cwd);
	if (result.code !== 0)
		throw new Error(`git ${args.join(' ')} failed: ${result.err}`);
	return result.out.trim();
}

/** A trace with a plan-critic APPROVE row that a later commit made stale. */
function fixture(protocol: string) {
	const work = temp('p4156-cntrl-repo-');
	git(work, 'init', '-q', '-b', 'main');
	git(work, 'config', 'user.email', 'trace@example.invalid');
	git(work, 'config', 'user.name', 'Trace');
	fs.writeFileSync(path.join(work, 'subject.txt'), 'base\n');
	git(work, 'add', '-A');
	git(work, 'commit', '-q', '-m', 'base');
	fs.mkdirSync(path.join(work, '.git/info'), { recursive: true });
	fs.appendFileSync(
		path.join(work, '.git/info/exclude'),
		'.agents/issue-traces/\n',
	);
	const head = git(work, 'rev-parse', 'HEAD');
	const tree = git(work, 'rev-parse', 'HEAD^{tree}');
	const dir = path.join(work, '.agents/issue-traces/issue-1');
	fs.mkdirSync(dir, { recursive: true });
	const state = path.join(dir, 'state.md');
	fs.writeFileSync(
		state,
		`# Trace State: issue-1\nprotocol: ${protocol}\nphase: 3\n\n## Gates\n| gate | verdict | reviewed-commit | tree-id | artifact |\n|---|---|---|---|---|\n| plan-critic | APPROVE | ${head} | ${tree} | 06-critic-review.md |\n`,
	);
	fs.writeFileSync(path.join(work, 'subject.txt'), 'impl\n');
	git(work, 'add', '-A');
	git(work, 'commit', '-q', '-m', 'impl');
	return { work, state };
}

/** Run the script; with `failOn`, the stand-in comes first on its PATH. */
function check(work: string, args: string[], failOn?: string) {
	const dir = temp('p4156-cntrl-tool-');
	const stub = [
		'#!/usr/bin/env bash',
		'if [ "$*" = "-c [[:cntrl:]]" ]; then',
		'  here=${0%/*}',
		'  cat > "$here/in"',
		'  cat "$here/in" >> "$here/seen"',
		'  if /usr/bin/grep -qF -- "$CB_TOKEN" "$here/in"; then exit 2; fi',
		'  exec /usr/bin/grep "$@" < "$here/in"',
		'fi',
		'exec /usr/bin/grep "$@"',
		'',
	].join('\n');
	if (failOn !== undefined)
		fs.writeFileSync(path.join(dir, 'grep'), stub, { mode: 0o755 });
	const launch = [
		'd="$1"; shift',
		'command -v cygpath >/dev/null && d="$(cygpath -u "$d")"',
		'export PATH="$d:/usr/bin:/bin:$PATH"; exec bash "$@"',
	].join('; ');
	const result = run(
		[resolveBash(), '-c', launch, 'bash', dir, SCRIPT, ...args],
		work,
		{ ...process.env, CB_TOKEN: failOn ?? '' },
	);
	const seen = path.join(dir, 'seen');
	return {
		...result,
		seen: fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8') : '',
	};
}

const rebind = (reason: string) => [
	'rebind',
	'--gate',
	'plan-critic',
	'--reason',
	reason,
	'--slug',
	'issue-1',
];

describe('a failing control-byte grep', () => {
	test('refuses a rebind reason that holds an ESC byte', () => {
		const { work, state } = fixture('3.0.0');
		const before = fs.readFileSync(state, 'utf8');

		const result = check(work, rebind(`${TOKEN}${ESC}[31m`), TOKEN);

		expect(
			{ code: result.code, row: result.out.includes('rebind(') },
			'the unchecked reason was accepted',
		).toEqual({ code: 2, row: false });
		expect(result.err).toContain(REFUSAL);
		expect(fs.readFileSync(state, 'utf8')).toBe(before);
	}, 60_000);

	test('leaves a real grep refusing the ESC byte', () => {
		const { work } = fixture('3.0.0');

		const result = check(work, rebind(`${TOKEN}${ESC}[31m`));

		expect(result.code).toBe(2);
		expect(result.err).toContain(
			'rebind --reason cannot contain control bytes',
		);
	}, 60_000);

	test('passes a clean reason through the same stand-in', () => {
		const { work } = fixture('3.0.0');

		const result = check(work, rebind(`${TOKEN} drift`), 'no-such-input');

		expect(result.code).toBe(0);
		expect(result.out).toContain(`rebind(${TOKEN} drift)`);
		expect(result.seen, 'the stand-in never read the reason').toContain(
			`${TOKEN} drift`,
		);
	}, 60_000);

	test('refuses the trace directory', () => {
		const { work } = fixture('3.0.0');

		const result = check(work, rebind('drift'), 'issue-traces');

		expect(
			{ code: result.code, row: result.out.includes('rebind(') },
			'the unchecked trace directory was accepted',
		).toEqual({ code: 2, row: false });
		expect(result.err).toContain(REFUSAL);
	}, 60_000);

	test('refuses a ladder reply path', () => {
		const { work } = fixture('3.2.0');

		const result = check(
			work,
			['ladder', '--slug', 'issue-1', '--reply', `${TOKEN}.md`],
			TOKEN,
		);

		expect(result.code).toBe(2);
		expect(result.err).toContain(REFUSAL);
	}, 60_000);
});
