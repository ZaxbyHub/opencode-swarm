/**
 * PR #4160 round 6: reading a cmd.exe launcher is linear in the command.
 * The round-5 switch walk rebuilt the rest of the text on every switch
 * (`rest = rest.replace(…)` in an unbounded loop), so `cmd` and a long glued
 * `/d` run took 6.7 s at 200k characters against 0.27 s at main. Round 6
 * finds the command switch in one forward scan.
 *
 * Round 7: the gate itself is linear on long separator and blank runs. The
 * blanked reading turned each `,` `;` `=` into its own blank, and a later
 * per-segment check stripped a trailing `)` with `/\s*\)$/`, which retries
 * a blank run from every start: `cmd`, 80,000 characters of `,` words and
 * `x` took 6.8 s on the shell tool on a cmd.exe host at a5c3c4ca5, and
 * `cmd`, 80,000 blanks and `x` took 3.7 s already at main.
 *
 * Every check is a ratio, not a wall-clock limit ({@link measureLinearRatio}):
 * the small size grows until it takes 50 ms, eight times that size must take
 * under 40 times as long (linear time gives about 8, quadratic about 64),
 * and the fastest of five runs counts. A gate call's fixed cost (the run at
 * size 1, which takes the same path) is taken off both timings, and its
 * linear work dilutes a quadratic step, so the gate-level checks compare
 * sixteen times a size that takes 100 ms against a limit of 80 (linear
 * time gives about 16; the round-6 quadratic gave 22 to 47 at eight times
 * and a 50 ms floor, against 6 to 10).
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import { dcCollectSegmentOccurrences } from '../../../../src/hooks/guardrails/destructive-command';
import {
	recordObservedHostShell,
	resetObservedHostShell,
} from '../../../../src/hooks/shell-executor-context';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';
import {
	LINEAR_RATIO_LIMIT,
	measureLinearRatio,
} from '../../../helpers/linear-time-ratio';

const TAIL = '/c rd /s /q ..\\outside-x';

function launcher(switches: number): string {
	return `cmd ${'/d'.repeat(switches)}${TAIL}`;
}

function switchless(switches: number): string {
	return `cmd ${'/d'.repeat(switches)} rd /s /q ..\\outside-x`;
}

function collect(command: string): void {
	dcCollectSegmentOccurrences(command, process.cwd());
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

	test('takes time linear in its length', async () => {
		const { ratio } = await measureLinearRatio((n) => collect(launcher(n)), {
			start: 1_000,
			max: 64_000,
		});
		expect(ratio).toBeLessThan(LINEAR_RATIO_LIMIT);
	}, 240_000);

	test('a cmd.exe statement chain with `;` takes time linear in its length', async () => {
		// bash splits each statement at `;`, cmd.exe does not, so every cmd.exe
		// statement joins the bash pieces; the union must stay linear
		const chain = (n: number) =>
			`cmd /c "${Array.from({ length: n }, (_, i) => `echo a${i};b`).join(' && ')}"`;
		const { ratio } = await measureLinearRatio((n) => collect(chain(n)), {
			start: 250,
			max: 8_000,
		});
		expect(ratio).toBeLessThan(LINEAR_RATIO_LIMIT);
	}, 240_000);

	test('with no command switch, takes time linear in its length', async () => {
		const { ratio } = await measureLinearRatio((n) => collect(switchless(n)), {
			start: 1_000,
			max: 64_000,
		});
		expect(ratio).toBeLessThan(LINEAR_RATIO_LIMIT);
	}, 240_000);
});

const matrix = createDestructiveGateMatrix('cmd-launcher-linear-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

function config(): GuardrailsConfig {
	return {
		enabled: true,
		max_tool_calls: 1_000_000,
		max_duration_minutes: 300,
		idle_timeout_minutes: 600,
		max_repetitions: 1_000_000,
		max_consecutive_errors: 1_000_000,
		warning_threshold: 0.99,
		profiles: undefined,
		block_destructive_commands: true,
	} as GuardrailsConfig;
}

let counter = 0;
/** One gate call; a cmd.exe host report makes the shell tool's text cmd.exe text. */
async function gate(tool: string, command: string, cmdHost: boolean) {
	counter += 1;
	const sessionID = `cmd-launcher-linear-${counter}`;
	resetSwarmState();
	resetObservedHostShell();
	if (cmdHost) recordObservedHostShell('C:\\Windows\\system32\\cmd.exe');
	try {
		startAgentSession(sessionID, 'architect', matrix.workspace);
		const hooks = createGuardrailsHooks(matrix.workspace, undefined, config());
		await hooks.toolBefore(
			{ tool, sessionID, callID: `call-${counter}` },
			{ args: { command } },
		);
	} catch {
		// the verdict does not matter here, only the time to reach it
	} finally {
		resetSwarmState();
	}
}

/** About `n` characters of 1,000-`,` words: no word reaches the 4,096 limit. */
function commaWords(n: number): string {
	return Array.from({ length: Math.ceil(n / 1_001) }, () =>
		','.repeat(1_000),
	).join(' ');
}

describe('the gate on long separator and blank runs', () => {
	const shapes: [string, string, boolean, (n: number) => string][] = [
		// the blanked reading's output (round 7: one blank per run); at
		// a5c3c4ca5 80,000 characters took 6.8 s, 200,000 took 39 s
		[
			'`,` words on the shell tool, cmd.exe host',
			'shell',
			true,
			(n) => `cmd ${commaWords(n)} x`,
		],
		[
			'`,` words in a cmd /c payload',
			'bash',
			false,
			(n) => `cmd /c "rd ${commaWords(n)} ..\\outside-x"`,
		],
		// the trailing-`)` strip, pre-existing at main (3.7 s and 27 s)
		[
			'a blank run before a word on the shell tool, cmd.exe host',
			'shell',
			true,
			(n) => `cmd ${' '.repeat(n)}x`,
		],
		[
			'a blank run before a word in bash text',
			'bash',
			false,
			(n) => `cmd ${' '.repeat(n)}x`,
		],
	];
	for (const [name, tool, cmdHost, build] of shapes) {
		test(`${name} takes time linear in its length`, async () => {
			const { ratio, limit } = await measureLinearRatio(
				(n) => gate(tool, build(n), cmdHost),
				{ start: 4_000, max: 64_000, overhead: 1, factor: 16, floorMs: 100 },
			);
			expect(ratio).toBeLessThan(limit);
		}, 600_000);
	}
});

describe('the gate on a long loop word with many references', () => {
	// PR #4160 round 8: the literal `for` loop bound counted the template, so
	// a 4,000-character word and 4,000 references built 16,000,000
	// characters of copies (9.1 s at the gate, 0.88 s at main). The gate on
	// that loop is timed against a control of the same length whose loop
	// variable the body never uses (its one copy is the body). A ratio of
	// small to large sizes is not used here: many `$c` references take
	// superlinear time at the gate at main too, and the small size's few
	// milliseconds left the ratio to scheduler noise (1 run of 8 at 107).
	// The references are glued in words of 1,000, under the 4,096-character
	// word limit.
	test('takes about as long as a loop that builds no long copy', async () => {
		const n = 4_000;
		const references = Array.from({ length: n / 1_000 }, () =>
			'$c'.repeat(1_000),
		).join(' ');
		const loop = `for c in ${'w'.repeat(n)}; do echo ${references}; done`;
		const control = `for d in ${'w'.repeat(n)}; do echo ${references}; done`;
		expect(loop.length).toBe(control.length);
		const fastest = async (command: string) => {
			let best = Number.POSITIVE_INFINITY;
			for (let i = 0; i < 5; i += 1) {
				const started = performance.now();
				await gate('bash', command, false);
				best = Math.min(best, performance.now() - started);
			}
			return best;
		};
		await fastest(control);
		const controlMs = await fastest(control);
		const loopMs = await fastest(loop);
		expect(loopMs).toBeLessThan(3 * controlMs);
	}, 600_000);
});
