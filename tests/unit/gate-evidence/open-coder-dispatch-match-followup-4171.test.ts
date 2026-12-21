/**
 * Issue #4202 AC4 (follow-up to #4171): a settlement for call A that lands
 * while call B's round is open must leave B's round open.
 *
 * Defect: the `dispatch_no_mutation` and `accepted_mutation` reducer arms
 * (src/gate-evidence.ts) destructure `openCoderDispatchId` away
 * unconditionally, whichever call the settlement belongs to. B's completion is
 * then refused as late at pre_check_passed.
 *
 * The call a settlement belongs to is read from its transitionId. A foreground
 * settlement carries the dispatch's own id (`coder:<callID>`), which is what
 * these pins use; background settlements (`background-coder:<correlationId>`)
 * need the implementation's own record-to-call binding and are covered by the
 * ingest-level suite stage-b-superseded-round-followup-4171.test.ts.
 *
 * Expected at base: B's openCoderDispatchId is cleared by A's settlement.
 * Post-fix: it is kept. The admission-recheck-inside-the-transaction half of
 * the AC has no observable seam at base (the read-then-write window is not
 * injectable) and is not pinned here.
 */
import { describe, expect, test } from 'bun:test';
import {
	reduceTaskWorkflowSnapshot,
	TASK_WORKFLOW_SCHEMA_MARKER,
	type TaskWorkflowSnapshot,
	type TaskWorkflowState,
} from '../../../src/gate-evidence';

const NOW = '2026-12-19T00:00:00.000Z';

type Event = Parameters<typeof reduceTaskWorkflowSnapshot>[1];

function snapshot(
	state: TaskWorkflowState,
	overrides?: Partial<TaskWorkflowSnapshot>,
): TaskWorkflowSnapshot {
	return {
		schema: TASK_WORKFLOW_SCHEMA_MARKER,
		generation: 1,
		state,
		retryCount: 0,
		retryHistory: [],
		retryEpoch: 0,
		lastOutcome: 'dispatch_attempted',
		lastTransitionId: 'coder:call-B',
		updatedAt: NOW,
		authoritative: true,
		...overrides,
	};
}

function reduce(current: TaskWorkflowSnapshot, event: Event) {
	return reduceTaskWorkflowSnapshot(current, event, {
		requiredGates: [],
		gates: {},
		nowIso: NOW,
	});
}

/** Round B is open on a Stage-A-passed task (call A was superseded). */
const bOpen = (state: TaskWorkflowState = 'pre_check_passed') =>
	snapshot(state, { openCoderDispatchId: 'coder:call-B' });

describe("a settlement of call A keeps call B's open round (#4202 AC4)", () => {
	test('dispatch_no_mutation for call A leaves coder:call-B open', () => {
		const next = reduce(bOpen('rework_required'), {
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:call-A',
		});
		expect(next.openCoderDispatchId).toBe('coder:call-B');
	});

	test('accepted_mutation for call A leaves coder:call-B open', () => {
		const next = reduce(bOpen('rework_required'), {
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:call-A',
		});
		expect(next.openCoderDispatchId).toBe('coder:call-B');
	});

	test('accepted_mutation settlementFailed for call A leaves coder:call-B open', () => {
		const next = reduce(bOpen('rework_required'), {
			type: 'accepted_mutation',
			agentType: 'coder',
			context: { settlementFailed: true },
			expectedGeneration: 1,
			transitionId: 'coder:call-A',
		});
		expect(next.openCoderDispatchId).toBe('coder:call-B');
	});

	test('control: the settlement of call B itself closes its round (no_mutation)', () => {
		const next = reduce(bOpen('rework_required'), {
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:call-B',
		});
		expect(next.openCoderDispatchId).toBeUndefined();
	});

	test('control: the settlement of call B itself closes its round (accepted)', () => {
		const next = reduce(bOpen('rework_required'), {
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:call-B',
		});
		expect(next.openCoderDispatchId).toBeUndefined();
	});

	test('control: with no round open, a settlement leaves none open', () => {
		const next = reduce(snapshot('rework_required'), {
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:call-A',
		});
		expect(next.openCoderDispatchId).toBeUndefined();
	});
});
