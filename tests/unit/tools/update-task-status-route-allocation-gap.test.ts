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
 * QA-eligible state, the completion guard evaluates the route over the same
 * evidence the Stage-B advancement barrier reads (settled live bindings
 * merged with durable bindings) and names the allocation, the unbound slots,
 * and the action — instead of claiming all proof exists.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { taskGateRequirementsReceiptPath } from '../../../src/evidence/task-gate-requirements';
import {
	readTaskEvidence,
	recordGateEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import {
	buildReviewRouteReceipt,
	persistReviewRouteReceipt,
	type ReviewRouteEvidence,
	routeReceiptPathForTask,
} from '../../../src/review/routing-enforcement';
import {
	advanceTaskState,
	reserveStageBRouteEvidence,
	resetSwarmState,
	startAgentSession,
	swarmState,
} from '../../../src/state';
import { checkReviewerGate } from '../../../src/tools/update-task-status';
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
const TASK = '1.1';
const CLASSIC = 'all required proof exists but workflow state is reviewer_run';
const R = (n: number) => `${TASK}:reviewer:${n} (reviewer)`;
const T = (n: number) => `${TASK}:test_engineer:${n} (test_engineer)`;

let tmpDir: string;
let isolatedEnv: ReturnType<typeof createIsolatedTestEnv> | undefined;

beforeEach(() => {
	isolatedEnv = createIsolatedTestEnv();
	tmpDir = canonicalMkdtemp('route-allocation-gap-');
	// Project marker: without it, project-boundary detection walks up and
	// refuses writes on hosts whose home directory holds a .swarm/ folder.
	mkdirSync(path.join(tmpDir, '.opencode'), { recursive: true });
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
 * Seed the 3.15 wedge shape: coder Stage A passed, the Stage-B gate classes
 * bound (so Missing gates: []), but every Stage-B completion recorded
 * routeComplete: false — the honest barrier outcome when the route
 * allocation is not covered — leaving the workflow at reviewer_run. An
 * exempt task binds no test-engineer gate.
 */
async function seedReviewerRun(exempt = false): Promise<void> {
	await transitionTaskWorkflowEvidence(tmpDir, TASK, {
		type: 'accepted_mutation',
		agentType: 'coder',
		...(exempt ? { context: { testEngineerExempt: true } } : {}),
		expectedGeneration: 0,
		transitionId: `test-coder:${TASK}`,
	});
	await transitionTaskWorkflowEvidence(tmpDir, TASK, {
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: `test-stage-a:${TASK}`,
	});
	// stage_a_passed already writes the pre_check gate; recording it again
	// through recordGateEvidence would re-derive the default Stage-B gates
	// and drop a test-engineer exemption.
	if (!exempt) {
		await recordGateEvidence(tmpDir, TASK, 'pre_check', 'system', false, {
			expectedGeneration: 1,
			transitionId: `test-pre-check:${TASK}`,
		});
	}
	await recordGateEvidence(tmpDir, TASK, 'reviewer', 'sess-r1', false, {
		expectedGeneration: 1,
		transitionId: `test-reviewer:${TASK}`,
		routeComplete: false,
	});
	if (exempt) return;
	await recordGateEvidence(tmpDir, TASK, 'test_engineer', 'sess-t1', false, {
		expectedGeneration: 1,
		transitionId: `test-te:${TASK}`,
		routeComplete: false,
	});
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
		taskId: TASK,
		generation: 1,
	};
}

/** Seed one settled live route binding for a slot. */
function bindLive(
	identity: string,
	role: 'reviewer' | 'test_engineer' = identity.includes(':reviewer:')
		? 'reviewer'
		: 'test_engineer',
): void {
	const session = swarmState.agentSessions.get(ARCHITECT);
	if (!session) throw new Error('architect session missing');
	const current = session.stageBRouteEvidence?.get(TASK) ?? [];
	current.push(routeBinding(identity, role));
	session.stageBRouteEvidence = session.stageBRouteEvidence ?? new Map();
	session.stageBRouteEvidence.set(TASK, current);
}

async function persistDoubleRouteReceipt(testEngineers = 2): Promise<void> {
	await persistReviewRouteReceipt({
		projectRoot: tmpDir,
		receipt: buildReviewRouteReceipt({
			sessionId: ARCHITECT,
			taskId: TASK,
			complexity: 'double',
			semanticRisk: 'Semantic risk: SIGNATURE_CHANGE detected in 3 change(s)',
			requiredReviewers: [`${TASK}:reviewer:1`, `${TASK}:reviewer:2`],
			requiredTestEngineers: Array.from(
				{ length: testEngineers },
				(_, index) => `${TASK}:test_engineer:${index + 1}`,
			),
		}),
	});
}

function seedArchitectSession(): void {
	startAgentSession(ARCHITECT, 'architect');
	const session = swarmState.agentSessions.get(ARCHITECT);
	if (!session) throw new Error('architect session missing');
	advanceTaskState(session, TASK, 'coder_delegated');
	advanceTaskState(session, TASK, 'pre_check_passed');
	advanceTaskState(session, TASK, 'reviewer_run');
}

function gate() {
	return checkReviewerGate(TASK, tmpDir, false, ARCHITECT);
}

describe('checkReviewerGate — route allocation gap diagnosis', () => {
	it('names the unbound route slots when the allocation exceeds the dispatches (3.15 shape)', async () => {
		await seedReviewerRun();
		await persistDoubleRouteReceipt();
		seedArchitectSession();
		bindLive(`${TASK}:reviewer:1`);
		bindLive(`${TASK}:test_engineer:1`);

		// Premise: the durable evidence really is the wedge shape —
		// reviewer_run, both gate classes bound, pre_check present.
		const evidence = await readTaskEvidence(tmpDir, TASK);
		expect(evidence?.workflow?.state).toBe('reviewer_run');
		expect(evidence?.gates?.pre_check).toBeTruthy();
		expect(evidence?.gates?.reviewer).toBeTruthy();
		expect(evidence?.gates?.test_engineer).toBeTruthy();

		const result = gate();
		expect(result.blocked).toBe(true);
		expect(result.reason).toContain(
			'requires 2 reviewer(s) + 2 test engineer(s)',
		);
		expect(result.reason).toContain(R(2));
		expect(result.reason).toContain(T(2));
		// The bound slots must not be named as unbound.
		expect(result.reason).not.toContain(R(1));
		expect(result.reason).not.toContain(T(1));
		expect(result.reason).toContain('ROUTE_RECEIPT_INCOMPLETE');
		expect(result.reason).not.toContain(CLASSIC);
		expect(result.nextAction).toContain(
			'Dispatch the remaining Stage-B route slots',
		);
	});

	it('keeps the classic contradiction when the route allocation is covered (no phantom route text)', async () => {
		await seedReviewerRun();
		await persistReviewRouteReceipt({
			projectRoot: tmpDir,
			receipt: buildReviewRouteReceipt({
				sessionId: ARCHITECT,
				taskId: TASK,
				complexity: 'standard',
				semanticRisk: 'none',
				requiredReviewers: [`${TASK}:reviewer:1`],
				requiredTestEngineers: [`${TASK}:test_engineer:1`],
			}),
		});
		seedArchitectSession();
		bindLive(`${TASK}:reviewer:1`);
		bindLive(`${TASK}:test_engineer:1`);

		const result = gate();
		expect(result.blocked).toBe(true);
		// The route would advance — the wedge has another holder, and the
		// message must not invent a route gap.
		expect(result.reason).toContain(CLASSIC);
		expect(result.reason).not.toContain('route allocation is not yet covered');
		expect(result.nextAction).toBe(
			'Complete the missing exact-task Stage A/Stage B transitions.',
		);
	});

	it('names a slot held only by a pending reservation (pending never satisfies the barrier)', async () => {
		await seedReviewerRun();
		await persistDoubleRouteReceipt();
		seedArchitectSession();
		bindLive(`${TASK}:reviewer:1`);
		bindLive(`${TASK}:test_engineer:1`);
		bindLive(`${TASK}:test_engineer:2`);
		const session = swarmState.agentSessions.get(ARCHITECT);
		if (!session) throw new Error('architect session missing');
		const rollback = reserveStageBRouteEvidence(
			session,
			TASK,
			routeBinding(`${TASK}:reviewer:2`, 'reviewer'),
		);
		expect(rollback).not.toBeNull();

		const result = gate();
		expect(result.reason).toContain(R(2));
		expect(result.reason).not.toContain(R(1));
		expect(result.reason).not.toContain(T(2));
	});

	it('does not name a slot bound only by a durable binding (no live evidence)', async () => {
		await seedReviewerRun();
		await recordGateEvidence(tmpDir, TASK, 'reviewer', 'sess-r2', false, {
			expectedGeneration: 1,
			transitionId: `test-reviewer-2:${TASK}`,
			routeBinding: routeBinding(`${TASK}:reviewer:2`, 'reviewer'),
			routeComplete: false,
		});
		await persistDoubleRouteReceipt();
		seedArchitectSession();
		bindLive(`${TASK}:reviewer:1`);
		bindLive(`${TASK}:test_engineer:1`);

		const result = gate();
		expect(result.reason).toContain(T(2));
		expect(result.reason).not.toContain(R(2));
		expect(result.reason).not.toContain(R(1));
	});

	it('falls back to settled live bindings when the durable receipt chain is unreadable', async () => {
		await seedReviewerRun();
		await persistDoubleRouteReceipt();
		appendFileSync(taskGateRequirementsReceiptPath(tmpDir, TASK), 'not json\n');
		seedArchitectSession();
		bindLive(`${TASK}:reviewer:1`);
		bindLive(`${TASK}:test_engineer:1`);

		const result = gate();
		expect(result.blocked).toBe(true);
		expect(result.reason).toContain(R(2));
		expect(result.reason).toContain(T(2));
		expect(result.reason).not.toContain(R(1));
		expect(result.reason).not.toContain(T(1));
		expect(result.reason).not.toContain('corrupt or unreadable');
	});

	it('uses durable bindings when the architect session is not in memory (restart)', async () => {
		await seedReviewerRun();
		await recordGateEvidence(tmpDir, TASK, 'reviewer', 'sess-r2', false, {
			expectedGeneration: 1,
			transitionId: `test-reviewer-2:${TASK}`,
			routeBinding: routeBinding(`${TASK}:reviewer:2`, 'reviewer'),
			routeComplete: false,
		});
		await persistDoubleRouteReceipt();
		// No startAgentSession: the process restarted and lost live evidence.
		expect(swarmState.agentSessions.get(ARCHITECT)).toBeUndefined();

		const result = gate();
		expect(result.blocked).toBe(true);
		expect(result.reason).toContain(R(1));
		expect(result.reason).not.toContain(R(2));
		expect(result.reason).not.toContain('corrupt or unreadable');
	});

	it('keeps the classic contradiction for a caller without a session id', async () => {
		await seedReviewerRun();
		await persistDoubleRouteReceipt();
		seedArchitectSession();
		bindLive(`${TASK}:reviewer:1`);
		bindLive(`${TASK}:test_engineer:1`);

		const result = checkReviewerGate(TASK, tmpDir, false, undefined);
		expect(result.blocked).toBe(true);
		expect(result.reason).toContain(CLASSIC);
		expect(result.reason).not.toContain('unbound route slots');
		expect(result.nextAction).not.toContain('Dispatch the remaining');
	});

	it('omits test-engineer slots for a durably exempt task', async () => {
		await seedReviewerRun(true);
		// A receipt from a pre-exemption build still lists a test engineer.
		await persistDoubleRouteReceipt(1);
		seedArchitectSession();
		bindLive(`${TASK}:reviewer:1`);

		const result = gate();
		expect(result.reason).toContain(R(2));
		expect(result.reason).toContain('no test engineer (durably exempt)');
		expect(result.reason).not.toContain('(test_engineer)');
		expect(result.reason).not.toContain('1 test engineer(s)');
	});

	it('does not advise dispatching slots when every slot is bound but the route check refuses', async () => {
		await seedReviewerRun();
		await persistDoubleRouteReceipt();
		seedArchitectSession();
		bindLive(`${TASK}:reviewer:1`);
		// Bound under the wrong role: a mismatch, not a missing slot.
		bindLive(`${TASK}:reviewer:2`, 'test_engineer');
		bindLive(`${TASK}:test_engineer:1`);
		bindLive(`${TASK}:test_engineer:2`);

		const result = gate();
		expect(result.blocked).toBe(true);
		expect(result.reason).toContain(
			'every allocated review route slot has bound evidence',
		);
		expect(result.reason).not.toContain('unbound route slots');
		expect(result.nextAction).not.toContain('Dispatch the remaining');
		expect(result.nextAction).toContain('will not clear it');
	});

	it('reports an unreadable route receipt instead of claiming all proof exists', async () => {
		await seedReviewerRun();
		await persistDoubleRouteReceipt();
		writeFileSync(routeReceiptPathForTask(tmpDir, ARCHITECT, TASK), '{');
		seedArchitectSession();

		const result = gate();
		expect(result.blocked).toBe(true);
		expect(result.reason).toContain(
			'review route receipt for this task cannot be read or authenticated (ROUTE_RECEIPT_',
		);
		expect(result.reason).not.toContain(CLASSIC);
		expect(result.reason).not.toContain('corrupt or unreadable');
		expect(result.nextAction).toContain('review route receipt');
	});

	it('keeps the classic contradiction when receipt enforcement is disabled', async () => {
		writeFileSync(
			path.join(tmpDir, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({ review_routing: { enforce_receipts: false } }),
		);
		await seedReviewerRun();
		await persistDoubleRouteReceipt();
		seedArchitectSession();
		bindLive(`${TASK}:reviewer:1`);

		const result = gate();
		expect(result.reason).toContain(CLASSIC);
		expect(result.reason).not.toContain('unbound route slots');
	});
});
