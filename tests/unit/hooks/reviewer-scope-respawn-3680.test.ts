import { describe, expect, test } from 'bun:test';
import type { spawn as nodeSpawn } from 'node:child_process';
import { spawnAgainWhenExited } from '../../helpers/reviewer-scope-respawn';

/** A spawn whose first `exited` children have ended before it returns. */
function run(exited: number) {
	const children: object[] = [];
	const lines: string[] = [];
	const fake = (() => {
		const child = {
			exitCode: children.length < exited ? 0 : null,
			signalCode: null,
		};
		children.push(child);
		return child;
	}) as unknown as typeof nodeSpawn;
	const child: unknown = spawnAgainWhenExited(fake, (line) => lines.push(line))(
		'git',
		['status'],
		{},
	);
	return { child, children, lines };
}

describe('spawnAgainWhenExited (#3680)', () => {
	test('a running child is returned as it is', () => {
		const { child, children, lines } = run(0);
		expect(children).toHaveLength(1);
		expect(child).toBe(children[0]);
		expect(lines).toEqual([]);
	});

	test('an exited child is spawned again, with an evidence line', () => {
		const { child, children, lines } = run(1);
		expect(children).toHaveLength(2);
		expect(child).toBe(children[1]);
		expect(lines).toEqual([
			'[ISSUE-3680-EVIDENCE] git status exited before spawn() returned (exitCode=0, signalCode=null); respawn 1/2',
		]);
	});

	test('it stops after two respawns and says so', () => {
		const { child, children, lines } = run(Number.POSITIVE_INFINITY);
		expect(children).toHaveLength(3);
		expect(child).toBe(children[2]);
		expect(lines.map((line) => line.split('; ')[1])).toEqual([
			'respawn 1/2',
			'respawn 2/2',
			'respawn limit reached',
		]);
	});
});
