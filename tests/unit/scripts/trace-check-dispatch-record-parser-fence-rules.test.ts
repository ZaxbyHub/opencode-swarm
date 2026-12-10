import { afterEach, describe, expect, test } from 'bun:test';
import {
	cleanupFixtures,
	dispatch,
	expectDispatchFailure,
	makeTrace,
	mutatePlan,
	runPhase,
	writePlan,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

const LINE = dispatch('swarm-plan-critic', 'fence-rules');

function planWith(change: (fixtureLine: string) => string) {
	const fixture = makeTrace();
	writePlan(fixture, 'swarm-plan-critic', 'fence-rules');
	mutatePlan(fixture, LINE, change(LINE));
	return fixture;
}

describe('trace-check dispatch record CommonMark fence rules', () => {
	test('a backtick opener whose info string contains a backtick is not a fence', () => {
		const fixture = planWith((line) => `\`\`\` a\`b\n${line}`);
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
	}, 120_000);

	test('an opener indented four spaces is not a fence', () => {
		const fixture = planWith((line) => `    \`\`\`text\n${line}`);
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
	}, 120_000);

	test('an opener preceded by a tab is not a fence', () => {
		const fixture = planWith((line) => `\t\`\`\`text\n${line}`);
		const result = runPhase(fixture.repo, '3');
		expect(result.code, result.out).toBe(0);
	}, 120_000);

	test('a closer indented four spaces does not end the fence', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'fence-rules', {
			record: 'fenced',
		});
		mutatePlan(fixture, '```text\n', '```text\n    ```\n');
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('an indented duplicate dispatch line breaks the exactly-one rule', () => {
		const fixture = planWith(
			(line) => `${line}\n    ${dispatch('swarm-plan-critic', 'indented-dup')}`,
		);
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);
});
