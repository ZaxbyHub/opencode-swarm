/**
 * Issue #4170 closeout — reducer and parse contract of the durable open coder
 * dispatch (`workflow.openCoderDispatchId`), the key the background
 * current-round admission reads (src/background/stage-b-gates.ts). Opened only
 * by a coder dispatch_attempted with an id; closed by every settlement of the
 * round, repair_idle and the terminal transitions; carried by everything
 * else — in particular by the id-less non-coder dispatch recordAgentDispatch
 * writes, which is what rebuilt a misleading tail before this field existed.
 * End-to-end coverage: tests/unit/background/stage-b-open-coder-dispatch-4170.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import {
	getTaskWorkflowSnapshot,
	parseTaskEvidence,
	reduceTaskWorkflowSnapshot,
	TASK_WORKFLOW_SCHEMA_MARKER,
	type TaskWorkflowSnapshot,
	type TaskWorkflowState,
} from '../../../src/gate-evidence';

const NOW = '2026-12-15T00:00:00.000Z';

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
		lastOutcome: 'none',
		lastTransitionId: null,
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

const open = (state: TaskWorkflowState = 'pre_check_passed') =>
	snapshot(state, {
		lastOutcome: 'dispatch_attempted',
		lastTransitionId: 'coder:call-r2',
		openCoderDispatchId: 'coder:call-r2',
	});

describe('openCoderDispatchId: opened only by a coder dispatch with an id', () => {
	test('a coder dispatch_attempted with an id opens the round', () => {
		const next = reduce(snapshot('pre_check_passed'), {
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:call-r2',
		});
		expect(next.openCoderDispatchId).toBe('coder:call-r2');
	});

	test('a newer coder dispatch replaces the open round', () => {
		const next = reduce(open(), {
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:call-r3',
		});
		expect(next.openCoderDispatchId).toBe('coder:call-r3');
	});

	test('an id-less coder dispatch closes the open round (an unknown round admits nothing)', () => {
		const next = reduce(open(), {
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 1,
		});
		expect(next.openCoderDispatchId).toBeUndefined();
		expect('openCoderDispatchId' in next).toBe(false);
	});

	test('a non-coder dispatch neither opens nor closes a round', () => {
		const verifier: Event = {
			type: 'dispatch_attempted',
			agentType: 'critic_drift_verifier',
			expectedGeneration: 1,
		};
		// Does not open one on a settled workflow whose tail names a coder call.
		const settled = snapshot('pre_check_passed', {
			lastOutcome: 'dispatch_no_mutation',
			lastTransitionId: 'coder:call-r2',
		});
		const afterSettled = reduce(settled, verifier);
		expect(afterSettled.lastOutcome).toBe('dispatch_attempted');
		expect(afterSettled.lastTransitionId).toBe('coder:call-r2');
		expect(afterSettled.openCoderDispatchId).toBeUndefined();
		// Not even when the verifier dispatch carries its own id.
		expect(
			reduce(settled, { ...verifier, transitionId: 'coder:call-r9' })
				.openCoderDispatchId,
		).toBeUndefined();
		// Does not close an open one.
		expect(reduce(open(), verifier).openCoderDispatchId).toBe('coder:call-r2');
	});
});

describe('openCoderDispatchId: closed by settlement, repair and terminal moves', () => {
	test('dispatch_no_mutation closes the round, whatever id it carries', () => {
		for (const transitionId of [
			'coder:call-r2',
			'background-coder:child-call-r2',
			undefined,
		]) {
			const next = reduce(open(), {
				type: 'dispatch_no_mutation',
				agentType: 'coder',
				expectedGeneration: 1,
				...(transitionId ? { transitionId } : {}),
			});
			expect(next.openCoderDispatchId).toBeUndefined();
		}
	});

	test('accepted_mutation closes the round (settled and settlement-failed arms)', () => {
		for (const settlementFailed of [false, true]) {
			const next = reduce(open(), {
				type: 'accepted_mutation',
				agentType: 'coder',
				context: { settlementFailed },
				expectedGeneration: 1,
				transitionId: 'background-coder:child-call-r2',
			});
			expect(next.generation).toBe(2);
			expect(next.openCoderDispatchId).toBeUndefined();
		}
	});

	test('repair_idle opens a generation with no round open', () => {
		const next = reduce(open('rework_required'), {
			type: 'repair_idle',
			expectedGeneration: 1,
			transitionId: 'repair-1',
		});
		expect(next.state).toBe('idle');
		expect(next.openCoderDispatchId).toBeUndefined();
	});

	test('the terminal transitions close the round', () => {
		const completed = reduce(open('tests_run'), {
			type: 'task_completed',
			expectedGeneration: 1,
			transitionId: 'complete-1',
		});
		expect(completed.state).toBe('complete');
		expect(completed.openCoderDispatchId).toBeUndefined();
		const blocked = reduce(open(), {
			type: 'task_blocked',
			expectedGeneration: 1,
			transitionId: 'block-1',
		});
		expect(blocked.openCoderDispatchId).toBeUndefined();
		const closed = reduce(open(), {
			type: 'task_closed',
			expectedGeneration: 1,
			transitionId: 'close-1',
		});
		expect(closed.openCoderDispatchId).toBeUndefined();
	});
});

describe('openCoderDispatchId: carried by every non-closing event', () => {
	test('stage_a_passed carries the open round', () => {
		const next = reduce(open(), {
			type: 'stage_a_passed',
			expectedGeneration: 1,
			transitionId: 'pre-check-tool:r2',
		});
		expect(next.lastOutcome).toBe('stage_a_passed');
		expect(next.openCoderDispatchId).toBe('coder:call-r2');
	});

	test('stage_a_failed, stage_b_completed and gate_recorded carry the open round', () => {
		expect(
			reduce(open(), {
				type: 'stage_a_failed',
				expectedGeneration: 1,
				transitionId: 'pre-check-tool:r2-fail',
			}).openCoderDispatchId,
		).toBe('coder:call-r2');
		expect(
			reduce(open(), {
				type: 'stage_b_completed',
				gate: 'reviewer',
				sessionId: 'reviewer-session',
				expectedGeneration: 1,
				transitionId: 'reviewer-1',
			}).openCoderDispatchId,
		).toBe('coder:call-r2');
		expect(
			reduce(open(), {
				type: 'gate_recorded',
				gate: 'sounding_board',
				sessionId: 'sb-session',
			}).openCoderDispatchId,
		).toBe('coder:call-r2');
	});
});

describe('openCoderDispatchId: durable parse', () => {
	const evidence = (workflow: Record<string, unknown>) =>
		JSON.stringify({
			taskId: '1.1',
			required_gates: [],
			gates: {},
			workflow: {
				schema: TASK_WORKFLOW_SCHEMA_MARKER,
				generation: 1,
				state: 'pre_check_passed',
				retryCount: 0,
				retryHistory: [],
				retryEpoch: 0,
				lastOutcome: 'dispatch_attempted',
				lastTransitionId: 'coder:call-r2',
				updatedAt: NOW,
				...workflow,
			},
		});

	test('a legacy record without the field parses as "no open round"', () => {
		const parsed = parseTaskEvidence(evidence({}), '1.1');
		const workflow = getTaskWorkflowSnapshot(parsed);
		expect(workflow.authoritative).toBe(true);
		expect(workflow.openCoderDispatchId).toBeUndefined();
	});

	test('the field round-trips through parse and the snapshot getter', () => {
		const parsed = parseTaskEvidence(
			evidence({ openCoderDispatchId: 'coder:call-r2' }),
			'1.1',
		);
		expect(getTaskWorkflowSnapshot(parsed).openCoderDispatchId).toBe(
			'coder:call-r2',
		);
	});

	test('an empty id is rejected rather than read as an open round', () => {
		expect(() =>
			parseTaskEvidence(evidence({ openCoderDispatchId: '' }), '1.1'),
		).toThrow();
	});
});
