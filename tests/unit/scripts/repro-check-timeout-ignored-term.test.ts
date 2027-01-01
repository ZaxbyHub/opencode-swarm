import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import {
	cleanupFixtures,
	git,
	leftoverDescendants,
	leftoverFixtures,
	readPidLines,
	registerShellDescendant,
	run,
	survivorsOfRun,
} from '../../helpers/bounded-log';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

/**
 * A check that ignores TERM is killed 5 s after its deadline T. `timeout` then
 * returns 137 at about T+5 (coreutils 9.1 and later), which is still a timeout.
 * A stand-in that sends KILL at T cannot tell a mapping that ends at T+5 apart.
 */
const roots: string[] = [];

afterEach(() => {
	// Processes are stopped before the paths are removed.
	cleanupFixtures();
	const remaining: string[] = [];
	for (const root of roots.splice(0)) {
		try {
			removeTreeWithRetry(root);
		} catch (error) {
			remaining.push(`${root}: ${error}`);
		}
	}
	expect(leftoverFixtures()).toEqual([]);
	expect(remaining, 'no fixture root may survive the cleanup').toEqual([]);
	expect(leftoverDescendants(), 'no descendant may survive').toEqual([]);
});

const posix = (file: string): string => file.replaceAll('\\', '/');

/** The first line of `timeout --version`, or '' without a `timeout`. */
const timeoutVersion = Bun.spawnSync({
	cmd: bashCommand('-c', 'command -v timeout >/dev/null && timeout --version'),
	cwd: process.cwd(),
	env: { ...process.env, BASH_ENV: '' },
	stdin: 'ignore',
	stdout: 'pipe',
	stderr: 'ignore',
	timeout: 10_000,
})
	.stdout.toString()
	.split('\n')[0]
	.trim();

/** The head commit passes; the base commit ignores TERM and hangs. */
function fixture() {
	const dir = canonicalMkdtemp('repro-ignored-term-');
	roots.push(dir);
	const repo = path.join(dir, 'repo');
	const tmp = path.join(dir, 'tmp');
	fs.mkdirSync(repo);
	fs.mkdirSync(tmp);
	const pidFile = path.join(dir, 'check.pid');
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'trace@example.invalid');
	git(repo, 'config', 'user.name', 'Trace');
	git(repo, 'config', 'core.autocrlf', 'false');
	fs.writeFileSync(
		path.join(repo, 'check.sh'),
		[
			'#!/usr/bin/env bash',
			'if grep -q fixed subject.txt; then exit 0; fi',
			`echo $$ >> '${posix(pidFile)}'`,
			"trap '' TERM",
			'echo started',
			// exec keeps the PID, so KILL hits the process that holds the output.
			'exec sleep 60',
			'',
		].join('\n'),
	);
	fs.writeFileSync(path.join(repo, '.gitignore'), '.agents/\n');
	fs.writeFileSync(path.join(repo, 'subject.txt'), 'buggy\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	const base = git(repo, 'rev-parse', 'HEAD');
	fs.writeFileSync(path.join(repo, 'subject.txt'), 'fixed\n');
	git(repo, 'commit', '-q', '-am', 'fix');
	return { dir, repo, tmp, pidFile, base };
}

/**
 * A `timeout` that sends TERM at the deadline and KILL 5 s later, and an env
 * that puts it first. BASH_ENV does that: on Windows `bashCommand` puts
 * /usr/bin in front of any PATH passed in the environment. It counts ticks, not
 * $SECONDS, so it can only be late: KILL never comes before T+5.
 */
function standIn(dir: string) {
	const bin = path.join(dir, 'bin');
	const marker = path.join(dir, 'timeout.calls');
	fs.mkdirSync(bin);
	fs.writeFileSync(
		path.join(bin, 'timeout'),
		[
			'#!/usr/bin/env bash',
			`note() { printf '%s\\n' "$*" >> '${posix(marker)}'; }`,
			'note "$*"',
			'if [ "$1 $2 $3" != "--foreground -k 5" ] || [[ ! "$4" =~ ^[1-9][0-9]*s$ ]]; then',
			'\techo "timeout stand-in: unexpected arguments: $*" >&2',
			'\texit 125',
			'fi',
			'seconds=${4%s}',
			'shift 4',
			'"$@" &',
			'child=$!',
			'await_child() {',
			'\tticks=$(( $1 * 10 ))',
			'\twhile [ "$ticks" -gt 0 ] && kill -0 "$child" 2>/dev/null; do',
			'\t\tsleep 0.1',
			'\t\tticks=$((ticks - 1))',
			'\tdone',
			'}',
			'await_child "$seconds"',
			'if kill -0 "$child" 2>/dev/null; then',
			'\tnote TERM',
			'\tkill -TERM "$child"',
			'\tawait_child 5',
			'\tif kill -0 "$child" 2>/dev/null; then',
			'\t\tnote KILL',
			'\t\tkill -KILL "$child"',
			'\tfi',
			'fi',
			'status=0',
			'wait "$child" 2>/dev/null || status=$?',
			'note "status $status"',
			'exit "$status"',
			'',
		].join('\n'),
		{ mode: 0o755 },
	);
	const bashEnv = path.join(bin, 'env.sh');
	fs.writeFileSync(
		bashEnv,
		[
			'd="$(cd "${BASH_SOURCE[0]%/*}" && pwd)"',
			'case "$PATH" in "$d":*) ;; *) export PATH="$d:$PATH" ;; esac',
			'',
		].join('\n'),
	);
	const calls = (): string[] =>
		fs.existsSync(marker)
			? fs.readFileSync(marker, 'utf8').trim().split('\n')
			: [];
	return { env: { BASH_ENV: posix(bashEnv) }, calls };
}

/** macOS has no /proc: there the script uses its own watchdog, not `timeout`. */
const usesTimeout = process.platform !== 'darwin';

/** Run the check with a 5 s deadline, and record its PID before any assertion. */
function runLegs(f: ReturnType<typeof fixture>, env: Record<string, string>) {
	const result = run(
		f.repo,
		[
			'run',
			...['--base', f.base, '--class', 'DISCRIMINATING', '--id', 'C1'],
			...['--slug', 'issue-1', '--deps', 'none', '--expect', 'started'],
			...['--timeout', '5', '--', 'bash', 'check.sh'],
		],
		{ TMPDIR: posix(f.tmp), ...env },
		60_000,
	);
	const pids = readPidLines(f.pidFile);
	for (const pid of pids) registerShellDescendant(pid);
	return { ...result, pids };
}

/** The base leg is a timeout, the head leg is green, and nothing is left. */
async function expectTimeout(
	result: ReturnType<typeof runLegs>,
	context: string,
) {
	expect(result.pids, 'only the base leg records a PID').toHaveLength(1);
	expect(await survivorsOfRun(result.pids), 'the check must be gone').toEqual(
		[],
	);
	const all = `${result.out}${result.err}`;
	const line = (leg: string): string =>
		result.out.split('\n').find((text) => text.startsWith(`- ${leg}: `)) ?? '';
	// With one leg timed out, the script prints TIMEOUT as the result of both.
	const report = (leg: string): string =>
		/ exit=\d+ result=\w+ /.exec(line(leg))?.[0].trim() ?? all;
	expect(
		{
			code: result.code,
			base: report('base'),
			head: report('head'),
			passed: all.includes('verdict: PASS'),
		},
		`a check killed after it ignored TERM is not a timeout (${context})\n${all}`,
	).toEqual({
		code: 6,
		base: 'exit=124 result=TIMEOUT',
		head: 'exit=0 result=TIMEOUT',
		passed: false,
	});
}

test('a check that ignores TERM and is killed 5 s after the deadline is a timeout', async () => {
	const f = fixture();
	const timeout = standIn(f.dir);
	const result = runLegs(f, timeout.env);

	const call = '--foreground -k 5 5s bash check.sh';
	expect(
		timeout.calls(),
		`the base leg must survive TERM and die by KILL\n${result.out}${result.err}`,
	).toEqual(
		usesTimeout ? [call, 'TERM', 'KILL', 'status 137', call, 'status 0'] : [],
	);
	await expectTimeout(result, 'stand-in timeout');
}, 90_000);

test.skipIf(process.platform !== 'linux' || !timeoutVersion)(
	'the real timeout reports a check that ignores TERM as a timeout',
	async () => {
		const result = runLegs(fixture(), { BASH_ENV: '' });

		await expectTimeout(result, timeoutVersion);
	},
	90_000,
);
