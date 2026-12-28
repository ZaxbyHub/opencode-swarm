/**
 * #4220 AC6, table pins (allowed rows): ordinary command lines around a push
 * stay allowed, and none of them hides a force push on the next line. Rows are
 * in `tests/helpers/git-push-force-rows-allowed-*-4220.ts` and are only passed
 * as text.
 *
 * Every row is judged by `classifyCommand`; a sample also goes through the
 * live architect gate and `/swarm guardrail explain`. Allowed rows are green
 * at base and after the fix. The combination is red at base and green after
 * the fix.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
	classifyCommand,
	getSharedClassifierGuardrailBlock,
} from '../../../src/security/command-classifier';
import { createDestructiveGateMatrix } from '../../helpers/destructive-gate-matrix';
import { ALLOWED_ROWS as PART_1 } from '../../helpers/git-push-force-rows-allowed-1-4220';
import { ALLOWED_ROWS as PART_2 } from '../../helpers/git-push-force-rows-allowed-2-4220';
import { ALLOWED_ROWS as PART_3 } from '../../helpers/git-push-force-rows-allowed-3-4220';

const ALLOWED_ROWS = [...PART_1, ...PART_2, ...PART_3];

const matrix = createDestructiveGateMatrix('git-push-force-allowed-4220-');
afterAll(() => matrix.dispose());

const FORCE = /Force push detected/;

/** The classifier's refusal message, or null. */
const classified = (command: string): string | null =>
	getSharedClassifierGuardrailBlock(classifyCommand(command))?.message ?? null;

const label = (message: string | null): string => {
	if (message === null) return 'allow';
	return FORCE.test(message) ? 'force' : `other(${message.slice(0, 120)})`;
};

const SAMPLE = ['A001', 'A003', 'A008', 'A019', 'A043', 'A054', 'A080', 'A090'];

describe('#4220 AC6 table: ordinary commands stay allowed (controls)', () => {
	test('no allowed row is missing', () => {
		const counts = [PART_1, PART_2, PART_3].map((rows) => rows.length);
		expect(counts).toEqual([170, 170, 138]);
	});

	for (const [id, command] of ALLOWED_ROWS) {
		test(`${id} ${JSON.stringify(command)}`, () => {
			const got = label(classified(command));
			const result =
				got === 'allow'
					? `AC6 ALLOWED ${id}`
					: `AC6 OVER-REFUSED ${id}: got classify=${got} want classify=allow`;
			expect(result).toBe(`AC6 ALLOWED ${id}`);
		});
	}

	for (const id of SAMPLE) {
		test(`${id} gate and explain allow it`, async () => {
			const command = ALLOWED_ROWS.find(([row]) => row === id)?.[1];
			let got = 'no such row';
			if (command !== undefined) {
				const gate = await matrix.gate(command, 'architect');
				const explain = await matrix.explain(command, false);
				got = `gate=${label(gate)} explain=${explain.decision}`;
			}
			const want = 'gate=allow explain=allow';
			const result =
				got === want
					? `AC6 ALLOWED ${id}`
					: `AC6 OVER-REFUSED ${id}: got ${got} want ${want}`;
			expect(result).toBe(`AC6 ALLOWED ${id}`);
		});
	}
});

describe('#4220 AC6 table: no ordinary command hides a push (red pin)', () => {
	// Multi-line, `#` and here-document rows count too: the appended push is on
	// its own line after each of them. The cmd row with a lone apostrophe is
	// left out: bash reads the apostrophe as an open quote over the next line.
	test('an allowed command followed by a force push is refused', () => {
		const lines = ALLOWED_ROWS.filter(
			([, command]) =>
				!command.startsWith("echo it's &") && classified(command) === null,
		);
		const hidden = lines
			.filter(
				([, command]) =>
					label(classified(`${command}\ngit push origin +main`)) !== 'force',
			)
			.map(([id]) => id);
		let result = 'AC6 REFUSED combination';
		if (lines.length < 400) {
			result = `AC6 TOO FEW combination rows: ${lines.length}`;
		} else if (hidden.length > 0) {
			result = `AC6 NOT REFUSED combination: ${hidden.length} of ${lines.length} hide the push, first ${hidden.slice(0, 10).join(',')}`;
		}
		expect(result).toBe('AC6 REFUSED combination');
	});
});
