import { expect } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from './bash';
import {
	cleanupFixtures,
	git,
	isAlive,
	leftoverDescendants,
	readPidFile,
	readPidLines,
	SCRIPT,
	stopRun,
} from './bounded-log';
import { safeRmRecursive } from './safe-test-dir';
import { canonicalMkdtemp } from './tmpdir';

/**
 * Shared scene for issue 4279: on Windows, a TERM to `repro-check.sh run` must
 * also stop the processes the check started that LEFT its process group.
 */

export interface Scene {
	/** Unique; in the environment of everything the scene starts. */
	token: string;
	repo: string;
	base: string;
	pidFile: string;
	readyFile: string;
	runPidFile: string;
	bystanderPidFile: string;
	/** What the runner writes to stderr. */
	errFile: string;
	tmpRoot: string;
	proc?: Bun.Subprocess;
	bystander?: Bun.Subprocess;
}

const roots: string[] = [];

/** Every process of a scene lives longer than the 120 s limit of a test. */
export const FIXTURE_LIFE_S = 150;

/** Tokens of the scenes that are not confirmed stopped. */
const running = new Set<string>();

/** The environment entry that proves that a process belongs to this scene. */
export function sceneEnv(token: string): Record<string, string> {
	running.add(token);
	return { REPRO_FIXTURE_TOKEN: token };
}

/**
 * Two empty scans in a row confirm the stop; the last word is the answer. Git
 * Bash `grep` can crash on /proc (status above 2): that scan proves nothing.
 */
const STOP_SCENE = [
	'n=0',
	'for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do',
	'  files=$(grep -lzxF -- "$1" /proc/[0-9]*/environ 2>/dev/null)',
	'  if [ $? -gt 2 ]; then n=0; sleep 0.2; continue; fi',
	'  if [ -z "$files" ]; then n=$((n + 1)); else n=0; fi',
	'  if [ "$n" -ge 2 ]; then echo stopped; exit 0; fi',
	'  for f in $files; do',
	'    grep -qzxF -- "$1" "$f" 2>/dev/null || continue',
	'    p=${f#/proc/}',
	'    kill -KILL "${p%/environ}" 2>/dev/null',
	'  done',
	'  sleep 0.2',
	'done',
].join('\n');

/**
 * Stop what a scene started. A recorded PID can be reused, so none is
 * signalled: a target must hold the token of the scene in its own environment,
 * read again before the KILL.
 */
export function stopScene(token: string): void {
	const result = Bun.spawnSync({
		cmd: bashCommand('-c', STOP_SCENE, 'sh', `REPRO_FIXTURE_TOKEN=${token}`),
		cwd: process.cwd(),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'ignore',
		timeout: 90_000,
	});
	if (result.stdout.toString().trim() === 'stopped') running.delete(token);
	else running.add(token);
}

/** The native jobs, to prove that the cleanup stopped them. */
const nativeJobs: { pid: number; token: string }[] = [];

/** The command line of one native PID; null: no process; undefined: unknown. */
function commandLineOf(pid: number): string | null | undefined {
	if (process.platform !== 'win32') {
		try {
			return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8') || undefined;
		} catch {
			return undefined;
		}
	}
	const query = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction Stop; if ($p) { 'cmd=' + $p.CommandLine } else { 'gone' }`;
	const result = Bun.spawnSync({
		cmd: ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', query],
		cwd: process.cwd(),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'ignore',
		// Above the longest wait here: Bun counts from the previous spawnSync.
		timeout: 90_000,
	});
	if (result.exitCode !== 0) return undefined;
	const answer = result.stdout.toString().trim();
	if (answer === 'gone') return null;
	return answer.startsWith('cmd=') && answer.length > 4 ? answer : undefined;
}

/**
 * True when the process with this number is still the job. Windows reuses PID
 * numbers within seconds, so the token decides. No answer while the number is
 * alive counts as a survivor. Nothing is signalled by this number.
 */
export function nativeJobSurvives(pid: number, token: string): boolean {
	if (!isAlive(pid)) return false;
	const commandLine = commandLineOf(pid);
	if (commandLine === null) return false;
	if (commandLine === undefined) return isAlive(pid);
	return commandLine.includes(token);
}

export const shellPath = (p: string) => JSON.stringify(p.replaceAll('\\', '/'));

/** A custom `check` gives the lines of check.sh; the default is issue 4279's. */
export function newScene(
	check?: (paths: Pick<Scene, 'token' | 'pidFile' | 'readyFile'>) => string[],
): Scene {
	const token = `repro-own-group-${crypto.randomUUID()}`;
	const repo = canonicalMkdtemp('repro-owngroup-repo-');
	roots.push(repo);
	const scratch = canonicalMkdtemp('repro-owngroup-scratch-');
	roots.push(scratch);
	const pidFile = path.join(scratch, 'check.pids');
	const readyFile = path.join(scratch, 'ready');
	const tmpRoot = path.join(scratch, 'tmp');
	fs.mkdirSync(tmpRoot);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'trace@example.invalid');
	git(repo, 'config', 'user.name', 'Trace');
	const record = `echo $! >> ${shellPath(pidFile)}`;
	fs.writeFileSync(
		path.join(repo, 'check.sh'),
		(
			check?.({ token, pidFile, readyFile }) ?? [
				'#!/usr/bin/env bash',
				'echo "CHILD-EXIT=0"',
				'# Head leg only: there .git is a directory. The base leg ends at once.',
				'if [ -d .git ]; then',
				'\t# Control: stays in the group of the check.',
				`\tsleep ${FIXTURE_LIFE_S} &`,
				`\t${record}`,
				'\t# timeout makes its own group; its inner sleep goes with it.',
				`\ttimeout ${FIXTURE_LIFE_S} sleep ${FIXTURE_LIFE_S} &`,
				'\tparent=$!',
				`\t${record}`,
				'\tinner=',
				'\tfor _ in $(seq 1 50); do',
				'\t\tfor f in /proc/[0-9]*/ppid; do',
				'\t\t\t{ read -r p < "$f"; } 2>/dev/null || continue',
				'\t\t\t[ "$p" = "$parent" ] || continue',
				'\t\t\tinner=${f%/ppid}',
				'\t\t\tinner=${inner#/proc/}',
				'\t\tdone',
				'\t\t[ -n "$inner" ] && break',
				'\t\tsleep 0.1',
				'\tdone',
				`\techo "$inner" >> ${shellPath(pidFile)}`,
				'\t# Job control: each job below gets its own group.',
				'\tset -m',
				`\tsleep ${FIXTURE_LIFE_S} &`,
				`\t${record}`,
				`\t${shellPath(process.execPath)} -e 'setTimeout(()=>{},${FIXTURE_LIFE_S}000)/*${token}*/' &`,
				`\t${record}`,
				'\tset +m',
				`\t: > ${shellPath(readyFile)}`,
				`\tsleep ${FIXTURE_LIFE_S}`,
				'fi',
				'exit 0',
				'',
			]
		).join('\n'),
	);
	fs.chmodSync(path.join(repo, 'check.sh'), 0o755);
	fs.writeFileSync(path.join(repo, 'subject.txt'), 'buggy\n');
	fs.writeFileSync(path.join(repo, '.gitignore'), '.agents/\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	return {
		token,
		repo,
		base: git(repo, 'rev-parse', 'HEAD'),
		pidFile,
		readyFile,
		tmpRoot,
		runPidFile: path.join(scratch, 'run.pid'),
		bystanderPidFile: path.join(scratch, 'bystander.pid'),
		errFile: path.join(scratch, 'run.err'),
	};
}

async function waitFor(ready: () => boolean, ms: number): Promise<void> {
	const deadline = performance.now() + ms;
	while (!ready() && performance.now() < deadline) await Bun.sleep(100);
}

function shell(cwd: string, script: string, ...args: number[]) {
	return Bun.spawnSync({
		cmd: bashCommand('-c', script, 'sh', ...args.map(String)),
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		// Bun 1.3.14 counts this limit from the previous spawnSync, so allow for waits.
		timeout: 60_000,
	});
}

/** Start the run and a bystander, prove all are alive, then send TERM. */
export async function signalRun(
	scene: Scene,
	forceFallback: '0' | '1',
	runnerEnv: Record<string, string> = {},
) {
	const env = {
		...process.env,
		...sceneEnv(scene.token),
		TMPDIR: scene.tmpRoot,
		REPRO_CHECK_FORCE_FALLBACK: forceFallback,
	};
	// Same cwd as the check's children, but not started by the check.
	scene.bystander = Bun.spawn(
		bashCommand(
			'-c',
			'echo $$ > "$1"; exec sleep "$2"',
			'bystander',
			scene.bystanderPidFile.replaceAll('\\', '/'),
			String(FIXTURE_LIFE_S),
		),
		{
			cwd: scene.repo,
			env,
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'ignore',
			// A backstop above its own life: it must never end before the verdict.
			timeout: (FIXTURE_LIFE_S + 10) * 1000,
		},
	);
	await waitFor(() => readPidFile(scene.bystanderPidFile) !== null, 10_000);
	const bystander = readPidFile(scene.bystanderPidFile) as number;

	scene.proc = Bun.spawn(
		bashCommand(
			SCRIPT,
			...['run', '--base', scene.base, '--class', 'PRESERVING'],
			...['--id', 'C1', '--slug', 'issue-1', '--deps', 'none'],
			...['--expect', 'CHILD-EXIT=0', '--', 'bash', 'check.sh'],
		),
		{
			cwd: scene.repo,
			env: { ...env, ...runnerEnv, REPRO_RUN_PIDFILE: scene.runPidFile },
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: Bun.file(scene.errFile),
			timeout: 130_000,
		},
	);
	await waitFor(() => fs.existsSync(scene.readyFile), 40_000);
	expect(fs.existsSync(scene.readyFile), 'the head leg must be ready').toBe(
		true,
	);

	const pids = readPidLines(scene.pidFile);
	// Order: control, timeout, inner sleep, set -m sleep, set -m native job.
	expect(new Set(pids).size).toBe(5);
	// One shell call: every dead PID, the native job's winpid, all group ids.
	// Builtins only: a bounded runner can refuse more processes.
	const probe = shell(
		scene.repo,
		'w=$1; shift; d=; for p; do kill -0 "$p" 2>/dev/null || d="$d $p"; done; echo "dead=$d"; read -r x < "/proc/$w/winpid"; echo "winpid=$x"; g=; for p; do x=; read -r x < "/proc/$p/pgid"; g="$g $x"; done; echo "groups=$g"',
		pids[4],
		...pids,
		bystander,
	).stdout.toString();
	expect(/^dead=(.*)$/m.exec(probe)?.[1], 'all six must be alive').toBe('');
	const winPid = Number(/^winpid=(\d+)$/m.exec(probe)?.[1]);
	expect(winPid).toBeGreaterThan(0);
	nativeJobs.push({ pid: winPid, token: scene.token });
	const groups = (/^groups=(.*)$/m.exec(probe)?.[1] ?? '').trim().split(' ');
	expect(groups.length).toBe(6);
	expect(
		groups.slice(1, 5),
		"the escaped jobs must be outside the control's group",
	).not.toContain(groups[0]);
	expect(scene.proc.exitCode).toBeNull();
	expect(scene.proc.signalCode).toBeNull();

	const runPid = readPidFile(scene.runPidFile) as number;
	const signal = shell(scene.repo, 'kill -TERM "$1"', runPid);
	expect(signal.exitCode, signal.stderr.toString()).toBe(0);
	const exited = await Promise.race([
		scene.proc.exited,
		Bun.sleep(30_000).then(() => null),
	]);
	return { control: pids[0], escaped: pids.slice(1), bystander, exited };
}

/** Stop the run, then everything that holds the scene's token. */
export async function teardown(scene: Scene): Promise<void> {
	if (scene.proc) await stopRun(scene.proc, scene.runPidFile);
	// The cleanup removes this file, and a failed run needs it as evidence.
	if (fs.existsSync(scene.errFile))
		console.error(`runner: ${fs.readFileSync(scene.errFile, 'utf8').trim()}`);
	stopScene(scene.token);
	cleanupFixtures();
	if (scene.bystander)
		await Promise.race([scene.bystander.exited, Bun.sleep(5_000)]);
}

/** Remove every scene and report what is left; all three must be empty. */
export function cleanupScenes() {
	// Normally none is left; a test that ran out of time leaves one.
	for (const token of [...running]) stopScene(token);
	cleanupFixtures();
	const fixtures: string[] = [];
	for (const root of roots.splice(0)) {
		try {
			safeRmRecursive(root);
		} catch {
			fixtures.push(root);
		}
	}
	return {
		fixtures,
		descendants: leftoverDescendants(),
		scenes: [...running],
		nativeJobs: nativeJobs
			.splice(0)
			.filter(({ pid, token }) => nativeJobSurvives(pid, token))
			.map(({ pid }) => pid),
	};
}
