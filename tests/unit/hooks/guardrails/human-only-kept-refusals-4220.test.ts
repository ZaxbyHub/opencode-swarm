/**
 * #4220 AC9: verdicts that must not change. Green at base and after the fix.
 *
 * - spellings already refused stay refused;
 * - later-call forms with no assignment in the command stay allowed here (the
 *   gate cannot know the value);
 * - a long ordinary command is judged in linear time.
 *
 * Allowed controls are in `human-only-controls-4220.test.ts`.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import {
	allowedVerdict,
	cellsFor,
	cellsMatrix,
	disposeCells,
	HUMAN_ONLY_REFUSAL,
	refusedVerdict,
} from '../../../helpers/human-only-cells-4220';
import { measureLinearRatio } from '../../../helpers/linear-time-ratio';

afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const A = 'acknowledge-spec-drift';
const R = 'bunx opencode-swarm run';

type Row = [id: string, command: string];

/** The value comes from an earlier call; the CLI's own check covers these. */
const UNREAD: Row[] = [
	['later-var', '$C'],
	['later-eval', 'eval "$C"'],
	['later-bash-c', 'bash -c "$C"'],
];

/** Refused at base in all five cells by the human-only check. */
const REFUSED_TODAY: Row[] = [
	['heredoc-to-sh', `sh <<EOF\n${R} ${A}\nEOF`],
	['timeout', `timeout 5 ${R} ${A}`],
	['stdbuf', `stdbuf -oL ${R} ${A}`],
	['env-S', `env -S '${R} ${A}'`],
	['windows-node-cli', String.raw`node dist\cli\index.js run ${A}`],
];

/**
 * Windows path forms explain does not read at base: the gate cells are pinned;
 * the explain cells are not.
 */
const WINDOWS_GATE_ROWS: Row[] = [
	['windows-bin', String.raw`.\node_modules\.bin\opencode-swarm run ${A}`],
	[
		'windows-cmd-shim',
		String.raw`node_modules\.bin\opencode-swarm.cmd run ${A}`,
	],
];

describe('documented unread: a value set by an earlier call', () => {
	for (const [id, command] of UNREAD) {
		test(`${id}: ${JSON.stringify(command)}`, async () => {
			expect(await allowedVerdict('AC9', id, command)).toBe(
				`AC9 ALLOWED ${id}`,
			);
		});
	}
});

describe('AC9 a refusal today stays a refusal', () => {
	for (const [id, command] of REFUSED_TODAY) {
		test(`${id}: ${JSON.stringify(command)}`, async () => {
			expect(await refusedVerdict('AC9', id, command)).toBe(
				`AC9 REFUSED ${id}`,
			);
		});
	}

	// the explain cells refuse this one as a parse error at base, so only the
	// decision is pinned there
	test("ansi-c: $'...' subcommand", async () => {
		const got = await cellsFor(`${R} $'${A}'`);
		expect(got.cells).toBe('BBBB|B');
		for (const { cell, reason } of got.reasons) {
			if (!cell.startsWith('explain')) {
				expect(reason).toMatch(HUMAN_ONLY_REFUSAL);
			}
		}
	});

	for (const [id, command] of WINDOWS_GATE_ROWS) {
		test(`${id}: ${JSON.stringify(command)}`, async () => {
			const got = await cellsFor(command);
			const gates = got.reasons.filter((r) => !r.cell.startsWith('explain'));
			expect(gates.map((r) => r.cell)).toEqual(['architect', 'coder', 'cmd']);
			for (const { reason } of gates) {
				expect(reason).toMatch(HUMAN_ONLY_REFUSAL);
			}
		});
	}
});

describe('a long command that repeats the CLI name and find -exec', () => {
	test('is allowed and judged in linear time', async () => {
		const clause = String.raw`; find . -name opencode-swarm -exec grep -l opencode-swarm {} \;`;
		const result = await measureLinearRatio(
			async (n) => {
				const verdict = await cellsMatrix().gate(
					`echo ok${clause.repeat(n)}`,
					'architect',
				);
				// an early refusal would make any timing look linear
				expect(verdict).toBeNull();
			},
			// each large run takes seconds: start near the size the doubling
			// settles on, and take the fastest of three
			{ start: 64, max: 256, factor: 16, overhead: 1, runs: 3 },
		);
		expect(result.ratio).toBeLessThan(result.limit);
	}, 240_000);
});
