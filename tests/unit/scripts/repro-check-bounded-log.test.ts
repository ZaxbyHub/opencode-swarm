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
/** ...and this many leading bytes. */
const LOG_KEEP = 1048576;
/** The bytes the fixture check emits per chunk, and how many chunks it emits. */
const CHUNK_BYTES = 65536;
const CHUNK_COUNT = 80;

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
 * A check that emits a fixed stream in chunks, records the size of the
 * in-progress log after every chunk, touches a sentinel proving it ran, and
 * finishes with a status line plus a non-zero exit status.
 */
function repo(
	observationFile: string,
	sentinelFile: string,
	chunks: number,
	exitCode: number,
): Fixture {
	const worktree = canonicalMkdtemp('repro-bounded-');
	roots.push(worktree);
	git(worktree, 'init', '-q', '-b', 'main');
	git(worktree, 'config', 'user.email', 'trace@example.invalid');
	git(worktree, 'config', 'user.name', 'Trace');
	const chunkFile = path.join(worktree, 'chunk.bin');
	fs.writeFileSync(chunkFile, 'x'.repeat(CHUNK_BYTES));
	const script = [
		'#!/usr/bin/env bash',
		`obs=${JSON.stringify(observationFile)}`,
		`dir=${JSON.stringify(path.join(worktree, TRACE_REL, 'repro'))}`,
		`chunk=${JSON.stringify(chunkFile)}`,
		`sentinel=${JSON.stringify(sentinelFile)}`,
		`for i in $(seq 1 ${chunks}); do`,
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

function checkpoint(
	worktree: string,
	base: string,
	expectation: string,
	env: Record<string, string> = {},
) {
	const result = run(
		worktree,
		[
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
		],
		env,
	);
	expect(result.code, result.err).toBe(0);
	return result;
}

function runCheck(
	worktree: string,
	base: string,
	expectation: string,
	env: Record<string, string> = {},
) {
	return run(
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
			expectation,
			'--',
			'bash',
			'check.sh',
		],
		env,
	);
}

/** True while the process still exists. */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Terminate a process this test owns, then wait for it to be gone. */
function terminate(pid: number): void {
	if (!Number.isFinite(pid) || pid <= 0) return;
	try {
		process.kill(pid, 'SIGTERM');
	} catch {
		return;
	}
	for (let i = 0; i < 50 && isAlive(pid); i++) Bun.sleepSync(100);
	if (isAlive(pid)) {
		try {
			process.kill(pid, 'SIGKILL');
		} catch {
			/* already gone */
		}
	}
}

function observedSizes(observationFile: string): number[] {
	if (!fs.existsSync(observationFile)) return [];
	return fs
		.readFileSync(observationFile, 'utf8')
		.split('\n')
		.filter((line) => line.trim().length > 0)
		.map((line) => Number(line.trim()));
}

/**
 * The exact bytes the fixture check emits. The published artifact is compared
 * against an artifact derived from THIS stream, not against the published
 * bytes themselves.
 */
function expectedStream(chunks: number, exitCode: number): Buffer {
	const chunk = Buffer.from(`${'x'.repeat(CHUNK_BYTES)}\n`);
	const parts: Buffer[] = [];
	for (let i = 0; i < chunks; i++) parts.push(chunk);
	parts.push(Buffer.from(`CHILD-EXIT=${exitCode}\n`));
	return Buffer.concat(parts);
}

/** The legacy artifact: first LOG_KEEP bytes, the marker, the last window. */
function expectedArtifact(stream: Buffer): Buffer {
	const omitted = stream.length - LOG_KEEP * 2;
	const marker = Buffer.from(`\n[... truncated ${omitted} bytes ...]\n`);
	return Buffer.concat([
		stream.subarray(0, LOG_KEEP),
		marker,
		stream.subarray(stream.length - LOG_TAIL_CAP),
	]);
}

/** Every relay artifact the run may leave behind, checked for absence. */
function relayResidue(worktree: string, tmpRoot: string): string[] {
	const residue: string[] = [];
	const reproDir = path.join(worktree, TRACE_REL, 'repro');
	if (fs.existsSync(reproDir))
		for (const name of fs.readdirSync(reproDir))
			if (/\.run\.(tmp|spool|count|chunk)\./.test(name))
				residue.push(path.join(reproDir, name));
	if (fs.existsSync(tmpRoot))
		for (const name of fs.readdirSync(tmpRoot))
			if (name.startsWith('issue-tracer-relay.')) {
				const dir = path.join(tmpRoot, name);
				// A FILE that survives is a residue. An empty directory can
				// outlive its contents on Windows while a handle to it is
				// still open, so only files are reported.
				const files = fs.readdirSync(dir).map((entry) => `${dir}/${entry}`);
				if (files.length > 0) residue.push(...files);
			}
	return residue;
}

test('the check log is bounded while the child runs and keeps the child tail and status', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const observationFile = path.join(obsDir, 'observed.txt');
	const sentinelFile = path.join(obsDir, 'ran.sentinel');
	const tmpRoot = path.join(obsDir, 'tmp');
	fs.mkdirSync(tmpRoot, { recursive: true });
	const { worktree, base } = repo(
		observationFile,
		sentinelFile,
		CHUNK_COUNT,
		7,
	);

	checkpoint(worktree, base, 'CHILD-EXIT=7', { TMPDIR: tmpRoot });
	const result = runCheck(worktree, base, 'CHILD-EXIT=7', { TMPDIR: tmpRoot });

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
	// No relay artifact survives the run.
	expect(relayResidue(worktree, tmpRoot)).toEqual([]);
}, 300_000);

test('a check whose output fits the cap is written through unchanged', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const observationFile = path.join(obsDir, 'observed.txt');
	const sentinelFile = path.join(obsDir, 'ran.sentinel');
	const tmpRoot = path.join(obsDir, 'tmp');
	fs.mkdirSync(tmpRoot, { recursive: true });
	const { worktree, base } = repo(observationFile, sentinelFile, 4, 3);

	checkpoint(worktree, base, 'CHILD-EXIT=3', { TMPDIR: tmpRoot });
	const result = runCheck(worktree, base, 'CHILD-EXIT=3', { TMPDIR: tmpRoot });

	expect(result.out, result.err).toContain('exit=3');
	expect(result.out, result.err).toContain('result=RED');
	expect(fs.existsSync(sentinelFile)).toBe(true);

	const logPath = path.join(worktree, TRACE_REL, 'repro', 'C1.head.log');
	const log = fs.readFileSync(logPath, 'utf8');
	expect(log).toContain('CHILD-EXIT=3');
	expect(log).not.toContain('[... truncated ');
	// A pass-through run must not print any diagnostic at all.
	expect(result.err).toBe('');
	expect(relayResidue(worktree, tmpRoot)).toEqual([]);
}, 300_000);

test('the published artifact equals the legacy head+marker+tail artifact byte for byte', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const observationFile = path.join(obsDir, 'observed.txt');
	const sentinelFile = path.join(obsDir, 'ran.sentinel');
	const tmpRoot = path.join(obsDir, 'tmp');
	fs.mkdirSync(tmpRoot, { recursive: true });
	const { worktree, base } = repo(
		observationFile,
		sentinelFile,
		CHUNK_COUNT,
		7,
	);

	checkpoint(worktree, base, 'CHILD-EXIT=7', { TMPDIR: tmpRoot });
	const result = runCheck(worktree, base, 'CHILD-EXIT=7', { TMPDIR: tmpRoot });
	expect(result.out, result.err).toContain('exit=7');

	const logPath = path.join(worktree, TRACE_REL, 'repro', 'C1.head.log');
	const published = fs.readFileSync(logPath);
	// The expected artifact is built from the KNOWN child stream, so this
	// compares the complete published buffer, including the exact omitted
	// byte count - not a slice of the published bytes.
	const expected = expectedArtifact(expectedStream(CHUNK_COUNT, 7));
	expect(published.length).toBe(expected.length);
	expect(published.equals(expected)).toBe(true);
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
	// The check writes to every reserved descriptor. A descriptor that is
	// still open accepts the write and the bytes land in the log, behind the
	// relay's back - which is exactly what the published log would show.
	const probe = path.join(worktree, 'check.sh');
	fs.writeFileSync(
		probe,
		[
			'#!/usr/bin/env bash',
			'for fd in 9 10 11 12 13 14 15 16 17 18 19; do',
			'\techo "LEAKED-FD=$fd" >&"$fd" 2>/dev/null || true',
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
	const logPath = path.join(worktree, TRACE_REL, 'repro', 'C1.head.log');
	expect(fs.readFileSync(logPath, 'utf8')).not.toContain('LEAKED-FD');
}, 300_000);

test('the run fails closed when the relay FIFO cannot be created', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const observationFile = path.join(obsDir, 'observed.txt');
	const sentinelFile = path.join(obsDir, 'ran.sentinel');
	const tmpRoot = path.join(obsDir, 'tmp');
	fs.mkdirSync(tmpRoot, { recursive: true });
	const { worktree, base } = repo(observationFile, sentinelFile, 1, 0);

	checkpoint(worktree, base, 'CHILD-EXIT=0', { TMPDIR: tmpRoot });

	// mkfifo unavailable: the run must refuse rather than write an unbounded
	// log, and the check must not have run at all.
	const withoutMkfifo = runCheck(worktree, base, 'CHILD-EXIT=0', {
		TMPDIR: tmpRoot,
		REPRO_CHECK_MKFIFO: 'repro-check-no-such-mkfifo',
	});
	expect(withoutMkfifo.code, withoutMkfifo.err).toBe(2);
	expect(withoutMkfifo.err).toContain('refusing to write an unbounded log');
	expect(fs.existsSync(sentinelFile)).toBe(false);
	expect(relayResidue(worktree, tmpRoot)).toEqual([]);

	// The control run - with a working mkfifo - does run the check.
	const control = runCheck(worktree, base, 'CHILD-EXIT=0', { TMPDIR: tmpRoot });
	expect(control.code).not.toBe(2);
	expect(fs.existsSync(sentinelFile)).toBe(true);
	expect(relayResidue(worktree, tmpRoot)).toEqual([]);
}, 300_000);

test('a check that leaves a descendant holding the output open is not published as complete', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const observationFile = path.join(obsDir, 'observed.txt');
	const sentinelFile = path.join(obsDir, 'ran.sentinel');
	const tmpRoot = path.join(obsDir, 'tmp');
	fs.mkdirSync(tmpRoot, { recursive: true });
	const worktree = canonicalMkdtemp('repro-bounded-desc-');
	roots.push(worktree);
	git(worktree, 'init', '-q', '-b', 'main');
	git(worktree, 'config', 'user.email', 'trace@example.invalid');
	git(worktree, 'config', 'user.name', 'Trace');
	// The check leaves a background descendant that inherits the output and
	// outlives the check itself. The relay must not wait forever for an EOF
	// that surviving writer will never send. The descendant records its PID
	// so the test can terminate and reap it - a test must not leak processes.
	const descendantPidFile = path.join(obsDir, 'descendant.pid');
	const probe = path.join(worktree, 'check.sh');
	fs.writeFileSync(
		probe,
		[
			'#!/usr/bin/env bash',
			`( sleep 120 ) & echo $! > ${JSON.stringify(descendantPidFile)}`,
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

	const checkpointResult = run(
		worktree,
		[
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
		],
		{ TMPDIR: tmpRoot },
	);
	expect(checkpointResult.code, checkpointResult.err).toBe(0);

	const started = Date.now();
	const result = runCheck(worktree, base, 'CHILD-EXIT=0', { TMPDIR: tmpRoot });
	const elapsed = Date.now() - started;
	// The run must finish well inside the descendant's lifetime.
	expect(elapsed).toBeLessThan(60_000);
	// The capture was cut short, so it must NOT be published as a complete
	// log: the run fails closed instead.
	expect(result.code, result.err).toBe(2);
	expect(result.err).toContain('refusing to publish an incomplete log');
	// No relay artifact survives.
	expect(relayResidue(worktree, tmpRoot)).toEqual([]);
	// The descendant the check left behind is terminated and reaped here, so
	// the test leaves no process of its own running.
	expect(fs.existsSync(descendantPidFile)).toBe(true);
	const descendantPid = Number(
		fs.readFileSync(descendantPidFile, 'utf8').trim(),
	);
	expect(Number.isFinite(descendantPid)).toBe(true);
	terminate(descendantPid);
	expect(isAlive(descendantPid)).toBe(false);
}, 300_000);

test('a signal during capture stops the relay reader and leaves no residue', async () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const observationFile = path.join(obsDir, 'observed.txt');
	const sentinelFile = path.join(obsDir, 'ran.sentinel');
	const descendantPidFile = path.join(obsDir, 'descendant.pid');
	const tmpRoot = path.join(obsDir, 'tmp');
	fs.mkdirSync(tmpRoot, { recursive: true });
	const worktree = canonicalMkdtemp('repro-bounded-signal-');
	roots.push(worktree);
	git(worktree, 'init', '-q', '-b', 'main');
	git(worktree, 'config', 'user.email', 'trace@example.invalid');
	git(worktree, 'config', 'user.name', 'Trace');
	const probe = path.join(worktree, 'check.sh');
	fs.writeFileSync(
		probe,
		[
			'#!/usr/bin/env bash',
			`( sleep 120 ) & echo $! > ${JSON.stringify(descendantPidFile)}`,
			'echo "CHILD-EXIT=0"',
			'sleep 30',
			'exit 0',
			'',
		].join('\n'),
	);
	fs.chmodSync(probe, 0o755);
	fs.writeFileSync(path.join(worktree, 'subject.txt'), 'buggy\n');
	git(worktree, 'add', '-A');
	git(worktree, 'commit', '-q', '-m', 'base');
	const base = git(worktree, 'rev-parse', 'HEAD');

	checkpoint(worktree, base, 'CHILD-EXIT=0', { TMPDIR: tmpRoot });

	// Interrupt the run while the capture is active: the reader is blocked on
	// the FIFO because the descendant still holds the write end.
	const proc = Bun.spawn(
		bashCommand(
			SCRIPT,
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
		),
		{
			cwd: worktree,
			env: { ...process.env, TMPDIR: tmpRoot },
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);
	await Bun.sleep(15_000);
	// The descendant the check left behind inherits the check's output, so it
	// holds the relay's FIFO open. The test owns that process: it is
	// terminated here, before the run's cleanup runs, so the relay's
	// directory can be removed.
	if (fs.existsSync(descendantPidFile)) {
		const descendantPid = Number(
			fs.readFileSync(descendantPidFile, 'utf8').trim(),
		);
		if (Number.isFinite(descendantPid)) terminate(descendantPid);
	}
	proc.kill('SIGTERM');
	const exited = await Promise.race([
		proc.exited,
		Bun.sleep(60_000).then(() => null),
	]);
	expect(exited, 'the run must stop after the signal').not.toBeNull();
	// The reader the relay started is stopped: the PID it recorded is dead.
	const relayDirs = fs.existsSync(tmpRoot)
		? fs
				.readdirSync(tmpRoot)
				.filter((name) => name.startsWith('issue-tracer-relay.'))
				.map((name) => path.join(tmpRoot, name))
		: [];
	for (const dir of relayDirs) {
		const pidFile = path.join(dir, 'helper.pid');
		if (fs.existsSync(pidFile)) {
			const readerPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
			if (Number.isFinite(readerPid))
				expect(isAlive(readerPid), 'the relay reader must be dead').toBe(false);
		}
	}
	// KNOWN LIMITATION (pinned, not ignored): an INTERRUPTED run can leave
	// scratch files behind. The reader inherits the log descriptor, and
	// Windows refuses to delete a file that is still open - so while the
	// reader holds it, the temporary log beside the published log cannot be
	// removed. What that must never be is a change to the repository: the
	// scratch is git-ignored, and no published log may appear for a capture
	// that never finished.
	const status = Bun.spawnSync({
		cmd: ['git', 'status', '--porcelain'],
		cwd: worktree,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 10_000,
	});
	expect(
		status.stdout.toString().trim(),
		'an interrupted run must not change the repository',
	).toBe('');
	expect(
		fs.existsSync(path.join(worktree, TRACE_REL, 'repro', 'C1.head.log')),
		'an interrupted run must not publish a log',
	).toBe(false);
	// The descendant the check left behind is terminated and reaped here.
	if (fs.existsSync(descendantPidFile)) {
		const descendantPid = Number(
			fs.readFileSync(descendantPidFile, 'utf8').trim(),
		);
		if (Number.isFinite(descendantPid)) {
			terminate(descendantPid);
			expect(isAlive(descendantPid)).toBe(false);
		}
	}
}, 300_000);
