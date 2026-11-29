/**
 * The kill criterion's REJECTION GUARDS, graded directly.
 *
 * A criterion is a set of guards, and every one of them must be pinned by a
 * control: removing a guard that no control covers leaves the suite green
 * while the criterion accepts something it must not.
 *
 * This file grades the guards over SYNTHETIC runs - the shape of the child's
 * output is constructed directly, so a guard can be exercised without
 * arranging a real child process to produce that shape. The live-child
 * probes, which run the pin for real, live in
 * `writing-tests-mock-restore-kill-criterion.test.ts`; the criterion and the
 * harness it runs on live in `tests/helpers/mock-restore-kill-criterion.ts`.
 */

import { describe, expect, test } from 'bun:test';
import {
	AGENTS_TEST,
	isScopedKill,
	type PinRun,
	resultLineFor,
} from '../../helpers/mock-restore-kill-criterion';

describe('every rejection guard of the kill criterion is load-bearing', () => {
	test('the exact-result matcher matches a name EXACTLY and nothing else', () => {
		// The matcher must find a result line by the test's name and by
		// nothing looser. A substring lookup would return a DIFFERENT test's
		// line, so the negative cases are as load-bearing as the positive
		// ones.
		const output = [
			`(pass) some suite > ${AGENTS_TEST} [0.50ms]`,
			`(fail) some suite > not ${AGENTS_TEST} (decoy) [0.50ms]`,
			`(fail) some suite > ${AGENTS_TEST} [0.50ms]`,
		].join('\n');

		// The exact name is found.
		expect(resultLineFor(output, '(pass)', AGENTS_TEST)).toContain('(pass)');
		expect(resultLineFor(output, '(fail)', AGENTS_TEST)).toContain('(fail)');

		// A name that merely CONTAINS the expected one is NOT found: the
		// decoy's own line names a different test.
		expect(
			resultLineFor(output, '(fail)', `not ${AGENTS_TEST} (decoy)`),
		).toContain('decoy');
		// And a name that is a PREFIX of another test's name is not found
		// under the shorter name.
		expect(resultLineFor(output, '(fail)', 'AGENTS.md invariant 7')).toBeNull();
		// A name that no result line carries at all is not found.
		expect(resultLineFor(output, '(fail)', 'a test that never ran')).toBeNull();
		// A marker that appears only in the DIAGNOSTIC text is not a result
		// line, so it is not found either.
		expect(
			resultLineFor(
				`error: expect(received).toBe(expected)\n${AGENTS_TEST}`,
				'(fail)',
				AGENTS_TEST,
			),
		).toBeNull();
	});

	test('an AMBIGUOUS duplicate result line is not a kill', () => {
		// Two result lines naming the same test are ambiguous: which of them
		// the diagnostic belongs to is not decidable, so the output is not
		// credited.
		const output = [
			'error: expect(received).toBe(expected)',
			'',
			'Expected: true',
			'Received: false',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
			`(fail) ${AGENTS_TEST} [0.60ms]`,
		].join('\n');

		expect(
			isScopedKill(
				{ status: 1, signal: null, error: null, output },
				AGENTS_TEST,
			),
		).toBe(false);
	});

	test('a startup marker quoted by an ASSERTION does not reject the kill', () => {
		// The words "Cannot find module" and "ENOENT" are only a STARTUP
		// failure when the child printed them BEFORE any test ran. An
		// assertion whose expected value quotes them is a genuine kill.
		for (const marker of ['Cannot find module', 'ENOENT']) {
			const output = [
				'error: expect(received).toBe(expected)',
				'',
				`Expected: ${marker}`,
				'Received: something else',
				'',
				'      at <anonymous>',
				`(fail) ${AGENTS_TEST} [0.50ms]`,
			].join('\n');

			expect(
				isScopedKill(
					{ status: 1, signal: null, error: null, output },
					AGENTS_TEST,
				),
				`an assertion quoting ${marker} must still be a kill`,
			).toBe(true);
		}
	});

	test('a TIMEOUT quoted by an ASSERTION does not reject the kill', () => {
		// The same rule for the timeout markers: "timed out" in the CHILD's own
		// records means the child timed out, but the same words inside an
		// assertion's expected value are just the assertion's text.
		const output = [
			'error: expect(received).toBe(expected)',
			'',
			'Expected: timed out after 5000ms',
			'Received: something else',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');

		expect(
			isScopedKill(
				{ status: 1, signal: null, error: null, output },
				AGENTS_TEST,
			),
			'an assertion quoting "timed out" must still be a kill',
		).toBe(true);
	});

	test('a diagnostic pair AFTER the stack frame is not the diagnostic', () => {
		// The lines after the diagnostic block are the stack trace. A COMPLETE
		// pair printed there - each token on its OWN line, so the anchored
		// patterns would match it - is still not this test's diagnostic. The
		// earlier fixture quoted the tokens INSIDE a frame, where they never
		// began a line and so could not be matched at all; it proved nothing
		// about where the scan stops.
		const output = [
			'error: expect(received).toBe(expected)',
			'',
			'      at <anonymous>',
			'Expected: true',
			'Received: false',
			`      at ${AGENTS_TEST}`,
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');

		expect(
			isScopedKill(
				{ status: 1, signal: null, error: null, output },
				AGENTS_TEST,
			),
		).toBe(false);
	});

	test('a diagnostic pair BEFORE the stack frame IS the diagnostic', () => {
		// The positive control for the same rule: the pair in its proper place
		// - right after the header and its blank line - counts.
		const output = [
			'error: expect(received).toBe(expected)',
			'',
			'Expected: true',
			'Received: false',
			'',
			'      at <anonymous>',
			`      at ${AGENTS_TEST}`,
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');

		expect(
			isScopedKill(
				{ status: 1, signal: null, error: null, output },
				AGENTS_TEST,
			),
		).toBe(true);
	});

	test('a LATE unhandled error between tests is not a kill', () => {
		// The child's own records - not the expected test's diagnostic - carry
		// the process-failure phrases. A record printed AFTER the failing test
		// still means the program broke, so it must be read from the child's
		// records rather than from the startup region alone.
		const output = [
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

		expect(
			isScopedKill(
				{ status: 1, signal: null, error: null, output },
				AGENTS_TEST,
			),
		).toBe(false);
	});

	test('each rejection guard is load-bearing, and the genuine assertion is a kill', () => {
		// Every guard in the criterion must be pinned by a control, or removing
		// it would leave the suite green.
		const GENUINE = [
			'error: expect(received).toBe(expected)',
			'',
			'Expected: true',
			'Received: false',
			'',
			'      at <anonymous>',
			`(fail) ${AGENTS_TEST} [0.50ms]`,
		].join('\n');

		const base = { status: 1, signal: null, error: null };

		// The positive control: a genuine assertion failure in the expected test.
		expect(isScopedKill({ ...base, output: GENUINE }, AGENTS_TEST)).toBe(true);

		const REJECTIONS: [string, Partial<PinRun>][] = [
			['a timeout', { output: `timed out after 120000ms\n${GENUINE}` }],
			['a per-test timeout', { output: `timeout of 5000ms\n${GENUINE}` }],
			['a termination signal', { signal: 'SIGTERM', output: GENUINE }],
			['a spawn error', { error: 'spawnSync ETIMEDOUT', output: GENUINE }],
			['a null status', { status: null, output: GENUINE }],
			['a zero status', { status: 0, output: GENUINE }],
			[
				'an import failure',
				{ output: `Cannot find module '../../helpers/x'\n${GENUINE}` },
			],
			[
				'a missing package',
				{ output: `Cannot find package 'proper-lockfile'\n${GENUINE}` },
			],
			[
				'no matching test files',
				{ output: `did not match any test files\n${GENUINE}` },
			],
			['a missing file', { output: `ENOENT\n${GENUINE}` }],
			[
				'a broken program',
				{ output: `Unhandled error between tests\n${GENUINE}` },
			],
			[
				'an unexpected error',
				{ output: `error: Unexpected token\n${GENUINE}` },
			],
			['a syntax error', { output: `SyntaxError\n${GENUINE}` }],
		];

		for (const [label, patch] of REJECTIONS) {
			expect(
				isScopedKill({ ...base, ...patch } as PinRun, AGENTS_TEST),
				`${label} must not be a kill`,
			).toBe(false);
		}
	});
});
