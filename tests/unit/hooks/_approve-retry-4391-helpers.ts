/**
 * Shared fixture for the #4391 approve_retry_sounding_board suites. The retry
 * threshold, the sounding board and the manual approval run through the real
 * hook, observer and tool.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { recordPendingDelegation } from '../../../src/background/pending-delegations';
import type { PluginConfig } from '../../../src/config';
import { readCoreEvents } from '../../../src/events/core-events';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
} from '../../../src/gate-evidence';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { ensureAgentSession } from '../../../src/state';
import { executeApproveRetrySoundingBoard } from '../../../src/tools/approve-retry-sounding-board';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { fixtureGit } from '../../helpers/fixture-git';
import {
	deliver,
	openCriticFixture,
	PARENT,
	seedCriticRecord,
	TASK,
} from '../background/_critic-verdict-4379-helpers';

export const BOARD = 'critic_sounding_board';

const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'disabled' },
} as PluginConfig;

/** A background board whose answer goes through the real observer. */
async function runBackgroundBoard(
	directory: string,
	child: string,
	answer: string,
	taskId: string | null,
): Promise<void> {
	const { generation } = getTaskWorkflowSnapshot(
		await readTaskEvidence(directory, TASK),
	);
	await seedCriticRecord(directory, BOARD, child, generation, taskId);
	await deliver(directory, child, answer);
}

/**
 * A stored APPROVED board that was not attributed to the task: no gate is
 * written, and the background coder run of the same parent names the task.
 */
export async function storeUnattributedApproval(
	directory: string,
): Promise<void> {
	await recordPendingDelegation(directory, {
		correlationId: 'ses_coder',
		jobId: null,
		subagentSessionId: 'ses_coder',
		parentSessionId: PARENT,
		callID: 'call-ses_coder',
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		planTaskId: TASK,
		evidenceTaskId: TASK,
	});
	await runBackgroundBoard(
		directory,
		'ses_board',
		'Category: scope\nVerdict: APPROVED\nReasoning: sound.',
		null,
	);
}

export async function openRetryFixture(prefix: string) {
	const { directory, cleanup } = openCriticFixture(prefix);
	const git = (...args: string[]) => fixtureGit(directory, args, 20_000);
	git('init');
	git('config', 'user.email', 'tests@example.com');
	git('config', 'user.name', 'Tests');
	fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
	fs.writeFileSync(path.join(directory, 'src', 'feature.ts'), 'export {};\n');
	git('add', 'src/feature.ts');
	git('commit', '-m', 'test: seed repository');
	fs.appendFileSync(
		path.join(directory, '.git', 'info', 'exclude'),
		'\n.swarm/\n',
	);
	await writeApprovedPlan(directory, [{ id: TASK, files: ['src/feature.ts'] }]);
	ensureAgentSession(PARENT, 'architect', directory).currentTaskId = TASK;
	const hook = createDelegationGateHook(config, directory);

	/** One foreground Task call through the real before and after hooks. */
	async function foreground(
		callID: string,
		role: string,
		prompt: string,
		output: string,
	): Promise<void> {
		const args = { subagent_type: role, prompt };
		const call = { tool: 'Task', sessionID: PARENT, callID };
		await hook.toolBefore(call, { args });
		await hook.toolAfter({ ...call, args }, { state: 'completed', output });
	}

	return {
		directory,
		cleanup,
		foreground,
		coder: (callID: string) =>
			foreground(
				callID,
				'coder',
				`TASK: ${TASK}\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified`,
				'no changes required',
			),
		backgroundBoard: (answer: string) =>
			runBackgroundBoard(directory, 'ses_board', answer, TASK),
		async approve(): Promise<{ success?: boolean; message?: string }> {
			return JSON.parse(
				await executeApproveRetrySoundingBoard(
					{ task_id: TASK, reason: 'the board approved, the gate is missing' },
					directory,
					{ sessionID: PARENT },
				),
			);
		},
		async boardGate() {
			return (await readTaskEvidence(directory, TASK))?.gates[BOARD];
		},
		/** The retry events of the task with this action. */
		retryEvents(action: string): Record<string, unknown>[] {
			return readCoreEvents(directory)
				.text.split('\n')
				.filter((line) => line.trim())
				.map((line) => JSON.parse(line) as Record<string, unknown>)
				.filter((event) => event.action === action);
		},
	};
}

export type RetryFixture = Awaited<ReturnType<typeof openRetryFixture>>;

/** Three rounds without a change; the fourth is refused and writes the slot. */
export async function refuseAtThreshold(fixture: RetryFixture): Promise<void> {
	for (const attempt of ['one', 'two', 'three']) {
		await fixture.coder(`no-op-${attempt}`);
	}
	const refusal = await fixture.coder('threshold').catch((error) => error);
	if (!String(refusal).includes('Dispatch critic_sounding_board')) {
		throw new Error(`no threshold refusal: ${refusal}`);
	}
}
