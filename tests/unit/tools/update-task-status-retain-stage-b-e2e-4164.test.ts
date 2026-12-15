/**
 * #4164 end to end: a reopen made with update_task_status force repair can
 * only complete again on the old approvals when the operator opted in with
 * `retain_stage_b_verdicts: true`.
 *
 * Path exercised (production code, no seams): verified task completed with a
 * real v1 review route receipt (persistReviewRouteReceipt) and settled
 * session-bound Stage-B route bindings -> update_task_status force repair
 * (in_progress, idle) -> recover_stage_a_task (settlement-backed Stage A) ->
 * ONE advisory gate (critic_sounding_board) -> update_task_status completed,
 * which runs the completion route-receipt gate (routeGateAllowsTask).
 *  - Without the flag the completion is refused for missing reviewer and
 *    test_engineer.
 *  - With the flag the same architect session completes the task.
 *  - A different architect session after the repair is pinned to whatever
 *    the route gate actually does (see the last test).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolContext } from '@opencode-ai/plugin/tool';
import {
	readTaskEvidenceRaw,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import {
	buildReviewRouteReceipt,
	persistReviewRouteReceipt,
	type ReviewRouteEvidence,
} from '../../../src/review/routing-enforcement';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import { executeRecoverStageATask } from '../../../src/tools/recover-stage-a-task';
import { executeUpdateTaskStatus } from '../../../src/tools/update-task-status';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import {
	writeCommittedWal,
	writeGreenBundles,
} from '../workflow/_settlement-recovery-2828-helpers';

const ARCHITECT = 'arch-4164';

let directory = '';
let cleanup = (): void => {};
let isolatedEnv: ReturnType<typeof createIsolatedTestEnv> | undefined;

function writePlan(): void {
	fs.writeFileSync(
		path.join(directory, '.swarm', 'plan.json'),
		JSON.stringify(
			{
				schema_version: '1.0.0',
				title: 'Retain Stage B verdicts e2e',
				swarm: 'test-swarm',
				current_phase: 1,
				phases: [
					{
						id: 1,
						name: 'Phase 1',
						status: 'complete',
						tasks: [
							{
								id: '1.1',
								phase: 1,
								status: 'completed',
								size: 'small',
								description: 'Exact task',
								depends: [],
								files_touched: ['src/changed.ts'],
							},
						],
					},
				],
			},
			null,
			2,
		),
	);
}

function routeBinding(
	identity: string,
	role: 'reviewer' | 'test_engineer',
): ReviewRouteEvidence {
	return {
		identity,
		role,
		slotId: identity,
		callId: `call-${identity}`,
		childSessionId: `child-${identity}`,
		sessionId: ARCHITECT,
		taskId: '1.1',
		generation: 1,
	};
}

/** Real v1 route receipt + settled bindings for the standard 1+1 route. */
async function seedRealRoute(): Promise<void> {
	await persistReviewRouteReceipt({
		projectRoot: directory,
		receipt: buildReviewRouteReceipt({
			sessionId: ARCHITECT,
			taskId: '1.1',
			complexity: 'standard',
			semanticRisk: 'none',
			requiredReviewers: ['1.1:reviewer:1'],
			requiredTestEngineers: ['1.1:test_engineer:1'],
		}),
	});
	const session = swarmState.agentSessions.get(ARCHITECT);
	if (!session) throw new Error('architect session missing');
	const binding = routeBinding;
	session.stageBRouteEvidence = new Map([
		[
			'1.1',
			[
				binding('1.1:reviewer:1', 'reviewer'),
				binding('1.1:test_engineer:1', 'test_engineer'),
			],
		],
	]);
}

/** accepted_mutation → Stage A → reviewer → test_engineer → complete@1. */
async function completeVerifiedTask(durableRoute = false): Promise<void> {
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: 'coder:setup-1.1',
	});
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: 'pre-check:setup-1.1',
	});
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'stage_b_completed',
		gate: 'reviewer',
		sessionId: 'ses-reviewer-setup',
		...(durableRoute
			? { routeBinding: routeBinding('1.1:reviewer:1', 'reviewer') }
			: {}),
		expectedGeneration: 1,
		transitionId: 'reviewer:setup-1.1',
	});
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'stage_b_completed',
		gate: 'test_engineer',
		sessionId: 'ses-te-setup',
		...(durableRoute
			? { routeBinding: routeBinding('1.1:test_engineer:1', 'test_engineer') }
			: {}),
		expectedGeneration: 1,
		transitionId: 'te:setup-1.1',
	});
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'task_completed',
		expectedGeneration: 1,
		transitionId: 'complete:setup-1.1',
	});
	expect(readTaskEvidenceRaw(directory, '1.1')?.workflow?.state).toBe(
		'complete',
	);
}

/**
 * Reopen with the force repair, recover Stage A through the tool, record one
 * advisory gate, then ask update_task_status to complete the task.
 */
async function reopenAndRecomplete(
	retain: boolean | 'omit',
	completionSession = ARCHITECT,
) {
	const ctx = { sessionID: ARCHITECT } as ToolContext;
	const repair = await executeUpdateTaskStatus(
		{
			task_id: '1.1',
			status: 'in_progress',
			force: true,
			expected_state: 'complete',
			expected_generation: 1,
			target_state: 'idle',
			reason:
				retain === true
					? 'administrative reopen of unchanged code'
					: 'Reviewer found a post-completion defect',
			transition_id: 'reopen-1.1-generation-1',
			...(retain === 'omit' ? {} : { retain_stage_b_verdicts: retain }),
		},
		directory,
		ctx,
	);
	expect(repair.success).toBe(true);

	writeCommittedWal(directory, '1.1');
	await writeGreenBundles(directory);
	const recovered = JSON.parse(
		await executeRecoverStageATask(
			{ task_id: '1.1', reason: 'settlement-backed Stage A after reopen' },
			directory,
			{ sessionID: ARCHITECT },
		),
	) as { success: boolean; state?: string; generation?: number };
	expect(recovered).toMatchObject({
		success: true,
		state: 'pre_check_passed',
		generation: 2,
	});

	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'gate_recorded',
		gate: 'critic_sounding_board',
		sessionId: 'ses-sb-fresh',
		expectedGeneration: 2,
		transitionId: 'sb-fresh:1.1',
	});

	if (completionSession !== ARCHITECT) {
		ensureAgentSession(completionSession, 'architect', directory);
	}
	return executeUpdateTaskStatus(
		{ task_id: '1.1', status: 'completed' },
		directory,
		{ sessionID: completionSession } as ToolContext,
	);
}

beforeEach(async () => {
	isolatedEnv = createIsolatedTestEnv();
	resetSwarmState();
	({ dir: directory, cleanup } = createSafeTestDir('uts-retain-e2e-4164-'));
	// Project marker: stops project-boundary walk-up from claiming a host .swarm/.
	fs.mkdirSync(path.join(directory, '.opencode'), { recursive: true });
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	writePlan();
	ensureAgentSession(ARCHITECT, 'architect', directory);
});

afterEach(() => {
	resetSwarmState();
	cleanup();
	isolatedEnv?.cleanup();
	isolatedEnv = undefined;
});

describe('force repair → recover_stage_a_task → completion (#4164)', () => {
	beforeEach(async () => {
		await completeVerifiedTask();
		await seedRealRoute();
	});

	for (const retain of ['omit', false] as const) {
		test(`without the opt-in (${String(retain)}), completion is refused for missing reviewer/test_engineer`, async () => {
			const completion = await reopenAndRecomplete(retain);

			expect(completion.success).toBe(false);
			const detail = [completion.message, ...(completion.errors ?? [])].join(
				' ',
			);
			const missing = detail.match(/Missing gates: \[([^\]]*)\]/);
			expect(missing?.[1]).toContain('reviewer');
			expect(missing?.[1]).toContain('test_engineer');
			const evidence = readTaskEvidenceRaw(directory, '1.1');
			expect(evidence?.workflow).toMatchObject({
				state: 'pre_check_passed',
				generation: 2,
			});
			expect(evidence?.gates.reviewer).toBeUndefined();
			expect(evidence?.gates.test_engineer).toBeUndefined();
			const plan = JSON.parse(
				fs.readFileSync(path.join(directory, '.swarm', 'plan.json'), 'utf-8'),
			);
			expect(plan.phases[0].tasks[0].status).toBe('in_progress');
		});
	}

	test('with retain_stage_b_verdicts: true, the same architect session completes with no new review', async () => {
		const completion = await reopenAndRecomplete(true);

		expect(completion.success).toBe(true);
		const evidence = readTaskEvidenceRaw(directory, '1.1');
		expect(evidence?.workflow?.state).toBe('complete');
		expect(evidence?.gates.reviewer?.sessionId).toBe('ses-reviewer-setup');
		expect(evidence?.gates.test_engineer?.sessionId).toBe('ses-te-setup');
		const plan = JSON.parse(
			fs.readFileSync(path.join(directory, '.swarm', 'plan.json'), 'utf-8'),
		);
		expect(plan.phases[0].tasks[0].status).toBe('completed');
	});

	test('route-gate premise: without settled route bindings the retained completion is refused by the v1 route receipt check', async () => {
		const session = swarmState.agentSessions.get(ARCHITECT);
		if (!session) throw new Error('architect session missing');
		session.stageBRouteEvidence = new Map();

		const completion = await reopenAndRecomplete(true);

		expect(completion.success).toBe(false);
		const detail = [completion.message, ...(completion.errors ?? [])].join(' ');
		expect(detail).toContain(
			'has not satisfied its exact v1 review route receipt',
		);
		expect(detail).not.toContain('Missing gates');
		expect(readTaskEvidenceRaw(directory, '1.1')?.workflow?.state).toBe(
			'tests_run',
		);
	});

	// The v1 route receipt and its bindings are session-bound (ARCHITECT).
	// Retaining the Stage-B verdicts does not transfer them: a different
	// architect session cannot complete the reopened task on the old approvals.
	test('a different architect session after the retained repair is refused by the v1 route receipt check', async () => {
		const completion = await reopenAndRecomplete(true, 'arch-4164-other');

		expect(completion.success).toBe(false);
		const detail = [completion.message, ...(completion.errors ?? [])].join(' ');
		expect(detail).toContain(
			'has not satisfied its exact v1 review route receipt',
		);
		expect(detail).not.toContain('Missing gates');
		const plan = JSON.parse(
			fs.readFileSync(path.join(directory, '.swarm', 'plan.json'), 'utf-8'),
		);
		expect(plan.phases[0].tasks[0].status).toBe('in_progress');
	});
});

// Real dispatch clears LIVE stageBRouteEvidence once the session reaches
// 'complete' (clearStageBRouteEvidence). After a reopen the route gate is then
// satisfied only by DURABLE routeBinding rows on the stage_b_completed events.
describe('durable route bindings after real completion (#4164)', () => {
	beforeEach(async () => {
		await completeVerifiedTask(true);
		await persistReviewRouteReceipt({
			projectRoot: directory,
			receipt: buildReviewRouteReceipt({
				sessionId: ARCHITECT,
				taskId: '1.1',
				complexity: 'standard',
				semanticRisk: 'none',
				requiredReviewers: ['1.1:reviewer:1'],
				requiredTestEngineers: ['1.1:test_engineer:1'],
			}),
		});
		const session = swarmState.agentSessions.get(ARCHITECT);
		if (!session) throw new Error('architect session missing');
		session.stageBRouteEvidence = new Map();
		session.taskWorkflowStates.set('1.1', 'complete');
	});

	test('retained reopen completes via durable route bindings (live bindings cleared as after real completion)', async () => {
		const completion = await reopenAndRecomplete(true);

		expect(completion.success).toBe(true);
		const evidence = readTaskEvidenceRaw(directory, '1.1');
		expect(evidence?.workflow?.state).toBe('complete');
		expect(evidence?.gates.reviewer?.sessionId).toBe('ses-reviewer-setup');
		expect(evidence?.gates.test_engineer?.sessionId).toBe('ses-te-setup');
		const plan = JSON.parse(
			fs.readFileSync(path.join(directory, '.swarm', 'plan.json'), 'utf-8'),
		);
		expect(plan.phases[0].tasks[0].status).toBe('completed');
	});

	test('same durable setup without the opt-in is refused for missing reviewer/test_engineer', async () => {
		const completion = await reopenAndRecomplete('omit');

		expect(completion.success).toBe(false);
		const detail = [completion.message, ...(completion.errors ?? [])].join(' ');
		const missing = detail.match(/Missing gates: \[([^\]]*)\]/);
		expect(missing?.[1]).toContain('reviewer');
		expect(missing?.[1]).toContain('test_engineer');
		const plan = JSON.parse(
			fs.readFileSync(path.join(directory, '.swarm', 'plan.json'), 'utf-8'),
		);
		expect(plan.phases[0].tasks[0].status).toBe('in_progress');
	});
});
