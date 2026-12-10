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

describe('gate-types line byte-level edges (whitespace and empty value)', () => {
	test.each([
		['a trailing space', `${HOST_TYPES} `],
		['a trailing tab', `${HOST_TYPES}\t`],
		['a tab separator', HOST_TYPES.replace(' final-critic', '\tfinal-critic')],
		['an empty value', 'gate-types:'],
	])(
		'gate-types with %s is malformed and fails closed',
		(_label, line) => {
			const fixture = makeTrace();
			addStateLine(fixture, line);
			writePlan(fixture, 'host-plan-critic', 'malformed-bytes');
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
