import { afterEach, describe, expect, test } from 'bun:test';
import {
	accepted,
	cleanupFixtures,
	discloseReviewer,
	expectDispatchRejected,
	FALLBACK_TYPE,
	makeLaterTrace,
	mappedReviewPassed45,
	mutateReviewer,
	path,
	phase,
	record,
	releaseReview,
	writePair,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

describe('dispatch invocation distinctness and fallback warnings', () => {
	test('post-4.5 substituted 08b type without disclosure fails release-review without PR body', () => {
		const fixture = mappedReviewPassed45();
		mutateReviewer(fixture, (body) =>
			body.replace(
				'subagent_type=swarm-reviewer',
				`subagent_type=${FALLBACK_TYPE}`,
			),
		);
		expectDispatchRejected(releaseReview(fixture), 'implementation-review');
	}, 120_000);

	test('valid mapped pair is accepted by release-review without PR body', () => {
		const fixture = makeLaterTrace();
		writePair(fixture);
		accepted(releaseReview(fixture), 'OK dispatch-distinct');
	}, 120_000);

	test('ALREADY_FIXED release-review keeps its no-body base subset', () => {
		const fixture = makeLaterTrace('3.1.0', 'ALREADY_FIXED');
		const result = releaseReview(fixture);
		expect(result.code, result.out).toBe(0);
		expect(result.out).not.toContain('artifact-dispatch');
		expect(result.out).not.toContain('dispatch-distinct');
	}, 120_000);

	test('post-4.5 empty disclosed fallback alone fails release-review without PR body', () => {
		const fixture = makeLaterTrace();
		writePair(fixture, {
			reviewerType: FALLBACK_TYPE,
			reviewerDisclosure: 'Fallback dispatch failed.',
		});
		const initial = phase(fixture, '4.5');
		accepted(initial, 'OK artifact-dispatch-implementation-review');
		mutateReviewer(fixture, (body) =>
			body.replace('Fallback dispatch failed.', '   '),
		);
		expectDispatchRejected(releaseReview(fixture), 'implementation-review');
	}, 120_000);

	test('post-4.5 malformed 08b record with disclosure fails release-review without PR body', () => {
		const fixture = mappedReviewPassed45();
		mutateReviewer(fixture, (body) =>
			body.replace(
				record('swarm-reviewer', 'review-invocation'),
				`${record('swarm-reviewer', 'review-invocation')} trailing`,
			),
		);
		discloseReviewer(fixture);
		expectDispatchRejected(releaseReview(fixture), 'implementation-review');
	}, 120_000);
});
