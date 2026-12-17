import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * Regression coverage for the PRODUCTION-TIME output bound of a check log
 * (issue-tracer `repro-check.sh`).
 *
 * The child's output reaches the log through a bounded relay: the log holds at
 * most the head window while the child runs, the trailing window is spooled
 * beside it, and the published artifact has the same bytes the historical
 * post-execution bound produced.
 *
 * The check script polls the in-progress log while it writes, so the bound is
 * observed DURING production rather than only at the end.
 */
const SCRIPT = path.resolve(
	process.cwd(),
	'.opencode/skills/issue-tracer/scripts/repro-check.sh',
);
const TRACE_REL = '.agents/issue-traces/issue-1';
/** The log may hold at most this many bytes while the child runs. */
const LOG_HEAD_CAP = 2097152;
/** The published artifact keeps this many trailing bytes of the output. */
const LOG_TAIL_CAP = 1048576;

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	const proc = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 10_000,
	});
	if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
	return proc.stdout.toString().trim();
}

function run(
	cwd: string,
	args: string[],
	env: Record<string, string> = {},
	timeoutMs = 240_000,
) {
	const proc = Bun.spawnSync({
		cmd: bashCommand(SCRIPT, ...args),
		cwd,
		env: { ...process.env, REPRO_CHECK_FORCE_FALLBACK: '0', ...env },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: timeoutMs,
	});
	return {
		code: proc.exitCode,
		out: proc.stdout.toString(),
		err: proc.stderr.toString(),
	};
}

interface Fixture {
	worktree: string;
	base: string;
	observationFile: string;
	sentinelFile: string;
}

/**
 * A check that emits `mib` megabytes in chunks, records the size of the
 * in-progress log after every chunk, touches a sentinel proving it ran, and
 * finishes with a status line plus a non-zero exit status.
 */
function repo(
	observationFile: string,
	sentinelFile: string,
	mib: number,
	exitCode: number,
): Fixture {
	const worktree = canonicalMkdtemp('repro-bounded-');
	roots.push(worktree);
	git(worktree, 'init', '-q', '-b', 'main');
	git(worktree, 'config', 'user.email', 'trace@example.invalid');
	git(worktree, 'config', 'user.name', 'Trace');
	const chunkFile = path.join(worktree, 'chunk.bin');
	fs.writeFileSync(chunkFile, 'x'.repeat(65536));
	const script = [
		'#!/usr/bin/env bash',
		`obs=${JSON.stringify(observationFile)}`,
		`dir=${JSON.stringify(path.join(worktree, TRACE_REL, 'repro'))}`,
		`chunk=${JSON.stringify(chunkFile)}`,
		`sentinel=${JSON.stringify(sentinelFile)}`,
		`for i in $(seq 1 ${Math.max(1, Math.round(mib * 16))}); do`,
		'\tcat "$chunk"',
		'\techo',
		'\tfor f in "$dir"/C1.*.log.run.tmp.*; do',
		'\t\t[ -f "$f" ] || continue',
		'\t\twc -c < "$f" >> "$obs"',
		'\tdone',
		'done',
		'\t: > "$sentinel"',
		`echo "CHILD-EXIT=${exitCode}"`,
		`exit ${exitCode}`,
		'',
	].join('\n');
	fs.writeFileSync(path.join(worktree, 'check.sh'), script);
	fs.chmodSync(path.join(worktree, 'check.sh'), 0o755);
	fs.writeFileSync(path.join(worktree, 'subject.txt'), 'buggy\n');
	git(worktree, 'add', '-A');
	git(worktree, 'commit', '-q', '-m', 'base');
	return {
		worktree,
		base: git(worktree, 'rev-parse', 'HEAD'),
		observationFile,
		sentinelFile,
	};
}

function checkpoint(worktree: string, base: string, expectation: string) {
	const result = run(worktree, [
		'checkpoint',
		'--slug',
		'issue-1',
		'--id',
		'C1',
		'--argv',
		'bash check.sh',
		'--expect',
		expectation,
		'--base',
		base,
		'check.sh',
	]);
	expect(result.code, result.err).toBe(0);
	return result;
}

function runCheck(worktree: string, base: string, expectation: string) {
	return run(worktree, [
		'run',
		'--base',
		base,
		'--class',
		'DISCRIMINATING',
		'--id',
		'C1',
		'--slug',
		'issue-1',
		'--deps',
		'none',
		'--expect',
		expectation,
		'--',
		'bash',
		'check.sh',
	]);
}

function observedSizes(observationFile: string): number[] {
	if (!fs.existsSync(observationFile)) return [];
	return fs
		.readFileSync(observationFile, 'utf8')
		.split('\n')
		.filter((line) => line.trim().length > 0)
		.map((line) => Number(line.trim()));
}

test('the check log is bounded while the child runs and keeps the child tail and status', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const observationFile = path.join(obsDir, 'observed.txt');
	const sentinelFile = path.join(obsDir, 'ran.sentinel');
	const { worktree, base } = repo(observationFile, sentinelFile, 5, 7);

	checkpoint(worktree, base, 'CHILD-EXIT=7');
	const result = runCheck(worktree, base, 'CHILD-EXIT=7');

	// The child's own exit status survives the bound: 7, not a signal.
	expect(result.out, result.err).toContain('exit=7');
	// The base leg is RED (nonzero exit, expect matched) - not ERROR.
	expect(result.out, result.err).toContain('result=RED');
	// The check really ran.
	expect(fs.existsSync(sentinelFile)).toBe(true);

	const observed = observedSizes(observationFile);
	expect(
		observed.length,
		'the check must have polled the log while it ran',
	).toBeGreaterThan(0);
	const peak = Math.max(...observed);
	expect(
		peak,
		`the in-progress log must never exceed the production ceiling (${LOG_HEAD_CAP}), observed ${peak}`,
	).toBeLessThanOrEqual(LOG_HEAD_CAP);
	// The bound is real: the child produced more than the ceiling.
	expect(
		peak,
		'the run must actually have exercised the bound',
	).toBeGreaterThan(LOG_HEAD_CAP / 2);

	const logPath = path.join(worktree, TRACE_REL, 'repro', 'C1.head.log');
	const log = fs.readFileSync(logPath, 'utf8');
	expect(log).toContain('[... truncated ');
	expect(log).toContain('CHILD-EXIT=7');
	expect(fs.statSync(logPath).size).toBeLessThanOrEqual(LOG_HEAD_CAP + 4096);
}, 300_000);

test('a check whose output fits the cap is written through unchanged', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const observationFile = path.join(obsDir, 'observed.txt');
	const sentinelFile = path.join(obsDir, 'ran.sentinel');
	const { worktree, base } = repo(observationFile, sentinelFile, 0.5, 3);

	checkpoint(worktree, base, 'CHILD-EXIT=3');
	const result = runCheck(worktree, base, 'CHILD-EXIT=3');

	expect(result.out, result.err).toContain('exit=3');
	expect(result.out, result.err).toContain('result=RED');
	expect(fs.existsSync(sentinelFile)).toBe(true);

	const logPath = path.join(worktree, TRACE_REL, 'repro', 'C1.head.log');
	const log = fs.readFileSync(logPath, 'utf8');
	expect(log).toContain('CHILD-EXIT=3');
	expect(log).not.toContain('[... truncated ');
	// A pass-through run must not print relay diagnostics.
	expect(result.err).not.toContain('relay');
}, 300_000);

test('the published artifact matches the legacy head+marker+tail shape byte for byte', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const observationFile = path.join(obsDir, 'observed.txt');
	const sentinelFile = path.join(obsDir, 'ran.sentinel');
	const { worktree, base } = repo(observationFile, sentinelFile, 5, 7);

	checkpoint(worktree, base, 'CHILD-EXIT=7');
	const result = runCheck(worktree, base, 'CHILD-EXIT=7');
	expect(result.out, result.err).toContain('exit=7');

	const logPath = path.join(worktree, TRACE_REL, 'repro', 'C1.head.log');
	const published = fs.readFileSync(logPath);

	// The legacy algorithm: the first 1 MiB, the truncation marker, the last
	// 1 MiB. The marker reports the bytes between them.
	const head = published.subarray(0, 1048576);
	const tail = published.subarray(published.length - LOG_TAIL_CAP);
	expect(head.length).toBe(1048576);
	expect(tail.length).toBe(LOG_TAIL_CAP);
	expect(
		published.subarray(1048576, published.length - LOG_TAIL_CAP).toString(),
	).toMatch(/\n\[\.\.\. truncated \d+ bytes \.\.\.\]\n/);
	// The tail really is the END of the child's output.
	expect(tail.toString().endsWith('CHILD-EXIT=7\n')).toBe(true);
}, 300_000);

test('the check cannot write the log itself and bypass the bound', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const observationFile = path.join(obsDir, 'observed.txt');
	const sentinelFile = path.join(obsDir, 'ran.sentinel');
	const worktree = canonicalMkdtemp('repro-bounded-fd-');
	roots.push(worktree);
	git(worktree, 'init', '-q', '-b', 'main');
	git(worktree, 'config', 'user.email', 'trace@example.invalid');
	git(worktree, 'config', 'user.name', 'Trace');
	// The check tries to write the reserved log descriptor directly. If the
	// descriptor were inherited, this would append to the log behind the
	// relay's back and the published artifact would carry the bytes.
	const probe = path.join(worktree, 'check.sh');
	fs.writeFileSync(
		probe,
		[
			'#!/usr/bin/env bash',
			'for fd in 9 10 11 12 13 14 15 16 17 18 19; do',
			'\tif eval "test -w $fd" 2>/dev/null; then',
			'\t\techo "LEAKED-FD=$fd" >&2',
			'\t\techo "LEAKED-FD=$fd" >> "$1" 2>/dev/null || true',
			'\tfi',
			'done',
			'echo "CHILD-EXIT=0"',
			'exit 0',
			'',
		].join('\n'),
	);
	fs.chmodSync(probe, 0o755);
	fs.writeFileSync(path.join(worktree, 'subject.txt'), 'buggy\n');
	git(worktree, 'add', '-A');
	git(worktree, 'commit', '-q', '-m', 'base');
	const base = git(worktree, 'rev-parse', 'HEAD');

	const checkpointResult = run(worktree, [
		'checkpoint',
		'--slug',
		'issue-1',
		'--id',
		'C1',
		'--argv',
		'bash check.sh',
		'--expect',
		'CHILD-EXIT=0',
		'--base',
		base,
		'check.sh',
	]);
	expect(checkpointResult.code, checkpointResult.err).toBe(0);

	const result = runCheck(worktree, base, 'CHILD-EXIT=0');
	expect(result.out, result.err).toContain('exit=0');
	expect(result.err).not.toContain('LEAKED-FD');
	const logPath = path.join(worktree, TRACE_REL, 'repro', 'C1.head.log');
	expect(fs.readFileSync(logPath, 'utf8')).not.toContain('LEAKED-FD');
}, 300_000);

test('the run fails closed when the relay FIFO cannot be created', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const observationFile = path.join(obsDir, 'observed.txt');
	const sentinelFile = path.join(obsDir, 'ran.sentinel');
	const { worktree, base } = repo(observationFile, sentinelFile, 1, 0);

	checkpoint(worktree, base, 'CHILD-EXIT=0');

	// mkfifo unavailable: the run must refuse rather than write an unbounded
	// log, and the check must not have run at all.
	const withoutMkfifo = run(
		worktree,
		[
			'run',
			'--base',
			base,
			'--class',
			'DISCRIMINATING',
			'--id',
			'C1',
			'--slug',
			'issue-1',
			'--deps',
			'none',
			'--expect',
			'CHILD-EXIT=0',
			'--',
			'bash',
			'check.sh',
		],
		{ REPRO_CHECK_MKFIFO: 'repro-check-no-such-mkfifo' },
	);
	expect(withoutMkfifo.code, withoutMkfifo.err).toBe(2);
	expect(withoutMkfifo.err).toContain('refusing to write an unbounded log');
	expect(fs.existsSync(sentinelFile)).toBe(false);

	// The control run - with a working mkfifo - does run the check.
	const control = runCheck(worktree, base, 'CHILD-EXIT=0');
	expect(control.code).not.toBe(2);
	expect(fs.existsSync(sentinelFile)).toBe(true);
}, 300_000);

test('a check that leaves a descendant holding the output open still finishes', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const observationFile = path.join(obsDir, 'observed.txt');
	const sentinelFile = path.join(obsDir, 'ran.sentinel');
	const worktree = canonicalMkdtemp('repro-bounded-desc-');
	roots.push(worktree);
	git(worktree, 'init', '-q', '-b', 'main');
	git(worktree, 'config', 'user.email', 'trace@example.invalid');
	git(worktree, 'config', 'user.name', 'Trace');
	// The check leaves a background descendant that inherits the output and
	// outlives the check itself. The relay must not wait forever for an EOF
	// that surviving writer will never send.
	const probe = path.join(worktree, 'check.sh');
	fs.writeFileSync(
		probe,
		[
			'#!/usr/bin/env bash',
			'( sleep 120 ) &',
			'echo "CHILD-EXIT=0"',
			'exit 0',
			'',
		].join('\n'),
	);
	fs.chmodSync(probe, 0o755);
	fs.writeFileSync(path.join(worktree, 'subject.txt'), 'buggy\n');
	git(worktree, 'add', '-A');
	git(worktree, 'commit', '-q', '-m', 'base');
	const base = git(worktree, 'rev-parse', 'HEAD');

	const checkpointResult = run(worktree, [
		'checkpoint',
		'--slug',
		'issue-1',
		'--id',
		'C1',
		'--argv',
		'bash check.sh',
		'--expect',
		'CHILD-EXIT=0',
		'--base',
		base,
		'check.sh',
	]);
	expect(checkpointResult.code, checkpointResult.err).toBe(0);

	const started = Date.now();
	const result = run(worktree, [
		'run',
		'--base',
		base,
		'--class',
		'DISCRIMINATING',
		'--id',
		'C1',
		'--slug',
		'issue-1',
		'--deps',
		'none',
		'--expect',
		'CHILD-EXIT=0',
		'--',
		'bash',
		'check.sh',
	]);
	const elapsed = Date.now() - started;
	// The run must finish well inside the descendant's lifetime.
	expect(elapsed).toBeLessThan(60_000);
	expect(result.code).not.toBe(2);
	expect(result.out, result.err).toContain('exit=0');
}, 300_000);
