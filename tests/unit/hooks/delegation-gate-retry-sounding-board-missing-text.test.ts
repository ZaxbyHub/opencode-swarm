/**
 * #4379 AC2: `approve_retry_sounding_board` refuses a task-bound, accepted
 * sounding-board record whose answer text is gone. Before the fix the verdict
 * check ran only when the text was present, so a record without text was proof.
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

	async function seedAcceptedRecord(withText: boolean): Promise<void> {
		const workflowGeneration = await seedStageAPassed(directory, TASK);
		await recordPendingDelegation(directory, {
			correlationId: SOUNDING_BOARD,
			jobId: null,
			subagentSessionId: SOUNDING_BOARD,
			parentSessionId: 'ses_parent',
			callID: `call-${SOUNDING_BOARD}`,
			normalizedAgent: 'critic_sounding_board',
			swarmPrefixedAgent: 'critic_sounding_board',
			planTaskId: TASK,
			evidenceTaskId: TASK,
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
				...(withText ? { text: ANSWER } : {}),
				chars: ANSWER.length,
				truncated: false,
				digest,
			},
		});
		expect(claimed?.disposition).toBe('claimed');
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
		// The fixture is the shape of the issue: accepted, bound, this epoch.
		const record = findByCorrelationId(directory, SOUNDING_BOARD);
		expect(record?.ingestion?.outcome).toBe('accepted');
		expect(record?.planTaskId).toBe(TASK);
		expect(record?.workflowGeneration).toBe(workflowGeneration);
		expect(record?.terminalResult?.result.text).toBe(
			withText ? ANSWER : undefined,
		);
		// The proof is read only while the retry slot is absent.
		expect(hasRetrySlot()).toBe(false);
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

	test('without the text the approval is refused and nothing is written', async () => {
		await seedAcceptedRecord(false);

		await expect(approve()).rejects.toThrow(
			'APPROVE_RETRY_CONSULTATION_REQUIRED',
		);

		expect(hasRetrySlot()).toBe(false);
		const evidence = await readTaskEvidence(directory, TASK);
		expect(evidence?.gates.critic_sounding_board).toBeUndefined();
	});

	test('control: the same record with its APPROVED text passes', async () => {
		await seedAcceptedRecord(true);

		expect((await approve()).taskId).toBe(TASK);

		expect(hasRetrySlot()).toBe(true);
		const evidence = await readTaskEvidence(directory, TASK);
		expect(evidence?.gates.critic_sounding_board).toBeDefined();
	});
});
