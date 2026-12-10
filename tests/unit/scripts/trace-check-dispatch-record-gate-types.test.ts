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

describe('trace-check gate-types state line', () => {
	test('absent gate-types maps plan-critic to the ZCode default type', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'default-type');
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
		expect(result.out).toContain('OK artifact-dispatch-plan-critic');
	}, 120_000);

	test('a gate-types override is honored without a disclosure', () => {
		const fixture = makeTrace();
		addStateLine(fixture, HOST_TYPES);
		writePlan(fixture, 'host-plan-critic', 'host-type');
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
		expect(result.out).toContain('OK artifact-dispatch-plan-critic');
		expect(runPhase(fixture.repo, '0').out).toContain('OK state-gate-types');
	}, 120_000);

	test('a gate-types override replaces the ZCode default mapping', () => {
		const fixture = makeTrace();
		addStateLine(fixture, HOST_TYPES);
		writePlan(fixture, 'swarm-plan-critic', 'stale-default');
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test.each([
		['a deny-listed type', `${HOST_TYPES.replace('host-reviewer', 'Explore')}`],
		['a missing gate', 'gate-types: plan-critic=a implementation-review=b'],
		[
			'a repeated gate',
			'gate-types: plan-critic=a plan-critic=b implementation-review=c final-critic=d',
		],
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
