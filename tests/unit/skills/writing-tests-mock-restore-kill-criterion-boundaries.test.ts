/**
 * The kill criterion's boundaries: where one test's output ends and the
 * next one begins, and the rows the criterion must reject.
 *
 * These cases live here, and not in the guards suite, because that suite
 * is already AT FR-006's 500-line cap.
 */
import { describe, expect, test } from 'bun:test';
import { expectNotAKill } from '../../helpers/mock-kill-verdicts';
import {
	AGENTS_TEST,
	failureBlock,
	isScopedKill,
} from '../../helpers/mock-restore-kill-criterion';
import {
	EXPECTED_REJECTION_KEYS,
	EXPECTED_REJECTION_LABELS,
	EXPECTED_REJECTION_STIMULI,
	REJECTIONS as REJECTION_ROWS,
} from '../../helpers/mock-restore-rejections';

describe('the kill criterion boundaries', () => {
	test('an EARLIER FAILING test records its own failure, and the reset decides', () => {
		// The earlier test printed a COMPLETE pair and failed; the named
		// test then failed with NO output of its own. The earlier test's
		// header and pair are the earlier test evidence, so only the
		// failed-result reset can keep them out of the named test own
		// block. The block is asserted exactly, so the case cannot be
		// decided by the ambiguity guard instead.
		const output = [
			'error: expect(received).toBe(expected)',
			'',
			'Expected: 1',
			'Received: 0',
			'(fail) an earlier test [0.50ms]',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');

		// The named test own block is empty: the earlier test evidence
		// is not in it.
		expect(failureBlock(output, AGENTS_TEST)).toBe('');
		// And the earlier evidence is not a scoped kill.
		expect(
			isScopedKill(
				{ status: 1, signal: null, error: null, output },
				AGENTS_TEST,
			),
		).toBe(false);
	});

	test('the rejection table keeps every row the guards suite exercises', () => {
		// The rows the suite MUST exercise, pinned independently of the table:
		// a row deleted from the table would simply not be exercised.
		expect(REJECTION_ROWS.map(([label]) => label).sort()).toEqual(
			[...EXPECTED_REJECTION_LABELS].sort(),
		);
	});
	test('the ALTERNATE pair grammar with no expected value is not a kill', () => {
		// The criterion accepts bun's ALTERNATE diagnostic form - `Error name:`
		// and `Error message:` - but only as a PAIR: the two lines together
		// carry the exception's name and message. A block that carries only
		// one of them is not the diagnostic, so it is not a kill.
		const output = [
			'error: expect(received).toBe(expected)',
			'',
			'Error name: "TypeError"',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');
		expectNotAKill(output);
	});

	test('the ALTERNATE pair grammar needs BOTH of its halves', () => {
		// The criterion accepts bun's ALTERNATE diagnostic form - `Error name:`
		// and `Error message:` - but only as a PAIR: the two lines together
		// carry the exception's name and message. A block that carries only
		// the message is not the diagnostic either.
		const output = [
			'error: expect(received).toBe(expected)',
			'',
			'Error message: "the message"',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');
		expectNotAKill(output);
	});

	test('each rejection row carries ITS OWN stimulus', () => {
		// A row that carried another row's payload would still be rejected -
		// by the same guard, and for the wrong reason. Each row is bound to
		// the text that distinguishes its own stimulus.
		for (const [label, patch] of REJECTION_ROWS) {
			const expected = EXPECTED_REJECTION_KEYS[label];
			expect(expected, `no key set is bound to ${label}`).toBeDefined();
			// The EXACT key set: a row that carried another row's payload, or
			// an ADDED rejection, changes it - and would still be rejected by
			// the criterion, for the wrong reason.
			expect(
				Object.keys(patch).sort(),
				`the row ${label} does not carry its own fields`,
			).toEqual(expected);
		}
	});

	test('each rejection row carries ITS OWN stimulus, not another row payload', () => {
		// The FIELD set alone does not bind a row to its guard: six of the
		// rows carry only `output`, so a row that carried another row's
		// payload would have the SAME field set - and would still be
		// rejected, by the SAME guard, for the wrong reason. Each row must
		// therefore carry its OWN stimulus, and NO other row's.
		const labels = Object.keys(EXPECTED_REJECTION_STIMULI);
		expect(labels.length).toBe(REJECTION_ROWS.length);
		for (const [label, patch] of REJECTION_ROWS) {
			const own = EXPECTED_REJECTION_STIMULI[label];
			expect(own, `no stimulus is bound to ${label}`).toBeDefined();
			const text = JSON.stringify(patch);
			expect(
				text.includes(own),
				`the row ${label} does not carry its own stimulus`,
			).toBe(true);
			for (const other of labels) {
				if (other === label) continue;
				expect(
					text.includes(EXPECTED_REJECTION_STIMULI[other]),
					`the row ${label} also carries the stimulus of ${other}`,
				).toBe(false);
			}
		}
	});
});
