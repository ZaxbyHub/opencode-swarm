import { afterEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import {
	_internals,
	cleanupFixtures,
	isAlive,
	leftoverDescendants,
	pidAliveBash,
	pidGoneBash,
	readPidFile,
	registerShellDescendant,
	stopRun,
	terminateBash,
} from '../../helpers/bounded-log';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * What `stopRun` and `terminateBash` must NOT do, or must do in a given order.
 * Only Windows asks a shell about a process, so every test is Windows-only.
 */
const { bashOnPid, signalGraceMs } = _internals;
const roots: string[] = [];

afterEach(() => {
	// The seams come back first: the cleanup needs the real shell.
	_internals.bashOnPid = bashOnPid;
	_internals.signalGraceMs = signalGraceMs;
	cleanupFixtures();
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true });
	expect(
		leftoverDescendants(),
		'no descendant may survive the cleanup',
	).toEqual([]);
});

/** Spawns a sleeping shell run that writes its own PID into a file. */
async function spawnSleepingRun() {
	const scratch = canonicalMkdtemp('repro-bounded-stop-');
	roots.push(scratch);
	const pidFile = path.join(scratch, 'run.pid');
	const proc = Bun.spawn(
		bashCommand('-c', 'echo $$ > "$1"; exec sleep 30', 'run', pidFile),
		{
			cwd: scratch,
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'ignore',
			timeout: 60_000,
		},
	);
	let runPid: number | null = null;
	for (let i = 0; i < 200 && runPid === null; i++) {
		await Bun.sleep(50);
		runPid = readPidFile(pidFile);
	}
	// For the `finally` of a test: it stops whatever the test left going.
	const stop = async () => {
		const pid = readPidFile(pidFile);
		// A process confirmed gone is left out: its number can already be reused.
		// No answer counts as still there, and must not replace the failure.
		const gone = pid === null || (await pidGoneBash(pid, 0).catch(() => false));
		if (!gone) registerShellDescendant(pid as number);
		cleanupFixtures();
		proc.kill();
		await proc.exited;
	};
	return { proc, pidFile, runPid, stop };
}

test.skipIf(process.platform !== 'win32')(
	'the exited wrapper of a run is not signalled',
	async () => {
		const { proc, pidFile, runPid, stop } = await spawnSleepingRun();
		try {
			expect(runPid).not.toBeNull();
			proc.kill();
			await proc.exited;
			expect(proc.signalCode).not.toBeNull();
			// As if the number of the exited wrapper had been given to another
			// process: it answers until it gets a signal.
			const realKill = process.kill.bind(process);
			const sent: unknown[] = [];
			const kill = spyOn(process, 'kill').mockImplementation(
				(pid, signal?: string | number) => {
					if (pid !== proc.pid) return realKill(pid, signal);
					if (signal !== 0) sent.push(signal);
					else if (sent.length > 0)
						throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
					return true;
				},
			);
			try {
				await stopRun(proc, pidFile);
			} finally {
				kill.mockRestore();
			}
			expect(sent).toEqual([]);
			expect(pidAliveBash(runPid as number)).toBe(false);
		} finally {
			await stop();
		}
	},
	60_000,
);

test.skipIf(process.platform !== 'win32')(
	'the run shell is signalled while its wrapper is still there',
	async () => {
		const { proc, pidFile, runPid, stop } = await spawnSleepingRun();
		const wrapperAlive: boolean[] = [];
		try {
			expect(runPid).not.toBeNull();
			_internals.bashOnPid = (script, pid) => {
				if (script.startsWith('kill -TERM'))
					wrapperAlive.push(isAlive(proc.pid));
				return bashOnPid(script, pid);
			};
			await stopRun(proc, pidFile);
			expect(wrapperAlive).toEqual([true]);
		} finally {
			_internals.bashOnPid = bashOnPid;
			await stop();
		}
	},
	60_000,
);

test.skipIf(process.platform !== 'win32')(
	'a shell that never answers is probed once at each step',
	() => {
		let probes = 0;
		_internals.signalGraceMs = 0;
		_internals.bashOnPid = (script) => {
			if (!/^kill -(TERM|KILL) /.test(script)) probes++;
			return '';
		};
		expect(() => terminateBash(4711)).toThrow('not confirmed gone');
		// Before and after TERM, before and after KILL, and the final check.
		expect(probes).toBe(5);
	},
);
