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
} from '../../helpers/mock-restore-kill-criterion';

describe('every rejection guard of the kill criterion is load-bearing', () => {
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
