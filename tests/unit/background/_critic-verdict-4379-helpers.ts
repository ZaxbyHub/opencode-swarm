/**
 * Shared fixture for the #4379 and #4391 critic-verdict suites. Every completion goes
 * through the real observer, so the durable ingestion outcome is checked too.
 */
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	findByCorrelationId,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	recordGateEvidence,
} from '../../../src/gate-evidence';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { seedStageAPassed } from '../../helpers/task-workflow-evidence';

export const PARENT = 'ses_critic_verdict_parent';
export const TASK = '1.1';
export const CRITIC_ROLES = ['critic_sounding_board', 'critic'] as const;
export type CriticRole = (typeof CRITIC_ROLES)[number];

type ObserverOptions = Partial<
	Parameters<typeof createBackgroundCompletionObserver>[0]
>;

export interface CriticFixture {
	directory: string;
	cleanup: () => void;
}

export function openCriticFixture(prefix: string): CriticFixture {
	resetSwarmState();
	resetStartupLedgerCheck();
	const { dir, cleanup } = createSafeTestDir(prefix);
	return {
		directory: dir,
		cleanup: () => {
			resetSwarmState();
			resetStartupLedgerCheck();
			closeAllProjectDbs();
			cleanup();
		},
	};
}

/** Stage A passed, with a reviewer proof that no critic answer may touch. */
export async function seedTaskWithReviewerProof(
	directory: string,
): Promise<number> {
	const parent = ensureAgentSession(PARENT, 'architect', directory);
	const generation = await seedStageAPassed(directory, TASK);
	parent.taskWorkflowStates.set(TASK, 'reviewer_run');
	await recordGateEvidence(directory, TASK, 'reviewer', 'ses_rev', false, {
		expectedGeneration: generation,
		transitionId: `seed-reviewer:${generation}`,
	});
	return generation;
}

export async function seedCriticRecord(
	directory: string,
	role: string,
	child: string,
	generation: number,
	taskId: string | null = TASK,
	laneId?: string,
): Promise<void> {
	await recordPendingDelegation(directory, {
		laneId,
		correlationId: child,
		jobId: `job-${child}`,
		subagentSessionId: child,
		parentSessionId: PARENT,
		callID: `call-${child}`,
		normalizedAgent: role,
		swarmPrefixedAgent: role,
		planTaskId: taskId,
		evidenceTaskId: taskId,
		workflowGeneration: generation,
		workspace: captureWorkspaceSnapshot(directory),
	});
}

/** Deliver the host envelope of an ended child to a new observer. */
export async function deliver(
	directory: string,
	child: string,
	answer: string,
	options: ObserverOptions & { state?: 'completed' | 'error' } = {},
): Promise<void> {
	const { state = 'completed', ...observerOptions } = options;
	const tag = state === 'error' ? 'task_error' : 'task_result';
	// Bun 1.3.14 on Windows ends a spawnSync at once with ETIMEDOUT when the last
	// one is older than the time limit, and the record would be stale. This
	// snapshot takes that error.
	captureWorkspaceSnapshot(directory);
	const observer = createBackgroundCompletionObserver({
		config: { enabled: true },
		directory,
		contextMap: { enabled: true },
		...observerOptions,
	});
	await observer.event({
		event: {
			type: 'message.part.updated',
			properties: {
				part: {
					type: 'text',
					synthetic: true,
					sessionID: PARENT,
					text: `<task id="${child}" state="${state}">\n<${tag}>${answer}</${tag}>\n</task>`,
				},
			},
		},
	});
}

/** Everything that a refused critic answer must leave as it was. */
export async function gateState(directory: string) {
	const evidence = await readTaskEvidence(directory, TASK);
	const workflow = getTaskWorkflowSnapshot(evidence);
	return {
		requiredGates: evidence?.required_gates,
		gates: evidence?.gates,
		state: workflow.state,
		retryCount: workflow.retryCount,
		generation: workflow.generation,
		lastTransitionId: workflow.lastTransitionId,
	};
}

export function storedOutcome(directory: string, child: string) {
	const record = findByCorrelationId(directory, child);
	return {
		status: record?.status,
		outcome: record?.ingestion?.outcome,
		reason: record?.ingestion?.lastReason ?? '',
		notice: record?.advisoryInbox?.message ?? '',
	};
}
