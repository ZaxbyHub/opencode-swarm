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
	registerShellDescendant,
	SCRIPT,
	stopRun,
} from './bounded-log';
import { canonicalMkdtemp } from './tmpdir';

/**
 * Shared scene for issue 4279: on Windows, a TERM to `repro-check.sh run` must
 * also stop the processes the check started that LEFT its process group.
 */

export interface Scene {
	repo: string;
	base: string;
	pidFile: string;
	readyFile: string;
	runPidFile: string;
	bystanderPidFile: string;
	tmpRoot: string;
	proc?: Bun.Subprocess;
	bystander?: Bun.Subprocess;
}

const roots: string[] = [];
/** A scene whose native job carries a token in its command line. */
export interface NativeScene extends Scene {
	token: string;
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

const shellPath = (p: string) => JSON.stringify(p.replaceAll('\\', '/'));

export function newScene(): NativeScene {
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
		[
			'#!/usr/bin/env bash',
			'echo "CHILD-EXIT=0"',
			'# Head leg only: there .git is a directory. The base leg ends at once.',
			'if [ -d .git ]; then',
			'\t# Control: stays in the group of the check.',
			'\tsleep 80 &',
			`\t${record}`,
			'\t# timeout makes its own group; its inner sleep goes with it.',
			'\ttimeout 80 sleep 80 &',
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
			'\tsleep 80 &',
			`\t${record}`,
			`\t${shellPath(process.execPath)} -e 'setTimeout(()=>{},80000)/*${token}*/' &`,
			`\t${record}`,
			'\tset +m',
			`\t: > ${shellPath(readyFile)}`,
			'\tsleep 80',
			'fi',
			'exit 0',
			'',
		].join('\n'),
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
export async function signalRun(scene: NativeScene, forceFallback: '0' | '1') {
	const env = {
		TMPDIR: scene.tmpRoot,
		REPRO_CHECK_FORCE_FALLBACK: forceFallback,
	};
	// Same cwd as the check's children, but not started by the check.
	scene.bystander = Bun.spawn(
		bashCommand(
			'-c',
			'echo $$ > "$1"; exec sleep 80',
			'bystander',
			scene.bystanderPidFile.replaceAll('\\', '/'),
		),
		{ cwd: scene.repo, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
	);
	await waitFor(() => readPidFile(scene.bystanderPidFile) !== null, 10_000);
	const bystander = readPidFile(scene.bystanderPidFile) as number;
	registerShellDescendant(bystander);

	scene.proc = Bun.spawn(
		bashCommand(
			SCRIPT,
			...['run', '--base', scene.base, '--class', 'PRESERVING'],
			...['--id', 'C1', '--slug', 'issue-1', '--deps', 'none'],
			...['--expect', 'CHILD-EXIT=0', '--', 'bash', 'check.sh'],
		),
		{
			cwd: scene.repo,
			env: { ...process.env, ...env, REPRO_RUN_PIDFILE: scene.runPidFile },
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'ignore',
			timeout: 90_000,
		},
	);
	await waitFor(() => {
		for (const pid of readPidLines(scene.pidFile)) registerShellDescendant(pid);
		return fs.existsSync(scene.readyFile);
	}, 40_000);
	expect(fs.existsSync(scene.readyFile), 'the head leg must be ready').toBe(
		true,
	);

	const pids = readPidLines(scene.pidFile);
	for (const pid of pids) registerShellDescendant(pid);
	// Order: control, timeout, inner sleep, set -m sleep, set -m native job.
	expect(new Set(pids).size).toBe(5);
	// One shell call: name every dead PID, and read the native job's winpid.
	const probe = shell(
		scene.repo,
		'w=$1; shift; d=; for p; do kill -0 "$p" 2>/dev/null || d="$d $p"; done; echo "dead=$d"; echo "winpid=$(cat "/proc/$w/winpid")"',
		pids[4],
		...pids,
		bystander,
	).stdout.toString();
	expect(/^dead=(.*)$/m.exec(probe)?.[1], 'all six must be alive').toBe('');
	const winPid = Number(/^winpid=(\d+)$/m.exec(probe)?.[1]);
	expect(winPid).toBeGreaterThan(0);
	nativeJobs.push({ pid: winPid, token: scene.token });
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

/** Stop the run, every recorded PID and the bystander. Safe on any failure. */
export async function teardown(scene: Scene): Promise<void> {
	if (scene.proc) await stopRun(scene.proc, scene.runPidFile);
	for (const pid of readPidLines(scene.pidFile)) registerShellDescendant(pid);
	const bystander = readPidFile(scene.bystanderPidFile);
	if (bystander !== null) registerShellDescendant(bystander);
	// One KILL for all recorded PIDs; cleanupFixtures then confirms each one.
	const recorded = readPidLines(scene.pidFile);
	if (bystander !== null) recorded.push(bystander);
	if (recorded.length > 0)
		shell(scene.repo, 'kill -KILL "$@" 2>/dev/null; true', ...recorded);
	cleanupFixtures();
	if (scene.bystander)
		await Promise.race([scene.bystander.exited, Bun.sleep(5_000)]);
}

/** Remove every scene and report what is left; all three must be empty. */
export function cleanupScenes() {
	cleanupFixtures();
	const fixtures: string[] = [];
	for (const root of roots.splice(0)) {
		try {
			fs.rmSync(root, {
				recursive: true,
				force: true,
				maxRetries: 20,
				retryDelay: 100,
			});
		} catch {
			fixtures.push(root);
		}
	}
	return {
		fixtures,
		descendants: leftoverDescendants(),
		nativeJobs: nativeJobs
			.splice(0)
			.filter(({ pid, token }) => nativeJobSurvives(pid, token))
			.map(({ pid }) => pid),
	};
}
