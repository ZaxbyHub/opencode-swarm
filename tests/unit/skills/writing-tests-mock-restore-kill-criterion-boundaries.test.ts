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
	isScopedKill,
} from '../../helpers/mock-restore-kill-criterion';
import {
	EXPECTED_REJECTION_LABELS,
	REJECTIONS as REJECTION_ROWS,
} from '../../helpers/mock-restore-rejections';

describe('the kill criterion boundaries', () => {
	test('an EARLIER FAILING test records its own failure, and the reset decides', () => {
		// The earlier test printed a RECORD - not an error header - before it
		// failed. Only the failed-result reset can decide which lines belong
		// to the named test: a check that merged the two blocks would find
		// the earlier record and credit it as this test's evidence.
		const output = [
			'note: an earlier test printed this',
			'error: expect(received).toBe(expected)',
			'',
			'Expected: 1',
			'Received: 0',
			'(fail) an earlier test [0.50ms]',
			'error: expect(received).toBe(expected)',
			'',
			'Expected: 1',
			'Received: 0',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');
		// The named test's own block carries its own pair, so it IS a scoped
		// kill - and the earlier record is not in it.
		expect(
			isScopedKill(
				{ status: 1, signal: null, error: null, output },
				AGENTS_TEST,
			),
		).toBe(true);
	});

	test('the rejection table keeps every row the guards suite exercises', () => {
		// The rows the suite MUST exercise, pinned independently of the table:
		// a row deleted from the table would simply not be exercised.
		expect(REJECTION_ROWS.map(([label]) => label).sort()).toEqual(
			[...EXPECTED_REJECTION_LABELS].sort(),
		);
	});
});
