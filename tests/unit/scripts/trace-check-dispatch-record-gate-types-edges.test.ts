import { afterEach, describe, expect, test } from 'bun:test';
import {
	addStateLine,
	cleanupFixtures,
	expectDispatchFailure,
	HOST_TYPES,
	makeTrace,
	runPhase,
	setStateBytes,
	writePlan,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

describe('gate-types line byte-level edges (CRLF, shape, deny-list)', () => {
	test('a CRLF-terminated gate-types line is honored, not read as a type ending in CR', () => {
		const fixture = makeTrace();
		addStateLine(fixture, `${HOST_TYPES}\r`);
		writePlan(fixture, 'host-plan-critic', 'crlf-line');
		const zero = runPhase(fixture.repo, '0');
		expect(zero.out).toContain('OK state-gate-types');
		const three = runPhase(fixture.repo, '3');
		expect(three.code, three.out).toBe(0);
		expect(three.out).toContain('OK artifact-dispatch-plan-critic');
	}, 120_000);

	test('a fully CRLF state.md still honors the override', () => {
		const fixture = makeTrace();
		addStateLine(fixture, HOST_TYPES);
		setStateBytes(fixture, (s) => s.replace(/\n/g, '\r\n'));
		writePlan(fixture, 'host-plan-critic', 'crlf-state');
		const three = runPhase(fixture.repo, '3');
		expect(three.code, three.out).toBe(0);
		expect(three.out).toContain('OK artifact-dispatch-plan-critic');
	}, 120_000);

	test.each([
		['a missing space after the colon', HOST_TYPES.replace(': ', ':')],
		['an empty type token', HOST_TYPES.replace('=host-critic', '=')],
		[
			'an uppercase gate key',
			HOST_TYPES.replace('plan-critic=', 'Plan-critic='),
		],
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

	test('a deny-listed type fails gate-types even when the dispatch record is disclosed', () => {
		const fixture = makeTrace();
		addStateLine(
			fixture,
			HOST_TYPES.replace('host-plan-critic', 'general-purpose'),
		);
		writePlan(fixture, 'host-critic', 'denied-mapping', {
			disclosure: 'Dispatch failed.',
		});
		const three = runPhase(fixture.repo, '3');
		expectDispatchFailure(three, 'plan-critic');
		expect(three.out).toContain('is on the gate-type deny-list');
	}, 120_000);
});
