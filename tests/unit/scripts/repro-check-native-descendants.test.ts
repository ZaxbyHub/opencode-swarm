import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { SCRIPT } from '../../helpers/bounded-log';

/**
 * Issue 4349: on Windows `repro-check.sh` asks for the descendants of the
 * check's processes. Windows reuses numbers, so a stranger can name a process of
 * the check as its parent. This runs the real query on a made-up process list.
 */

const query =
	/^stop_escaped_processes\(\) \{[\s\S]*?-Command '([\s\S]*?)' <\/dev\/null/m.exec(
		fs.readFileSync(SCRIPT, 'utf8'),
	)?.[1];

/** Each row is a process: number, parent, second of its start. */
function descendants(
	roots: number[],
	...rows: [number, number, number][]
): string[] {
	const list = rows.map(
		([pid, parent, second]) =>
			`[pscustomobject]@{ProcessId=[uint32]${pid};ParentProcessId=[uint32]${parent};CreationDate=[datetime]::new(${second})}`,
	);
	const proc = Bun.spawnSync({
		cmd: [
			...['powershell.exe', '-NoProfile', '-NonInteractive', '-Command'],
			`function Get-CimInstance { ${list.join(';')} }; ${query ?? 'exit 99'}`,
		],
		cwd: process.cwd(),
		env: { ...process.env, REPRO_PIDS: roots.join('\n') },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60_000,
	});
	expect(proc.stderr.toString()).toBe('');
	expect(proc.exitCode).toBe(0);
	return proc.stdout.toString().trim().split(/\r?\n/).filter(Boolean).sort();
}

test.skipIf(process.platform !== 'win32')(
	'the query takes all descendants and no process older than its listed parent',
	() => {
		expect(
			descendants(
				[20, 30],
				[1, 0, 1],
				[20, 1, 5],
				[30, 1, 5],
				[21, 20, 6], // child
				[22, 21, 7], // its own child
				[23, 20, 4], // older than 20: named an earlier process 20
				[24, 23, 8], // child of that stranger
				[25, 21, 5], // older than 21
				[31, 30, 5], // child that started in the same tick
				[40, 1, 9], // not related
			),
		).toEqual(['20 21 6', '20 22 7', '30 31 5']);
	},
	90_000,
);
