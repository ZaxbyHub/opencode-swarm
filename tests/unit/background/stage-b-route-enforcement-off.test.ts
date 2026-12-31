import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
	BackgroundDelegationRecord,
	BackgroundWorkspaceSnapshot,
} from '../../../src/background/pending-delegations.js';
import { ingestBackgroundStageBCompletion } from '../../../src/background/stage-b-gates.js';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot.js';
import type { Plan } from '../../../src/config/plan-schema.js';
import {
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence.js';
import { savePlan } from '../../../src/plan/manager.js';
import {
	buildReviewRouteReceipt,
	persistReviewRouteReceipt,
} from '../../../src/review/routing-enforcement.js';
import {
	advanceTaskState,
	markStageBRouteRequired,
	resetSwarmState,
	startAgentSession,
	swarmState,
} from '../../../src/state.js';
import { executeUpdateTaskStatus } from '../../../src/tools/update-task-status.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

let directory = '';
let isolatedEnv: ReturnType<typeof createIsolatedTestEnv> | undefined;

function git(...args: string[]): void {
	const result = spawnSync('git', args, {
		cwd: directory,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 5_000,
		maxBuffer: 64 * 1024,
		windowsHide: true,
	});
	if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

async function writePlan(): Promise<void> {
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	fs.writeFileSync(
		path.join(directory, 'package.json'),
		JSON.stringify({ name: 'stage-b-route-enforcement-off-test' }),
	);
	const plan: Plan = {
		schema_version: '1.0.0',
		title: 'Stage-B route enforcement test',
		swarm: 'test-swarm',
		current_phase: 1,
		migration_status: 'native',
		phases: [
			{
				id: 1,
				name: 'Phase 1',
				status: 'pending',
				tasks: ['1.31', '1.32'].map((id) => ({
					id,
					phase: 1,
					status: 'pending' as const,
					size: 'small' as const,
					description: `Route fixture ${id}`,
					depends: [],
					files_touched: [],
				})),
			},
		],
	};
	await savePlan(directory, plan);
}

function stageBRecord(
	taskId: string,
	role: 'reviewer' | 'test_engineer',
	callID: string,
	childSessionId: string,
	workspace: BackgroundWorkspaceSnapshot,
	generation = 1,
): BackgroundDelegationRecord {
	return {
		schemaVersion: 2,
		correlationId: `${callID}:correlation`,
		jobId: `${callID}:job`,
		subagentSessionId: childSessionId,
		parentSessionId: 'parent-2491',
		callID,
		normalizedAgent: role,
		swarmPrefixedAgent: role,
		planTaskId: taskId,
		evidenceTaskId: taskId,
		status: 'completed',
		createdAt: 1,
		updatedAt: 2,
		completedAt: 2,
		workflowGeneration: generation,
		workspace,
	};
}

async function prepareTask(taskId: string): Promise<void> {
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: `coder:${taskId}`,
	});
	await transitionTaskWorkflowEvidence(directory, taskId, {
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: `stage-a:${taskId}`,
	});
	const session = swarmState.agentSessions.get('parent-2491')!;
	markStageBRouteRequired(session, taskId);
	advanceTaskState(session, taskId, 'coder_delegated');
	advanceTaskState(session, taskId, 'pre_check_passed');
}

async function ingest(
	taskId: string,
	role: 'reviewer' | 'test_engineer',
	callID: string,
	childSessionId: string,
): Promise<Awaited<ReturnType<typeof ingestBackgroundStageBCompletion>>> {
	const resultText =
		role === 'reviewer'
			? `[REVIEWED] | task-${taskId} | APPROVED | route accepted`
			: `[TESTED] | task-${taskId} | PASS | route accepted`;
	return ingestBackgroundStageBCompletion({
		directory,
		record: stageBRecord(
			taskId,
			role,
			callID,
			childSessionId,
			captureWorkspaceSnapshot(directory),
		),
		result: {
			text: resultText,
			chars: resultText.length,
			truncated: false,
			digest: `${callID}:digest`,
		},
	});
}

async function completeTask(taskId: string) {
	return executeUpdateTaskStatus(
		{ task_id: taskId, status: 'completed', working_directory: directory },
		undefined,
		{ sessionID: 'parent-2491' } as never,
	);
}

beforeEach(async () => {
	isolatedEnv = createIsolatedTestEnv();
	resetSwarmState();
	directory = canonicalMkdtemp('stage-b-route-enforcement-off-');
	fs.mkdirSync(path.join(directory, '.opencode'), { recursive: true });
	git('init');
	git('config', 'user.email', 'tests@example.com');
	git('config', 'user.name', 'Tests');
	fs.writeFileSync(path.join(directory, 'base.txt'), 'base\n');
	git('add', 'base.txt');
	git('commit', '-m', 'test: route fixture');
	await writePlan();
	startAgentSession('parent-2491', 'architect', directory);
});

afterEach(() => {
	resetSwarmState();
	fs.rmSync(directory, { recursive: true, force: true });
	isolatedEnv?.cleanup();
	isolatedEnv = undefined;
});

describe('background Stage-B route enforcement disabled — regression (AC1)', () => {
	test('does not stamp routeComplete:false or block tests_run advancement', async () => {
		const taskId = '1.31';
		await prepareTask(taskId);
		fs.writeFileSync(
			path.join(directory, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({ review_routing: { enforce_receipts: false } }),
		);
		await persistReviewRouteReceipt({
			projectRoot: directory,
			receipt: buildReviewRouteReceipt({
				sessionId: 'parent-2491',
				taskId,
				complexity: 'standard',
				semanticRisk: 'routine',
				requiredReviewers: ['reviewer-a', 'reviewer-b'],
				requiredTestEngineers: ['test-a'],
			}),
		});

		const reviewerResult = await ingest(
			taskId,
			'reviewer',
			'review-call-1',
			'review-child-1',
		);
		expect(reviewerResult).toMatchObject({ ok: true, consumed: true });
		expect((await readTaskEvidence(directory, taskId))?.workflow?.state).toBe(
			'reviewer_run',
		);

		const testEngineerResult = await ingest(
			taskId,
			'test_engineer',
			'test-call-1',
			'test-child-1',
		);
		expect(testEngineerResult).toMatchObject({ ok: true, consumed: true });

		const evidence = await readTaskEvidence(directory, taskId);
		expect(evidence?.required_gates).toEqual(['reviewer', 'test_engineer']);
		expect(evidence?.gates.reviewer).toBeDefined();
		expect(evidence?.gates.test_engineer).toBeDefined();

		expect(evidence?.workflow?.state).toBe('tests_run');
		expect(evidence?.gates.reviewer?.routeComplete).not.toBe(false);
		expect(evidence?.gates.test_engineer?.routeComplete).not.toBe(false);

		// With a valid plan fixture, the public completion path must also succeed.
		const completion = await completeTask(taskId);
		expect(completion.success).toBe(true);
		expect((await readTaskEvidence(directory, taskId))?.workflow?.state).toBe(
			'complete',
		);
	});

	test('parent-absent disabled mode does not require a recovery receipt', async () => {
		const taskId = '1.32';
		await prepareTask(taskId);
		fs.writeFileSync(
			path.join(directory, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({ review_routing: { enforce_receipts: false } }),
		);
		await persistReviewRouteReceipt({
			projectRoot: directory,
			receipt: buildReviewRouteReceipt({
				sessionId: 'parent-2491',
				taskId,
				complexity: 'standard',
				semanticRisk: 'routine',
				requiredReviewers: ['reviewer-a', 'reviewer-b'],
				requiredTestEngineers: ['test-a'],
			}),
		});

		// The durable task and receipt remain, but the parent session is gone.
		// Disabled enforcement must not require an identity-bound recovery receipt.
		resetSwarmState();
		const result = await ingest(
			taskId,
			'reviewer',
			'recovery-call',
			'recovery-child',
		);
		expect(result).toMatchObject({ ok: true, consumed: true });
		expect(
			(await readTaskEvidence(directory, taskId))?.gates.reviewer,
		).toBeDefined();
	});
});
