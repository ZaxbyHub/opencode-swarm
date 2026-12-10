import { afterEach, describe, expect, test } from 'bun:test';
import {
	addStateLine,
	cleanupFixtures,
	expectDispatchFailure,
	HOST_TYPES,
	makeTrace,
	runPhase,
	writePlan,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

describe('trace-check gate-types state line, malformed shapes', () => {
	test.each([
		[
			'an unknown gate',
			'gate-types: plan-critic=a reviewer=b implementation-review=c final-critic=d',
		],
		['a double space', HOST_TYPES.replace(' final-critic', '  final-critic')],
		['a repeated line', `${HOST_TYPES}\n${HOST_TYPES}`],
	])(
		'gate-types with %s fails phase 0 and the dispatch check',
		(_label, line) => {
			const fixture = makeTrace();
			addStateLine(fixture, line);
			writePlan(fixture, 'host-plan-critic', 'bad-gate-types');
			const zero = runPhase(fixture.repo, '0');
			expect(zero.code).toBe(1);
			expect(zero.out).toContain('FAIL state-gate-types');
			const three = runPhase(fixture.repo, '3');
			expectDispatchFailure(three, 'plan-critic');
			expect(three.out).toContain('gate-types is invalid');
		},
		120_000,
	);
});
