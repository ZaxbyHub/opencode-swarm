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
	test('rejects an empty invocation id even with disclosure', () => {
		const fixture = makeTrace();
		writePlan(fixture, FALLBACK_TYPE, 'empty-id', {
			disclosure: 'Fallback dispatch was required.',
		});
		const file = path.join(fixture.trace, '06-critic-review.md');
		fs.writeFileSync(
			file,
			fs
				.readFileSync(file, 'utf8')
				.replace('invocation=empty-id', 'invocation='),
		);
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('rejects malformed trailing record fields with disclosure', () => {
		const fixture = makeTrace();
		writePlan(fixture, FALLBACK_TYPE, 'malformed', {
			disclosure: 'Fallback dispatch was required.',
		});
		const file = path.join(fixture.trace, '06-critic-review.md');
		mutatePlan(
			fixture,
			dispatch(FALLBACK_TYPE, 'malformed'),
			`${dispatch(FALLBACK_TYPE, 'malformed')} extra`,
		);

		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('rejects a duplicate record with disclosure', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'duplicate', {
			disclosure: 'Fallback dispatch was required.',
		});
		const file = path.join(fixture.trace, '06-critic-review.md');
		fs.writeFileSync(
			file,
			fs
				.readFileSync(file, 'utf8')
				.replace(
					'## Check replay',
					`${dispatch('swarm-plan-critic', 'duplicate')}\n## Check replay`,
				),
		);
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('rejects a dispatch line elsewhere in the artifact alongside a valid record', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'valid');
		const file = path.join(fixture.trace, '06-critic-review.md');
		fs.writeFileSync(
			file,
			fs
				.readFileSync(file, 'utf8')
				.replace(
					'## Check replay',
					`${dispatch('example', 'second')}\n## Check replay`,
				),
		);
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);

	test('does not parse a real record placed inside a fenced block', () => {
		const fixture = makeTrace();
		writePlan(fixture, 'swarm-plan-critic', 'fenced', { record: 'fenced' });
		expectDispatchFailure(runPhase(fixture.repo, '3'), 'plan-critic');
	}, 120_000);
});
