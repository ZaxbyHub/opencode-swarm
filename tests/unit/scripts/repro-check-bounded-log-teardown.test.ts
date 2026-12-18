import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import {
	checkpoint,
	cleanupFixtures,
	git,
	isAlive,
	leftoverDescendants,
	leftoverFixtures,
	pidAliveBash,
	registerDescendant,
	relayResidue,
	repoWithDescendant,
	repoWithHeadLegSleep,
	run,
	runCheck,
	SCRIPT,
	TRACE_REL,
	terminate,
	terminateAndWait,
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

/**
 * Register the descendant the check left behind, the moment its PID is
 * readable. It is registered BEFORE any assertion, so an early failure still
 * reaches the cleanup with the process on record.
 */
function registerDescendantFrom(pidFile: string): number {
	if (!fs.existsSync(pidFile)) return Number.NaN;
	const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
	if (Number.isFinite(pid)) registerDescendant(pid);
	return pid;
}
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
	// The descendant the check left behind is registered IMMEDIATELY - the
	// FIRST statement after the run, before any assertion - so an early
	// failure still reaches the cleanup with the process on record.
	const descendantPid = registerDescendantFrom(descendantPidFile);
	const elapsed = Date.now() - started;
	// The run must finish well inside the descendant's lifetime.
	expect(elapsed).toBeLessThan(60_000);
	// The capture was cut short, so it must NOT be published as a complete
	// log: the run fails closed instead.
	expect(result.code, result.err).toBe(2);
	expect(result.err).toContain('refusing to publish an incomplete log');
	expect(fs.existsSync(descendantPidFile)).toBe(true);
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
	// The run records its own shell PID here (REPRO_RUN_PIDFILE seam) so the
	// signal can be delivered to the shell's numbering, not the harness's.
	const runPidFile = path.join(obsDir, 'run.pid');
	const tmpRoot = path.join(obsDir, 'tmp');
	fs.mkdirSync(tmpRoot, { recursive: true });
	// The check is still RUNNING when the signal arrives: it holds its output
	// open through a descendant and sleeps in the HEAD leg only, so the base
	// leg finishes quickly and the run reaches the head leg. The runner's
	// teardown is what has to stop that tree.
	const { worktree, base } = repoWithHeadLegSleep(descendantPidFile, 45);

	checkpoint(worktree, base, 'CHILD-EXIT=0', { TMPDIR: tmpRoot });

	const proc = Bun.spawn(
		bashCommand(
			SCRIPT,
			'run',
			'--base',
			base,
			'--class',
			'PRESERVING',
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
			env: { ...process.env, TMPDIR: tmpRoot, REPRO_RUN_PIDFILE: runPidFile },
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			// A safety bound, not the normal exit path: the run is signalled well
			// before this fires. It only guarantees a hung run cannot outlive the
			// test's own containment.
			timeout: 120_000,
		},
	);

	// The spawned run is under the cleanup from the moment it exists, so an
	// early failure cannot leave it running.
	try {
		// The descendant the check left behind inherits the check's output, so
		// it holds the relay's FIFO open. It is registered the moment its PID
		// is readable - BEFORE any assertion - and it is deliberately NOT
		// terminated by the test: it must still be alive when the signal
		// arrives, so the run's own teardown is what stops it.
		//
		// The head leg does not start instantly: the base leg runs first, then
		// the head leg's relay rendezvouses on the FIFO and its check spawns the
		// descendant. A fixed sleep races that startup. Instead the test POLLS
		// for the precondition - the descendant exists (the head leg's
		// `[ -d .git ]` branch ran) AND the relay's reader is up - so the signal
		// is guaranteed to land while the head leg is genuinely running, well
		// inside the head leg's 45s sleep.
		const deadline = Date.now() + 45_000;
		let descendantPid = Number.NaN;
		let readerPid: number | null = null;
		while (Date.now() < deadline) {
			if (!Number.isFinite(descendantPid) && fs.existsSync(descendantPidFile))
				descendantPid = registerDescendantFrom(descendantPidFile);
			readerPid = readReaderPid(tmpRoot);
			if (Number.isFinite(descendantPid) && readerPid !== null) break;
			await Bun.sleep(100);
		}
		expect(
			Number.isFinite(descendantPid),
			'the head leg must spawn its descendant before the signal',
		).toBe(true);
		expect(readerPid, 'the relay must have started its reader').not.toBeNull();
		// DISCRIMINATING PRECONDITION: immediately before the signal, the run
		// must still be executing AND both the head leg's descendant and the
		// relay's reader must be ALIVE. That proves the head-leg capture is
		// genuinely active at the moment the signal is delivered, so the
		// post-signal deaths asserted below can only be explained by the
		// signal-driven teardown - not by the ordinary capture teardown having
		// already stopped them. The head leg sleeps 45s after spawning the
		// descendant and the relay reader blocks on the FIFO, so this window is
		// not a race against startup. Aliveness uses a Git Bash `kill -0`
		// probe because process.kill cannot see MSYS PIDs on Windows.
		expect(
			proc.exitCode,
			'the run must still be running immediately before the signal',
		).toBeNull();
		expect(
			proc.signalCode,
			'the run must not have been signalled before the test signals it',
		).toBeNull();
		expect(
			pidAliveBash(descendantPid),
			'the head leg descendant must be alive immediately before the signal',
		).toBe(true);
		expect(
			pidAliveBash(readerPid as number),
			'the relay reader must be alive immediately before the signal',
		).toBe(true);

		// Deliver the signal to the run's OWN shell PID, recorded by the
		// REPRO_RUN_PIDFILE seam. On Windows a harness kill (proc.kill) does not
		// reach the shell's trap - it terminates the process with the default
		// disposition - so the signal is delivered through Git Bash, which can
		// signal an MSYS PID and lets the run's TERM trap run its teardown. That
		// is what makes this test prove signal-driven teardown rather than a
		// plain hard kill. The same command is portable to Linux/macOS.
		let runMsysPid = Number.NaN;
		const pidDeadline = Date.now() + 10_000;
		while (Date.now() < pidDeadline) {
			if (fs.existsSync(runPidFile)) {
				runMsysPid = Number(fs.readFileSync(runPidFile, 'utf8').trim());
				if (Number.isFinite(runMsysPid)) break;
			}
			await Bun.sleep(50);
		}
		expect(
			Number.isFinite(runMsysPid),
			'the run must record its shell PID so the signal can be delivered',
		).toBe(true);
		const signal = Bun.spawnSync(
			bashCommand('-c', 'kill -TERM "$1"', 'kill', String(runMsysPid)),
			{
				cwd: worktree,
				stdin: 'ignore',
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 10_000,
			},
		);
		expect(
			signal.exitCode,
			`the signal must be delivered to run pid ${runMsysPid}: ${signal.stderr.toString()}`,
		).toBe(0);
		const exited = await Promise.race([
			proc.exited,
			Bun.sleep(30_000).then(() => null),
		]);
		// A caught signal ENDS the run: it must not continue into another leg.
		expect(exited, 'the run must stop after the signal').not.toBeNull();
		// The descendant is gone and the test never terminated it: the run's
		// teardown stopped the check's tree. Bounded wait: after the teardown
		// signals it the process may still be mid-exit, so poll rather than
		// sample once.
		let descendantDead = false;
		const descendantDeadline = Date.now() + 10_000;
		while (Date.now() < descendantDeadline) {
			if (!pidAliveBash(descendantPid)) {
				descendantDead = true;
				break;
			}
			await Bun.sleep(100);
		}
		expect(
			descendantDead,
			"the run's teardown must stop the check's tree",
		).toBe(true);
		// The reader is stopped by the same cleanup path (helper.pid TERM+KILL).
		// This is a real assertion, not a warning: the run's teardown must stop the
		// relay reader too, so a reader that is STILL running after the signal fails
		// the test. The bounded poll allows for a process mid-exit; a live reader at
		// the deadline is a teardown defect. (A killed MSYS process stops answering
		// kill -0, so a surviving answer means it is genuinely still running.)
		expect(
			readerPid,
			'the relay reader must have been observed',
		).not.toBeNull();
		let readerDead = false;
		const readerDeadline = Date.now() + 10_000;
		while (Date.now() < readerDeadline) {
			if (!pidAliveBash(readerPid as number)) {
				readerDead = true;
				break;
			}
			await Bun.sleep(100);
		}
		expect(readerDead, "the run's teardown must stop the relay reader").toBe(
			true,
		);
		// The interrupted HEAD leg published no log.
		expect(
			fs.existsSync(path.join(worktree, TRACE_REL, 'repro', 'C1.head.log')),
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
	} finally {
		// The spawned run is stopped AND WAITED FOR even when the race
		// expired: a test must not leave a process of its own running.
		await terminateAndWait(proc.pid);
	}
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
	// The descendant this check left behind is registered IMMEDIATELY - the
	// FIRST statement after the run, before any assertion - so the suite can
	// stop it even if the runner did not.
	registerDescendantFrom(descendantPidFile);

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
		if (Number.isFinite(descendantPid)) {
			registerDescendant(descendantPid);
			expect(
				isAlive(descendantPid),
				'the runner must stop the check tree',
			).toBe(false);
		}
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

test('the watchdog fallback route stops the check tree as well', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const descendantPidFile = path.join(obsDir, 'descendant.pid');
	const tmpRoot = path.join(obsDir, 'tmp');
	fs.mkdirSync(tmpRoot, { recursive: true });
	// The POSIX watchdog fallback (no GNU timeout) must stop the check's
	// whole tree as well: a normally exiting check can leave a descendant
	// that inherited the output.
	const { worktree, base } = repoWithDescendant(descendantPidFile, 0);

	checkpoint(worktree, base, 'CHILD-EXIT=0', {
		TMPDIR: tmpRoot,
		REPRO_CHECK_FORCE_FALLBACK: '1',
	});

	const result = runCheck(worktree, base, 'CHILD-EXIT=0', {
		TMPDIR: tmpRoot,
		REPRO_CHECK_FORCE_FALLBACK: '1',
	});
	// The descendant is registered before any assertion below.
	const descendantPid = registerDescendantFrom(descendantPidFile);
	expect(result.code, result.err).toBe(2);
	expect(result.err).toContain('refusing to publish an incomplete log');

	// The descendant is stopped by the runner on this route too.
	expect(fs.existsSync(descendantPidFile)).toBe(true);
	expect(Number.isFinite(descendantPid)).toBe(true);
	expect(isAlive(descendantPid), 'the runner must stop the check tree').toBe(
		false,
	);
}, 300_000);

test('a timeout with more than 2 MiB captured publishes no captured bytes', () => {
	const obsDir = canonicalMkdtemp('repro-bounded-obs-');
	roots.push(obsDir);
	const descendantPidFile = path.join(obsDir, 'descendant.pid');
	const tmpRoot = path.join(obsDir, 'tmp');
	fs.mkdirSync(tmpRoot, { recursive: true });
	// The check writes more than the log's ceiling and then runs past the
	// timeout, so the capture is both large and incomplete. It is committed
	// before the checkpoint, because the frozen check path must be a file of
	// the repository.
	const worktree = canonicalMkdtemp('repro-bounded-noise-');
	roots.push(worktree);
	git(worktree, 'init', '-q', '-b', 'main');
	git(worktree, 'config', 'user.email', 'trace@example.invalid');
	git(worktree, 'config', 'user.name', 'Trace');
	fs.writeFileSync(
		path.join(worktree, 'check.sh'),
		[
			'#!/usr/bin/env bash',
			`( sleep 120 ) & echo $! > ${JSON.stringify(descendantPidFile)}`,
			'for i in $(seq 1 40); do',
			'\thead -c 65536 /dev/zero | tr "\\0" "y"',
			'done',
			'echo "CHILD-EXIT=0"',
			'sleep 60',
			'exit 0',
			'',
		].join('\n'),
	);
	fs.chmodSync(path.join(worktree, 'check.sh'), 0o755);
	fs.writeFileSync(path.join(worktree, 'subject.txt'), 'buggy\n');
	git(worktree, 'add', '-A');
	git(worktree, 'commit', '-q', '-m', 'base');
	const base = git(worktree, 'rev-parse', 'HEAD');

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

	// The descendant this check left behind is registered before any
	// assertion, so the suite can stop it even if the runner did not.
	registerDescendantFrom(descendantPidFile);
	expect(result.code).toBe(6);
	expect(result.out).toContain('TIMEOUT');
	const baseLog = path.join(worktree, TRACE_REL, 'repro', 'C1.base.log');
	const log = fs.readFileSync(baseLog, 'utf8');
	// The marker is there, and NOT ONE byte of the captured output is.
	expect(log).toContain('capture incomplete');
	expect(log).not.toContain('yyyyyyyyyyyy');
	expect(log.length).toBeLessThan(1024);
	// The relay's own state is gone before the next leg starts.
	expect(relayResidue(worktree, tmpRoot)).toEqual([]);
}, 300_000);
