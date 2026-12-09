import { afterEach, describe, expect, test } from 'bun:test';
import {
	accepted,
	canonicalMkdtemp,
	cleanupFixtures,
	discloseReviewer,
	expectDispatchRejected,
	FALLBACK_TYPE,
	fs,
	makeLaterTrace,
	mappedReviewPassed45,
	mutateReviewer,
	path,
	phase,
	record,
	releaseReview,
	run,
	writePair,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

describe('release-review dispatch validation and compatibility', () => {
	test('valid non-empty disclosed fallback pair is accepted by release-review without PR body', () => {
		const fixture = makeLaterTrace();
		writePair(fixture, {
			reviewerType: FALLBACK_TYPE,
			reviewerId: 'review-fallback',
			reviewerDisclosure: 'Reviewer dispatch failed.',
			criticType: FALLBACK_TYPE,
			criticId: 'critic-fallback',
			criticDisclosure: 'Critic dispatch failed.',
		});
		const result = releaseReview(fixture);
		accepted(result, 'OK dispatch-distinct');
		expect(result.out).toContain('WARN dispatch-same-type-fallback');
	}, 120_000);
});

describe('dispatch invocation distinctness and fallback warnings', () => {
	test('rejects reused invocation id in release-review without PR body', () => {
		const fixture = makeLaterTrace();
		writePair(fixture, { criticId: 'review-invocation' });
		const result = releaseReview(fixture);
		expectDispatchRejected(result, 'final-critic');
		expect(result.out).toContain('dispatch-distinct');
	}, 120_000);

	test('post-4.5 removed 08b record with a valid disclosure fails release-review without PR body', () => {
		const fixture = mappedReviewPassed45();
		mutateReviewer(fixture, (body) =>
			body.replace(`${record('swarm-reviewer', 'review-invocation')}\n`, ''),
		);
		discloseReviewer(fixture);
		expectDispatchRejected(releaseReview(fixture), 'implementation-review');
	}, 120_000);

	test('refuses a junctioned 09 artifact outside the trace root', () => {
		const fixture = makeLaterTrace();
		writePair(fixture);
		const outside = canonicalMkdtemp('dispatch-final-outside-');

		const junction = path.join(fixture.trace, '09-final-critic.md');
		fs.rmSync(junction);
		fs.symlinkSync(outside, junction, 'junction');
		const result = releaseReview(fixture);
		expect(result.code).toBe(2);
		expect(result.err).toContain('refusing symlinked trace component');
	}, 120_000);

	test('3.0.0 passes phases 0, 3, 4.5 and 4.6 with dispatch warnings', () => {
		const fixture = makeLaterTrace('3.0.0');
		writePair(fixture, {
			reviewerType: 'general-purpose',
			criticType: 'general-purpose',
		});
		fs.writeFileSync(
			path.join(fixture.trace, '06-critic-review.md'),
			`## Candidate Fixes\nx\n## Selected Fix\nx\n## Impact Analysis\nx\n## Anticipated Defect-Class Sweep (Phase 4.2)\nx\n## Reviewed SHA / diff hash\nreviewed-commit: ${fixture.head}\ntree-id: ${fixture.tree}\n${record('swarm-plan-critic', 'plan-invocation')}\n## Round 1\nreview\n## Verdict\nAPPROVE\n## Check replay\nchecks replayed\n`,
		);
		for (const gate of ['0', '3', '4.5', '4.6'] as const) {
			const result = run(fixture.repo, 'phase', gate, '--slug', 'issue-1');
			expect(result.code, `${gate}: ${result.out}`).toBe(0);
			if (gate !== '0') {
				expect(result.out).toContain(
					'WARN dispatch-record: not enforced (protocol 3.0.0)',
				);
			}
		}
	}, 120_000);
});
