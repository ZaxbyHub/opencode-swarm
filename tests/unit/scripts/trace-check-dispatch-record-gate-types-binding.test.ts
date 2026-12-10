import { afterEach, describe, expect, test } from 'bun:test';
import {
	accepted,
	addStateLine,
	cleanupFixtures,
	diag,
	HOST_TYPES,
	makeLaterTrace,
	makeTrace,
	phase,
	releaseReview,
	runPhase,
	writePair,
	writePlan,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

// The Phase 3 gate-types binding: 06-critic-review.md records the state.md
// gate-types value (or `absent`), and every later gate compares the two.
describe('trace-check gate-types binding (06-critic-review.md)', () => {
	test('phase 3 records an absent binding and passes', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'absent-binding');
		accepted(runPhase(fixture.repo, '3'), 'OK gate-types-binding');
	}, 120_000);

	test('phase 3 fails when 06 has no gate-types binding line', () => {
		const fixture = makeTrace();
		addStateLine(fixture, HOST_TYPES);
		writePlan(fixture, 'host-plan-critic', 'no-binding', { binding: null });
		const result = runPhase(fixture.repo, '3');
		expect(result.code, diag(result)).toBe(1);
		expect(result.out, diag(result)).toContain('FAIL gate-types-binding');
		expect(result.out, diag(result)).toContain(
			'OK artifact-dispatch-plan-critic',
		);
	}, 120_000);

	test('phase 3 fails when the binding differs from state.md', () => {
		const fixture = makeTrace();
		addStateLine(fixture, HOST_TYPES);
		writePlan(fixture, 'host-plan-critic', 'stale-binding', {
			binding: 'gate-types: absent',
		});
		const result = runPhase(fixture.repo, '3');
		expect(result.code, diag(result)).toBe(1);
		expect(result.out, diag(result)).toContain(
			'FAIL gate-types-binding: state.md gate-types (plan-critic=host-plan-critic',
		);
	}, 120_000);

	test('gate-types added after phase 3 fails 4.5, 4.6, and release-review', () => {
		const fixture = makeLaterTrace();
		writePair(fixture);
		accepted(phase(fixture, '4.6'), 'OK gate-types-binding');
		// The late edit re-maps both later gates so their records need no
		// disclosure: the dispatch checks pass and only the binding catches it.
		addStateLine(fixture, HOST_TYPES);
		writePair(fixture, {
			reviewerType: 'host-reviewer',
			criticType: 'host-critic',
		});
		for (const result of [
			phase(fixture, '4.5'),
			phase(fixture, '4.6'),
			releaseReview(fixture),
		]) {
			expect(result.code, diag(result)).toBe(1);
			expect(result.out, diag(result)).toContain('FAIL gate-types-binding');
			expect(result.out, diag(result)).not.toContain('FAIL artifact-dispatch');
		}
	}, 120_000);

	test('3.0.0 traces skip the binding', () => {
		const fixture = makeTrace('3.0.0');
		addStateLine(fixture, HOST_TYPES);
		writePlan(fixture, 'host-plan-critic', 'legacy-binding', {
			binding: null,
		});
		const result = runPhase(fixture.repo, '3');
		expect(result.code, diag(result)).toBe(0);
		expect(result.out, diag(result)).not.toContain('gate-types-binding');
	}, 120_000);

	test('phase 0 warns when implementation-review and final-critic share a type', () => {
		const fixture = makeTrace();
		addStateLine(
			fixture,
			HOST_TYPES.replace(
				'final-critic=host-critic',
				'final-critic=host-reviewer',
			),
		);
		const same = runPhase(fixture.repo, '0');
		expect(same.out, diag(same)).toContain('OK state-gate-types');
		expect(same.out, diag(same)).toContain(
			'WARN gate-types-same-type: implementation-review and final-critic both map to host-reviewer',
		);
		const distinct = makeTrace();
		addStateLine(distinct, HOST_TYPES);
		const other = runPhase(distinct.repo, '0');
		expect(other.out, diag(other)).toContain('OK state-gate-types');
		expect(other.out, diag(other)).not.toContain('gate-types-same-type');
	}, 120_000);
});
