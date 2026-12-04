import { afterEach, describe, expect, test } from 'bun:test';
import {
	accepted,
	canonicalMkdtemp,
	cleanupFixtures,
	discloseReviewer,
	expectDispatchRejected,
	fs,
	makeLaterTrace,
	mappedReviewPassed45,
	mutateReviewer,
	path,
	phase,
	record,
	releaseReview,
	trackUnreadableArtifact,
	windowsAccount,
	writePair,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

describe('legacy protocol and ALREADY_FIXED release behavior', () => {
	test('valid mapped 08b is accepted by phase 4.5', () => {
		const fixture = makeLaterTrace();
		writePair(fixture);
		accepted(
			phase(fixture, '4.5'),
			'OK artifact-dispatch-implementation-review',
		);
	}, 120_000);
	test('rejects reused invocation id at phase 4.6', () => {
		const fixture = makeLaterTrace();
		writePair(fixture, { criticId: 'review-invocation' });
		expectDispatchRejected(phase(fixture, '4.6'), 'final-critic');
		expect(phase(fixture, '4.6').out).toContain('dispatch-distinct');
	}, 120_000);
	test('accepts one disclosed fallback paired with a mapped artifact without same-type warning', () => {
		const fixture = makeLaterTrace();
		writePair(fixture, {
			reviewerType: 'general-purpose',
			reviewerDisclosure: 'Reviewer role unavailable.',
		});
		const result = phase(fixture, '4.6');
		accepted(result, 'OK dispatch-distinct');
		expect(result.out).not.toContain('WARN dispatch-same-type-fallback');
	}, 120_000);
});
