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
	readPidLines,
	registerShellDescendant,
	stopRun,
	survivorsOfRun,
	terminateBash,
} from '../../helpers/bounded-log';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * Failure-path cleanup of the bounded-log regression fixtures.
 *
 * The property under test: when a test body fails EARLY - before it has
 * finished what it started - the cleanup still runs, the processes it spawned
 * are stopped, and nothing it created is left behind. The scenario runs in a
 * child process, because the induced failure would otherwise fail THIS test
 * before it could observe the outcome.
 */
const HELPER = path.resolve(process.cwd(), 'tests/helpers/bounded-log.ts');
/** Leaves a background process behind and prints its shell PID. */
const LEAVE_SLEEP = '( sleep 120 ) >/dev/null 2>&1 & echo $!';

const roots: string[] = [];
afterEach(() => {
	cleanupFixtures();
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true });
	expect(
		leftoverDescendants(),
		'no descendant may survive the cleanup',
	).toEqual([]);
});

test('an induced early failure still leaves no spawned process behind', async () => {
	const scratch = canonicalMkdtemp('repro-bounded-fail-');
	roots.push(scratch);
	const pidFile = path.join(scratch, 'descendant.pid');
	const scenario = path.join(scratch, 'scenario.ts');
	// The scenario registers the descendant it spawned and then FAILS, exactly
	// as a test body that fails before its own assertions would. Its cleanup
	// is the helper's, the same one the suites use.
	fs.writeFileSync(
		scenario,
		[
			`import { cleanupFixtures, pidAliveBash, registerShellDescendant } from ${JSON.stringify(HELPER)};`,
			'import * as fs from "node:fs";',
			`const shell = Bun.spawnSync(${JSON.stringify(bashCommand('-c', LEAVE_SLEEP))}, { cwd: process.cwd(), stdin: 'ignore', timeout: 10_000 });`,
			'const pid = Number(shell.stdout.toString().trim());',
			'registerShellDescendant(pid);',
			'try {',
			`\tif (pidAliveBash(pid)) fs.writeFileSync(${JSON.stringify(pidFile)}, String(pid));`,
			'\tthrow new Error("induced early failure");',
			'} finally {',
			'\tcleanupFixtures();',
			'}',
			'',
		].join('\n'),
	);

	const proc = Bun.spawn([process.execPath, scenario], {
		cwd: process.cwd(),
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'pipe',
		timeout: 60_000,
	});
	const stderr = await new Response(proc.stderr).text();
	// The scenario failed on purpose...
	expect(await proc.exited).not.toBe(0);
	expect(stderr).toContain('induced early failure');
	// ...and the process it had spawned, which was alive before the failure, is
	// gone anyway, because the cleanup ran in its finally block.
	const pid = readPidFile(pidFile) ?? Number.NaN;
	registerShellDescendant(pid);
	expect(
		await pidGoneBash(pid, 0),
		'an induced failure must not leave a process behind',
	).toBe(true);
}, 120_000);

test('a PID file yields a PID only once it holds one', () => {
	const scratch = canonicalMkdtemp('repro-bounded-pid-');
	roots.push(scratch);
	const file = path.join(scratch, 'helper.pid');
	expect(readPidFile(file), 'missing').toBeNull();
	// '0' and '' matter most: `kill 0` signals the caller's own process group.
	for (const text of ['', '\n', '0\n', '-5\n', '12x\n', 'NaN\n']) {
		fs.writeFileSync(file, text);
		expect(readPidFile(file), JSON.stringify(text)).toBeNull();
	}
	fs.writeFileSync(file, '4711\n4712\n');
	expect(readPidFile(file)).toBe(4711);
	expect(readPidLines(file)).toEqual([4711, 4712]);
});

test('a probe without a process id throws instead of reporting it gone', () => {
	for (const pid of [Number.NaN, 0, -1])
		expect(() => pidAliveBash(pid)).toThrow('not a process id');
});

test('a process a shell script left behind is seen and then stopped', () => {
	const shell = Bun.spawnSync({
		cmd: bashCommand('-c', LEAVE_SLEEP),
		cwd: process.cwd(),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 10_000,
	});
	const pid = Number(shell.stdout.toString().trim());
	expect(Number.isInteger(pid) && pid > 0, shell.stderr.toString()).toBe(true);
	registerShellDescendant(pid);
	expect(pidAliveBash(pid), 'the probe must see the live process').toBe(true);
	cleanupFixtures();
	expect(leftoverDescendants()).toEqual([]);
	expect(pidAliveBash(pid), 'the cleanup must stop the process').toBe(false);
}, 60_000);

test('a process that is confirmed gone is forgotten', async () => {
	const shell = Bun.spawnSync({
		cmd: bashCommand('-c', 'echo $$'),
		cwd: process.cwd(),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 10_000,
	});
	const pid = Number(shell.stdout.toString().trim());
	registerShellDescendant(pid);
	expect(leftoverDescendants()).toEqual([pid]);
	expect(await pidGoneBash(pid)).toBe(true);
	expect(leftoverDescendants()).toEqual([]);
}, 60_000);

/** Runs `body` while every probe of a shell PID stays without an answer. */
async function withoutAnswers(
	body: (sent: string[]) => Promise<void> | void,
): Promise<void> {
	const { bashOnPid, signalGraceMs } = _internals;
	const sent: string[] = [];
	_internals.signalGraceMs = 100;
	_internals.bashOnPid = (script, pid) => {
		if (!script.startsWith('kill ')) return '';
		sent.push(`${script.split(' ')[1]} ${pid}`);
		return '';
	};
	try {
		await body(sent);
	} finally {
		_internals.bashOnPid = bashOnPid;
		_internals.signalGraceMs = signalGraceMs;
	}
}

// Only Windows asks a shell about a process.
test.skipIf(process.platform !== 'win32')(
	'a probe without an answer does not stop the escalation to KILL',
	async () => {
		await withoutAnswers((sent) => {
			expect(() => terminateBash(4711)).toThrow('not confirmed gone');
			expect(sent).toEqual(['-TERM 4711', '-KILL 4711']);
		});
	},
	60_000,
);

/** Spawns a shell run that writes its own PID into the file `$1`. */
async function spawnRun(script: string) {
	const scratch = canonicalMkdtemp('repro-bounded-run-');
	roots.push(scratch);
	const pidFile = path.join(scratch, 'run.pid');
	const marker = path.join(scratch, 'trapped');
	const proc = Bun.spawn(bashCommand('-c', script, 'run', pidFile, marker), {
		cwd: scratch,
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'ignore',
		timeout: 60_000,
	});
	let runPid: number | null = null;
	for (let i = 0; i < 200 && runPid === null; i++) {
		await Bun.sleep(50);
		runPid = readPidFile(pidFile);
	}
	// For the `finally` of a test: it stops whatever the test left going.
	const stop = async () => {
		const pid = readPidFile(pidFile);
		// A process confirmed gone is left out: its number can already be reused.
		const gone = pid === null || (await pidGoneBash(pid, 0).catch(() => false));
		if (!gone) registerShellDescendant(pid as number);
		cleanupFixtures();
		proc.kill();
		await proc.exited;
	};
	return { proc, pidFile, marker, runPid, stop };
}

const SLEEPING_RUN = 'echo $$ > "$1"; exec sleep 30';

test.skipIf(process.platform !== 'win32')(
	'a run whose shell PID gives no answer: the wrapper is stopped and the run stays on record',
	async () => {
		const { proc, pidFile, runPid, stop } = await spawnRun(SLEEPING_RUN);
		try {
			expect(runPid).not.toBeNull();
			expect(pidAliveBash(runPid as number)).toBe(true);
			await withoutAnswers(() => stopRun(proc, pidFile));
			expect(isAlive(proc.pid), 'the wrapper must be stopped').toBe(false);
			expect(leftoverDescendants()).toEqual([runPid as number]);
			expect(pidAliveBash(runPid as number)).toBe(true);
			cleanupFixtures();
			expect(leftoverDescendants(), 'the next cleanup must stop it').toEqual(
				[],
			);
			expect(pidAliveBash(runPid as number)).toBe(false);
		} finally {
			await stop();
		}
	},
	60_000,
);

test('a run that is still going has its trap run and leaves nothing', async () => {
	const { proc, pidFile, marker, runPid, stop } = await spawnRun(
		`trap 'echo t > "$2"; kill "$!"; exit 0' TERM; sleep 30 & echo $$ > "$1"; wait "$!"`,
	);
	try {
		expect(runPid).not.toBeNull();
		await stopRun(proc, pidFile);
		expect(fs.existsSync(marker), 'the trap of the run must run').toBe(true);
		expect(isAlive(proc.pid)).toBe(false);
		expect(leftoverDescendants()).toEqual([]);
		expect(pidAliveBash(runPid as number)).toBe(false);
	} finally {
		await stop();
	}
}, 60_000);

/** The PID of a new background process, in the shell's numbering. */
function leaveSleep(): number {
	const shell = Bun.spawnSync({
		cmd: bashCommand('-c', LEAVE_SLEEP),
		cwd: process.cwd(),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'ignore',
		timeout: 10_000,
	});
	return Number(shell.stdout.toString().trim());
}

test('a run that exited by itself is left alone', async () => {
	const { proc, pidFile, stop } = await spawnRun('echo $$ > "$1"');
	try {
		await proc.exited;
		const other = leaveSleep();
		// As if the number of the exited run had been given to another process.
		fs.writeFileSync(pidFile, `${other}\n`);
		await stopRun(proc, pidFile);
		expect(leftoverDescendants()).toEqual([]);
		expect(pidAliveBash(other)).toBe(true);
	} finally {
		await stop();
	}
}, 60_000);

// Elsewhere the wrapper IS the run shell.
test.skipIf(process.platform !== 'win32')(
	'a run shell whose wrapper was killed is still stopped',
	async () => {
		const { proc, pidFile, runPid, stop } = await spawnRun(SLEEPING_RUN);
		try {
			proc.kill();
			await proc.exited;
			expect(proc.signalCode).not.toBeNull();
			expect(pidAliveBash(runPid as number), 'the shell outlives it').toBe(
				true,
			);
			await stopRun(proc, pidFile);
			expect(pidAliveBash(runPid as number)).toBe(false);
			expect(leftoverDescendants()).toEqual([]);
		} finally {
			await stop();
		}
	},
	60_000,
);

test.skipIf(process.platform !== 'win32')(
	'a live run with no shell PID on file is reported and its wrapper stopped',
	async () => {
		const { proc, pidFile, stop } = await spawnRun(SLEEPING_RUN);
		const error = spyOn(console, 'error').mockImplementation(() => {});
		try {
			await stopRun(proc, `${pidFile}.absent`);
			expect(error.mock.calls.join()).toContain('cannot confirm the run shell');
			expect(isAlive(proc.pid)).toBe(false);
		} finally {
			error.mockRestore();
			await stop();
		}
	},
	60_000,
);

test('a live process of a check tree is reported and stays on record', async () => {
	const pid = leaveSleep();
	registerShellDescendant(pid);
	expect(await survivorsOfRun([pid])).toEqual([pid]);
	expect(leftoverDescendants()).toEqual([pid]);
	cleanupFixtures();
	expect(leftoverDescendants()).toEqual([]);
}, 60_000);

test.skipIf(process.platform !== 'win32')(
	'a process the cleanup cannot confirm gone stays on record',
	async () => {
		const pid = leaveSleep();
		registerShellDescendant(pid);
		await withoutAnswers(() => cleanupFixtures());
		expect(leftoverDescendants()).toEqual([pid]);
		cleanupFixtures();
		expect(leftoverDescendants()).toEqual([]);
	},
	60_000,
);

/** Runs `body` while the shell answers the probes from `answer`. */
async function withAnswers(
	answer: (probe: number) => string,
	body: (probes: () => number) => Promise<void> | void,
): Promise<void> {
	const { bashOnPid } = _internals;
	let probes = 0;
	_internals.bashOnPid = () => answer(++probes);
	try {
		await body(() => probes);
	} finally {
		_internals.bashOnPid = bashOnPid;
	}
}

test.skipIf(process.platform !== 'win32')(
	'one probe without an answer is asked again, a second one throws',
	async () => {
		await withAnswers(
			(probe) => (probe === 1 ? '' : 'gone'),
			async (probes) => {
				expect(await pidGoneBash(4711, 0)).toBe(true);
				expect(probes()).toBe(2);
			},
		);
		await withAnswers(
			() => '',
			(probes) => {
				expect(() => pidAliveBash(4711)).toThrow('no answer');
				expect(probes()).toBe(2);
			},
		);
	},
	60_000,
);

test.skipIf(process.platform !== 'win32')(
	'a probe slower than the wait does not decide alone',
	async () => {
		await withAnswers(
			(probe) => {
				if (probe > 1) return 'gone';
				Bun.sleepSync(1100);
				return 'alive';
			},
			async () => expect(await pidGoneBash(4711, 1000)).toBe(true),
		);
		await withAnswers(
			() => 'alive',
			async (probes) => {
				expect(await pidGoneBash(4711, 0)).toBe(false);
				expect(probes()).toBe(1);
			},
		);
	},
	60_000,
);

/**
 * Runs `body` as on a POSIX host, with `process.kill` replaced, so that the
 * POSIX branches run on every platform and no real process is signalled.
 */
async function asPosix(
	kill: (signal?: string | number) => true,
	body: () => Promise<void> | void,
): Promise<void> {
	const platform = Object.getOwnPropertyDescriptor(process, 'platform');
	const spy = spyOn(process, 'kill').mockImplementation((_pid, signal) =>
		kill(signal),
	);
	Object.defineProperty(process, 'platform', { value: 'linux' });
	try {
		await body();
	} finally {
		Object.defineProperty(process, 'platform', platform as PropertyDescriptor);
		spy.mockRestore();
	}
}

/** Above every real PID, so `/proc` has no entry for it. */
const NO_PID = 2_000_000_000;

test('off Windows a process that cannot be signalled is not reported gone', async () => {
	await asPosix(
		(signal) => {
			if (signal === 0) return true;
			throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
		},
		() => {
			expect(() => terminateBash(NO_PID)).toThrow('not confirmed gone');
			expect(() => terminateBash(Number.NaN)).toThrow('not a process id');
		},
	);
});

test('off Windows a run that is its own wrapper leaves no record behind', async () => {
	const pidFile = path.join(canonicalMkdtemp('repro-bounded-own-'), 'run.pid');
	roots.push(path.dirname(pidFile));
	fs.writeFileSync(pidFile, `${NO_PID}\n`);
	const proc = { pid: NO_PID, exitCode: null, signalCode: null };
	// Like a child that has ended: it answers until the event loop reaps it.
	let reaped = false;
	await asPosix(
		(signal) => {
			if (reaped) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
			if (signal !== 0) setTimeout(() => (reaped = true), 0);
			return true;
		},
		async () => {
			await stopRun(proc as unknown as Bun.Subprocess, pidFile);
			expect(leftoverDescendants()).toEqual([]);
		},
	);
}, 60_000);

// A shell PID that is also the number of an unrelated Windows process.
test.skipIf(process.platform !== 'win32')(
	'the cleanup leaves a Windows process alone when a shell PID has its number',
	async () => {
		const bystanders: Bun.Subprocess[] = [];
		try {
			// The number must be free in the shell's own numbering, which /proc
			// lists, so that the shell PID below names no process at all.
			let bystander: Bun.Subprocess;
			do {
				bystander = Bun.spawn(
					[process.execPath, '-e', 'await Bun.sleep(60_000)'],
					{
						cwd: process.cwd(),
						stdin: 'ignore',
						stdout: 'ignore',
						stderr: 'ignore',
						timeout: 60_000,
					},
				);
				bystanders.push(bystander);
			} while (
				bystanders.length < 5 &&
				Bun.spawnSync({
					cmd: bashCommand('-c', '[ -e "/proc/$1" ]', 'x', `${bystander.pid}`),
					cwd: process.cwd(),
					stdin: 'ignore',
					timeout: 10_000,
				}).exitCode === 0
			);
			expect(isAlive(bystander.pid), 'the number is in use natively').toBe(
				true,
			);
			expect(pidAliveBash(bystander.pid)).toBe(false);
			registerShellDescendant(bystander.pid);
			cleanupFixtures();
			expect(leftoverDescendants()).toEqual([]);
			expect(isAlive(bystander.pid), 'the bystander must survive').toBe(true);
		} finally {
			for (const child of bystanders) {
				child.kill();
				await child.exited;
			}
		}
	},
	60_000,
);
