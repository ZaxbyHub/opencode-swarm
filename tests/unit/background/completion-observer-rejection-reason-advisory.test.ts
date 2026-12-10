/**
 * Observer-level pin for the Stage-B rejection-reason observability fix
 * (2026-12-05 field incident, 3.9 Reviewer-Slot-2): the parent advisory the
 * architect reads must NAME the rejection reason, and the replay arm must
 * echo the durable reason. The store-level persistence is pinned in
 * ingestion-terminal-rejection-reason.test.ts; these tests drive the real
 * observer so reverting the reason threading into the consumed commit, or
 * the advisory's reason echo, turns them red.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	_internals,
	type DurableIngestionOutcome,
	findByCorrelationId,
	recordDelegationIngestionResult,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { seedStageAPassed } from '../../helpers/task-workflow-evidence';

// The shipped default of the phase gate (true since phase 2, follow-up
// #4070); restored after every test so the gate-off test stays hermetic.
const SHIPPED_GATE = _internals.persistTerminalIngestionReason;

const PARENT = 'ses_reason_parent';

function completionEvent(childSessionId: string, body: string) {
	return {
		event: {
			type: 'message.part.updated',
			properties: {
				part: {
					type: 'text',
					synthetic: true,
					sessionID: PARENT,
					text: `<task id="${childSessionId}" state="completed">\n${body}\n</task>`,
				},
			},
		},
	};
}

async function seedStageB(
	directory: string,
	agent: 'reviewer' | 'test_engineer',
	taskId: string,
	childSessionId: string,
): Promise<void> {
	const parent = ensureAgentSession(PARENT, 'architect', directory);
	parent.taskWorkflowStates.set(taskId, 'coder_delegated');
	const generation = await seedStageAPassed(directory, taskId);
	await recordPendingDelegation(directory, {
		correlationId: childSessionId,
		jobId: `job-${childSessionId}`,
		subagentSessionId: childSessionId,
		parentSessionId: PARENT,
		callID: `call-${childSessionId}`,
		normalizedAgent: agent,
		swarmPrefixedAgent: agent,
		planTaskId: taskId,
		evidenceTaskId: taskId,
		workflowGeneration: generation,
		workspace: captureWorkspaceSnapshot(directory),
	});
}

/** Real durable commit (forwarding outcome AND reason), then throw once. */
function crashingCommitSeam() {
	let crashed = false;
	const seam = async (
		dir: string,
		correlationId: string,
		claimToken: string,
		success: boolean,
		options?: {
			now?: number;
			outcome?: DurableIngestionOutcome;
			reason?: string;
		},
	) => {
		const committed = await recordDelegationIngestionResult(
			dir,
			correlationId,
			claimToken,
			success,
			options,
		);
		if (committed && !crashed) {
			crashed = true;
			throw new Error('injected crash after durable ingestion commit');
		}
		return committed;
	};
	return seam as typeof recordDelegationIngestionResult;
}

describe('completion observer — parent advisory names the Stage-B rejection reason', () => {
	let directory: string;
	let cleanup: () => void;

	beforeEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		({ dir: directory, cleanup } = createSafeTestDir('bg-reason-advisory-'));
	});

	afterEach(() => {
		_internals.persistTerminalIngestionReason = SHIPPED_GATE;
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		cleanup();
	});

	test('a reviewer FAIL verdict is labelled rejected and carries the reason (live path)', async () => {
		await seedStageB(directory, 'reviewer', '2.1', 'ses_reason_fail');
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: true },
		});
		await observer.event(
			completionEvent(
				'ses_reason_fail',
				'<task_result>[REVIEWED] | 2.1 | REJECTED | broken logic</task_result>',
			),
		);

		const record = findByCorrelationId(directory, 'ses_reason_fail');
		expect(record?.ingestion?.outcome).toBe('rejected');
		// Phase 2 (shipped): the durable row carries the bounded reason...
		expect(record?.ingestion?.lastReason).toBe(
			'background reviewer rejected task 2.1',
		);
		// ...and the live advisory names it. E12: a terminal
		// rejection is "rejected: <reason>", not a generic "ingestion
		// failed". E07: the reason itself reaches the advisory.
		const message = record?.advisoryInbox?.message ?? '';
		expect(message).toContain(
			'rejected: background reviewer rejected task 2.1',
		);
		expect(message).not.toContain('ingestion failed');
	});

	test('a skipped test-gate verdict carries the reason too (E11)', async () => {
		await seedStageB(directory, 'test_engineer', '2.2', 'ses_reason_skip');
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: true },
		});
		await observer.event(
			completionEvent(
				'ses_reason_skip',
				'<task_result>[TESTED] | 2.2 | SKIPPED | tests not run</task_result>',
			),
		);

		const record = findByCorrelationId(directory, 'ses_reason_skip');
		expect(record?.ingestion?.outcome).toBe('skipped');
		expect(record?.ingestion?.lastReason).toMatch(
			/background test_engineer skipped task 2[.]2/,
		);
		const message = record?.advisoryInbox?.message ?? '';
		expect(message).toContain('skipped (tests not run)');
		expect(message).toMatch(/: background [a-z_]+ skipped task 2[.]2/);
	});

	test('gate off (phase-1 rollback shape): the live advisory still carries the reason while the durable row does not', async () => {
		_internals.persistTerminalIngestionReason = false;
		await seedStageB(directory, 'reviewer', '2.5', 'ses_reason_gateoff');
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: true },
		});
		await observer.event(
			completionEvent(
				'ses_reason_gateoff',
				'<task_result>[REVIEWED] | 2.5 | REJECTED | broken logic</task_result>',
			),
		);

		const record = findByCorrelationId(directory, 'ses_reason_gateoff');
		expect(record?.ingestion?.outcome).toBe('rejected');
		expect(record?.ingestion?.lastReason).toBeUndefined();
		const message = record?.advisoryInbox?.message ?? '';
		expect(message).toContain(
			'rejected: background reviewer rejected task 2.5',
		);
	});

	test('gate off (phase-1 rollback shape): the replay arm has no durable reason to echo and stays unchanged (E06)', async () => {
		_internals.persistTerminalIngestionReason = false;
		await seedStageB(directory, 'reviewer', '2.3', 'ses_reason_replay');
		const body =
			'<task_result>[REVIEWED] | 2.3 | REJECTED | replayed</task_result>';
		const firstObserver = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: true },
			recordIngestionResult: crashingCommitSeam(),
		});
		await firstObserver.event(completionEvent('ses_reason_replay', body));
		const durable = findByCorrelationId(directory, 'ses_reason_replay')
			?.ingestion?.lastReason;
		expect(durable).toBeUndefined();

		const replayObserver = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: true },
		});
		await replayObserver.event(completionEvent('ses_reason_replay', body));

		const message =
			findByCorrelationId(directory, 'ses_reason_replay')?.advisoryInbox
				?.message ?? '';
		expect(message).toContain('rejected (durable semantic outcome preserved');
		expect(message).not.toContain('preserved across replay):');
	});

	test('phase 2 (shipped default): the replay arm echoes the durable reason (E06)', async () => {
		await seedStageB(directory, 'reviewer', '2.4', 'ses_reason_replay2');
		const body =
			'<task_result>[REVIEWED] | 2.4 | REJECTED | replayed</task_result>';
		const firstObserver = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: true },
			recordIngestionResult: crashingCommitSeam(),
		});
		await firstObserver.event(completionEvent('ses_reason_replay2', body));
		const durable = findByCorrelationId(directory, 'ses_reason_replay2')
			?.ingestion?.lastReason;
		expect(durable).toBeTruthy();

		const replayObserver = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: true },
		});
		await replayObserver.event(completionEvent('ses_reason_replay2', body));

		const message =
			findByCorrelationId(directory, 'ses_reason_replay2')?.advisoryInbox
				?.message ?? '';
		expect(message).toContain('rejected (durable semantic outcome preserved');
		expect(message).toContain(`: ${durable}`);
	});
});
