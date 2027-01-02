/**
 * Shared fixture for the #4391 approve_retry_sounding_board suites. The retry
 * threshold, the sounding board and the manual approval run through the real
 * hook, observer and tool.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import { readCoreEvents } from '../../../src/events/core-events';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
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
	storedOutcome,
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

export const APPROVED = 'Category: scope\nVerdict: APPROVED\nReasoning: sound.';

/** Dispatch a background board for the task through the real hook. */
export async function startBoard(
	directory: string,
	child: string,
): Promise<void> {
	ensureAgentSession(PARENT, 'architect', directory);
	const hook = createDelegationGateHook(
		{
			...config,
			hooks: { delegation_gate: true, background_subagents: true },
		} as PluginConfig,
		directory,
	);
	const args = {
		subagent_type: BOARD,
		prompt: `TASK: ${TASK}\nIs the smaller approach sound?`,
		background: true,
	};
	const call = { tool: 'Task', sessionID: PARENT, callID: `call-${child}` };
	await hook.toolBefore(call, { args });
	await hook.toolAfter(
		{ ...call, args },
		{
			state: 'running',
			output: `<task id="${child}" state="running">\n<task_result>running</task_result>\n</task>`,
			metadata: { jobId: `job-${child}`, background: true },
		},
	);
}

/** A coder change is settled: the generation rotates and clears the board gate. */
export async function acceptMutation(directory: string): Promise<void> {
	const { generation } = getTaskWorkflowSnapshot(
		await readTaskEvidence(directory, TASK),
	);
	await transitionTaskWorkflowEvidence(directory, TASK, {
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: generation,
		transitionId: `settled-${generation}`,
	});
}

/** The settled change fails Stage A, so the task needs another coder round. */
export async function failStageA(directory: string): Promise<void> {
	const { generation } = getTaskWorkflowSnapshot(
		await readTaskEvidence(directory, TASK),
	);
	await transitionTaskWorkflowEvidence(directory, TASK, {
		type: 'stage_a_failed',
		expectedGeneration: generation,
		transitionId: `stage-a-failed-${generation}`,
	});
}

/**
 * The #4172 incident: a settlement rotates the generation while the board runs.
 * Its APPROVED answer is stored, but the gate write fails.
 */
export async function storeMissedApproval(
	directory: string,
	child = 'ses_board',
): Promise<void> {
	await startBoard(directory, child);
	await acceptMutation(directory);
	await deliver(directory, child, APPROVED);
	const { status, reason, notice } = storedOutcome(directory, child);
	if (
		status !== 'ingestion_error' ||
		!reason.includes('TASK_WORKFLOW_GENERATION_MISMATCH')
	) {
		throw new Error(
			`the gate write did not fail: ${status} ${reason} ${notice}`,
		);
	}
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
		/** One background board run with its answer. */
		async backgroundBoard(answer: string, child = 'ses_board') {
			await startBoard(directory, child);
			await deliver(directory, child, answer);
		},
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
