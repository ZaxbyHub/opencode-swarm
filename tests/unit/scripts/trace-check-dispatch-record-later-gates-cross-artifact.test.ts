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
	test('post-4.5 malformed 08b record with disclosure fails phase 4.6', () => {
		const fixture = mappedReviewPassed45();
		mutateReviewer(fixture, (body) =>
			body.replace(
				record('swarm-reviewer', 'review-invocation'),
				`${record('swarm-reviewer', 'review-invocation')} trailing`,
			),
		);
		discloseReviewer(fixture);
		expectDispatchRejected(phase(fixture, '4.6'), 'implementation-review');
	}, 120_000);
	test('post-4.5 substituted 08b type without disclosure fails phase 4.6', () => {
		const fixture = mappedReviewPassed45();
		mutateReviewer(fixture, (body) =>
			body.replace(
				'subagent_type=swarm-reviewer',
				`subagent_type=${FALLBACK_TYPE}`,
			),
		);
		const result = phase(fixture, '4.6');
		expectDispatchRejected(result, 'implementation-review');
	}, 120_000);
});
