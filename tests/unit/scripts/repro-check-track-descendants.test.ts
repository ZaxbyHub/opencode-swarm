import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { bashCommand } from '../../helpers/bash';
import { SCRIPT } from '../../helpers/bounded-log';

/**
 * Issue 4349: on macOS `repro-check.sh` records the descendants of a check with
 * their start times. This runs the real function with a stand-in `ps`, so it
 * covers the record on each system.
 */

const source = fs.readFileSync(SCRIPT, 'utf8');
const body = /^track_descendants\(\) \{\n[\s\S]*?^\}\n/m
	.exec(source)?.[0]
	.replaceAll('/proc/self/environ', '/nonexistent/environ');

const at = (second: number) => `Fri Jan  1 10:00:0${second} 2027`;
const list = (...rows: [number, number, string, number][]) =>
	rows.map(([pid, up, stat, second]) => `${pid} ${up} ${stat} ${at(second)}`);

/** Run one reading; prints its status and the pids of the new record. */
function track(known: string[], ps: string[], root = '', extra = ''): string {
	const proc = Bun.spawnSync({
		cmd: bashCommand(
			'-c',
			[
				'set -eu',
				extra,
				'ps() { [ -n "$PS_TEXT" ] && printf \'%s\\n\' "$PS_TEXT"; }',
				body ?? 'exit 99',
				'rc=0; track_descendants "$1" || rc=$?',
				'echo "$rc:" $(printf \'%s\\n\' "$REPRO_TRACKED" | cut -d" " -f1 | sort -n)',
			].join('\n'),
			'sh',
			root,
		),
		cwd: process.cwd(),
		env: {
			...process.env,
			REPRO_TRACKED: known.join('\n'),
			PS_TEXT: ps.join('\n'),
		},
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
	});
	expect(proc.stderr.toString()).toBe('');
	return proc.stdout.toString().trim();
}

const record = (pid: number, second: number) =>
	`${pid} Fri Jan 1 10:00:0${second} 2027`;

test('the first reading takes the check and all its live descendants', () => {
	const ps = list(
		[40, 30, 'S', 3],
		[20, 10, 'Ss', 1],
		[30, 20, 'S', 2],
		[31, 20, 'Z', 2],
		[50, 1, 'S', 1],
	);
	expect(track([], ps, '20')).toBe('0: 20 30 40');
});

test('a recorded process stays known after its parent has ended', () => {
	const ps = list([40, 1, 'S', 3], [41, 40, 'S', 4], [50, 1, 'S', 1]);
	expect(track([record(30, 2), record(40, 3)], ps)).toBe('0: 40 41');
});

test('a reused number with another start time is not a process of the check', () => {
	const ps = list([40, 1, 'S', 5], [41, 40, 'S', 6]);
	expect(track([record(40, 3)], ps)).toBe('0:');
});

test('the number of the check counts only for the first reading', () => {
	const ps = list([20, 1, 'S', 7], [40, 1, 'S', 3]);
	expect(track([record(20, 1), record(40, 3)], ps, '20')).toBe('0: 40');
});

test('a reading that fails does not change the record', () => {
	expect(track([record(40, 3)], [], '20')).toBe('1: 40');
	const ps = list([40, 1, 'S', 3]);
	expect(track([record(40, 3)], ps, '20', 'awk() { return 2; }')).toBe('1: 40');
});
