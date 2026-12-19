/**
 * Issue #4229 AC2 (frozen acceptance check C2, foreground delegation-gate arm).
 *
 * The TE-first, projection-lost shape settled through the foreground Stage-B
 * settlement arm (createDelegationGateHook: toolBefore -> taskMetadata ->
 * toolAfter, harness of tests/unit/hooks/issue-2491-direct-route-gate.test.ts,
 * route-receipt enforcement on by default) must advance the task to
 * `tests_run` in both the durable evidence and the live session view.
 *
 * Legs:
 *  - recovery view: `applySessionWorkflowView` (the production clear-set)
 *    between the TE settlement and the reviewer dispatch;
 *  - restart: in-memory reset + fresh session + fresh hook between them.
 *
 * GREEN at base and must stay GREEN after the fix: in both legs the
 * reviewer's gate write durably reaches `tests_run`, and the foreground arm's
 * `durableStageBComplete` fallback (durable workflow.state === 'tests_run')
 * rescues the lost projection. This check guards that a fix rewriting the
 * foreground barrier (for example replacing the projection read with a
 * durable-verdict read) keeps the TE-first order advancing.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence.js';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate.js';
import {
	advanceTaskState,
	getTaskState,
	recordModifiedFilesForTask,
	resetSwarmState,
	startAgentSession,
	swarmState,
} from '../../../src/state.js';
import { applySessionWorkflowView } from '../../../src/workflow/session-view';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir.js';

const config = { hooks: { delegation_gate: true } } as PluginConfig;
const PARENT = 'parent-4229-ac2';
const TASK = '1.1';

let directory = '';
let isolatedEnv: ReturnType<typeof createIsolatedTestEnv> | undefined;

async function startParentSession(): Promise<void> {
	startAgentSession(PARENT, 'architect', directory);
	await Promise.allSettled([...swarmState.pendingRehydrations]);
}

beforeEach(async () => {
	isolatedEnv = createIsolatedTestEnv();
	resetSwarmState();
	directory = canonicalMkdtemp('stage-b-te-first-4229-ac2-');
	fs.mkdirSync(path.join(directory, '.opencode'), { recursive: true });
	await startParentSession();
	await transitionTaskWorkflowEvidence(directory, TASK, {
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: `coder:${TASK}`,
	});
	await transitionTaskWorkflowEvidence(directory, TASK, {
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: `stage-a:${TASK}`,
	});
	const session = swarmState.agentSessions.get(PARENT)!;
	recordModifiedFilesForTask(session, TASK, ['src/example.ts']);
	advanceTaskState(session, TASK, 'coder_delegated');
	advanceTaskState(session, TASK, 'pre_check_passed');
	session.currentTaskId = TASK;
});

afterEach(() => {
	resetSwarmState();
	removeTreeWithRetry(directory);
	isolatedEnv?.cleanup();
	isolatedEnv = undefined;
});

async function completeDispatch(
	hook: ReturnType<typeof createDelegationGateHook>,
	role: 'reviewer' | 'test_engineer',
	callID: string,
	childSessionID: string,
): Promise<void> {
	await hook.toolBefore(
		{ tool: 'Task', sessionID: PARENT, callID },
		{
			args: {
				subagent_type: role,
				task_id: TASK,
				prompt: `${role} task-${TASK}.\nACCEPTANCE: return a structured ${role} result for task-${TASK}.`,
			},
		},
	);
	await hook.taskMetadata({
		callID,
		parentSessionID: PARENT,
		childSessionID,
	});
	await hook.toolAfter(
		{
			tool: 'Task',
			sessionID: PARENT,
			callID,
			args: { subagent_type: role, task_id: TASK },
		},
		{
			text:
				role === 'reviewer'
					? `[REVIEWED] | task-${TASK} | APPROVED | looks good`
					: `[TESTED] | task-${TASK} | PASS | focused tests passed`,
		},
	);
}

async function durableGates(): Promise<string[]> {
	return Object.keys((await readTaskEvidence(directory, TASK))?.gates ?? {});
}

function liveState(): string {
	const session = swarmState.agentSessions.get(PARENT);
	return session ? getTaskState(session, TASK) : 'no-session';
}

describe('#4229 AC2: foreground TE-first settlement survives projection loss', () => {
	test('recovery-view refresh between TE and reviewer settlements reaches tests_run', async () => {
		const hook = createDelegationGateHook(config, directory);
		await completeDispatch(hook, 'test_engineer', 'ac2-view-te', 'te-child');
		// The TE verdict is durable; the task has not advanced past Stage B yet.
		expect(await durableGates()).toContain('test_engineer');
		expect(await durableGates()).not.toContain('reviewer');
		expect(liveState()).not.toBe('tests_run');

		const session = swarmState.agentSessions.get(PARENT)!;
		const durable = await readTaskEvidence(directory, TASK);
		expect(durable).not.toBeNull();
		applySessionWorkflowView(session, TASK, getTaskWorkflowSnapshot(durable!));
		// Diagnostic only (not asserted: a fix may rebuild the projection here).
		console.log(
			`[4229-ac2] completions after view refresh: ${JSON.stringify([...(session.stageBCompletion?.get(TASK) ?? [])])}`,
		);

		await completeDispatch(hook, 'reviewer', 'ac2-view-rv', 'rv-child');

		expect(await durableGates()).toEqual(
			expect.arrayContaining(['reviewer', 'test_engineer']),
		);
		expect((await readTaskEvidence(directory, TASK))?.workflow?.state).toBe(
			'tests_run',
		);
		expect(liveState()).toBe('tests_run');
	});

	test('restart (in-memory reset + fresh session and hook) between TE and reviewer settlements reaches tests_run', async () => {
		const hook = createDelegationGateHook(config, directory);
		await completeDispatch(hook, 'test_engineer', 'ac2-rst-te', 'te-child');
		expect(await durableGates()).toContain('test_engineer');

		resetSwarmState();
		await startParentSession();
		// Diagnostic only (not asserted: a fix may rebuild the projection on
		// rehydration).
		console.log(
			`[4229-ac2] completions after restart: ${JSON.stringify([...(swarmState.agentSessions.get(PARENT)?.stageBCompletion?.get(TASK) ?? [])])}`,
		);
		expect(liveState()).not.toBe('tests_run');

		const restartedHook = createDelegationGateHook(config, directory);
		await completeDispatch(restartedHook, 'reviewer', 'ac2-rst-rv', 'rv-child');

		expect(await durableGates()).toEqual(
			expect.arrayContaining(['reviewer', 'test_engineer']),
		);
		expect((await readTaskEvidence(directory, TASK))?.workflow?.state).toBe(
			'tests_run',
		);
		expect(liveState()).toBe('tests_run');
	});
});
