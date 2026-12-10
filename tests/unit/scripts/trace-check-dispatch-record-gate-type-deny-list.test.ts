import { afterEach, describe, expect, test } from 'bun:test';
import {
	cleanupFixtures,
	expectDispatchFailure,
	makeTrace,
	runPhase,
	writePlan,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

const DENY_LIST = ['general', 'general-purpose', 'explore', 'Explore'];

describe('trace-check gate-type deny-list and disclosed substitutes', () => {
	test.each(DENY_LIST)('%s is rejected even with a disclosure', (type) => {
		const fixture = makeTrace();
		writePlan(fixture, type, 'denied', { disclosure: 'Dispatch failed.' });
		const result = runPhase(fixture.repo, '3');
		expectDispatchFailure(result, 'plan-critic');
		expect(result.out).toContain('is on the gate-type deny-list');
	}, 120_000);

	test('a type that only differs in case from a deny-listed one is a substitute', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'General-Purpose', 'case', {
			disclosure: 'Dispatch failed.',
		});
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
	}, 120_000);
});
