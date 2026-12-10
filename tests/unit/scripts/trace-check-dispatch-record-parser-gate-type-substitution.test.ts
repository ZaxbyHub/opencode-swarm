import { afterEach, describe, expect, test } from 'bun:test';
import {
	cleanupFixtures,
	expectDispatchFailure,
	makeTrace,
	runPhase,
	writePlan,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

describe('trace-check dispatch record gate-type substitution', () => {
	test('another gate type substituted with a disclosure is accepted', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-critic', 'wrong-type', {
			disclosure: 'Dispatch failed.',
		});
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
		expect(result.out).toContain('OK artifact-dispatch-plan-critic');
	}, 120_000);

	test('another gate type substituted without a disclosure is rejected', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-critic', 'wrong-type');
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('general-purpose with a non-empty disclosure is deny-listed', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'general-purpose', 'fallback', {
			disclosure: 'Dispatch failed.',
		});
		const result = runPhase(fixture.repo, '3');
		expectDispatchFailure(result, 'plan-critic');
		expect(result.out).toContain('is on the gate-type deny-list');
	}, 120_000);
});
