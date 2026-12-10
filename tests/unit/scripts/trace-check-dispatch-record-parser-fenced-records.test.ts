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
	test('ignores a fenced example record rather than counting it as a duplicate', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'actual');
		const file = path.join(fixture.trace, '06-critic-review.md');
		fs.writeFileSync(
			file,
			fs
				.readFileSync(file, 'utf8')
				.replace(
					'## Check replay',
					'```text\ndispatch: subagent_type=example invocation=not-a-record\n```\n## Check replay',
				),
		);
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
	}, 120_000);

	test('does not treat a fenced fake disclosure heading as disclosure', () => {
		const fixture = makeTrace();
		writePlan(fixture, FALLBACK_TYPE, 'fake-heading');
		const file = path.join(fixture.trace, '06-critic-review.md');
		fs.writeFileSync(
			file,
			fs
				.readFileSync(file, 'utf8')
				.replace(
					'## Check replay',
					'```markdown\n## Delegation failure\n```\n## Check replay',
				),
		);
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('an empty fenced disclosure is not evidence for a fallback type', () => {
		const fixture = makeTrace();
		writePlan(fixture, FALLBACK_TYPE, 'empty-disclosure', {
			disclosure: ' \t ',
		});
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('accepts CRLF on a dispatch record', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'crlf-record', { crlf: true });
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
	}, 120_000);

	test('accepts a dispatch record on the final line without a newline', () => {
		const fixture = makeTrace();
		const file = path.join(fixture.trace, '06-critic-review.md');
		fs.writeFileSync(
			file,
			`## Round 1
First review
## Verdict
APPROVE
## Check replay
checks replayed
## Reviewed SHA / diff hash
reviewed-commit: ${fixture.head}
tree-id: ${fixture.tree}
gate-types: absent
${dispatch('swarm-plan-critic', 'no-final-newline')}`,
		);
		expect(fs.readFileSync(file, 'utf8').endsWith('\n')).toBe(false);
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
	}, 120_000);
});
