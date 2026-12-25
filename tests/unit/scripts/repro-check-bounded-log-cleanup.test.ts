import { afterEach, expect, test } from 'bun:test';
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
			`const shell = Bun.spawnSync(${JSON.stringify(bashCommand('-c', LEAVE_SLEEP))}, { stdin: 'ignore', timeout: 10_000 });`,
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
		pidAliveBash(pid),
		'an induced failure must not leave a process behind',
	).toBe(false);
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

test.skipIf(process.platform !== 'win32')(
	'a run whose shell PID gives no answer is stopped by its wrapper and stays on record',
	async () => {
		const scratch = canonicalMkdtemp('repro-bounded-run-');
		roots.push(scratch);
		const pidFile = path.join(scratch, 'run.pid');
		const proc = Bun.spawn(
			bashCommand('-c', 'echo $$ > "$1"; exec sleep 120', 'run', pidFile),
			{ stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
		);
		let runPid: number | null = null;
		for (let i = 0; i < 200 && runPid === null; i++) {
			await Bun.sleep(50);
			runPid = readPidFile(pidFile);
		}
		await withoutAnswers(() => stopRun(proc, pidFile));
		expect(runPid).not.toBeNull();
		expect(isAlive(proc.pid), 'the wrapper must be stopped').toBe(false);
		expect(leftoverDescendants()).toEqual([runPid as number]);
		cleanupFixtures();
		expect(leftoverDescendants(), 'the next cleanup must stop it').toEqual([]);
	},
	60_000,
);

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
					{ stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
				);
				bystanders.push(bystander);
			} while (
				bystanders.length < 5 &&
				Bun.spawnSync({
					cmd: bashCommand('-c', '[ -e "/proc/$1" ]', 'x', `${bystander.pid}`),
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
