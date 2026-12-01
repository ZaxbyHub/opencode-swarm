/**
 * The kill criterion's boundaries: where one test's output ends and the
 * next one begins, and the rows the criterion must reject.
 *
 * These cases live here, and not in the guards suite, because that suite
 * is already AT FR-006's 500-line cap.
 */
import { describe, expect, test } from 'bun:test';
import {
	AGENTS_TEST,
	failureBlock,
	isScopedKill,
} from '../../helpers/mock-restore-kill-criterion';
import {
	EXPECTED_REJECTION_LABELS,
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
});
