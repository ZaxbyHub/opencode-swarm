import { afterEach, describe, expect, test } from 'bun:test';
import {
	cleanupFixtures,
	dispatch,
	expectDispatchFailure,
	FALLBACK_TYPE,
	fs,
	makeTrace,
	mutatePlan,
	path,
	runPhase,
	writePlan,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

describe('trace-check dispatch record parser and phase 3', () => {
	test('accepts the mapped plan-critic type and a valid invocation id', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'agent_3-uuid');
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
		expect(result.out).toContain('OK artifact-dispatch-plan-critic');
	}, 120_000);

	test('rejects a substituted type without a delegation disclosure', () => {
		const fixture = makeTrace();
		writePlan(fixture, FALLBACK_TYPE, 'agent_1');
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('accepts a substituted type with non-empty fenced disclosure content', () => {
		const fixture = makeTrace();
		writePlan(fixture, FALLBACK_TYPE, 'agent_2', {
			disclosure: 'The requested agent was unavailable.',
		});
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
		expect(result.out).toContain('OK artifact-dispatch-plan-critic');
	}, 120_000);

	test('rejects a missing record even when disclosure is present', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'unused', {
			record: 'missing',
			disclosure: 'The requested agent was unavailable.',
		});
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('rejects a record misplaced outside Reviewed even when disclosure is present', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'misplaced', {
			record: 'outside',
			disclosure: 'The requested agent was unavailable.',
		});
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('rejects an empty type with no disclosure', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'empty-type');
		const file = path.join(fixture.trace, '06-critic-review.md');
		mutatePlan(
			fixture,
			dispatch('swarm-plan-critic', 'empty-type'),
			'dispatch: subagent_type= invocation=empty-type',
		);

		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);
});
