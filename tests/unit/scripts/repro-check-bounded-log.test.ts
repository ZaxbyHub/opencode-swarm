import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	checkpoint,
	cleanupFixtures,
	expectedArtifact,
	expectedStream,
	git,
	LOG_HEAD_CAP,
	LOG_KEEP,
	LOG_TAIL_CAP,
	leftoverDescendants,
	leftoverFixtures,
	observedSizes,
	relayResidue,
	repo,
	runCheck,
	TRACE_REL,
} from '../../helpers/bounded-log';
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
 *
 * The teardown cases (an interrupted capture, a signal during capture) live in
 * repro-check-bounded-log-teardown.test.ts.
 */
const CHUNK_COUNT = 80;

const roots: string[] = [];
afterEach(() => {
	// The descendants are stopped BEFORE the paths are removed, and every
	// fixture is removed whether or not the assertions passed: a temporary
	// repository that survives a failed test is scratch left behind.
	cleanupFixtures();
	// A root is forgotten only once its removal succeeded, and a leftover is
	// asserted rather than silently accepted.
	const remaining: string[] = [];
	for (const root of roots.splice(0)) {
		try {
			fs.rmSync(root, { recursive: true, force: true });
		} catch {
			remaining.push(root);
		}
	}
	expect(leftoverFixtures(), 'no fixture may survive the cleanup').toEqual([]);
	expect(remaining, 'no fixture root may survive the cleanup').toEqual([]);
	expect(
		leftoverDescendants(),
		'no descendant the suite spawned may survive the cleanup',
	).toEqual([]);
});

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
	// The windows are the historical ones.
	expect(LOG_KEEP).toBe(1048576);
	expect(LOG_TAIL_CAP).toBe(1048576);
}, 300_000);

test('the check cannot write the log itself and bypass the bound', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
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
			'\ttgt="$(ls -l "/dev/fd/$fd" 2>/dev/null | sed \'s/.*-> //\')"',
			'\techo "FDSTATE fd=$fd ${tgt:-closed}"',
			'done',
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

	const checkpointResult = checkpoint(worktree, base, 'CHILD-EXIT=0', {
		REPRO_CHECK_FD_DEBUG: '1',
	});
	expect(checkpointResult.code, checkpointResult.err).toBe(0);

	const result = runCheck(worktree, base, 'CHILD-EXIT=0', {
		REPRO_CHECK_FD_DEBUG: '1',
	});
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
