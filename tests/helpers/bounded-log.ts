import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from './bash';
import { canonicalMkdtemp } from './tmpdir';

/**
 * Shared fixtures for the bounded acceptance-check log regression tests.
 *
 * The check's output reaches the log through a bounded relay: the log holds at
 * most the head window while the child runs, the trailing window is spooled
 * beside it, and the published artifact has the same bytes the historical
 * post-execution bound produced.
 */

/** The log may hold at most this many bytes while the child runs. */
export const LOG_HEAD_CAP = 2097152;
/** The published artifact keeps this many trailing bytes of the output. */
export const LOG_TAIL_CAP = 1048576;
/** ...and this many leading bytes. */
export const LOG_KEEP = 1048576;
/** The bytes the fixture check emits per chunk, and how many chunks it emits. */
export const CHUNK_BYTES = 65536;

export const SCRIPT = path.resolve(
	process.cwd(),
	'.opencode/skills/issue-tracer/scripts/repro-check.sh',
);
export const TRACE_REL = '.agents/issue-traces/issue-1';

/**
 * The fixtures this module creates, so a suite can remove them even when an
 * assertion failed: a temporary repository that is never registered would
 * stay on disk.
 */
const fixtureRoots: string[] = [];
/**
 * On Windows, Git Bash numbers its processes itself, so a PID that a shell
 * script printed is NOT a Windows PID: Windows can resolve it to an
 * unrelated process, because it ignores the low two bits. `shell` records
 * which numbering a PID belongs to.
 */
interface Descendant {
	pid: number;
	shell: boolean;
}
const fixtureDescendants: Descendant[] = [];

/**
 * Remove every fixture this module created and stop every descendant it saw.
 *
 * The paths are only forgotten once they are actually gone: a path that
 * could not be removed stays on record, so a cleanup failure is visible
 * instead of silently forgotten.
 */
export function cleanupFixtures(): void {
	// A descendant is forgotten only once it is confirmed gone; one that
	// survives stays registered, so the suite can fail on it.
	const survivors: Descendant[] = [];
	for (const descendant of fixtureDescendants) {
		const { pid, shell } = descendant;
		try {
			if (shell) terminateBash(pid);
			else terminate(pid);
			if (shell ? pidAliveBash(pid) : isAlive(pid)) survivors.push(descendant);
		} catch {
			// The probe gave no answer, and an unknown state is not a success.
			survivors.push(descendant);
		}
	}
	fixtureDescendants.length = 0;
	fixtureDescendants.push(...survivors);
	const remaining: string[] = [];
	for (const root of fixtureRoots) {
		// A just-killed run can still hold the fixture for a moment on Windows
		// (a process handle that has not been reaped yet), so removal is
		// retried with a bounded backoff before the path is declared a
		// leftover. The path is forgotten only once it is actually gone.
		let removed = false;
		for (let attempt = 0; attempt < 20 && !removed; attempt++) {
			try {
				fs.rmSync(root, { recursive: true, force: true });
				removed = !fs.existsSync(root);
			} catch {
				removed = false;
			}
			if (!removed) Bun.sleepSync(100);
		}
		if (!removed) remaining.push(root);
	}
	fixtureRoots.length = 0;
	fixtureRoots.push(...remaining);
}

/** The descendants that survived the cleanup, for the suite to report. */
export function leftoverDescendants(): number[] {
	return fixtureDescendants.map(({ pid }) => pid);
}

/**
 * Terminate a process and WAIT for it to be gone, escalating if it does not
 * stop. A test that leaves a process behind is a defect, so the wait is
 * bounded and the escalation is explicit.
 */
async function terminateAndWait(pid: number): Promise<void> {
	if (!Number.isFinite(pid) || pid <= 0) return;
	if (!isAlive(pid)) return;
	try {
		process.kill(pid, 'SIGTERM');
	} catch (error) {
		// The process could not be signalled: whether it is gone is UNKNOWN,
		// and an unknown state is not a success.
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code !== 'ESRCH')
			throw new Error(`could not signal process ${pid}: ${code ?? 'unknown'}`);
		return;
	}
	for (let i = 0; i < 50 && isAlive(pid); i++) await Bun.sleep(100);
	if (!isAlive(pid)) return;
	try {
		process.kill(pid, 'SIGKILL');
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code !== 'ESRCH')
			throw new Error(`could not kill process ${pid}: ${code ?? 'unknown'}`);
	}
	for (let i = 0; i < 50 && isAlive(pid); i++) await Bun.sleep(100);
	// The helper does not report success while the process it was asked to
	// stop is still running: a test that leaves a process behind must fail.
	if (isAlive(pid)) throw new Error(`process ${pid} survived termination`);
}

/** The fixtures that could not be removed, for the suite to report. */
export function leftoverFixtures(): string[] {
	return [...fixtureRoots];
}

function register(pid: number, shell: boolean): void {
	if (!Number.isFinite(pid) || pid <= 0) return;
	unregister(pid, shell);
	fixtureDescendants.push({ pid, shell });
}

/** Forget a process that is confirmed gone: its number can be reused. */
function unregister(pid: number, shell: boolean): void {
	const at = fixtureDescendants.findIndex(
		(entry) => entry.pid === pid && entry.shell === shell,
	);
	if (at >= 0) fixtureDescendants.splice(at, 1);
}

/** Register a process the suite spawned (a native PID), so it is stopped. */
function registerDescendant(pid: number): void {
	register(pid, false);
}

/** Register a process by the PID a shell script printed for it. */
export function registerShellDescendant(pid: number): void {
	register(pid, true);
}

/** The first PID in a file another process writes, or null while there is none. */
export function readPidFile(file: string): number | null {
	return readPidLines(file)[0] ?? null;
}

/**
 * The PIDs in a file another process writes, one on each line.
 *
 * The writer creates the file before it fills it and may remove it at any
 * time, so a missing, empty or locked file means "not yet". An empty file must
 * not become PID 0, which `kill` reads as the caller's own process group.
 */
export function readPidLines(file: string): number[] {
	let text: string;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code ?? '';
		if (['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(code)) return [];
		throw error;
	}
	return text
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => /^[1-9]\d*$/.test(line))
		.map(Number);
}

export function git(cwd: string, ...args: string[]): string {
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

export function run(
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

export interface Fixture {
	worktree: string;
	base: string;
	observationFile: string;
	sentinelFile: string;
	descendantPidFile?: string;
}

/**
 * A check that emits a fixed stream in chunks, records the size of the
 * in-progress log after every chunk, touches a sentinel proving it ran, and
 * finishes with a status line plus a non-zero exit status.
 */
export function repo(
	observationFile: string,
	sentinelFile: string,
	chunks: number,
	exitCode: number,
): Fixture {
	const worktree = canonicalMkdtemp('repro-bounded-');
	fixtureRoots.push(worktree);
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
	// The fixture ignores the trace directory, exactly as the real
	// repository does, so the trace's own artifacts never show up as
	// untracked changes.
	fs.writeFileSync(path.join(worktree, '.gitignore'), '.agents/\n');
	git(worktree, 'add', '-A');
	git(worktree, 'commit', '-q', '-m', 'base');
	return {
		worktree,
		base: git(worktree, 'rev-parse', 'HEAD'),
		observationFile,
		sentinelFile,
	};
}

/**
 * A check that leaves a background descendant holding its output, records the
 * descendant's PID so the test can terminate and reap it, and then sleeps. The
 * PIDs are appended, because every leg of a run leaves its own descendant.
 */
export function repoWithDescendant(
	descendantPidFile: string,
	sleepSeconds: number,
): { worktree: string; base: string } {
	const worktree = canonicalMkdtemp('repro-bounded-desc-');
	fixtureRoots.push(worktree);
	git(worktree, 'init', '-q', '-b', 'main');
	git(worktree, 'config', 'user.email', 'trace@example.invalid');
	git(worktree, 'config', 'user.name', 'Trace');
	const probe = path.join(worktree, 'check.sh');
	fs.writeFileSync(
		probe,
		[
			'#!/usr/bin/env bash',
			`( sleep 120 ) & echo $! >> ${JSON.stringify(descendantPidFile)}`,
			'echo "CHILD-EXIT=0"',
			`sleep ${sleepSeconds}`,
			'exit 0',
			'',
		].join('\n'),
	);
	fs.chmodSync(probe, 0o755);
	fs.writeFileSync(path.join(worktree, 'subject.txt'), 'buggy\n');
	// The fixture ignores the trace directory, exactly as the real
	// repository does, so the trace's own artifacts never show up as
	// untracked changes.
	fs.writeFileSync(path.join(worktree, '.gitignore'), '.agents/\n');
	git(worktree, 'add', '-A');
	git(worktree, 'commit', '-q', '-m', 'base');
	return { worktree, base: git(worktree, 'rev-parse', 'HEAD') };
}

export function checkpoint(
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

export function runCheck(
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

export function observedSizes(observationFile: string): number[] {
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
export function expectedStream(chunks: number, exitCode: number): Buffer {
	const chunk = Buffer.from(`${'x'.repeat(CHUNK_BYTES)}\n`);
	const parts: Buffer[] = [];
	for (let i = 0; i < chunks; i++) parts.push(chunk);
	parts.push(Buffer.from(`CHILD-EXIT=${exitCode}\n`));
	return Buffer.concat(parts);
}

/** The legacy artifact: first LOG_KEEP bytes, the marker, the last window. */
export function expectedArtifact(stream: Buffer): Buffer {
	const omitted = stream.length - LOG_KEEP * 2;
	const marker = Buffer.from(`\n[... truncated ${omitted} bytes ...]\n`);
	return Buffer.concat([
		stream.subarray(0, LOG_KEEP),
		marker,
		stream.subarray(stream.length - LOG_TAIL_CAP),
	]);
}

/**
 * The relay's own files that survived. An empty directory can outlive its
 * contents on Windows while a handle to it is still open, so only files are
 * reported.
 */
export function relayResidue(worktree: string, tmpRoot: string): string[] {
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
				residue.push(...fs.readdirSync(dir).map((entry) => `${dir}/${entry}`));
			}
	return residue;
}

/**
 * True while the process may still exist. Takes a NATIVE PID: use
 * `pidAliveBash` for a PID that a shell script printed.
 *
 * Only "no such process" means the process is gone. Any other error (a
 * permission problem, for instance) leaves its state UNCONFIRMED, and an
 * unconfirmed process counts as alive so that the termination keeps
 * escalating instead of quietly reporting success.
 */
export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return !isZombie(pid);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === 'ESRCH') return false;
		return true;
	}
}

/** A killed orphan stays signalable until PID 1 reaps it (Linux only). */
function isZombie(pid: number): boolean {
	try {
		return /^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
	} catch {
		return false;
	}
}

/** Run one Git Bash command on a shell PID (Windows only). */
function bashOnPid(script: string, pid: number): string {
	const result = Bun.spawnSync({
		cmd: bashCommand('-c', script, 'pid', String(pid)),
		cwd: process.cwd(),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'ignore',
		timeout: 10_000,
	});
	return result.stdout.toString().trim();
}

/** Test seam: a shell that gives no answer, and a shorter wait for a signal. */
export const _internals = { bashOnPid, signalGraceMs: 5_000 };

/** One probe of a shell PID. No answer throws. */
function probeBash(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0)
		throw new Error(`not a process id: ${pid}`);
	if (process.platform !== 'win32') return isAlive(pid);
	const answer = _internals.bashOnPid(
		'if kill -0 "$1"; then echo alive; else echo gone; fi',
		pid,
	);
	if (answer !== 'alive' && answer !== 'gone')
		throw new Error(`no answer from the shell about process ${pid}`);
	return answer === 'alive';
}

/**
 * Aliveness probe for a PID that a shell script printed.
 *
 * On Windows `process.kill(pid, 0)` looks the number up among the Windows
 * PIDs and ignores the low two bits. It then misses a live Git Bash process,
 * or answers for an unrelated one. Only Git Bash can resolve its own PIDs.
 * A probe without an answer is asked once more, and then throws: it must not
 * read as "gone".
 */
export function pidAliveBash(pid: number): boolean {
	try {
		return probeBash(pid);
	} catch {
		return probeBash(pid);
	}
}

/**
 * Poll until the process stops answering the aliveness probe, or the bounded
 * deadline passes. Returns true once it is gone, and then forgets it. There is
 * always at least one probe, so a timeout of 0 means "right now". Only a probe
 * that starts at or after the deadline can report the process as not gone.
 */
export async function pidGoneBash(
	pid: number,
	timeoutMs = 10_000,
): Promise<boolean> {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		const last = performance.now() >= deadline;
		if (!pidAliveBash(pid)) break;
		if (last) return false;
		await Bun.sleep(100);
	}
	unregister(pid, true);
	return true;
}

/**
 * The processes of a check tree that outlived the run that just returned.
 *
 * The check is immediate on POSIX. A Git Bash process ends itself when it reads
 * the signal, a moment after `kill` returned, so Windows gets a short grace
 * that all the PIDs share.
 */
export async function survivorsOfRun(pids: number[]): Promise<number[]> {
	const graceMs = process.platform === 'win32' ? 2_000 : 0;
	const deadline = performance.now() + graceMs;
	const survivors: number[] = [];
	for (const pid of pids) {
		const left = Math.max(0, deadline - performance.now());
		if (!(await pidGoneBash(pid, left))) survivors.push(pid);
	}
	return survivors;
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
	for (let i = 0; i < 50 && isAlive(pid); i++) Bun.sleepSync(100);
}

/**
 * Terminate a process by the PID a shell script printed for it.
 *
 * A probe without an answer counts as "still alive", so the escalation goes on
 * to KILL. Throws when the process is not confirmed gone at the end.
 */
export function terminateBash(pid: number): void {
	if (!Number.isInteger(pid) || pid <= 0)
		throw new Error(`not a process id: ${pid}`);
	if (process.platform !== 'win32') {
		terminate(pid);
		if (isAlive(pid)) throw new Error(`process ${pid} is not confirmed gone`);
		return;
	}
	let unanswered: unknown;
	const alive = (): boolean => {
		try {
			unanswered = undefined;
			return probeBash(pid);
		} catch (error) {
			unanswered = error;
			return true;
		}
	};
	for (const signal of ['TERM', 'KILL']) {
		if (!alive()) return;
		_internals.bashOnPid(`kill -${signal} "$1"`, pid);
		const deadline = performance.now() + _internals.signalGraceMs;
		while (alive()) {
			if (performance.now() >= deadline) break;
			Bun.sleepSync(100);
		}
	}
	if (alive())
		throw new Error(`process ${pid} is not confirmed gone`, {
			cause: unanswered,
		});
}

/**
 * Stop a run that is still going, for the `finally` of a test.
 *
 * The shell PID goes first, because on Windows `proc.pid` is only the outer
 * wrapper and the run's own trap has to stop the tree. This never throws: that
 * would hide the failure that led here. A registered PID that is not confirmed
 * gone stays registered, so the cleanup tries again and the suite fails on it.
 * A run shell with no PID in the file cannot be registered, and is reported.
 *
 * An exited run is left alone, because its PID can already be reused. The
 * exception is a signalled wrapper on Windows, which can leave the shell going.
 */
export async function stopRun(
	proc: Bun.Subprocess,
	runPidFile: string,
): Promise<void> {
	const windows = process.platform === 'win32';
	const ended = proc.exitCode !== null || proc.signalCode !== null;
	if (ended && !(windows && proc.signalCode !== null)) return;
	const runPid = readPidFile(runPidFile);
	if (!ended) registerDescendant(proc.pid);
	if (runPid === null) {
		if (windows)
			console.error(`cannot confirm the run shell of wrapper ${proc.pid}`);
	} else if (windows || runPid !== proc.pid) {
		// Elsewhere the run PID is usually `proc.pid` itself, which only the
		// asynchronous wait below can reap.
		registerShellDescendant(runPid);
		try {
			terminateBash(runPid);
			if (!pidAliveBash(runPid)) unregister(runPid, true);
		} catch (error) {
			console.error(`could not stop run ${runPid}: ${error}`);
		}
	}
	if (ended) return;
	try {
		await terminateAndWait(proc.pid);
		unregister(proc.pid, false);
	} catch (error) {
		console.error(`could not stop run wrapper ${proc.pid}: ${error}`);
	}
}

// `expect` is imported here so the helpers above can assert inside them.
import { expect } from 'bun:test';

/**
 * A check that sleeps only in the HEAD leg.
 *
 * The acceptance runner runs the base leg in a disposable worktree and the
 * head leg in the repository itself. A linked worktree has `.git` as a FILE,
 * the repository itself has it as a DIRECTORY, so the check uses that
 * structural difference to tell the legs apart on every platform. The base
 * leg then finishes quickly - the run reaches the head leg - while the head
 * leg is still running when a signal arrives.
 */
export function repoWithHeadLegSleep(
	descendantPidFile: string,
	sleepSeconds: number,
): { worktree: string; base: string } {
	const worktree = canonicalMkdtemp('repro-bounded-head-');
	fixtureRoots.push(worktree);
	git(worktree, 'init', '-q', '-b', 'main');
	git(worktree, 'config', 'user.email', 'trace@example.invalid');
	git(worktree, 'config', 'user.name', 'Trace');
	const probe = path.join(worktree, 'check.sh');
	fs.writeFileSync(
		probe,
		[
			'#!/usr/bin/env bash',
			'echo "CHILD-EXIT=0"',
			'# The descendant (and the long sleep) belong to the HEAD leg only.',
			'# The base leg runs in a disposable worktree created by `git worktree`,',
			'# where .git is a FILE; the head leg runs in this repository, where',
			'# .git is a DIRECTORY. That is the structural difference between the',
			'# two legs, so the check can tell them apart on every platform without',
			'# comparing paths. The base leg finishes quickly and the run reaches',
			'# the head leg, which is still running when the signal arrives.',
			'if [ -d .git ]; then',
			`\t( sleep 120 ) & echo $! >> ${JSON.stringify(descendantPidFile)}`,
			`\tsleep ${sleepSeconds}`,
			'fi',
			'exit 0',
			'',
		].join('\n'),
	);
	fs.chmodSync(probe, 0o755);
	fs.writeFileSync(path.join(worktree, 'subject.txt'), 'buggy\n');
	// The fixture ignores the trace directory, exactly as the real
	// repository does, so the trace's own artifacts never show up as
	// untracked changes.
	fs.writeFileSync(path.join(worktree, '.gitignore'), '.agents/\n');
	git(worktree, 'add', '-A');
	git(worktree, 'commit', '-q', '-m', 'base');
	return { worktree, base: git(worktree, 'rev-parse', 'HEAD') };
}
