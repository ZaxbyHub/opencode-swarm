/**
 * #4164: `retain_stage_b_verdicts` is an explicit force-repair opt-in.
 *
 * update_task_status force repair is the only producer of the reducer's
 * repair_idle (via repairTaskWorkflowUnderPlanLock, directly or through the
 * lazy replay of a PREPARED task-repair WAL). These tests pin the tool-level
 * contract:
 *  - the flag keeps reviewer/test_engineer/critic and still clears
 *    pre_check/critic_sounding_board/council, and is persisted in the WAL and
 *    the task_workflow_repaired audit event;
 *  - a PREPARED WAL replayed after a crash applies exactly the flag that was
 *    requested, and a legacy WAL without the field replays as the full clear;
 *  - the flag is part of the transition_id idempotency identity;
 *  - a non-boolean flag is refused before any mutation.
 * The default (no flag) full clear is pinned by
 * update-task-status-transactional-2098.test.ts; the end-to-end
 * recover_stage_a_task path lives in
 * update-task-status-retain-stage-b-e2e-4164.test.ts.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolContext } from '@opencode-ai/plugin/tool';
import { resetSwarmState } from '../../../src/state';
import {
	_internals,
	executeUpdateTaskStatus,
} from '../../../src/tools/update-task-status';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const CTX = { sessionID: 'caller' } as ToolContext;
const ALL_GATES = [
	'pre_check',
	'reviewer',
	'test_engineer',
	'critic',
	'critic_sounding_board',
	'council',
] as const;

let directory = '';
let cleanup = (): void => {};
let originalUpdateTaskStatus: typeof _internals.updateTaskStatus;

function swarmPath(...segments: string[]): string {
	return path.join(directory, '.swarm', ...segments);
}

function readJson(filePath: string): Record<string, unknown> {
	return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

function writePlan(taskStatus: 'completed' | 'in_progress'): void {
	fs.writeFileSync(
		swarmPath('plan.json'),
		JSON.stringify(
			{
				schema_version: '1.0.0',
				title: 'Retain Stage B verdicts test',
				swarm: 'test-swarm',
				current_phase: 1,
				phases: [
					{
						id: 1,
						name: 'Phase 1',
						status: taskStatus === 'completed' ? 'complete' : 'in_progress',
						tasks: [
							{
								id: '1.1',
								phase: 1,
								status: taskStatus,
								size: 'small',
								description: 'Exact task',
								depends: [],
								files_touched: ['src/exact.ts'],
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

/** tests_run@3 with every workflow gate proof present. */
function seedSettledEvidence(): void {
	const gates: Record<string, unknown> = {};
	ALL_GATES.forEach((gate, index) => {
		gates[gate] = {
			sessionId: `ses-${gate}`,
			timestamp: `2026-01-01T00:00:0${index}Z`,
			agent: gate,
		};
	});
	fs.mkdirSync(swarmPath('evidence'), { recursive: true });
	fs.writeFileSync(
		swarmPath('evidence', '1.1.json'),
		JSON.stringify(
			{
				taskId: '1.1',
				required_gates: ['reviewer', 'test_engineer'],
				gates,
				workflow: {
					schema: 'exact-task-v1',
					state: 'tests_run',
					generation: 3,
					retryCount: 0,
					lastOutcome: 'stage_b_completed',
					updatedAt: '2026-01-01T00:00:06Z',
				},
			},
			null,
			2,
		),
	);
}

function repairArgs(transitionId: string, retain?: unknown) {
	return {
		task_id: '1.1',
		status: 'in_progress',
		force: true,
		expected_state: 'tests_run',
		expected_generation: 3,
		target_state: 'idle' as const,
		reason: 'administrative reopen of unchanged code',
		transition_id: transitionId,
		...(retain === undefined ? {} : { retain_stage_b_verdicts: retain }),
	} as Parameters<typeof executeUpdateTaskStatus>[0];
}

function readGates(): Record<string, unknown> {
	return readJson(swarmPath('evidence', '1.1.json')).gates as Record<
		string,
		unknown
	>;
}

function readRepairWal(): Record<string, unknown> {
	return readJson(swarmPath('task-repairs', '1.1.json'));
}

function readRepairAuditEvents(): Record<string, unknown>[] {
	return fs
		.readFileSync(swarmPath('events.jsonl'), 'utf-8')
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.filter((event) => event.type === 'task_workflow_repaired');
}

function expectRetainedSplit(): void {
	const gates = readGates();
	expect(gates.reviewer).toBeDefined();
	expect(gates.test_engineer).toBeDefined();
	expect(gates.critic).toBeDefined();
	expect(gates.pre_check).toBeUndefined();
	expect(gates.critic_sounding_board).toBeUndefined();
	expect(gates.council).toBeUndefined();
}

function expectFullClear(): void {
	const gates = readGates();
	for (const gate of ALL_GATES) expect(gates[gate]).toBeUndefined();
}

/** A PREPARED repair WAL in the pre-#4164 shape, plus optional extra fields. */
function seedPreparedWal(extra: Record<string, unknown> = {}): void {
	fs.mkdirSync(swarmPath('task-repairs'), { recursive: true });
	fs.writeFileSync(
		swarmPath('task-repairs', '1.1.json'),
		JSON.stringify({
			version: 1,
			state: 'PREPARED',
			taskId: '1.1',
			transitionId: 'legacy-repair',
			reason: 'pre-#4164 repair',
			actor: 'architect',
			oldPlanStatus: 'completed',
			newPlanStatus: 'in_progress',
			oldWorkflowState: 'tests_run',
			newWorkflowState: 'idle',
			oldGeneration: 3,
			generation: 4,
			recordedAt: '2026-08-14T00:00:00.000Z',
			...extra,
		}),
	);
}

/**
 * Crash window: the plan projection is written, then the process dies before
 * the evidence transition (the shape lazy recovery must finish from the WAL).
 */
function injectCrashAfterPlanWrite(): void {
	_internals.updateTaskStatus = mock(async (...args) => {
		await originalUpdateTaskStatus(...args);
		throw new Error('injected crash after plan write');
	}) as typeof _internals.updateTaskStatus;
}

beforeEach(() => {
	resetSwarmState();
	({ dir: directory, cleanup } = createSafeTestDir('uts-retain-4164-'));
	fs.mkdirSync(swarmPath(), { recursive: true });
	writePlan('completed');
	seedSettledEvidence();
	originalUpdateTaskStatus = _internals.updateTaskStatus;
});

afterEach(() => {
	_internals.updateTaskStatus = originalUpdateTaskStatus;
	resetSwarmState();
	cleanup();
});

describe('update_task_status retain_stage_b_verdicts (#4164)', () => {
	test('flag true keeps reviewer/test_engineer/critic and clears pre_check/sounding board/council', async () => {
		const result = await executeUpdateTaskStatus(
			repairArgs('retain-1', true),
			directory,
			CTX,
		);

		expect(result.success).toBe(true);
		expect(readJson(swarmPath('evidence', '1.1.json')).workflow).toMatchObject({
			state: 'idle',
			generation: 4,
			lastTransitionId: 'retain-1',
		});
		expectRetainedSplit();
		expect(readRepairWal()).toMatchObject({
			state: 'COMMITTED',
			retainStageBVerdicts: true,
		});
		const audit = readRepairAuditEvents();
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({
			transitionId: 'retain-1',
			retainStageBVerdicts: true,
		});
	});

	test('flag absent clears every gate and records false in the WAL and audit event', async () => {
		const result = await executeUpdateTaskStatus(
			repairArgs('default-1'),
			directory,
			CTX,
		);

		expect(result.success).toBe(true);
		expectFullClear();
		expect(readRepairWal()).toMatchObject({
			state: 'COMMITTED',
			retainStageBVerdicts: false,
		});
		expect(readRepairAuditEvents()[0]).toMatchObject({
			transitionId: 'default-1',
			retainStageBVerdicts: false,
		});
	});

	test('a non-boolean flag is refused with TASK_REPAIR_INVALID and nothing changes', async () => {
		const planBefore = fs.readFileSync(swarmPath('plan.json'), 'utf-8');
		const evidenceBefore = fs.readFileSync(
			swarmPath('evidence', '1.1.json'),
			'utf-8',
		);

		const result = await executeUpdateTaskStatus(
			repairArgs('bad-flag', 'yes'),
			directory,
			CTX,
		);

		expect(result.success).toBe(false);
		expect(result.message).toContain('TASK_REPAIR_INVALID');
		expect(result.errors?.join(' ')).toContain('retain_stage_b_verdicts');
		expect(fs.readFileSync(swarmPath('plan.json'), 'utf-8')).toBe(planBefore);
		expect(fs.readFileSync(swarmPath('evidence', '1.1.json'), 'utf-8')).toBe(
			evidenceBefore,
		);
		expect(fs.existsSync(swarmPath('task-repairs', '1.1.json'))).toBe(false);
	});

	test('PREPARED WAL replay after an injected crash applies the requested flag', async () => {
		injectCrashAfterPlanWrite();
		const crashed = await executeUpdateTaskStatus(
			repairArgs('crash-retain', true),
			directory,
			CTX,
		);
		expect(crashed.success).toBe(false);
		expect(crashed.errors).toContain('injected crash after plan write');
		expect(readRepairWal()).toMatchObject({
			state: 'PREPARED',
			retainStageBVerdicts: true,
		});
		// The evidence still holds the pre-repair generation and every gate.
		expect(readJson(swarmPath('evidence', '1.1.json')).workflow).toMatchObject({
			state: 'tests_run',
			generation: 3,
		});

		// A plain (non-force) call lazily finishes the repair from the WAL
		// alone: the caller passes no flag, so retention can only come from
		// the persisted request.
		_internals.updateTaskStatus = originalUpdateTaskStatus;
		const resumed = await executeUpdateTaskStatus(
			{ task_id: '1.1', status: 'in_progress' },
			directory,
			CTX,
		);

		expect(resumed.success).toBe(true);
		expect(readJson(swarmPath('evidence', '1.1.json')).workflow).toMatchObject({
			state: 'idle',
			generation: 4,
			lastTransitionId: 'crash-retain',
		});
		expectRetainedSplit();
		expect(readRepairWal()).toMatchObject({
			state: 'COMMITTED',
			retainStageBVerdicts: true,
		});
		expect(readRepairAuditEvents()[0]).toMatchObject({
			transitionId: 'crash-retain',
			retainStageBVerdicts: true,
		});
	});

	test('a legacy PREPARED WAL without the field replays as the full clear', async () => {
		writePlan('in_progress');
		seedPreparedWal();

		const resumed = await executeUpdateTaskStatus(
			{ task_id: '1.1', status: 'in_progress' },
			directory,
			CTX,
		);

		expect(resumed.success).toBe(true);
		expect(readJson(swarmPath('evidence', '1.1.json')).workflow).toMatchObject({
			state: 'idle',
			generation: 4,
			lastTransitionId: 'legacy-repair',
		});
		expectFullClear();
		const wal = readRepairWal();
		expect(wal.state).toBe('COMMITTED');
		expect(wal.retainStageBVerdicts).toBeUndefined();
		expect(readRepairAuditEvents()[0]).toMatchObject({
			transitionId: 'legacy-repair',
			retainStageBVerdicts: false,
		});
	});

	test('a PREPARED WAL with a non-boolean flag fails closed instead of guessing', async () => {
		writePlan('in_progress');
		seedPreparedWal({ retainStageBVerdicts: 'true' });
		const evidenceBefore = fs.readFileSync(
			swarmPath('evidence', '1.1.json'),
			'utf-8',
		);

		const result = await executeUpdateTaskStatus(
			{ task_id: '1.1', status: 'in_progress' },
			directory,
			CTX,
		);

		expect(result.success).toBe(false);
		expect(result.errors?.join(' ')).toContain('TASK_REPAIR_WAL_UNREADABLE');
		expect(fs.readFileSync(swarmPath('evidence', '1.1.json'), 'utf-8')).toBe(
			evidenceBefore,
		);
	});

	test('the flag is part of the idempotency identity (COMMITTED and PREPARED)', async () => {
		const committed = await executeUpdateTaskStatus(
			repairArgs('idem-committed', true),
			directory,
			CTX,
		);
		expect(committed.success).toBe(true);
		// Same transition_id, same flag: idempotent success.
		const replay = await executeUpdateTaskStatus(
			repairArgs('idem-committed', true),
			directory,
			CTX,
		);
		expect(replay.success).toBe(true);
		// Same transition_id, different flag (explicit false and omitted).
		for (const retain of [false, undefined]) {
			const conflict = await executeUpdateTaskStatus(
				repairArgs('idem-committed', retain),
				directory,
				CTX,
			);
			expect(conflict.success).toBe(false);
			expect(conflict.errors?.join(' ')).toContain(
				'TASK_REPAIR_IDEMPOTENCY_CONFLICT',
			);
		}
		expectRetainedSplit();
		expect(readRepairAuditEvents()).toHaveLength(1);
	});

	test('a PREPARED repair retried with a different flag conflicts and keeps its own request', async () => {
		injectCrashAfterPlanWrite();
		const crashed = await executeUpdateTaskStatus(
			repairArgs('idem-prepared'),
			directory,
			CTX,
		);
		expect(crashed.success).toBe(false);
		expect(readRepairWal()).toMatchObject({
			state: 'PREPARED',
			retainStageBVerdicts: false,
		});
		_internals.updateTaskStatus = originalUpdateTaskStatus;

		// The exact retry shape skips lazy recovery and reaches the CAS
		// comparison, which must refuse to upgrade a full-clear request into a
		// retaining one.
		const conflict = await executeUpdateTaskStatus(
			repairArgs('idem-prepared', true),
			directory,
			CTX,
		);
		expect(conflict.success).toBe(false);
		expect(conflict.errors?.join(' ')).toContain(
			'TASK_REPAIR_IDEMPOTENCY_CONFLICT',
		);
		expect(readRepairWal().state).toBe('PREPARED');
		expect(readJson(swarmPath('evidence', '1.1.json')).workflow).toMatchObject({
			state: 'tests_run',
			generation: 3,
		});

		// The original request still finishes exactly as prepared.
		const finished = await executeUpdateTaskStatus(
			repairArgs('idem-prepared'),
			directory,
			CTX,
		);
		expect(finished.success).toBe(true);
		expectFullClear();
	});
});
