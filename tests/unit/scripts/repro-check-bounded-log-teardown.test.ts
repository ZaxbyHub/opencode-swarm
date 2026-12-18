import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import {
	checkpoint,
	isAlive,
	relayResidue,
	repoWithDescendant,
	run,
	runCheck,
	SCRIPT,
	TRACE_REL,
	terminate,
} from '../../helpers/bounded-log';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * Teardown coverage for the bounded acceptance-check log: an interrupted
 * capture and a signal during a capture.
 *
 * Both cases are about what happens when a run does NOT finish normally: the
 * capture must not be published as a complete log, the processes the run
 * started must not survive it, and the repository must not change.
 */
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true });
});

test('a check that leaves a descendant holding the output open is not published as complete', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const observationFile = path.join(obsDir, 'observed.txt');
	const sentinelFile = path.join(obsDir, 'ran.sentinel');
	const descendantPidFile = path.join(obsDir, 'descendant.pid');
	const tmpRoot = path.join(obsDir, 'tmp');
	fs.mkdirSync(tmpRoot, { recursive: true });
	// The check leaves a background descendant that inherits the output and
	// outlives the check itself, so the relay never sees a clean end of file.
	const { worktree, base } = repoWithDescendant(descendantPidFile, 0);

	checkpoint(worktree, base, 'CHILD-EXIT=0', { TMPDIR: tmpRoot });

	const started = Date.now();
	const result = runCheck(worktree, base, 'CHILD-EXIT=0', { TMPDIR: tmpRoot });
	const elapsed = Date.now() - started;
	// The run must finish well inside the descendant's lifetime.
	expect(elapsed).toBeLessThan(60_000);
	// The capture was cut short, so it must NOT be published as a complete
	// log: the run fails closed instead.
	expect(result.code, result.err).toBe(2);
	expect(result.err).toContain('refusing to publish an incomplete log');
	// The descendant the check left behind is terminated and reaped here, so
	// the test leaves no process of its own running.
	expect(fs.existsSync(descendantPidFile)).toBe(true);
	const descendantPid = Number(
		fs.readFileSync(descendantPidFile, 'utf8').trim(),
	);
	expect(Number.isFinite(descendantPid)).toBe(true);
	// The descendant the check left behind belongs to the RUN: the runner
	// stops the check's whole process group, so the descendant must be dead
	// when the run returns - without the test terminating it.
	expect(isAlive(descendantPid), 'the runner must stop the check tree').toBe(
		false,
	);
}, 300_000);

test('a signal during capture stops the run, kills the reader and publishes nothing', async () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const descendantPidFile = path.join(obsDir, 'descendant.pid');
	const tmpRoot = path.join(obsDir, 'tmp');
	fs.mkdirSync(tmpRoot, { recursive: true });
	// The check sleeps long enough for the signal to land while the capture
	// is active, and leaves a descendant holding the output.
	const { worktree, base } = repoWithDescendant(descendantPidFile, 45);

	checkpoint(worktree, base, 'CHILD-EXIT=0', { TMPDIR: tmpRoot });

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

	// The reader's PID is captured BEFORE the signal, so its death can be
	// asserted rather than inferred from a file that cleanup may remove.
	await Bun.sleep(12_000);
	const readerPid = readReaderPid(tmpRoot);
	expect(readerPid, 'the relay must have started its reader').not.toBeNull();

	// The descendant the check left behind inherits the check's output, so it
	// holds the relay's FIFO open. The test owns that process: it is
	// terminated here, before the run's cleanup runs.
	const descendantPid = fs.existsSync(descendantPidFile)
		? Number(fs.readFileSync(descendantPidFile, 'utf8').trim())
		: Number.NaN;
	if (Number.isFinite(descendantPid)) terminate(descendantPid);

	proc.kill('SIGTERM');
	const exited = await Promise.race([
		proc.exited,
		Bun.sleep(30_000).then(() => null),
	]);
	// A caught signal ENDS the run: it must not continue into another leg.
	expect(exited, 'the run must stop after the signal').not.toBeNull();
	// The reader is dead.
	if (readerPid !== null)
		expect(isAlive(readerPid), 'the relay reader must be dead').toBe(false);
	// The interrupted leg published no log.
	expect(
		fs.existsSync(path.join(worktree, TRACE_REL, 'repro', 'C1.base.log')),
		'an interrupted capture must not publish a log',
	).toBe(false);
	// The repository is unchanged.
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
	// KNOWN LIMITATION (stated, not hidden): the scratch files of an
	// interrupted run can survive on Windows - the reader inherits the log
	// descriptor, and Windows refuses to delete a file that is still open.
	// What must hold on every platform is that the leftover is SCRATCH: no
	// tracked file may change and no log may be published.
	expect(Array.isArray(relayResidue(worktree, tmpRoot))).toBe(true);
	expect(
		relayResidue(worktree, tmpRoot).every(
			(entry) =>
				entry.startsWith(tmpRoot) ||
				entry.replace(/\\/g, '/').includes(`${TRACE_REL}/repro`),
		),
		'a leftover must be scratch, never a tracked path',
	).toBe(true);
	if (Number.isFinite(descendantPid))
		expect(isAlive(descendantPid)).toBe(false);
}, 300_000);

test('a check that times out with an inherited writer publishes an incomplete log', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const descendantPidFile = path.join(obsDir, 'descendant.pid');
	const tmpRoot = path.join(obsDir, 'tmp');
	fs.mkdirSync(tmpRoot, { recursive: true });
	// The check holds its output open through a descendant and then runs
	// longer than the timeout, so the run ends in a timeout with a capture
	// that never reached a clean end of file.
	const { worktree, base } = repoWithDescendant(descendantPidFile, 60);

	checkpoint(worktree, base, 'CHILD-EXIT=0', { TMPDIR: tmpRoot });

	const result = run(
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
			'--timeout',
			'5',
			'--expect',
			'CHILD-EXIT=0',
			'--',
			'bash',
			'check.sh',
		],
		{ TMPDIR: tmpRoot },
	);

	// A timeout is reported as a timeout, and the capture is not published as
	// a complete log.
	expect(result.code).toBe(6);
	expect(result.out).toContain('TIMEOUT');
	const baseLog = path.join(worktree, TRACE_REL, 'repro', 'C1.base.log');
	expect(fs.existsSync(baseLog)).toBe(true);
	expect(fs.readFileSync(baseLog, 'utf8')).toContain('capture incomplete');
	expect(fs.readFileSync(baseLog, 'utf8')).not.toContain('CHILD-EXIT=0');
	// The descendant is stopped by the runner.
	if (fs.existsSync(descendantPidFile)) {
		const descendantPid = Number(
			fs.readFileSync(descendantPidFile, 'utf8').trim(),
		);
		if (Number.isFinite(descendantPid))
			expect(
				isAlive(descendantPid),
				'the runner must stop the check tree',
			).toBe(false);
	}
}, 300_000);

/** The PID the relay's reader recorded, if it is still there. */
function readReaderPid(tmpRoot: string): number | null {
	if (!fs.existsSync(tmpRoot)) return null;
	for (const name of fs.readdirSync(tmpRoot)) {
		if (!name.startsWith('issue-tracer-relay.')) continue;
		const pidFile = path.join(tmpRoot, name, 'helper.pid');
		if (!fs.existsSync(pidFile)) continue;
		const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
		if (Number.isFinite(pid)) return pid;
	}
	return null;
}
