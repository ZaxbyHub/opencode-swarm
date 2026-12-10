import { afterEach, describe, expect, test } from 'bun:test';
import {
	accepted,
	addStateLine,
	cleanupFixtures,
	diag,
	gateTypesBinding,
	HOST_TYPES,
	makeTrace,
	mutatePlan,
	runPhase,
	writePlan,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

// Shape rules for the 06 gate-types binding line: exactly one, unfenced, in
// the Reviewed section, and either `absent` or a well-formed value.
describe('trace-check gate-types binding line shape', () => {
	function hostPlan() {
		const fixture = makeTrace();
		addStateLine(fixture, HOST_TYPES);
		writePlan(fixture, 'host-plan-critic', 'binding-shape');
		return fixture;
	}

	test('a CRLF 06 artifact with an indented binding passes', () => {
		const fixture = makeTrace();
		addStateLine(fixture, HOST_TYPES);
		writePlan(fixture, 'host-plan-critic', 'crlf-binding', { crlf: true });
		mutatePlan(fixture, 'gate-types:', '  gate-types:');
		accepted(runPhase(fixture.repo, '3'), 'OK gate-types-binding');
	}, 120_000);

	test.each([
		[
			'only inside a fence',
			(binding: string) => `\`\`\`text\n${binding}\n\`\`\``,
		],
		[
			'duplicated in the Reviewed section',
			(binding: string) => `${binding}\n${binding}`,
		],
		[
			'repeated outside the Reviewed section',
			(binding: string) => `${binding}\n## Notes\n${binding}`,
		],
	])(
		'a binding %s fails phase 3',
		(_label, change) => {
			const fixture = hostPlan();
			const binding = gateTypesBinding(fixture);
			mutatePlan(fixture, binding, change(binding));
			const result = runPhase(fixture.repo, '3');
			expect(result.code, diag(result)).toBe(1);
			expect(result.out, diag(result)).toContain('FAIL gate-types-binding');
		},
		120_000,
	);

	test('a malformed binding fails without echoing its bytes', () => {
		const fixture = hostPlan();
		mutatePlan(fixture, '=host-critic\n', '=host-critic\u001b[2J\n');
		const result = runPhase(fixture.repo, '3');
		expect(result.code, diag(result)).toBe(1);
		expect(result.out, diag(result)).toContain(
			'FAIL gate-types-binding: the 06-critic-review.md gate-types binding must be the state.md gate-types value or absent',
		);
		expect(result.out, diag(result)).not.toContain('\u001b');
	}, 120_000);
});
