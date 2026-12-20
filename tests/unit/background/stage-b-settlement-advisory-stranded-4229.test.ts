/**
 * Issue #4229 review F-004: `strandedUnboundRouteSlots` edge cases that the
 * end-to-end advisory tests do not reach.
 *  - every receipt slot bound: null (no advisory), never an empty list;
 *  - a test-engineer-exempt task: TE slots are filtered out of the named
 *    slots (a non-exempt control proves the filter is what removes them).
 */
import { describe, expect, test } from 'bun:test';
import { _test_exports } from '../../../src/background/stage-b-gates';
import type { TaskEvidence } from '../../../src/gate-evidence';
import type { ReviewRouteEvidence } from '../../../src/review/routing-enforcement';
import { routeBinding4229, TASK } from './_stage-b-te-first-4229-helpers';

const { strandedUnboundRouteSlots } = _test_exports;

const REVIEWER_SLOT = `${TASK}:reviewer:1`;
const TE_SLOT = `${TASK}:test_engineer:1`;

const route = {
	kind: 'review_route_receipt',
	identities: { reviewers: [REVIEWER_SLOT], testEngineers: [TE_SLOT] },
} as unknown as Parameters<typeof strandedUnboundRouteSlots>[0]['route'];

const durable = {
	workflow: { state: 'reviewer_run' },
	required_gates: ['reviewer'],
	gates: { reviewer: { sessionId: 's' } },
} as unknown as TaskEvidence;

function run(
	bound: readonly ReviewRouteEvidence[],
	testEngineerExempt: boolean,
): string[] | null {
	return strandedUnboundRouteSlots({
		route,
		decisionReason: 'ROUTE_RECEIPT_INCOMPLETE',
		boundEvidence: bound,
		durable,
		testEngineerExempt,
	});
}

describe('#4229 strandedUnboundRouteSlots', () => {
	test('control: an unbound TE slot is named on a non-exempt task', () => {
		expect(run([routeBinding4229('reviewer', 'c-rv')], false)).toEqual([
			TE_SLOT,
		]);
	});

	test('every slot bound returns null, not an empty list', () => {
		const result = run(
			[
				routeBinding4229('reviewer', 'c-rv'),
				routeBinding4229('test_engineer', 'c-te'),
			],
			false,
		);
		expect(result).toBeNull();
	});

	test('a test-engineer-exempt task never names TE slots', () => {
		expect(run([], true)).toEqual([REVIEWER_SLOT]);
		// Only the TE slot unbound + exempt: nothing left to name => null.
		expect(run([routeBinding4229('reviewer', 'c-rv')], true)).toBeNull();
	});
});
