import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { bashCommand } from '../../helpers/bash';
import { SCRIPT } from '../../helpers/bounded-log';

/**
 * Issue 4349: on Windows `repro-check.sh` asks for the descendants of the
 * check's processes and stops them. Windows reuses numbers, so each step has a
 * guard that protects a stranger. These tests run the real function and its two
 * real PowerShell texts.
 */

const body =
	/^stop_escaped_processes\(\) \{\n[\s\S]*?^\}\n/m.exec(
		fs.readFileSync(SCRIPT, 'utf8'),
	)?.[0] ?? '';
const [query = 'exit 99', stop = 'exit 99'] = [
	...body.matchAll(/ask_windows "\$\w+" '([^']*)'/g),
].map((match) => match[1]);

const WINDOWS = process.platform === 'win32';

function powershell(text: string, pids: string) {
	const proc = Bun.spawnSync({
		cmd: [
			...['powershell.exe', '-NoProfile', '-NonInteractive', '-Command'],
			text,
		],
		cwd: process.cwd(),
		env: { ...process.env, REPRO_PIDS: pids },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60_000,
	});
	expect(proc.stderr.toString()).toBe('');
	return {
		code: proc.exitCode,
		lines: proc.stdout.toString().trim().split(/\r?\n/).filter(Boolean),
	};
}

const started: Bun.Subprocess[] = [];
afterEach(async () => {
	for (const child of started.splice(0)) {
		child.kill('SIGKILL');
		await child.exited;
	}
});

test.skipIf(!WINDOWS)(
	'the query takes all descendants and no process older than its listed parent',
	() => {
		// number, parent, start
		const rows = [
			[1, 0, 1],
			[20, 1, 5],
			[30, 1, 5],
			[21, 20, 6], // child
			[22, 21, 7], // its own child
			[23, 20, 4], // older than 20: it named an earlier process 20
			[24, 23, 8], // child of that stranger
			[25, 21, 5], // older than 21
			[31, 30, 5], // child that started in the same tick
			[40, 1, 9], // not related
		].map(
			([pid, parent, start]) =>
				`[pscustomobject]@{ProcessId=[uint32]${pid};ParentProcessId=[uint32]${parent};CreationDate=[datetime]::new(${start}, 'Utc')}`,
		);
		const result = powershell(
			`function Get-CimInstance { ${rows.join(';')} }; ${query}`,
			'20\n30',
		);
		expect(result.code).toBe(0);
		expect(result.lines.sort()).toEqual(['20 21 6', '20 22 7', '30 31 5']);
	},
	90_000,
);

test.skipIf(!WINDOWS)(
	'the stop ends a process only if its start time is the recorded one',
	async () => {
		const child = Bun.spawn(
			[process.execPath, '-e', 'setTimeout(() => {}, 120000)'],
			{
				cwd: process.cwd(),
				stdin: 'ignore',
				stdout: 'ignore',
				stderr: 'ignore',
				timeout: 130_000,
			},
		);
		started.push(child);
		const ticks = BigInt(
			powershell(`(Get-Process -Id ${child.pid}).StartTime.Ticks`, '').lines[0],
		);

		expect(powershell(stop, `${child.pid} ${ticks + 20_000n}`).code).toBe(0);
		await Bun.sleep(300);
		expect(child.exitCode, 'another start time is a stranger').toBeNull();

		expect(powershell(stop, `${child.pid} ${ticks}`).code).toBe(0);
		await child.exited;
	},
	90_000,
);

/** Run the function with stand-ins; `after` is what still holds the marker. */
function escaped(after: string, queryExit = 0, find = 'echo first'): string[] {
	const proc = Bun.spawnSync({
		cmd: bashCommand(
			'-c',
			[
				'set -eu',
				'REPRO_UNCONFIRMED=unconfirmed; asked=',
				'find_marked() { eval "$FIND"; }',
				// The first reading gives both roots, the second one gives `after`.
				'marked_winpids() { if [ -e "$SEEN" ]; then printf "%s\\n" $AFTER; else : > "$SEEN"; printf "20\\n30\\n"; fi; }',
				'stop_marked_processes() { echo "marker-stop $1"; }',
				`ask_windows() { case "$2" in *Get-CimInstance*) printf '20 21 6\\r\\n30 31 7\\r\\n'; return ${queryExit};; *) echo "stop:$1" >&2;; esac; }`,
				body.replace('/proc/self/winpid', '/dev/null'),
				'SEEN=$(mktemp -u); trap \'rm -f "$SEEN"\' EXIT',
				'stop_escaped_processes 2>&1',
			].join('\n'),
		),
		cwd: process.cwd(),
		env: { ...process.env, AFTER: after, FIND: find },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
	});
	expect(proc.stderr.toString()).toBe('');
	return proc.stdout.toString().trim().split('\n');
}

test('the children of a root count only while the root holds the marker', () => {
	expect(escaped('20 30')).toEqual(['marker-stop 0', 'stop: 21 6 31 7']);
	expect(escaped('30')).toEqual(['marker-stop 0', 'stop: 31 7']);
	expect(escaped('2 3')).toEqual(['marker-stop 0']);
});

test('the marker stop also runs when the query fails or takes too long', () => {
	expect(escaped('20', 137)).toEqual([
		'unconfirmed',
		'marker-stop 0',
		'stop: 21 6',
	]);
	expect(fs.readFileSync(SCRIPT, 'utf8')).toContain(
		'timeout -s KILL 40 powershell.exe',
	);
});

test('only a finished scan without a result counts as an empty pass', () => {
	expect(escaped('', 0, ':')[0]).toBe('marker-stop 1');
	expect(escaped('', 0, 'return 1')).toEqual(['unconfirmed', 'marker-stop 0']);
});
