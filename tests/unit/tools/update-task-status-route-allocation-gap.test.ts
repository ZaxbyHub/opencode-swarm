/**
 * Regression: the reviewer_run "all required proof exists" wedge names the
 * route allocation gap (2.17 / 3.15 field class).
 *
 * Field shape (consumer project, task 3.15, 2026-11-29 17:22Z): the
 * dispatch-time review route receipt allocated a DOUBLE Stage-B route
 * (SIGNATURE_CHANGE → 2 reviewers + 2 test engineers), the architect
 * dispatched one reviewer + one test engineer, both gate classes bound
 * (Missing gates: []), and the Stage-B completeness barrier
 * (ROUTE_RECEIPT_INCOMPLETE) honestly kept the workflow at reviewer_run.
 * The completion guard reported the opaque contradiction "all required
 * proof exists but workflow state is reviewer_run" twice and the architect
 * chased a phantom ingestion delay. The same class wedged task 2.17
 * (2026-11-27; the fresh-dispatch workaround filled the missing slots by
 * accident, without the system ever naming them).
 *
 * The fix: when the gate classes are satisfied but the workflow stays at a
 * QA-eligible state, the completion guard mirrors the exact Stage-B
 * advancement barrier and names the allocation, the unbound slots, and the
 * action — instead of claiming all proof exists.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import {
	readTaskEvidence,
	recordGateEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import {
	advanceTaskState,
	resetSwarmState,
	startAgentSession,
	swarmState,
} from '../../../src/state';
import { checkReviewerGate } from '../../../src/tools/update-task-status';
import {
	buildReviewRouteReceipt,
	persistReviewRouteReceipt,
} from '../../../src/review/routing-enforcement';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const PLAN_JSON = JSON.stringify({
	schema_version: '1.0.0',
	title: 'Route Gap Plan',
	swarm: 'route-gap-test',
	current_phase: 1,
	phases: [
		{
			id: 1,
			name: 'Phase 1',
			status: 'in_progress',
			tasks: [
				{
					id: '1.1',
					phase: 1,
					status: 'in_progress',
					size: 'small',
					description: 'Signature-changing task',
					depends: [],
					files_touched: ['src/a.ts'],
				},
			],
		},
	],
});

const ARCHITECT = 'sess-architect-gap';

let tmpDir: string;
let isolatedEnv: ReturnType<typeof createIsolatedTestEnv> | undefined;

beforeEach(() => {
	isolatedEnv = createIsolatedTestEnv();
	tmpDir = canonicalMkdtemp('route-allocation-gap-');
	mkdirSync(path.join(tmpDir, '.swarm'), { recursive: true });
	writeFileSync(path.join(tmpDir, '.swarm', 'plan.json'), PLAN_JSON);
	resetSwarmState();
});

afterEach(() => {
	resetSwarmState();
	isolatedEnv?.cleanup();
	isolatedEnv = undefined;
	try {
		rmSync(tmpDir, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
});

/**
 * Seed the 3.15 wedge shape: coder Stage A passed, both Stage-B gate
 * classes bound (so Missing gates: []), but every Stage-B completion
 * recorded routeComplete: false — the honest barrier outcome when the
 * route allocation is not covered — leaving the workflow at reviewer_run.
 */
async function seedReviewerRunWithAllGateClassesBound(
	taskId: string,
): Promise<void> {
	await transitionTaskWorkflowEvidence(tmpDir, taskId, {
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: `test-coder:${taskId}`,
	});
	await transitionTaskWorkflowEvidence(tmpDir, taskId, {
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: `test-stage-a:${taskId}`,
	});
	await recordGateEvidence(tmpDir, taskId, 'pre_check', 'system', false, {
		expectedGeneration: 1,
		transitionId: `test-pre-check:${taskId}`,
	});
	await recordGateEvidence(
		tmpDir,
		taskId,
		'reviewer',
		'sess-reviewer-slot1',
		false,
		{
			expectedGeneration: 1,
			transitionId: `test-reviewer:${taskId}`,
			routeComplete: false,
		},
	);
	await recordGateEvidence(
		tmpDir,
		taskId,
		'test_engineer',
		'sess-te-slot1',
		false,
		{
			expectedGeneration: 1,
			transitionId: `test-te:${taskId}`,
			routeComplete: false,
		},
	);
}

/** Seed one settled live route binding for a slot. */
function seedRouteBinding(
	taskId: string,
	identity: string,
	role: 'reviewer' | 'test_engineer',
): void {
	const session = swarmState.agentSessions.get(ARCHITECT);
	if (!session) throw new Error('architect session missing');
	const current = session.stageBRouteEvidence?.get(taskId) ?? [];
	current.push({
		identity,
		role,
		slotId: identity,
		callId: `call-${identity}`,
		childSessionId: `child-${identity}`,
		sessionId: ARCHITECT,
		taskId,
		generation: 1,
	});
	session.stageBRouteEvidence =
		session.stageBRouteEvidence ?? new Map();
	session.stageBRouteEvidence.set(taskId, current);
}

async function persistDoubleRouteReceipt(taskId: string): Promise<void> {
	await persistReviewRouteReceipt({
		projectRoot: tmpDir,
		receipt: buildReviewRouteReceipt({
			sessionId: ARCHITECT,
			taskId,
			complexity: 'double',
			semanticRisk: 'Semantic risk: SIGNATURE_CHANGE detected in 3 change(s)',
			requiredReviewers: [`${taskId}:reviewer:1`, `${taskId}:reviewer:2`],
			requiredTestEngineers: [
				`${taskId}:test_engineer:1`,
				`${taskId}:test_engineer:2`,
			],
		}),
	});
}

function seedArchitectSession(taskId: string): void {
	startAgentSession(ARCHITECT, 'architect');
	const session = swarmState.agentSessions.get(ARCHITECT);
	if (!session) throw new Error('architect session missing');
	advanceTaskState(session, taskId, 'coder_delegated');
	advanceTaskState(session, taskId, 'pre_check_passed');
	advanceTaskState(session, taskId, 'reviewer_run');
}

describe('checkReviewerGate — route allocation gap diagnosis', () => {
	it('names the unbound route slots when the allocation exceeds the dispatches (3.15 shape)', async () => {
		const taskId = '1.1';
		await seedReviewerRunWithAllGateClassesBound(taskId);
		await persistDoubleRouteReceipt(taskId);
		seedArchitectSession(taskId);
		seedRouteBinding(taskId, `${taskId}:reviewer:1`, 'reviewer');
		seedRouteBinding(taskId, `${taskId}:test_engineer:1`, 'test_engineer');

		// Premise: the durable evidence really is the wedge shape —
		// reviewer_run, both gate classes bound, pre_check present.
		const evidence = await readTaskEvidence(tmpDir, taskId);
		expect(evidence?.workflow?.state).toBe('reviewer_run');
		expect(evidence?.gates?.pre_check).toBeTruthy();
		expect(evidence?.gates?.reviewer).toBeTruthy();
		expect(evidence?.gates?.test_engineer).toBeTruthy();

		const result = checkReviewerGate(taskId, tmpDir, false, ARCHITECT);
		expect(result.blocked).toBe(true);
		expect(result.reason).toContain('requires 2 reviewer(s) + 2 test engineer(s)');
		expect(result.reason).toContain(
			`${taskId}:reviewer:2 (reviewer)`,
		);
		expect(result.reason).toContain(
			`${taskId}:test_engineer:2 (test_engineer)`,
		);
		expect(result.reason).toContain('ROUTE_RECEIPT_INCOMPLETE');
		expect(result.reason).not.toContain(
			'all required proof exists but workflow state is reviewer_run',
		);
		expect(result.nextAction).toContain(
			'Dispatch the remaining Stage-B route slots',
		);
	});

	it('keeps the classic contradiction when the route allocation is covered (no phantom route text)', async () => {
		const taskId = '1.1';
		await seedReviewerRunWithAllGateClassesBound(taskId);
		await persistReviewRouteReceipt({
			projectRoot: tmpDir,
			receipt: buildReviewRouteReceipt({
				sessionId: ARCHITECT,
				taskId,
				complexity: 'standard',
				semanticRisk: 'none',
				requiredReviewers: [`${taskId}:reviewer:1`],
				requiredTestEngineers: [`${taskId}:test_engineer:1`],
			}),
		});
		seedArchitectSession(taskId);
		seedRouteBinding(taskId, `${taskId}:reviewer:1`, 'reviewer');
		seedRouteBinding(taskId, `${taskId}:test_engineer:1`, 'test_engineer');

		const result = checkReviewerGate(taskId, tmpDir, false, ARCHITECT);
		expect(result.blocked).toBe(true);
		// The route would advance — the wedge has another holder, and the
		// message must not invent a route gap.
		expect(result.reason).toContain(
			'all required proof exists but workflow state is reviewer_run',
		);
		expect(result.reason).not.toContain('route allocation is not yet covered');
	});
});
