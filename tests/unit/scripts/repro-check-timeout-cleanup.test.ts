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
	TRACE_REL,
} from '../../helpers/bounded-log';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

/**
 * A check that outlives its deadline is a TIMEOUT, not a red result.
 *
 * `timeout` can return 137, not 124, when it has to send KILL (coreutils 9.7 on
 * Linux does, Git Bash 8.32 does not). A shim makes that outcome certain.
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

const hasTimeout =
	Bun.spawnSync({
		cmd: bashCommand('-c', 'command -v timeout'),
		env: { ...process.env, BASH_ENV: '' },
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'ignore',
		timeout: 10_000,
	}).exitCode === 0;

/** A child that holds no output, then a hang that only the deadline ends. */
const hang = (pidFile: string): string[] => [
	'sleep 120 >/dev/null 2>&1 &',
	`echo $! >> '${posix(pidFile)}'`,
	'echo started',
	// exec: a KILL of the check must not orphan a sleep that holds the output.
	'exec sleep 100',
];

/** The base commit runs `buggyLeg`; the head commit exits 0 unless told not to. */
function fixture(buggyLeg: (pidFile: string) => string[], fixedAtHead = true) {
	const dir = canonicalMkdtemp('repro-timeout-');
	roots.push(dir);
	const repo = path.join(dir, 'repo');
	const tmp = path.join(dir, 'tmp');
	fs.mkdirSync(repo);
	fs.mkdirSync(tmp);
	const pidFile = path.join(dir, 'child.pid');
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'trace@example.invalid');
	git(repo, 'config', 'user.name', 'Trace');
	git(repo, 'config', 'core.autocrlf', 'false');
	fs.writeFileSync(
		path.join(repo, 'check.sh'),
		[
			'#!/usr/bin/env bash',
			...(fixedAtHead ? ['if grep -q fixed subject.txt; then exit 0; fi'] : []),
			...buggyLeg(pidFile),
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
 * A `timeout` that escalates to KILL and returns 137, and an env that puts it
 * first. BASH_ENV does that: on Windows `bashCommand` puts /usr/bin in front of
 * any PATH passed in the environment.
 */
function shim(dir: string) {
	const bin = path.join(dir, 'bin');
	const marker = path.join(dir, 'shim.calls');
	fs.mkdirSync(bin);
	fs.writeFileSync(
		path.join(bin, 'timeout'),
		[
			'#!/usr/bin/env bash',
			`printf '%s\\n' "$*" >> '${posix(marker)}'`,
			'if [ "$1 $2 $3" != "--foreground -k 5" ] || [[ ! "$4" =~ ^[1-9][0-9]*s$ ]]; then',
			'\techo "timeout shim: unexpected arguments: $*" >&2',
			'\texit 125',
			'fi',
			'ticks=$(( ${4%s} * 10 ))',
			'shift 4',
			'"$@" &',
			'child=$!',
			'while [ "$ticks" -gt 0 ] && kill -0 "$child" 2>/dev/null; do',
			'\tsleep 0.1',
			'\tticks=$((ticks - 1))',
			'done',
			'kill -KILL "$child" 2>/dev/null',
			'status=0',
			'wait "$child" 2>/dev/null || status=$?',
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

/** Run the check, and put its children on record before anything else. */
function runLegs(
	f: ReturnType<typeof fixture>,
	seconds: number,
	env: Record<string, string>,
	extra: string[] = [],
) {
	const result = run(
		f.repo,
		[
			'run',
			...['--base', f.base, '--class', 'DISCRIMINATING', '--id', 'C1'],
			...['--slug', 'issue-1', '--deps', 'none', '--expect', 'started'],
			...['--timeout', String(seconds), ...extra, '--', 'bash', 'check.sh'],
		],
		{ TMPDIR: posix(f.tmp), ...env },
		90_000,
	);
	const pids = readPidLines(f.pidFile);
	for (const pid of pids) registerShellDescendant(pid);
	const log = path.join(f.repo, TRACE_REL, 'repro', 'C1.base.log');
	return { ...result, all: result.out + result.err, pids, log };
}

/** macOS has no /proc: there the script uses its own watchdog, not `timeout`. */
const usesTimeout = process.platform !== 'darwin';

const CALL = '--foreground -k 5 3s bash check.sh';

test('a base leg killed at its deadline is a timeout, not a red result', async () => {
	const f = fixture(hang);
	const timeout = shim(f.dir);
	const result = runLegs(f, 3, timeout.env);

	expect(timeout.calls(), 'both legs must use the shim').toEqual(
		usesTimeout ? [CALL, CALL] : [],
	);
	expect(result.pids).toHaveLength(1);
	expect(await survivorsOfRun(result.pids)).toEqual([]);
	const log = fs.readFileSync(result.log, 'utf8');
	expect(
		{
			code: result.code,
			timeout: result.out.includes('result=TIMEOUT'),
			passed: result.out.includes('verdict: PASS'),
			incomplete: log.includes('capture incomplete'),
			output: log.includes('started'),
		},
		`a killed base leg is not reported as a timeout\n${result.all}`,
	).toEqual({
		code: 6,
		timeout: true,
		passed: false,
		incomplete: true,
		output: false,
	});
}, 120_000);

test('a base-only run refuses a leg killed at its deadline', async () => {
	const f = fixture(hang);
	const timeout = shim(f.dir);
	const result = runLegs(f, 3, timeout.env, ['--base-only']);

	expect(timeout.calls(), 'the leg must use the shim').toEqual(
		usesTimeout ? [CALL] : [],
	);
	expect(result.pids).toHaveLength(1);
	expect(await survivorsOfRun(result.pids)).toEqual([]);
	expect(
		result.code,
		`a killed base-only leg is not refused\n${result.all}`,
	).toBe(1);
}, 120_000);

test.skipIf(!hasTimeout)(
	'an ordinary check that exceeds its deadline is a timeout and its silent child is released',
	async () => {
		const f = fixture(hang);
		const result = runLegs(f, 5, { BASH_ENV: '' });

		expect(result.pids).toHaveLength(1);
		expect(await survivorsOfRun(result.pids)).toEqual([]);
		expect(result.code, result.all).toBe(6);
		expect(result.out).toContain('result=TIMEOUT');
		expect(result.out).not.toContain('verdict: PASS');
	},
	120_000,
);

test('a check killed before its deadline keeps its own status', () => {
	// Both legs run for more than half of the deadline, so a clock that starts
	// before the leg passes the deadline in the head leg.
	const f = fixture(() => ['echo started', 'sleep 12', 'kill -KILL $$'], false);
	const timeout = shim(f.dir);
	const result = runLegs(f, 20, timeout.env);

	const call = '--foreground -k 5 20s bash check.sh';
	expect(timeout.calls(), 'both legs must use the shim').toEqual(
		usesTimeout ? [call, call] : [],
	);
	expect(result.code, result.all).toBe(5);
	expect(result.out).toContain('exit=137 result=RED');
	expect(result.out).toContain('exit=137 result=FAIL');
}, 120_000);
