import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	accepted,
	addStateLine,
	cleanupFixtures,
	diag,
	HOST_TYPES,
	makeLaterTrace,
	phase,
	releaseReview,
	setStateBytes,
	writePair,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

const HOST_PAIR = {
	reviewerType: 'host-reviewer',
	criticType: 'host-critic',
};

const DEFAULT_EQUIVALENT =
	'gate-types: plan-critic=swarm-plan-critic implementation-review=swarm-reviewer final-critic=swarm-critic';

function expectBindingFailure(
	result: ReturnType<typeof phase>,
	message: string,
): void {
	expect(result.code, diag(result)).toBe(1);
	expect(result.out, diag(result)).toContain(
		`FAIL gate-types-binding: ${message}`,
	);
	expect(result.out, diag(result)).not.toContain('FAIL artifact-dispatch');
}

// The binding compares the Phase 3 record with the CURRENT state.md, so each
// later gate must notice state.md-only drift, with no record re-typing.
describe('trace-check gate-types binding: state.md drift after phase 3', () => {
	test('editing one mapped type in state.md alone fails 4.5, 4.6, release-review', () => {
		const fixture = makeLaterTrace();
		addStateLine(fixture, HOST_TYPES);
		writePair(fixture, HOST_PAIR);
		accepted(phase(fixture, '4.5'), 'OK gate-types-binding');
		// plan-critic is not dispatch-checked at later gates, so only the
		// binding can notice this edit.
		setStateBytes(fixture, (s) =>
			s.replace(
				'plan-critic=host-plan-critic',
				'plan-critic=other-plan-critic',
			),
		);
		for (const result of [
			phase(fixture, '4.5'),
			phase(fixture, '4.6'),
			releaseReview(fixture),
		]) {
			expectBindingFailure(
				result,
				'state.md gate-types (plan-critic=other-plan-critic',
			);
		}
	}, 120_000);

	test('an absent binding fails when state.md gains the default-equivalent line', () => {
		const fixture = makeLaterTrace();
		writePair(fixture);
		accepted(phase(fixture, '4.5'), 'OK gate-types-binding');
		addStateLine(fixture, DEFAULT_EQUIVALENT);
		// Every gate still maps to its default type, so only the verbatim
		// comparison separates the record `absent` from the new line.
		expectBindingFailure(
			phase(fixture, '4.5'),
			`state.md gate-types (${DEFAULT_EQUIVALENT.slice('gate-types: '.length)}) differs from the Phase 3 binding in 06-critic-review.md (absent)`,
		);
	}, 120_000);

	test('a recorded value fails when state.md later drops its gate-types line', () => {
		const fixture = makeLaterTrace();
		addStateLine(fixture, HOST_TYPES);
		writePair(fixture, HOST_PAIR);
		accepted(phase(fixture, '4.5'), 'OK gate-types-binding');
		setStateBytes(fixture, (s) => s.replace(`${HOST_TYPES}\n`, ''));
		// The reviewer record now names a substitute, so a dispatch failure may
		// accompany it; the binding verdict is what is asserted here.
		const result = phase(fixture, '4.5');
		expect(result.code, diag(result)).toBe(1);
		expect(result.out, diag(result)).toContain(
			'FAIL gate-types-binding: state.md gate-types (absent) differs from the Phase 3 binding in 06-critic-review.md (plan-critic=host-plan-critic',
		);
	}, 120_000);

	test('an invalid state.md gate-types fails the binding with its reason', () => {
		const fixture = makeLaterTrace();
		writePair(fixture);
		addStateLine(
			fixture,
			'gate-types: plan-critic=general implementation-review=x final-critic=y',
		);
		const result = phase(fixture, '4.5');
		expect(result.code, diag(result)).toBe(1);
		expect(result.out, diag(result)).toContain(
			'FAIL gate-types-binding: state.md gate-types is invalid: plan-critic=general is on the gate-type deny-list',
		);
	}, 120_000);
});

describe('trace-check gate-types binding: unusable 06-critic-review.md at later gates', () => {
	test('a header-only Reviewed section has no binding and fails 4.5', () => {
		const fixture = makeLaterTrace();
		writePair(fixture);
		fs.writeFileSync(
			path.join(fixture.trace, '06-critic-review.md'),
			'## Reviewed SHA / diff hash\n',
		);
		expectBindingFailure(
			phase(fixture, '4.5'),
			'expected exactly one unfenced gate-types line, in the Reviewed section of 06-critic-review.md',
		);
	}, 120_000);

	test('a missing 06-critic-review.md fails 4.6 as unsafe', () => {
		const fixture = makeLaterTrace();
		writePair(fixture);
		fs.rmSync(path.join(fixture.trace, '06-critic-review.md'));
		expectBindingFailure(
			phase(fixture, '4.6'),
			'06-critic-review.md is missing or unsafe, so the Phase 3 gate-types binding cannot be checked',
		);
	}, 120_000);
});
