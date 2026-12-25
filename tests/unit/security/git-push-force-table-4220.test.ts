/**
 * #4220 AC6, table pins (refused rows and time bounds): force pushes written
 * over several lines, through wrappers, shells, variables and heredocs are
 * refused. Rows are in `tests/helpers/git-push-force-rows-refused-*-4220.ts`
 * and are only passed as text. Allowed rows are in
 * `git-push-force-table-allowed-4220.test.ts`.
 *
 * Every row is judged by `classifyCommand`; a sample also goes through the
 * live architect gate and `/swarm guardrail explain`. Refused rows are red at
 * base and green after the fix, except the few the base rule already reads,
 * which must stay refused. The time pins are green at base; they hold the fix
 * to a bound.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
	classifyCommand,
	getSharedClassifierGuardrailBlock,
} from '../../../src/security/command-classifier';
import { createDestructiveGateMatrix } from '../../helpers/destructive-gate-matrix';
import { REFUSED_ROWS as PART_1 } from '../../helpers/git-push-force-rows-refused-1-4220';
import { REFUSED_ROWS as PART_2 } from '../../helpers/git-push-force-rows-refused-2-4220';
import { REFUSED_ROWS as PART_3 } from '../../helpers/git-push-force-rows-refused-3-4220';

const REFUSED_ROWS = [...PART_1, ...PART_2, ...PART_3];

const matrix = createDestructiveGateMatrix('git-push-force-table-4220-');
afterAll(() => matrix.dispose());

const FORCE = /Force push detected/;

/** The classifier's refusal message, or null. */
const classified = (command: string): string | null =>
	getSharedClassifierGuardrailBlock(classifyCommand(command))?.message ?? null;

const label = (message: string | null): string => {
	if (message === null) return 'allow';
	return FORCE.test(message) ? 'force' : `other(${message.slice(0, 120)})`;
};

const SAMPLE = ['R001', 'R025', 'R027', 'R056', 'R070', 'R078', 'R083', 'R065'];

describe('#4220 AC6 table: force pushes are refused', () => {
	test('no refused row is missing', () => {
		const counts = [PART_1, PART_2, PART_3].map((rows) => rows.length);
		expect(counts).toEqual([170, 170, 66]);
	});

	for (const [id, command] of REFUSED_ROWS) {
		test(`${id} ${JSON.stringify(command)}`, () => {
			const got = label(classified(command));
			const result =
				got === 'force'
					? `AC6 REFUSED ${id}`
					: `AC6 NOT REFUSED ${id}: got classify=${got} want classify=force`;
			expect(result).toBe(`AC6 REFUSED ${id}`);
		});
	}

	for (const id of SAMPLE) {
		test(`${id} gate and explain refuse it`, async () => {
			const command = REFUSED_ROWS.find(([row]) => row === id)?.[1];
			let got = 'no such row';
			if (command !== undefined) {
				const gate = await matrix.gate(command, 'architect');
				const explain = await matrix.explain(command, false);
				got = `gate=${label(gate)} explain=${explain.decision}`;
			}
			const want = 'gate=force explain=block';
			const result =
				got === want
					? `AC6 REFUSED ${id}`
					: `AC6 NOT REFUSED ${id}: got ${got} want ${want}`;
			expect(result).toBe(`AC6 REFUSED ${id}`);
		});
	}
});

describe('#4220 AC6 table: the classifier is bounded (controls)', () => {
	const inputs: [string, () => string][] = [
		['braces', () => `git push origin ${'{a,b}'.repeat(12_000)}`],
		['substitution-openers', () => `git push ${'$('.repeat(25_000)}`],
		['redirects', () => `git push ${'a>&'.repeat(21_000)}`],
		['substitutions', () => `${'"$('.repeat(20_000)}git push origin +main`],
		[
			'heredocs',
			() =>
				`${Array.from({ length: 5_000 }, (_, i) => `x <<A${i}`).join('\n')}\ngit push\n`,
		],
		['if-equals', () => `if ${'='.repeat(60_000)}push`],
		['here-string-openers', () => `git push ${"@'\n".repeat(20_000)}`],
		[
			'many-valued-variables',
			() => {
				const values = Array.from(
					{ length: 8 },
					(_, i) => `A=a${i};B=b${i};`,
				).join('');
				return `${values}${'git push $A$B;'.repeat(1_400)}`;
			},
		],
	];
	for (const [id, build] of inputs) {
		test(`${id} is classified in under 1000 ms`, () => {
			const command = build();
			classifyCommand('git status');
			// Best of two, so that a busy machine does not decide the row.
			const times = [0, 1].map(() => {
				const started = performance.now();
				classifyCommand(command);
				return performance.now() - started;
			});
			const ms = Math.round(Math.min(...times));
			const result =
				ms < 1000
					? `AC6 BOUNDED ${id}`
					: `AC6 SLOW ${id}: got ${ms} ms want under 1000 ms`;
			expect(result).toBe(`AC6 BOUNDED ${id}`);
		});
	}
});
