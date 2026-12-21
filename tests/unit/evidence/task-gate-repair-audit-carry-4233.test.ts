/**
 * Issues #4233/#4202 (plan R3-5, R4-4, R5-4, R6-4, R7-2): the operator force
 * repair (repair_gate_evidence -> repairTaskGateEvidence) keeps the durable
 * audit fields (retryProvenance, settledTransitionKeys,
 * supersededCoderDispatchIds) from a VALID evidence read and carries nothing
 * from a corrupt one.
 *
 * Valid-read repair is reachable through the evidence-stamped-for-a-different-
 * plan route (builds the known-requirements evidence) and through the legacy
 * reconstruction-marker route (builds the unknown-requirements evidence);
 * both builders are exercised. A corrupt read is rebuilt from the requirements
 * receipt and carries nothing; R6-4 documents the resulting residual.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolContext } from '@opencode-ai/plugin/tool';
import {
	isTaskWorkflowRoundSupersededError,
	readTaskEvidence,
	TASK_GATE_REQUIREMENTS_RECONSTRUCTION_SENTINEL,
	transitionTaskWorkflowEvidence,
	transitionTaskWorkflowEvidenceWithStatus,
} from '../../../src/gate-evidence.js';
import { derivePlanIdentityHash } from '../../../src/plan/utils.js';
import { resetSwarmState } from '../../../src/state.js';
import { executeRepairGateEvidence } from '../../../src/tools/repair-gate-evidence.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';

const TASK_ID = '1.1';
const PLAN_A = { swarm: 'test-swarm', title: 'Campaign A' };
const PLAN_B = { swarm: 'test-swarm', title: 'Campaign B' };

const AUDIT = {
	retryProvenance: [
		{ outcome: 'dispatch_no_mutation', transitionId: 'coder:B', count: 1 },
		{ outcome: 'stage_a_failed', transitionId: 'pre:1', count: 2 },
	],
	settledTransitionKeys: [
		'coder-gen-1#accepted_mutation',
		'coder:B#dispatch_no_mutation',
		'pre:1#stage_a_failed',
	],
	supersededCoderDispatchIds: ['coder:A'],
};

function writePlan(directory: string): void {
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	fs.writeFileSync(
		path.join(directory, 'package.json'),
		JSON.stringify({ name: 'task-gate-repair-audit-carry-4233' }),
	);
	fs.writeFileSync(
		path.join(directory, '.swarm', 'plan.json'),
		JSON.stringify({
			schema_version: '1.0.0',
			...PLAN_A,
			current_phase: 1,
			phases: [
				{
					id: 1,
					name: 'Phase 1',
					status: 'in_progress',
					tasks: [
						{
							id: TASK_ID,
							phase: 1,
							status: 'in_progress',
							size: 'small',
							description: 'Audit carry task',
							depends: [],
							files_touched: ['src/example.ts'],
						},
					],
				},
			],
		}),
	);
}

describe('repair_gate_evidence carries the durable audit fields (#4233/#4202)', () => {
	let directory: string;
	let cleanup: () => void;

	beforeEach(() => {
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir(
			'repair-audit-carry-4233-',
		));
		writePlan(directory);
	});

	afterEach(() => {
		resetSwarmState();
		cleanup();
	});

	const evidenceFile = () =>
		path.join(directory, '.swarm', 'evidence', `${TASK_ID}.json`);
	const readFile = (): Record<string, any> =>
		JSON.parse(fs.readFileSync(evidenceFile(), 'utf8'));
	const writeFile = (value: Record<string, unknown>) =>
		fs.writeFileSync(evidenceFile(), JSON.stringify(value, null, 2));
	const t = (event: Record<string, unknown>) =>
		transitionTaskWorkflowEvidence(directory, TASK_ID, event as never);
	const repair = () =>
		executeRepairGateEvidence(
			{ task_id: TASK_ID, reason: 'force repair audit carry' },
			directory,
			{ agent: 'architect' } as ToolContext,
		);

	/**
	 * Generation 1 (receipt-backed), call A replaced by call B, B settled with
	 * a charge, then a Stage A charge: all three audit fields populated.
	 */
	async function seedAuditedWorkflow(): Promise<void> {
		await t({
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'coder-gen-1',
		});
		await t({
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:A',
		});
		await t({
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:B',
		});
		await t({
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:B',
		});
		await t({
			type: 'stage_a_failed',
			expectedGeneration: 1,
			transitionId: 'pre:1',
		});
		expect(readFile().workflow).toMatchObject({
			generation: 1,
			retryCount: 2,
			...AUDIT,
		});
	}

	/** Make healthy evidence a valid-read repair candidate. */
	const MAKE_VALID_REPAIRABLE: Array<[string, () => void]> = [
		[
			'evidence stamped for a different plan (known-requirements builder)',
			() => {
				const evidence = readFile();
				writeFile({
					...evidence,
					planId: 'old-plan',
					planIdentityHash: derivePlanIdentityHash(PLAN_B),
				});
			},
		],
		[
			'legacy reconstruction marker (unknown-requirements builder)',
			() => {
				const evidence = readFile();
				writeFile({
					...evidence,
					required_gates: [
						...evidence.required_gates,
						TASK_GATE_REQUIREMENTS_RECONSTRUCTION_SENTINEL,
					],
				});
			},
		],
	];

	for (const [label, makeRepairable] of MAKE_VALID_REPAIRABLE) {
		test(`R5-4: a valid-read force repair of ${label} carries all three fields`, async () => {
			await seedAuditedWorkflow();
			makeRepairable();

			const result = await repair();

			expect(result.success).toBe(true);
			expect(result.repaired).toBe(true);
			expect(result.repaired_generation).toBe(2);
			const rebuilt = readFile();
			// The budget and round reset (the rebuild is a fresh idle generation)...
			expect(rebuilt.workflow).toMatchObject({
				state: 'idle',
				generation: 2,
				retryCount: 0,
				retryHistory: [],
				retryEpoch: 0,
				lastOutcome: 'repair_idle',
				...AUDIT,
			});
			expect(rebuilt.workflow.openCoderDispatchId).toBeUndefined();
			// ...while the audit survives, and zod keeps it on a normal read.
			const read = await readTaskEvidence(directory, TASK_ID);
			expect(read?.workflow).toMatchObject(AUDIT);
		});
	}

	test('R5-4/R4-4: carried keys and ring still gate replays at the rebuilt generation', async () => {
		await seedAuditedWorkflow();
		MAKE_VALID_REPAIRABLE[0]![1]();
		const result = await repair();
		expect(result.repaired_generation).toBe(2);

		// The settled no-mutation replays as a duplicate: no second charge.
		const replay = await transitionTaskWorkflowEvidenceWithStatus(
			directory,
			TASK_ID,
			{
				type: 'dispatch_no_mutation',
				agentType: 'coder',
				expectedGeneration: 2,
				transitionId: 'coder:B',
			},
		);
		expect(replay.duplicated).toBe(true);
		expect(readFile().workflow.retryCount).toBe(0);

		// The replaced round stays dead across the repair.
		const error = await t({
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 2,
			transitionId: 'coder:A',
		}).catch((e: unknown) => e);
		expect(isTaskWorkflowRoundSupersededError(error)).toBe(true);
		expect(readFile().workflow.retryCount).toBe(0);
	});

	test('R5-4: a valid-read repair of a task with no audit fields adds none', async () => {
		await t({
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'coder-gen-1',
		});
		MAKE_VALID_REPAIRABLE[0]![1]();
		const result = await repair();
		expect(result.success).toBe(true);
		const { workflow } = readFile();
		expect(workflow.retryProvenance).toBeUndefined();
		expect(workflow.supersededCoderDispatchIds).toBeUndefined();
		// The accepted_mutation key is the only audit entry the task ever had.
		expect(workflow.settledTransitionKeys).toEqual([
			'coder-gen-1#accepted_mutation',
		]);
	});

	const CORRUPT_READS: Array<[string, () => void]> = [
		[
			'truncated JSON',
			() => fs.writeFileSync(evidenceFile(), '{"taskId":"1.1","workflow":{'),
		],
		[
			'non-JSON bytes',
			() =>
				fs.writeFileSync(evidenceFile(), Buffer.from([0xff, 0xfe, 0x00, 0x7b])),
		],
		[
			'parseable JSON that fails the schema (65 provenance entries)',
			() => {
				const evidence = readFile();
				evidence.workflow.retryProvenance = Array.from(
					{ length: 65 },
					(_, i) => ({
						outcome: 'stage_a_failed',
						transitionId: `over:${i}`,
						count: 3,
					}),
				);
				writeFile(evidence);
			},
		],
	];

	for (const [label, corrupt] of CORRUPT_READS) {
		test(`R5-4: a corrupt (${label}) force repair carries nothing and does not throw`, async () => {
			await seedAuditedWorkflow();
			corrupt();

			const result = await repair();

			expect(result.success).toBe(true);
			expect(result.repaired).toBe(true);
			const { workflow } = readFile();
			expect(workflow.state).toBe('idle');
			expect(workflow.retryCount).toBe(0);
			expect(workflow.lastOutcome).toBe('repair_idle');
			expect(workflow.retryProvenance).toBeUndefined();
			expect(workflow.settledTransitionKeys).toBeUndefined();
			expect(workflow.supersededCoderDispatchIds).toBeUndefined();
			expect(await readTaskEvidence(directory, TASK_ID)).not.toBeNull();
		});
	}

	/**
	 * Receipt-backed generation 1 with a charged no-mutation 'coder:B' (call A
	 * replaced), then repair_idle to generation 2. repair_idle writes no
	 * requirements receipt, so the receipt lags the evidence generation.
	 */
	async function seedChargedThenRepairIdle(): Promise<void> {
		await t({
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'coder-gen-1',
		});
		await t({
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:A',
		});
		await t({
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:B',
		});
		await t({
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:B',
		});
		await t({
			type: 'repair_idle',
			expectedGeneration: 1,
			transitionId: 'repair:r1',
		});
		expect(readFile().workflow).toMatchObject({
			generation: 2,
			state: 'idle',
			retryCount: 0,
		});
	}

	const replayB = (generation: number) =>
		transitionTaskWorkflowEvidenceWithStatus(directory, TASK_ID, {
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: generation,
			transitionId: 'coder:B',
		});

	test('R6-4 documented residual: after repair_idle, a corrupt-read repair resets provenance and keys, so a replay at the rebuilt generation is admitted and charges once', async () => {
		await seedChargedThenRepairIdle();

		// Control: with healthy evidence the retained key makes the replay a no-op.
		const control = await replayB(2);
		expect(control.duplicated).toBe(true);
		expect(readFile().workflow.retryCount).toBe(0);

		fs.writeFileSync(evidenceFile(), '{"taskId":"1.1","broken":');
		const result = await repair();
		// Precondition for the residual: the receipt lagged, so the rebuild
		// lands on the same generation the replay targets.
		expect(result.success).toBe(true);
		expect(result.repaired_generation).toBe(2);
		expect(readFile().workflow.settledTransitionKeys).toBeUndefined();

		const replay = await replayB(2);
		expect(replay.duplicated).toBe(false);
		const { workflow } = readFile();
		expect(workflow.retryCount).toBe(1);
		expect(workflow.retryProvenance).toEqual([
			{ outcome: 'dispatch_no_mutation', transitionId: 'coder:B', count: 1 },
		]);
		expect(workflow.settledTransitionKeys).toEqual([
			'coder:B#dispatch_no_mutation',
		]);

		// A second replay is deduped again by the freshly recorded key.
		expect((await replayB(2)).duplicated).toBe(true);
		expect(readFile().workflow.retryCount).toBe(1);
	});

	test('R6-4 documented residual: replays at an older generation still fail the generation check', async () => {
		await seedChargedThenRepairIdle();
		fs.writeFileSync(evidenceFile(), '{"taskId":"1.1","broken":');
		const result = await repair();
		expect(result.repaired_generation).toBe(2);

		const error = await replayB(1).catch((e: unknown) => e);
		expect(String((error as Error).message)).toContain(
			'TASK_WORKFLOW_GENERATION_MISMATCH',
		);
		expect(readFile().workflow.retryCount).toBe(0);
	});

	test('R6-4 documented residual: the ring is reset too, so a replaced call is admitted after a corrupt-read repair', async () => {
		await seedChargedThenRepairIdle();
		// Control: the retained ring refuses a NEW settlement id for ringed call A.
		const settleA = (id: string) =>
			t({
				type: 'dispatch_no_mutation',
				agentType: 'coder',
				expectedGeneration: 2,
				transitionId: 'background-coder:late-A',
				context: { settlesCoderDispatchId: 'coder:A' },
			}).then(() => id);
		const refused = await settleA('control').catch((e: unknown) => e);
		expect(isTaskWorkflowRoundSupersededError(refused)).toBe(true);

		fs.writeFileSync(evidenceFile(), '{"taskId":"1.1","broken":');
		const result = await repair();
		expect(result.repaired_generation).toBe(2);

		await settleA('admitted');
		expect(readFile().workflow.retryCount).toBe(1);
	});
});
