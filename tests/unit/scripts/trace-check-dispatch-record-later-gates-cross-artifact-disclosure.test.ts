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
	phase,
	record,
	writePair,
} from './trace-check-dispatch-record-helpers';

afterEach(cleanupFixtures);

describe('dispatch cross-artifact path safety', () => {
	test('post-4.5 removed 08b record with a valid disclosure fails phase 4.6', () => {
		const fixture = mappedReviewPassed45();
		mutateReviewer(fixture, (body) =>
			body.replace(`${record('swarm-reviewer', 'review-invocation')}\n`, ''),
		);
		discloseReviewer(fixture);
		expectDispatchRejected(phase(fixture, '4.6'), 'implementation-review');
	}, 120_000);
	test('post-4.5 empty disclosed fallback alone fails phase 4.6', () => {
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
		expectDispatchRejected(phase(fixture, '4.6'), 'implementation-review');
	}, 120_000);
});
