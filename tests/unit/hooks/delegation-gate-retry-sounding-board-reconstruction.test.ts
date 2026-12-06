/**
 * 2026-12-05 consumer field incident (3.9/3.22 completion wedges): an epoch
 * that rotated WITHOUT the retry-threshold error firing leaves a REAL
 * sounding-board consultation un-slotted, and the approve_retry_sounding_board
 * escape hatch refused in exactly the recorder-failure mode it exists to
 * repair. The hatch reconstructs the missing slot from durable proof the
 * consultation ran — bound to the CURRENT retry epoch, durably accepted with
 * an APPROVED verdict, attributed at SB dispatch time — and still refuses
 * without such proof. (Sibling of delegation-gate-retry-sounding-board-manual
 * to stay under the FR-006 500-line test-file cap.)
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	appendDelegationTransition,
	buildBackgroundCompletionEventId,
	claimDelegationIngestion,
	claimTerminalResult,
	type DurableIngestionOutcome,
	recordDelegationIngestionResult,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { closeAllProjectDbs, getProjectDb } from '../../../src/db/project-db';
import { readCoreEvents } from '../../../src/events/core-events';
import {
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { forceRecordRetrySoundingBoardApproval } from '../../../src/hooks/delegation-gate';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { seedStageAPassed } from '../../helpers/task-workflow-evidence';

function git(directory: string, args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf8',
		timeout: 5_000,
		maxBuffer: 128 * 1024,
		windowsHide: true,
	});
	if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

function slotEmitted(directory: string): boolean {
	return readCoreEvents(directory)
		.text.split('\n')
		.some((line) => {
			if (!line.trim()) return false;
			try {
				const parsed = JSON.parse(line) as { type?: string; action?: string };
				return (
					parsed.type === 'coder_retry_circuit_breaker' &&
					parsed.action === 'sounding_board_consultation'
				);
			} catch {
				return false;
			}
		});
}

const APPROVED = 'Verdict: APPROVED\nCategory: architecture\nReasoning: sound';
const REJECTED = 'Verdict: REJECTED\nCategory: architecture\nReasoning: bad';

describe('forceRecordRetrySoundingBoardApproval slot reconstruction', () => {
	let directory = '';
	let cleanup = (): void => {};
	let tick = 0;

	beforeEach(async () => {
		resetSwarmState();
		tick = 0;
		({ dir: directory, cleanup } = createSafeTestDir('dg-retry-sb-recon-'));
		git(directory, ['init']);
		git(directory, ['config', 'user.email', 'tests@example.com']);
		git(directory, ['config', 'user.name', 'Tests']);
		fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
		fs.writeFileSync(path.join(directory, 'src', 'feature.ts'), 'export {};\n');
		fs.writeFileSync(path.join(directory, 'src', 'other.ts'), 'export {};\n');
		git(directory, ['add', 'src/feature.ts', 'src/other.ts']);
		git(directory, ['commit', '-m', 'test: seed repository']);
		fs.appendFileSync(
			path.join(directory, '.git', 'info', 'exclude'),
			'\n.swarm/\n',
		);
		await writeApprovedPlan(directory, [
			{ id: '1.1', files: ['src/feature.ts'] },
			{ id: '1.2', files: ['src/other.ts'] },
		]);
	});

	afterEach(() => {
		closeAllProjectDbs();
		resetSwarmState();
		cleanup();
	});

	async function seedTask(taskId: string): Promise<number> {
		const parent = ensureAgentSession('parent-seed', 'architect', directory);
		parent.currentTaskId = taskId;
		return await seedStageAPassed(directory, taskId);
	}

	/** Open a retry epoch: stage_b_failed sets retryEpoch = generation + 1. */
	async function failStageB(taskId: string, generation: number) {
		await transitionTaskWorkflowEvidence(directory, taskId, {
			type: 'stage_b_failed',
			gate: 'reviewer',
			expectedGeneration: generation,
			transitionId: `test-fail:${taskId}:${generation}`,
		});
	}

	/** Strictly increasing createdAt so dispatch order is deterministic. */
	async function nextTick(): Promise<void> {
		tick += 1;
		await new Promise((resolve) => setTimeout(resolve, 4));
	}

	async function seedCoder(
		sub: string,
		parent: string,
		taskId: string,
	): Promise<void> {
		await nextTick();
		await recordPendingDelegation(directory, {
			correlationId: sub,
			jobId: null,
			subagentSessionId: sub,
			parentSessionId: parent,
			callID: `call-${sub}`,
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'coder',
			planTaskId: taskId,
			evidenceTaskId: taskId,
			workspace: captureWorkspaceSnapshot(directory),
		});
	}

	/**
	 * Seed a sounding-board leg through the production store APIs. `outcome`
	 * undefined => terminal `completed` only (the task-less no-op ingestion
	 * shape); otherwise the ingestion is claimed and committed `consumed`
	 * with that semantic outcome.
	 */
	async function seedSb(input: {
		sub: string;
		parent: string;
		planTaskId: string | null;
		workflowGeneration?: number;
		text?: string;
		outcome?: DurableIngestionOutcome;
		correlationId?: string;
		swarmPrefixedAgent?: string;
		terminal?: boolean;
	}): Promise<void> {
		const correlationId = input.correlationId ?? input.sub;
		await nextTick();
		await recordPendingDelegation(directory, {
			correlationId,
			jobId: null,
			subagentSessionId: input.sub,
			parentSessionId: input.parent,
			callID: `call-${correlationId}`,
			normalizedAgent: 'critic_sounding_board',
			swarmPrefixedAgent: input.swarmPrefixedAgent ?? 'critic_sounding_board',
			planTaskId: input.planTaskId,
			evidenceTaskId: input.planTaskId,
			...(input.workflowGeneration !== undefined
				? { workflowGeneration: input.workflowGeneration }
				: {}),
			workspace: captureWorkspaceSnapshot(directory),
		});
		if (input.terminal === false) return;
		const text = input.text ?? APPROVED;
		const digest = createHash('sha256').update(text).digest('hex');
		const terminal = {
			eventId: buildBackgroundCompletionEventId({
				correlationId,
				jobId: null,
				status: 'completed',
				resultDigest: digest,
			}),
			status: 'completed' as const,
			recordedAt: Date.now(),
			result: { text, chars: text.length, truncated: false, digest },
		};
		const claim = await claimTerminalResult(directory, correlationId, terminal);
		if (claim?.disposition !== 'claimed') throw new Error('terminal claim');
		if (input.outcome === undefined) {
			await appendDelegationTransition(directory, correlationId, {
				status: 'completed',
				result: terminal.result,
				completedAt: terminal.recordedAt,
			});
			return;
		}
		const ingestion = await claimDelegationIngestion(directory, correlationId, {
			claimantId: terminal.eventId,
		});
		const token =
			ingestion && 'record' in ingestion
				? ingestion.record.ingestion?.claimToken
				: undefined;
		if (!token) throw new Error('ingestion claim');
		await recordDelegationIngestionResult(
			directory,
			correlationId,
			token,
			true,
			{ outcome: input.outcome },
		);
	}

	async function approve(taskId: string): Promise<unknown> {
		ensureAgentSession('arch-approve', 'architect', directory);
		return await forceRecordRetrySoundingBoardApproval(
			directory,
			'arch-approve',
			{ taskId, reason: 'reconstruction proof test' },
		);
	}

	async function expectRefused(taskId: string): Promise<void> {
		await expect(approve(taskId)).rejects.toThrow(
			'APPROVE_RETRY_CONSULTATION_REQUIRED',
		);
		expect(slotEmitted(directory)).toBe(false);
		expect(
			(await readTaskEvidence(directory, taskId))?.gates.critic_sounding_board,
		).toBeUndefined();
	}

	test('reconstructs the slot from a completed task-less leg via dispatch-time parent-coder binding (field shape)', async () => {
		const generation = await seedTask('1.1');
		await seedCoder('ses_coder_11', 'parent-field', '1.1');
		await seedSb({
			sub: 'ses_sb',
			parent: 'parent-field',
			planTaskId: null,
			workflowGeneration: generation,
		});
		expect(slotEmitted(directory)).toBe(false);

		const summary = (await approve('1.1')) as { taskId: string };
		expect(summary.taskId).toBe('1.1');
		expect(slotEmitted(directory)).toBe(true);
		expect(
			(await readTaskEvidence(directory, '1.1'))?.gates.critic_sounding_board,
		).toBeDefined();
	});

	test('reconstructs the slot from a directly task-bound, accepted, current-epoch leg', async () => {
		const generation = await seedTask('1.1');
		await seedSb({
			sub: 'ses_direct',
			parent: 'parent-direct',
			planTaskId: '1.1',
			workflowGeneration: generation,
			outcome: 'accepted',
		});
		await approve('1.1');
		expect(slotEmitted(directory)).toBe(true);
	});

	test('accepts a swarm-prefixed sounding-board agent name', async () => {
		const generation = await seedTask('1.1');
		await seedSb({
			sub: 'ses_prefixed',
			parent: 'p',
			planTaskId: '1.1',
			workflowGeneration: generation,
			outcome: 'accepted',
			swarmPrefixedAgent: 'mega_critic_sounding_board',
		});
		await approve('1.1');
		expect(slotEmitted(directory)).toBe(true);
	});

	test('still refuses without any durable sounding-board leg', async () => {
		await seedTask('1.1');
		await expectRefused('1.1');
	});

	test('a non-terminal sounding-board leg does not prove a consultation', async () => {
		const generation = await seedTask('1.1');
		await seedSb({
			sub: 'ses_pending',
			parent: 'p',
			planTaskId: '1.1',
			workflowGeneration: generation,
			terminal: false,
		});
		await expectRefused('1.1');
	});

	test('a direct leg that completed but was never ingested does not prove a consultation', async () => {
		const generation = await seedTask('1.1');
		await seedSb({
			sub: 'ses_notingested',
			parent: 'p',
			planTaskId: '1.1',
			workflowGeneration: generation,
		});
		await expectRefused('1.1');
	});

	for (const outcome of ['rejected', 'skipped', 'stale'] as const) {
		test(`a consumed leg whose ingestion outcome was ${outcome} does not prove a consultation`, async () => {
			const generation = await seedTask('1.1');
			await seedSb({
				sub: `ses_${outcome}`,
				parent: 'p',
				planTaskId: '1.1',
				workflowGeneration: generation,
				outcome,
			});
			await expectRefused('1.1');
		});
	}

	test('an accepted leg whose recorded verdict is REJECTED does not prove a consultation', async () => {
		const generation = await seedTask('1.1');
		await seedSb({
			sub: 'ses_rejected_verdict',
			parent: 'p',
			planTaskId: '1.1',
			workflowGeneration: generation,
			outcome: 'accepted',
			text: REJECTED,
		});
		await expectRefused('1.1');
	});

	test('a task-less completed leg without an APPROVED verdict does not prove a consultation', async () => {
		const generation = await seedTask('1.1');
		await seedCoder('ses_coder_nv', 'parent-nv', '1.1');
		await seedSb({
			sub: 'ses_nv',
			parent: 'parent-nv',
			planTaskId: null,
			workflowGeneration: generation,
			text: REJECTED,
		});
		await expectRefused('1.1');
	});

	test('a leg from an EARLIER retry epoch does not satisfy the current epoch (stale-epoch refusal)', async () => {
		const generation = await seedTask('1.1');
		await failStageB('1.1', generation);
		// retryEpoch is now generation + 1 → floor is `generation`; a leg
		// dispatched one generation earlier belongs to a previous cycle.
		await seedSb({
			sub: 'ses_stale_epoch',
			parent: 'p',
			planTaskId: '1.1',
			workflowGeneration: generation - 1,
			outcome: 'accepted',
		});
		await expectRefused('1.1');
	});

	test('a leg dispatched in the current epoch satisfies it (epoch boundary is inclusive)', async () => {
		const generation = await seedTask('1.1');
		await failStageB('1.1', generation);
		await seedSb({
			sub: 'ses_current_epoch',
			parent: 'p',
			planTaskId: '1.1',
			workflowGeneration: generation,
			outcome: 'accepted',
		});
		await approve('1.1');
		expect(slotEmitted(directory)).toBe(true);
	});

	test('a leg with no persisted workflow generation can not be epoch-bound and is refused', async () => {
		await seedTask('1.1');
		await seedSb({
			sub: 'ses_nogen',
			parent: 'p',
			planTaskId: '1.1',
			outcome: 'accepted',
		});
		await expectRefused('1.1');
	});

	test('a task-bound leg for another task never proves this task (direct equality)', async () => {
		const generation = await seedTask('1.1');
		// The parent session's latest coder binds 1.1, so an unconditional
		// parent-coder fallback would wrongly attribute the 1.2 leg to 1.1.
		await seedCoder('ses_coder_x', 'parent-x', '1.1');
		await seedSb({
			sub: 'ses_other_task',
			parent: 'parent-x',
			planTaskId: '1.2',
			workflowGeneration: generation,
			outcome: 'accepted',
		});
		await expectRefused('1.1');
	});

	test('parent-coder attribution is fixed at SB dispatch: a later coder leg for another task cannot re-attribute it', async () => {
		const generation = await seedTask('1.1');
		await seedCoder('ses_coder_a', 'parent-y', '1.2');
		await seedSb({
			sub: 'ses_sb_y',
			parent: 'parent-y',
			planTaskId: null,
			workflowGeneration: generation,
		});
		await seedCoder('ses_coder_b', 'parent-y', '1.1');
		// Approval-time latest coder is 1.1, but at dispatch it was 1.2.
		await expectRefused('1.1');
		await seedTask('1.2');
		await approve('1.2');
		expect(slotEmitted(directory)).toBe(true);
	});

	test('a task-less leg of a DIFFERENT parent session is not attributed', async () => {
		const generation = await seedTask('1.1');
		await seedCoder('ses_coder_p1', 'parent-one', '1.1');
		await seedSb({
			sub: 'ses_sb_p2',
			parent: 'parent-two',
			planTaskId: null,
			workflowGeneration: generation,
		});
		await expectRefused('1.1');
	});

	test('the latest ledger record of a sounding-board session wins over an older accepted one', async () => {
		const generation = await seedTask('1.1');
		await seedSb({
			sub: 'ses_same',
			correlationId: 'corr_old',
			parent: 'p',
			planTaskId: '1.1',
			workflowGeneration: generation,
			outcome: 'accepted',
		});
		await seedSb({
			sub: 'ses_same',
			correlationId: 'corr_new',
			parent: 'p',
			planTaskId: '1.1',
			workflowGeneration: generation,
			terminal: false,
		});
		await expectRefused('1.1');
	});

	test('an uncertain delegations ledger is reported as uncertain, not as "no consultation"', async () => {
		const generation = await seedTask('1.1');
		await seedSb({
			sub: 'ses_ok',
			parent: 'p',
			planTaskId: '1.1',
			workflowGeneration: generation,
			outcome: 'accepted',
		});
		// Inject a drifted coordination row (newer-release vocabulary).
		await seedCoder('ses_drift', 'p', '1.2');
		const db = getProjectDb(directory);
		const row = db
			.query<{ payload: string }, [string]>(
				`SELECT payload FROM coordination_state
				 WHERE namespace = 'background.pending-delegation' AND entity_key = ?`,
			)
			.get('ses_drift');
		if (!row) throw new Error('seed failed: coordination row missing');
		const payload = JSON.parse(row.payload) as Record<string, unknown>;
		payload.status = 'error';
		payload.result = {
			chars: 1,
			truncated: false,
			digest: 'a'.repeat(64),
			workflowLaneFailureClass: 'vocabulary-from-a-newer-release',
		};
		db.run(
			`UPDATE coordination_state SET status = 'error', payload = ?
			 WHERE namespace = 'background.pending-delegation' AND entity_key = ?`,
			[JSON.stringify(payload), 'ses_drift'],
		);
		await expect(approve('1.1')).rejects.toThrow(
			'APPROVE_RETRY_LEDGER_UNCERTAIN',
		);
		expect(slotEmitted(directory)).toBe(false);
	});
});
