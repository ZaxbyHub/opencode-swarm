/**
 * The two verdicts the kill criterion's guard fixtures grade.
 *
 * Every synthetic fixture in
 * `tests/unit/skills/writing-tests-mock-restore-kill-criterion-guards.test.ts`
 * builds the SHAPE of a child's output and asks whether the criterion calls
 * it a scoped kill. The assertion is written ONCE here rather than eighteen
 * times in the suite: the criterion is called the same way, with the same
 * run, and the same expectation — only the OUTPUT varies.
 *
 * The graders live here, and not in the suite, because the suite is under
 * FR-006's 500-line cap and the repetition was what pushed it over. A helper
 * is exempt from that cap, and the cap is a real gate — so the repetition is
 * removed rather than the evidence.
 *
 * THE CONTRACT the guards grade: the criterion TRIMS before it counts an
 * error header, so an error-shaped line counts wherever it is indented. That
 * is deliberate — an assertion's own expected value can be a multi-line
 * string whose lines begin with `error: `, and a block carrying two
 * error-shaped lines cannot say which test produced which diagnostic. Such a
 * block is AMBIGUOUS, and an ambiguous attribution is not evidence: no kill
 * is credited. The refusal is fail-closed, and the suite's sibling fixture —
 * a block whose ONLY error-shaped line is the header — is the positive
 * control for the other side of the same rule.
 */
import { expect } from 'bun:test';
import { AGENTS_TEST, isScopedKill } from './mock-restore-kill-criterion';
/**
 * The synthetic outputs the guards grade.
 *
 * Each one is the SHAPE of a child's output for one fixture, copied
 * VERBATIM from the fixture that grades it. They live here rather than in
 * the suite because the suite is under FR-006's 500-line cap, and the
 * cap is a real gate: the repetition was removed, not the evidence. The
 * suite names each shape; the shape itself is written once.
 */

/** The child's output the fixture "the exact-result matcher matches a name EXACTLY and nothing else" grades. */
export const EXACT_MATCHER_OUTPUT: string = [
	`(pass) some suite > ${AGENTS_TEST} [0.50ms]`,
	`(fail) some suite > not ${AGENTS_TEST} (decoy) [0.50ms]`,
	`(fail) some suite > ${AGENTS_TEST} [0.50ms]`,
].join('\n');

/** The child's output the fixture "an AMBIGUOUS duplicate result line is not a kill" grades. */
export const DUPLICATE_RESULT_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	`(fail) ${AGENTS_TEST} [0.50ms]`,
	`(fail) ${AGENTS_TEST} [0.60ms]`,
].join('\n');

/** The child's output the fixture "a SECOND error header in the block is not a kill" grades. */
export const SECOND_ERROR_HEADER_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	'error: the named test threw',
	'      at <anonymous>',
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

/** The child's output the fixture "a SECOND ASSERTION header is not credited as the named test's evidence" grades. */
export const SECOND_ASSERTION_HEADER_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

/** The child's output the fixture "a second PIN-PREFIXED header is not credited as the named test's evidence" grades. */
export const PIN_PREFIXED_HEADER_OUTPUT: string = [
	'error: swarm-guidance-pin: the AGENTS.md guidance is missing a fragment',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	'error: swarm-guidance-pin: another fragment is missing',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

/** The child's output the fixture "an INDENTED error line after a legitimate pair is STILL a second header" grades. */
export const INDENTED_ERROR_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	'    error: an indented line in the stack',
	'',
	'      at <anonymous>',
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

/** The child's output the fixture "a TIMEOUT quoted by an ASSERTION does not reject the kill" grades. */
export const TIMEOUT_MARKER_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'Expected: timed out after 5000ms',
	'Received: something else',
	'',
	'      at <anonymous>',
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

/** The child's output the fixture "a diagnostic pair AFTER the stack frame is not the diagnostic" grades. */
export const PAIR_AFTER_STACK_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'      at <anonymous>',
	'Expected: true',
	'Received: false',
	`      at ${AGENTS_TEST}`,
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

/** The child's output the fixture "a diagnostic pair BEFORE the stack frame IS the diagnostic" grades. */
export const PAIR_BEFORE_STACK_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	`      at ${AGENTS_TEST}`,
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

/** The child's output the fixture "a LATE unhandled error between tests is not a kill" grades. */
export const LATE_UNHANDLED_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	`      at ${AGENTS_TEST}`,
	`(fail) ${AGENTS_TEST} [0.50ms]`,
	'Unhandled error between tests',
].join('\n');

/** The child's output the fixture "an assertion that QUOTES a process-failure phrase is still a kill" grades. */
export const QUOTED_PROCESS_FAILURE_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'Expected: timed out after 120000ms',
	'Received: something else',
	'',
	'      at <anonymous>',
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

/**
 * A child's output in which a PASSING test printed an assertion-shaped
 * diagnostic before its own result line, and the named test then failed
 * WITHOUT a diagnostic of its own. The passing test's diagnostic is not the
 * named test's evidence.
 */
export const EARLIER_PASSING_TEST_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	'(pass) an earlier test [0.50ms]',
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

/**
 * A child's output in which an EARLIER test failed, then the child printed a
 * record that reads like a startup failure, and then the named test failed
 * with a genuine assertion. The record is the child's own — it was printed
 * AFTER a result line — so it is not a startup failure, and the genuine
 * assertion is still a kill.
 */
export const STARTUP_TEXT_AFTER_A_RESULT_OUTPUT: string = [
	'(fail) an earlier test [0.50ms]',
	'example ENOENT log',
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

/**
 * A child's output in which an EARLIER PASSING test printed a record that
 * reads like a startup failure, and then the named test failed with a
 * genuine assertion.
 */
export const STARTUP_TEXT_AFTER_A_PASSING_RESULT_OUTPUT: string = [
	'(pass) an earlier test [0.50ms]',
	'example ENOENT log',
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

export const INTERVENING_RECORD_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'error: an intermediate child record',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

export function STARTUP_MARKER_OUTPUT(marker: string): string {
	return [
		'error: expect(received).toBe(expected)',
		'',
		`Expected: ${marker}`,
		'Received: something else',
		'',
		'      at <anonymous>',
		`(fail) ${AGENTS_TEST} [0.50ms]`,
	].join('\n');
}

export const WITH_RECORD_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	// The child's own record, AFTER the header and BEFORE the result line.
	'Unhandled error between tests',
	`      at ${AGENTS_TEST}`,
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

export const WITHOUT_RECORD_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	`      at ${AGENTS_TEST}`,
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

export const RECORDS_OUTPUT: string[] = [
	'- Unhandled error between tests',
	'+ Unhandled error between tests',
	'timed out after 120000ms',
];

export const INNOCUOUS_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	'      at some/frame.ts:1:1',
	`      at ${AGENTS_TEST}`,
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');

export const GENUINE_OUTPUT: string = [
	'error: expect(received).toBe(expected)',
	'',
	'Expected: true',
	'Received: false',
	'',
	'      at <anonymous>',
	`(fail) ${AGENTS_TEST} [0.50ms]`,
].join('\n');
/** The synthetic output is NOT a scoped kill. */
export function expectNotAKill(output: string, message?: string): void {
	expect(
		isScopedKill({ status: 1, signal: null, error: null, output }, AGENTS_TEST),
		message,
	).toBe(false);
}

/** The synthetic output IS a scoped kill. */
export function expectAKill(output: string, message?: string): void {
	expect(
		isScopedKill({ status: 1, signal: null, error: null, output }, AGENTS_TEST),
		message,
	).toBe(true);
}
