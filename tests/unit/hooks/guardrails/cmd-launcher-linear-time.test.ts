/**
 * PR #4160 round 6: reading a cmd.exe launcher is linear in the command.
 * The round-5 switch walk rebuilt the rest of the text on every switch
 * (`rest = rest.replace(…)` in an unbounded loop), so `cmd` and a long glued
 * `/d` run took 6.7 s at 200k characters against 0.27 s at main. Round 6
 * finds the command switch in one forward scan.
 *
 * The check is a ratio, not a wall-clock limit, so a slow or loaded host
 * does not decide it: eight times the input must take under 24 times as long
 * (linear time gives about 8; quadratic time gives about 64). Each size is
 * timed three times and the fastest run counts. The launcher with no command
 * switch is timed too, because its arguments are scanned for a delete word.
 */
import { describe, expect, test } from 'bun:test';
import { dcCollectSegmentOccurrences } from '../../../../src/hooks/guardrails/destructive-command';

const TAIL = '/c rd /s /q ..\\outside-x';

function launcher(switches: number): string {
	return `cmd ${'/d'.repeat(switches)}${TAIL}`;
}

function switchless(switches: number): string {
	return `cmd ${'/d'.repeat(switches)} rd /s /q ..\\outside-x`;
}

function fastest(command: string): number {
	let best = Number.POSITIVE_INFINITY;
	for (let i = 0; i < 3; i += 1) {
		const started = performance.now();
		dcCollectSegmentOccurrences(command, process.cwd());
		best = Math.min(best, performance.now() - started);
	}
	return best;
}

describe('a long cmd.exe switch run', () => {
	test('is read to its payload', () => {
		const { occurrences, depthFailure } = dcCollectSegmentOccurrences(
			launcher(100_000),
			process.cwd(),
		);
		expect(depthFailure).toBeNull();
		expect(
			occurrences.some((o) => o.segment === 'rd /s /q ..\\outside-x'),
		).toBe(true);
	});

	test('takes time linear in its length', () => {
		// warm the code paths once
		fastest(launcher(1_000));
		const small = fastest(launcher(12_500));
		const large = fastest(launcher(100_000));
		// 25k and 200k characters: eight times the input
		expect(large / Math.max(small, 1)).toBeLessThan(24);
	}, 120_000);

	test('a cmd.exe statement chain with `;` takes time linear in its length', () => {
		// bash splits each statement at `;`, cmd.exe does not, so every cmd.exe
		// statement joins the bash pieces; the union must stay linear
		const chain = (n: number) =>
			`cmd /c "${Array.from({ length: n }, (_, i) => `echo a${i};b`).join(' && ')}"`;
		fastest(chain(250));
		// sixteen times the statements: linear time gives about 16
		const small = fastest(chain(2_000));
		const large = fastest(chain(32_000));
		expect(large / Math.max(small, 1)).toBeLessThan(40);
	}, 120_000);

	test('with no command switch, takes time linear in its length', () => {
		fastest(switchless(1_000));
		const small = fastest(switchless(12_500));
		const large = fastest(switchless(100_000));
		expect(large / Math.max(small, 1)).toBeLessThan(24);
	}, 120_000);
});
