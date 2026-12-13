/**
 * #4164: repair_idle retention is an explicit operator opt-in. A repair_idle
 * event carrying `retainStageBVerdicts: true` (update_task_status force
 * repair `retain_stage_b_verdicts: true`) keeps the Stage-B receipts
 * (reviewer, test_engineer, critic) for unchanged code and clears pre_check
 * plus the presence-read verdict gates (critic_sounding_board, council).
 * Without the flag, repair_idle clears the full workflow gate set exactly as
 * accepted_mutation does.
 *
 * Pins four properties:
 *  0. the default: repair_idle WITHOUT the flag clears every gate proof, so a
 *     reopen for a post-completion defect cannot be completed again on the
 *     stale approvals (recovery + one advisory gate does not reach tests_run);
 *  1. the opt-in retain/clear split itself;
 *  2. the catch-22 completion path — after an administrative reopen, the
 *     settlement-backed Stage A recovery plus ONE fresh binding completes
 *     the required set and reaches tests_run WITHOUT re-dispatching
 *     reviewer/test_engineer on unchanged code (field: 2026-12-12 task 3.6,
 *     where reviewer APPROVED + TE PASS 81/81 on an untouched commit had to
 *     be re-earned entirely);
 *  3. the mutation invariant — accepted_mutation still clears the FULL gate
 *     set, so genuinely new work after a reopen always starts gateless.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	readTaskEvidenceRaw,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

let directory = '';
let cleanup = (): void => {};

beforeEach(() => {
	({ dir: directory, cleanup } = createSafeTestDir('repair-idle-gates-'));
});

afterEach(() => {
	cleanup();
});

/**
 * Drive a task through one fully verified round:
 * accepted_mutation → stage_a → reviewer → test_engineer → critic →
 * critic_sounding_board, ending at tests_run with the complete gate set.
 */
async function buildVerifiedTask(taskId: string): Promise<void> {
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: `coder:setup-${taskId}`,
	});
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: `pre-check:setup-${taskId}`,
	});
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'stage_b_completed',
		gate: 'reviewer',
		sessionId: 'ses-reviewer-setup',
		expectedGeneration: 1,
		transitionId: `reviewer:setup-${taskId}`,
	});
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'stage_b_completed',
		gate: 'test_engineer',
		sessionId: 'ses-te-setup',
		expectedGeneration: 1,
		transitionId: `te:setup-${taskId}`,
	});
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'gate_recorded',
		gate: 'critic',
		sessionId: 'ses-critic-setup',
		expectedGeneration: 1,
		transitionId: `critic:setup-${taskId}`,
	});
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'gate_recorded',
		gate: 'critic_sounding_board',
		sessionId: 'ses-sb-setup',
		expectedGeneration: 1,
		transitionId: `sb:setup-${taskId}`,
	});
	const settled = readTaskEvidenceRaw(directory, taskId);
	expect(settled?.workflow?.state).toBe('tests_run');
}

/**
 * The documented catch-22 escape: blocked → audited repair reopen (idle).
 * `retain` is the event's retainStageBVerdicts field; 'omit' leaves it off
 * entirely (the shape every pre-#4164 producer emitted). An explicit sentinel,
 * not `undefined`: passing `undefined` would select the default parameter.
 */
async function reopenViaRepair(
	taskId: string,
	retain: boolean | 'omit' = true,
): Promise<void> {
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'task_blocked',
		expectedGeneration: 1,
		transitionId: `blocked:${taskId}`,
	});
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'repair_idle',
		expectedGeneration: 1,
		transitionId: `repair:${taskId}`,
		...(retain === 'omit' ? {} : { retainStageBVerdicts: retain }),
	});
}

describe('repair_idle default full clear (#4164)', () => {
	for (const [label, retain] of [
		['flag absent', 'omit'],
		['flag false', false],
	] as const) {
		test(`repair_idle with ${label} clears every workflow gate proof`, async () => {
			const taskId = retain === 'omit' ? '6.1' : '6.2';
			await buildVerifiedTask(taskId);
			await transitionTaskWorkflowEvidence(directory, taskId, {
				type: 'gate_recorded',
				gate: 'council',
				sessionId: 'ses-council-default',
				expectedGeneration: 1,
				transitionId: `council:default-${taskId}`,
			});
			await reopenViaRepair(taskId, retain);

			const evidence = readTaskEvidenceRaw(directory, taskId);
			expect(evidence?.workflow).toMatchObject({
				generation: 2,
				state: 'idle',
			});
			for (const gate of [
				'pre_check',
				'reviewer',
				'test_engineer',
				'critic',
				'critic_sounding_board',
				'council',
			]) {
				expect(evidence?.gates[gate]).toBeUndefined();
			}
		});
	}

	test('without the flag, recovery + one advisory gate cannot complete on stale approvals', async () => {
		await buildVerifiedTask('6.3');
		await reopenViaRepair('6.3', 'omit');

		// The settlement-backed recovery still re-earns Stage A (its
		// justification is task-wide, not bound to this generation) ...
		await transitionTaskWorkflowEvidence(directory, '6.3', {
			type: 'stage_a_passed',
			settlementRecovery: true,
			expectedGeneration: 2,
			transitionId: 'recovery:6.3',
		});
		// ... but one advisory binding no longer completes the required set:
		// the reviewer/test_engineer verdicts must be re-earned.
		await transitionTaskWorkflowEvidence(directory, '6.3', {
			type: 'gate_recorded',
			gate: 'critic_sounding_board',
			sessionId: 'ses-sb-fresh',
			expectedGeneration: 2,
			transitionId: 'sb-fresh:6.3',
		});
		const evidence = readTaskEvidenceRaw(directory, '6.3');
		expect(evidence?.workflow?.state).toBe('pre_check_passed');
		expect(evidence?.gates.reviewer).toBeUndefined();
		expect(evidence?.gates.test_engineer).toBeUndefined();
		await expect(
			transitionTaskWorkflowEvidence(directory, '6.3', {
				type: 'task_completed',
				expectedGeneration: 2,
				transitionId: 'complete:6.3',
			}),
		).rejects.toThrow('TASK_WORKFLOW_QA_REQUIRED');
	});
});

describe('repair_idle opt-in gate-proof retention (#4164)', () => {
	test('repair retains the QA gate proofs and clears the verdict gates', async () => {
		await buildVerifiedTask('7.1');
		await reopenViaRepair('7.1');

		const evidence = readTaskEvidenceRaw(directory, '7.1');
		expect(evidence?.workflow).toMatchObject({
			generation: 2,
			state: 'idle',
		});
		// Stage-B QA proofs for the unchanged code survive the administrative
		// reopen; the Stage-A proof and the verdict gates are dropped with
		// their generation (the #2828 idle wedge scan keys on an absent
		// pre_check, and the retry ladder reads the sounding board by
		// presence).
		expect(evidence?.gates.pre_check).toBeUndefined();
		expect(evidence?.gates.reviewer).toBeDefined();
		expect(evidence?.gates.test_engineer).toBeDefined();
		expect(evidence?.gates.critic).toBeDefined();
		// Presence-read verdict gates are dropped with their generation.
		expect(evidence?.gates.critic_sounding_board).toBeUndefined();
	});

	test('catch-22 completion: recovery + one fresh binding completes without re-reviewing unchanged code', async () => {
		await buildVerifiedTask('7.2');
		await reopenViaRepair('7.2');

		// Settlement-backed Stage A recovery re-earns pre_check from idle
		// (issue #2828 admission — the flag is what the repair paths set).
		await transitionTaskWorkflowEvidence(directory, '7.2', {
			type: 'stage_a_passed',
			settlementRecovery: true,
			expectedGeneration: 2,
			transitionId: 'recovery:7.2',
		});
		let evidence = readTaskEvidenceRaw(directory, '7.2');
		expect(evidence?.workflow?.state).toBe('pre_check_passed');

		// ONE fresh binding (the sounding board) completes the required set:
		// the retained reviewer/test_engineer/critic receipts still cover the
		// unchanged code, so gate_recorded advances straight to tests_run.
		await transitionTaskWorkflowEvidence(directory, '7.2', {
			type: 'gate_recorded',
			gate: 'critic_sounding_board',
			sessionId: 'ses-sb-fresh',
			expectedGeneration: 2,
			transitionId: 'sb-fresh:7.2',
		});
		evidence = readTaskEvidenceRaw(directory, '7.2');
		expect(evidence?.workflow?.state).toBe('tests_run');

		// The truthful completion is admitted on the durable gate set.
		await transitionTaskWorkflowEvidence(directory, '7.2', {
			type: 'task_completed',
			expectedGeneration: 2,
			transitionId: 'complete:7.2',
		});
		evidence = readTaskEvidenceRaw(directory, '7.2');
		expect(evidence?.workflow?.state).toBe('complete');
	});

	test('accepted_mutation still clears the full gate set after a reopen', async () => {
		await buildVerifiedTask('7.3');
		await reopenViaRepair('7.3');

		// Genuinely new work: the first accepted mutation wipes every
		// workflow gate proof, retained or not.
		await transitionTaskWorkflowEvidence(directory, '7.3', {
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 2,
			transitionId: 'coder:new-work-7.3',
		});

		const evidence = readTaskEvidenceRaw(directory, '7.3');
		expect(evidence?.workflow).toMatchObject({
			generation: 3,
			state: 'coder_delegated',
		});
		expect(evidence?.gates.pre_check).toBeUndefined();
		expect(evidence?.gates.reviewer).toBeUndefined();
		expect(evidence?.gates.test_engineer).toBeUndefined();
		expect(evidence?.gates.critic).toBeUndefined();
		expect(evidence?.gates.critic_sounding_board).toBeUndefined();
	});

	test('council receipts are also dropped by the repair reopen', async () => {
		await buildVerifiedTask('7.4');
		// Seed a council receipt the way the council evidence writer does
		// (presence on gates.council) so the reopen's clear is observable.
		await transitionTaskWorkflowEvidence(directory, '7.4', {
			type: 'gate_recorded',
			gate: 'council',
			sessionId: 'ses-council-setup',
			expectedGeneration: 1,
			transitionId: 'council:setup-7.4',
		});
		await reopenViaRepair('7.4');

		const evidence = readTaskEvidenceRaw(directory, '7.4');
		expect(evidence?.gates.council).toBeUndefined();
		// The QA proofs still survive alongside the dropped council receipt.
		expect(evidence?.gates.reviewer).toBeDefined();
		expect(evidence?.gates.test_engineer).toBeDefined();
	});

	test('dispatch_attempted + dispatch_no_mutation after repair keeps idle and blocks progress', async () => {
		await buildVerifiedTask('7.5');
		await reopenViaRepair('7.5');

		await transitionTaskWorkflowEvidence(directory, '7.5', {
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 2,
			transitionId: 'dispatch:7.5',
		});
		await transitionTaskWorkflowEvidence(directory, '7.5', {
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 2,
			transitionId: 'no-mutation:7.5',
		});

		const evidence = readTaskEvidenceRaw(directory, '7.5');
		expect(evidence?.workflow?.state).toBe('idle');
		expect(evidence?.gates.reviewer).toBeDefined();
		expect(evidence?.gates.test_engineer).toBeDefined();
		expect(evidence?.gates.critic).toBeDefined();

		await expect(
			transitionTaskWorkflowEvidence(directory, '7.5', {
				type: 'stage_a_passed',
				expectedGeneration: 2,
				transitionId: 'stage-a:7.5',
			}),
		).rejects.toThrow('TASK_WORKFLOW_CODER_MUTATION_REQUIRED');
		await expect(
			transitionTaskWorkflowEvidence(directory, '7.5', {
				type: 'task_completed',
				expectedGeneration: 2,
				transitionId: 'complete:7.5',
			}),
		).rejects.toThrow('TASK_WORKFLOW_QA_REQUIRED');
	});

	test('sounding board alone after repair does not reach tests_run', async () => {
		await buildVerifiedTask('7.6');
		await reopenViaRepair('7.6');

		await transitionTaskWorkflowEvidence(directory, '7.6', {
			type: 'gate_recorded',
			gate: 'critic_sounding_board',
			sessionId: 'ses-sb-alone',
			expectedGeneration: 2,
			transitionId: 'sb-alone:7.6',
		});

		const evidence = readTaskEvidenceRaw(directory, '7.6');
		expect(evidence?.workflow?.state).toBe('idle');
		await expect(
			transitionTaskWorkflowEvidence(directory, '7.6', {
				type: 'task_completed',
				expectedGeneration: 2,
				transitionId: 'complete:7.6',
			}),
		).rejects.toThrow('TASK_WORKFLOW_QA_REQUIRED');
	});
});
