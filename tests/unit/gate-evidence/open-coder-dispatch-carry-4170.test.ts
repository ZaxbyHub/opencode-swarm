/**
 * Issue #4170 closeout (round 2): the remaining reducer arms that must CARRY
 * the open coder round (`workflow.openCoderDispatchId`) unchanged. The sibling
 * open-coder-dispatch-4170.test.ts pins stage_a_passed, stage_a_failed,
 * stage_b_completed, gate_recorded and the non-coder dispatch; these cover
 * stage_b_failed and both external-evidence arms, which a rewrite of an arm
 * that bypasses the shared carry in `base` would otherwise silently clear.
 */
import { describe, expect, test } from 'bun:test';
import {
	reduceTaskWorkflowSnapshot,
	TASK_WORKFLOW_SCHEMA_MARKER,
	type TaskWorkflowSnapshot,
	type TaskWorkflowState,
} from '../../../src/gate-evidence';

const NOW = '2026-12-15T00:00:00.000Z';
type Event = Parameters<typeof reduceTaskWorkflowSnapshot>[1];

function open(state: TaskWorkflowState): TaskWorkflowSnapshot {
	return {
		schema: TASK_WORKFLOW_SCHEMA_MARKER,
		generation: 1,
		state,
		retryCount: 0,
		retryHistory: [],
		retryEpoch: 0,
		lastOutcome: 'dispatch_attempted',
		lastTransitionId: 'coder:call-r2',
		openCoderDispatchId: 'coder:call-r2',
		updatedAt: NOW,
		authoritative: true,
	};
}

function reduce(current: TaskWorkflowSnapshot, event: Event) {
	return reduceTaskWorkflowSnapshot(current, event, {
		requiredGates: [],
		gates: {},
		nowIso: NOW,
	});
}

const bundle = {
	class: 'external_git' as const,
	transitionId: 'attest-1',
	declarationDigest: 'a'.repeat(64),
	anchors: [
		{
			command: 'git rev-parse HEAD',
			expect: 'abc',
			matched: true,
			exit_code: 0,
			stdout: 'abc',
		},
	],
	attestedAt: NOW,
};

describe('openCoderDispatchId: carried by the remaining non-closing arms', () => {
	test('stage_b_failed carries the open round while charging the retry', () => {
		const next = reduce(open('pre_check_passed'), {
			type: 'stage_b_failed',
			gate: 'reviewer',
			expectedGeneration: 1,
			transitionId: 'reviewer-reject-1',
		});
		expect(next.state).toBe('rework_required');
		expect(next.retryCount).toBe(1);
		expect(next.openCoderDispatchId).toBe('coder:call-r2');
	});

	test('external_evidence_attested carries the open round (bundle and idempotent replay)', () => {
		const pinned = reduce(open('idle'), {
			type: 'external_evidence_attested',
			bundle,
			expectedGeneration: 1,
			transitionId: 'attest-1',
		});
		expect(pinned.externalEvidence?.transitionId).toBe('attest-1');
		expect(pinned.openCoderDispatchId).toBe('coder:call-r2');
		const replayed = reduce(pinned, {
			type: 'external_evidence_attested',
			bundle,
			expectedGeneration: 1,
			transitionId: 'attest-1',
		});
		expect(replayed.openCoderDispatchId).toBe('coder:call-r2');
	});

	test('external_evidence_revoked carries the open round while clearing the bundle', () => {
		const next = reduce(
			{ ...open('idle'), externalEvidence: bundle },
			{
				type: 'external_evidence_revoked',
				reason: 'declaration_changed',
				expectedGeneration: 1,
				transitionId: 'revoke-1',
			},
		);
		expect(next.externalEvidence).toBeUndefined();
		expect(next.openCoderDispatchId).toBe('coder:call-r2');
	});
});
