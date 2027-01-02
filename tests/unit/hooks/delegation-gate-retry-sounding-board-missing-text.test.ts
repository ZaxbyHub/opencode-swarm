/**
 * #4379 AC2: `approve_retry_sounding_board` refuses a task-bound, accepted
 * sounding-board record whose answer text is gone. Before the fix the verdict
 * check ran only when the text was present, so a record without text was proof.
 * It also refuses a truncated answer, and an answer without a task when the
 * newest coder round before it has no task.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	buildBackgroundCompletionEventId,
	claimDelegationIngestion,
	claimTerminalResult,
	findByCorrelationId,
	recordDelegationIngestionResult,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { readCoreEvents } from '../../../src/events/core-events';
import { readTaskEvidence } from '../../../src/gate-evidence';
import { forceRecordRetrySoundingBoardApproval } from '../../../src/hooks/delegation-gate';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { seedStageAPassed } from '../../helpers/task-workflow-evidence';
import { withFrozenClockAsync } from '../../helpers/test-clock.js';

const TASK = '1.1';
const SOUNDING_BOARD = 'ses_sounding_board';
const ANSWER = 'Verdict: APPROVED\nCategory: architecture\nReasoning: sound';

describe('#4379 AC2: a sounding-board record without text is no consultation proof', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(async () => {
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir('dg-retry-sb-no-text-'));
		await writeApprovedPlan(directory, [
			{ id: TASK, files: ['src/feature.ts'] },
		]);
	});

	afterEach(() => {
		closeAllProjectDbs();
		resetSwarmState();
		cleanup();
	});

	/** A completed sounding board of this epoch; `taskId` null: not bound. */
	async function seedCompletedRecord(
		taskId: string | null,
		answer: { text?: string; truncated?: boolean },
	): Promise<string> {
		const workflowGeneration = await seedStageAPassed(directory, TASK);
		await recordPendingDelegation(directory, {
			correlationId: SOUNDING_BOARD,
			jobId: null,
			subagentSessionId: SOUNDING_BOARD,
			parentSessionId: 'ses_parent',
			callID: `call-${SOUNDING_BOARD}`,
			normalizedAgent: 'critic_sounding_board',
			swarmPrefixedAgent: 'critic_sounding_board',
			planTaskId: taskId,
			evidenceTaskId: taskId,
			workflowGeneration,
		});
		const digest = createHash('sha256').update(ANSWER).digest('hex');
		const eventId = buildBackgroundCompletionEventId({
			correlationId: SOUNDING_BOARD,
			jobId: null,
			status: 'completed',
			resultDigest: digest,
		});
		const claimed = await claimTerminalResult(directory, SOUNDING_BOARD, {
			eventId,
			status: 'completed',
			recordedAt: 1_700_000_000_000,
			result: {
				...(answer.text === undefined ? {} : { text: answer.text }),
				chars: ANSWER.length,
				truncated: answer.truncated === true,
				digest,
			},
		});
		expect(claimed?.disposition).toBe('claimed');
		const record = findByCorrelationId(directory, SOUNDING_BOARD);
		expect(record?.planTaskId).toBe(taskId);
		expect(record?.workflowGeneration).toBe(workflowGeneration);
		// The proof is read only while the retry slot is absent.
		expect(hasRetrySlot()).toBe(false);
		return eventId;
	}

	/** The shape of the issue: accepted, bound to the task, this epoch. */
	async function seedAcceptedRecord(answer: {
		text?: string;
		truncated?: boolean;
	}): Promise<void> {
		const eventId = await seedCompletedRecord(TASK, answer);
		const ingestion = await claimDelegationIngestion(
			directory,
			SOUNDING_BOARD,
			{ claimantId: eventId },
		);
		if (ingestion?.disposition !== 'claimed') throw new Error('not claimed');
		await recordDelegationIngestionResult(
			directory,
			SOUNDING_BOARD,
			ingestion.record.ingestion!.claimToken,
			true,
			{ outcome: 'accepted' },
		);
		const record = findByCorrelationId(directory, SOUNDING_BOARD);
		expect(record?.ingestion?.outcome).toBe('accepted');
		expect(record?.terminalResult?.result.text).toBe(answer.text);
		expect(record?.terminalResult?.result.truncated).toBe(
			answer.truncated === true,
		);
	}

	/** A coder round that was dispatched `secondsAgo` before now. */
	async function seedCoder(
		child: string,
		taskId: string | null,
		secondsAgo: number,
	): Promise<void> {
		await withFrozenClockAsync(
			() =>
				recordPendingDelegation(directory, {
					correlationId: child,
					jobId: null,
					subagentSessionId: child,
					parentSessionId: 'ses_parent',
					callID: `call-${child}`,
					normalizedAgent: 'coder',
					swarmPrefixedAgent: 'coder',
					planTaskId: taskId,
					evidenceTaskId: taskId,
				}),
			{ fixedNow: Date.now() - secondsAgo * 1_000 },
		);
	}

	function hasRetrySlot(): boolean {
		return readCoreEvents(directory).text.includes(
			'sounding_board_consultation',
		);
	}

	function approve() {
		ensureAgentSession('ses_architect', 'architect', directory);
		return forceRecordRetrySoundingBoardApproval(directory, 'ses_architect', {
			taskId: TASK,
		});
	}

	async function expectRefused(): Promise<void> {
		await expect(approve()).rejects.toThrow(
			'APPROVE_RETRY_CONSULTATION_REQUIRED',
		);
		expect(hasRetrySlot()).toBe(false);
		const evidence = await readTaskEvidence(directory, TASK);
		expect(evidence?.gates.critic_sounding_board).toBeUndefined();
	}

	test('without the text the approval is refused and writes no slot and no gate', async () => {
		await seedAcceptedRecord({});
		await expectRefused();
	});

	test('a truncated answer with APPROVED in its head is refused', async () => {
		await seedAcceptedRecord({ text: ANSWER, truncated: true });
		await expectRefused();
	});

	test('an unbound answer is refused when the newest coder round has no task', async () => {
		await seedCoder('ses_coder_older', TASK, 20);
		await seedCoder('ses_coder_newer', null, 10);
		await seedCompletedRecord(null, { text: ANSWER });
		await expectRefused();
	});

	test('control: an unbound answer passes when the newest coder round has the task', async () => {
		await seedCoder('ses_coder_older', null, 20);
		await seedCoder('ses_coder_newer', TASK, 10);
		await seedCompletedRecord(null, { text: ANSWER });

		expect((await approve()).taskId).toBe(TASK);
	});

	test('control: the same record with its APPROVED text passes', async () => {
		await seedAcceptedRecord({ text: ANSWER });

		expect((await approve()).taskId).toBe(TASK);

		expect(hasRetrySlot()).toBe(true);
		const evidence = await readTaskEvidence(directory, TASK);
		expect(evidence?.gates.critic_sounding_board).toBeDefined();
	});
});
