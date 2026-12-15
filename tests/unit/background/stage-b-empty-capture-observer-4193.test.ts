/**
 * Observer-level pin for #4193: an EMPTY captured Stage B result must publish a
 * role-specific capture-loss advisory, not the #2756 TESTED SKIPPED text
 * ("tests not run" / "re-dispatch the test gate"), and the advisory must not be
 * truncated by the 240-char reason cap.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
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

const PARENT = 'ses_empty_capture_parent';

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

/** Real durable commit, then throw once (crash before the advisory closeout). */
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

describe('completion observer — empty Stage B capture advisory (#4193)', () => {
	let directory: string;
	let cleanup: () => void;

	beforeEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		({ dir: directory, cleanup } = createSafeTestDir('bg-empty-capture-'));
	});

	afterEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		cleanup();
	});

	test.each([
		['reviewer', 'ses_empty_rev', '3.36', ''],
		['reviewer', 'ses_empty_rev_tag', '3.37', '<task_result></task_result>'],
		['test_engineer', 'ses_empty_te', '3.38', ''],
	] as const)('%s empty body (%s) publishes a role-aware, untruncated capture-loss advisory', async (agent, child, taskId, body) => {
		await seedStageB(directory, agent, taskId, child);
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: true },
		});
		await observer.event(completionEvent(child, body));

		const record = findByCorrelationId(directory, child);
		expect(record?.ingestion?.outcome).toBe('skipped');
		const message = record?.advisoryInbox?.message ?? '';
		expect(message).toContain(`re-dispatch the ${agent} gate`);
		expect(message).toContain(
			'skipped (empty captured result — capture loss, not a content verdict)',
		);
		expect(message).toContain('sibling gate proofs preserved');
		expect(message).not.toContain('tests not run');
		expect(message).not.toContain('test gate');
		expect(message).not.toMatch(/…|\.\.\.$/);
	});

	test.each([
		['reviewer', 'ses_replay_rev', '3.40', '', 'reviewer gate', 'test gate'],
		[
			'test_engineer',
			'ses_replay_te',
			'3.41',
			'<task_result>[TESTED] | 3.41 | SKIPPED | tests not run</task_result>',
			'test gate',
			'reviewer gate',
		],
	] as const)('replayed skipped outcome for %s is role-aware', async (agent, child, taskId, body, expected, forbidden) => {
		await seedStageB(directory, agent, taskId, child);
		const crashing = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: true },
			recordIngestionResult: crashingCommitSeam(),
		});
		await crashing.event(completionEvent(child, body));
		expect(findByCorrelationId(directory, child)?.ingestion?.outcome).toBe(
			'skipped',
		);

		const replay = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: true },
		});
		await replay.event(completionEvent(child, body));

		const message = findByCorrelationId(directory, child)?.advisoryInbox
			?.message;
		expect(message).toContain(
			'skipped (durable semantic outcome preserved across replay)',
		);
		expect(message).toContain(
			`across replay) — re-dispatch the ${expected}; task remains Stage B eligible`,
		);
		expect(message).not.toContain(forbidden);
	});
});
