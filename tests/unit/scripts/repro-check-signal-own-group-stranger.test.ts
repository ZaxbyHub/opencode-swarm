import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import {
	pidAliveBash,
	pidGoneBash,
	readPidFile,
	readPidLines,
	SCRIPT,
} from '../../helpers/bounded-log';
import {
	cleanupScenes,
	FIXTURE_LIFE_S,
	nativeJobSurvives,
	newScene,
	type Scene,
	sceneEnv,
	teardown,
} from '../../helpers/repro-own-group';

/**
 * Issue 4279: stopping a native job must not end a process that only has the
 * job's number as its Windows PARENT number (Windows reuses PID numbers).
 */

/**
 * Creates a process whose Windows parent is $Parent, and keeps its handle.
 * A line on stdin asks "alive?"; the end of stdin stops it through the handle.
 */
const STRANGER_PS1 = `param([int]$Parent, [string]$Exe, [string]$Token)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.ComponentModel; using System.Runtime.InteropServices;
public static class Stranger {
  [StructLayout(LayoutKind.Sequential)] struct SI { public int cb; public IntPtr a, b, c;
    public int d, e, f, g, h, i, j, k; public short l, m; public IntPtr n, o, p, q; }
  [StructLayout(LayoutKind.Sequential)] struct SIEX { public SI si; public IntPtr list; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32", SetLastError=true)] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr l, int n, int f, ref IntPtr size);
  [DllImport("kernel32", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr l, int f, IntPtr attr, ref IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
  [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, int flags, IntPtr env, string cwd, ref SIEX si, out PI pi);
  [DllImport("kernel32")] public static extern int WaitForSingleObject(IntPtr h, int ms);
  [DllImport("kernel32")] public static extern bool TerminateProcess(IntPtr h, int code);
  static void Check(bool ok) { if (!ok) throw new Win32Exception(); }
  public static IntPtr Start(int parentPid, string cmd, string cwd, out int pid) {
    IntPtr parent = OpenProcess(0x0080, false, parentPid); Check(parent != IntPtr.Zero);
    IntPtr size = IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    SIEX si = new SIEX(); si.si.cb = Marshal.SizeOf(typeof(SIEX)); si.list = Marshal.AllocHGlobal(size);
    Check(InitializeProcThreadAttributeList(si.list, 1, 0, ref size));
    Check(UpdateProcThreadAttribute(si.list, 0, (IntPtr)0x00020000, ref parent, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero));
    PI pi; Check(CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x00080000 | 0x08000000, IntPtr.Zero, cwd, ref si, out pi));
    pid = pi.pid; return pi.process;
  }
}
'@
$id = 0
$cmd = '"' + $Exe + '" -e "setTimeout(()=>{},${FIXTURE_LIFE_S}000)/*' + $Token + '*/"'
$h = [Stranger]::Start($Parent, $cmd, $env:SystemRoot, [ref]$id)
try {
  $s = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
  $j = Get-CimInstance Win32_Process -Filter "ProcessId=$Parent"
  [Console]::Out.WriteLine("id=$id parent=$($s.ParentProcessId) own=$($s.CommandLine.Contains($Token)) job=$($j.CommandLine)")
  while ($null -ne [Console]::In.ReadLine()) {
    # 258 = still running after one second.
    [Console]::Out.WriteLine("alive=$([Stranger]::WaitForSingleObject($h, 1000) -eq 258)")
  }
} finally {
  [void][Stranger]::TerminateProcess($h, 0)
  if ([Stranger]::WaitForSingleObject($h, 5000) -ne 0) { throw 'the stranger did not end' }
}
`;

const jobs: { winPid: number; token: string }[] = [];

function shell(cwd: string, script: string, pid: number) {
	return Bun.spawnSync({
		cmd: bashCommand('-c', script, 'sh', String(pid)),
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		// Bun 1.3.14 counts this limit from the previous spawnSync.
		timeout: 90_000,
	});
}

function startStranger(scene: Scene, parent: number) {
	const script = path.join(path.dirname(scene.pidFile), 'stranger.ps1');
	fs.writeFileSync(script, STRANGER_PS1);
	const proc = Bun.spawn(
		[
			...['powershell.exe', '-NoProfile', '-NonInteractive'],
			...['-ExecutionPolicy', 'Bypass', '-File', script],
			...[String(parent), process.execPath, `stranger-${scene.token}`],
		],
		{
			cwd: path.dirname(script),
			stdin: 'pipe',
			stdout: 'pipe',
			stderr: 'inherit',
			timeout: 130_000,
		},
	);
	const reader = proc.stdout.getReader();
	let text = '';
	const nextLine = async (): Promise<string> => {
		const limit = Bun.sleep(30_000).then(() => ({ done: true, value: null }));
		while (!text.includes('\n')) {
			const chunk = await Promise.race([reader.read(), limit]);
			if (chunk.done || !chunk.value) throw new Error('no stranger answer');
			text += new TextDecoder().decode(chunk.value);
		}
		const line = text.slice(0, text.indexOf('\n')).trim();
		text = text.slice(text.indexOf('\n') + 1);
		return line;
	};
	return { proc, nextLine };
}

afterEach(() => {
	const left = cleanupScenes();
	for (const { winPid, token } of jobs.splice(0))
		if (nativeJobSurvives(winPid, token)) left.nativeJobs.push(winPid);
	expect(left).toEqual({
		fixtures: [],
		descendants: [],
		scenes: [],
		nativeJobs: [],
	});
});

test.skipIf(process.platform !== 'win32')(
	'stopping a native job leaves a process that only shares its parent number',
	async () => {
		const scene = newScene();
		let stranger: ReturnType<typeof startStranger> | undefined;
		try {
			scene.proc = Bun.spawn(
				bashCommand(
					SCRIPT,
					...['run', '--base', scene.base, '--class', 'PRESERVING'],
					...['--id', 'C1', '--slug', 'issue-1', '--deps', 'none'],
					...['--expect', 'CHILD-EXIT=0', '--', 'bash', 'check.sh'],
				),
				{
					cwd: scene.repo,
					env: {
						...process.env,
						...sceneEnv(scene.token),
						TMPDIR: scene.tmpRoot,
						REPRO_CHECK_FORCE_FALLBACK: '0',
						REPRO_RUN_PIDFILE: scene.runPidFile,
					},
					stdin: 'ignore',
					stdout: 'ignore',
					stderr: 'ignore',
					timeout: 130_000,
				},
			);
			const deadline = performance.now() + 40_000;
			while (!fs.existsSync(scene.readyFile) && performance.now() < deadline)
				await Bun.sleep(100);
			const pids = readPidLines(scene.pidFile);
			expect(pids.length, 'the head leg must be ready').toBe(5);
			const job = pids[4]; // the set -m native job
			const winPid = Number(
				shell(scene.repo, 'cat "/proc/$1/winpid"', job).stdout.toString(),
			);
			expect(winPid).toBeGreaterThan(0);
			jobs.push({ winPid, token: scene.token });

			stranger = startStranger(scene, winPid);
			const facts = await stranger.nextLine();
			const strangerPid = Number(/^id=(\d+) /.exec(facts)?.[1]);
			expect(strangerPid).toBeGreaterThan(0);
			jobs.push({ winPid: strangerPid, token: `stranger-${scene.token}` });
			expect(facts).toContain(` parent=${winPid} own=True job=`);
			expect(facts, 'the parent must be the job').toContain(scene.token);
			expect(pidAliveBash(job), 'the job must be alive').toBe(true);
			stranger.proc.stdin.write('alive?\n');
			expect(await stranger.nextLine()).toBe('alive=True');

			const runPid = readPidFile(scene.runPidFile) as number;
			const signal = shell(scene.repo, 'kill -TERM "$1"', runPid);
			expect(signal.exitCode, signal.stderr.toString()).toBe(0);
			const exited = await Promise.race([
				scene.proc.exited,
				Bun.sleep(30_000).then(() => null),
			]);
			expect(exited, 'the run must stop after TERM').not.toBeNull();
			expect(await pidGoneBash(job), 'the job must be gone').toBe(true);
			stranger.proc.stdin.write('alive?\n');
			expect(
				await stranger.nextLine(),
				'a process that the check did not start was stopped with the job',
			).toBe('alive=True');
		} finally {
			stranger?.proc.stdin.end(); // stops it by its held handle
			await teardown(scene);
			if (stranger)
				await Promise.race([stranger.proc.exited, Bun.sleep(10_000)]);
		}
		expect(stranger?.proc.exitCode, 'the stranger holder must end').toBe(0);
	},
	120_000,
);
