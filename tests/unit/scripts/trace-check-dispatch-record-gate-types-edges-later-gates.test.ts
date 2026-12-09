import { afterEach, describe, expect, test } from 'bun:test';
import {
	accepted,
	addStateLine,
	cleanupFixtures,
	expectDispatchRejected,
	HOST_TYPES,
	makeLaterTrace,
	makeTrace,
	phase,
	runPhase,
	writePair,
	writePlan,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

describe('3.0.0 traces are untouched by gate-type enforcement', () => {
	test('a deny-listed plan-critic record passes phase 3 under 3.0.0', () => {
		const fixture = makeTrace('3.0.0');
		writePlan(fixture, 'general-purpose', 'legacy-deny');
		const three = runPhase(fixture.repo, '3');
		expect(three.code, three.out).toBe(0);
		expect(three.out).toContain(
			'WARN dispatch-record: not enforced (protocol 3.0.0)',
		);
		expect(three.out).not.toContain('FAIL artifact-dispatch');
	}, 120_000);

	test('a malformed gate-types line does not fail phase 3 under 3.0.0', () => {
		const fixture = makeTrace('3.0.0');
		addStateLine(fixture, 'gate-types: plan-critic=Explore');
		writePlan(fixture, 'Explore', 'legacy-malformed');
		const three = runPhase(fixture.repo, '3');
		expect(three.code, three.out).toBe(0);
		expect(three.out).not.toContain('gate-types is invalid');
	}, 120_000);
});

describe('later gates honor a gate-types override', () => {
	function hostLater() {
		const fixture = makeLaterTrace();
		addStateLine(fixture, HOST_TYPES);
		return fixture;
	}

	test('host-mapped reviewer and critic pass without disclosure and stay distinct', () => {
		const fixture = hostLater();
		writePair(fixture, {
			reviewerType: 'host-reviewer',
			criticType: 'host-critic',
		});
		accepted(phase(fixture, '4.6'), 'OK dispatch-distinct');
	}, 120_000);

	test('the ZCode default reviewer type is a substitute under an override and needs a disclosure', () => {
		const fixture = hostLater();
		writePair(fixture, {
			reviewerType: 'swarm-reviewer',
			criticType: 'host-critic',
		});
		expectDispatchRejected(phase(fixture, '4.5'), 'implementation-review');
	}, 120_000);

	test('a reused invocation id is still rejected under an override', () => {
		const fixture = hostLater();
		writePair(fixture, {
			reviewerType: 'host-reviewer',
			criticType: 'host-critic',
			criticId: 'review-invocation',
		});
		const result = phase(fixture, '4.6');
		expect(result.code, result.out).toBe(1);
		expect(result.out).toContain('FAIL dispatch-distinct');
		expect(result.out).not.toContain('OK dispatch-distinct');
	}, 120_000);

	test('the same-type fallback warning compares against the overridden types', () => {
		const fixture = hostLater();
		// Both records carry the ZCode default reviewer type. Under the override
		// neither is its gate's mapped type, so both are disclosed fallbacks.
		writePair(fixture, {
			reviewerType: 'swarm-reviewer',
			reviewerDisclosure: 'Reviewer unavailable.',
			criticType: 'swarm-reviewer',
			criticDisclosure: 'Critic unavailable.',
		});
		const result = phase(fixture, '4.6');
		accepted(result, 'OK dispatch-distinct');
		expect(result.out).toContain('WARN dispatch-same-type-fallback');
	}, 120_000);
});
