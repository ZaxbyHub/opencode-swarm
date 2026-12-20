/**
 * Issue #4202 AC2 (follow-up to #4171): a legacy-dialect background coder
 * (`hooks.background_subagents: true`, dialect 'legacy') re-dispatched onto a
 * Stage-A-passed task records its open coder round durably, and its completion
 * is admitted instead of refused as late at pre_check_passed (the #4170 wedge).
 *
 * Defect: the legacy background coder returns from the settlement-begin step
 * before beginCoderSettlement (src/hooks/delegation-gate.ts), so no
 * `workflow.openCoderDispatchId` is written, and the completion falls to the
 * state-only rule, which refuses pre_check_passed.
 *
 * Expected at base: openCoderDispatchId is undefined after the dispatch, and
 * the completion leaves generation 1 (refused as late). Post-fix: the open id
 * is `coder:<callID>` and the completion settles (generation 2).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import type { PluginConfig } from '../../../src/config';
import { transitionTaskWorkflowEvidence } from '../../../src/gate-evidence';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { resetStandardWorktreeIsolationState } from '../../../src/hooks/delegation-gate/worktree-isolation';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

let directory = '';
let cleanup = (): void => {};

function git(...args: string[]): void {
	const r = spawnSync('git', ['-C', directory, ...args], {
		stdio: 'ignore',
		timeout: 5_000,
		windowsHide: true,
	});
	if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed`);
}

function workflow(): {
	generation: number;
	state: string;
	openCoderDispatchId?: string;
} {
	return JSON.parse(
		fs.readFileSync(
			path.join(directory, '.swarm', 'evidence', '1.1.json'),
			'utf8',
		),
	).workflow;
}

const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: {
		delegation_gate: true,
		background_subagents: true,
		background_pending_timeout_minutes: 30,
	},
	worktree: { policy: 'disabled' },
} as PluginConfig;

const coderArgs = () => ({
	subagent_type: 'coder',
	task_id: '1.1',
	background: true,
	prompt: 'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented',
});

beforeEach(async () => {
	resetSwarmState();
	const safe = createSafeTestDir('legacy-open-round-4171-');
	directory = safe.dir;
	cleanup = safe.cleanup;
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	git('init');
	git('config', 'user.email', 'tests@example.com');
	git('config', 'user.name', 'Tests');
	fs.writeFileSync(path.join(directory, 'base.txt'), 'base\n');
	git('add', 'base.txt');
	git('commit', '-m', 'seed');
	fs.appendFileSync(
		path.join(directory, '.git', 'info', 'exclude'),
		'\n.swarm/\n',
	);
	await writeApprovedPlan(directory, [
		{ id: '1.1', files: ['src/feature.ts'] },
	]);
	const session = ensureAgentSession('parent', 'architect', directory);
	session.currentTaskId = '1.1';
	session.lastCoderDelegationTaskId = '1.1';
	// Round 1 settled and Stage A passed: Gen 1, pre_check_passed.
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'dispatch_attempted',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: 'coder:call-r1',
	});
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: 'coder:call-r1',
	});
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: 'pre-check-tool:r1',
	});
	session.taskWorkflowStates.set('1.1', 'pre_check_passed');
});

afterEach(() => {
	resetStandardWorktreeIsolationState();
	resetSwarmState();
	cleanup();
});

async function dispatchLegacyBackgroundCoder() {
	const hook = createDelegationGateHook(config, directory, undefined, {
		subagentDialect: 'legacy',
	});
	const args = coderArgs();
	await hook.toolBefore(
		{ tool: 'Task', sessionID: 'parent', callID: 'coder-call-r2' },
		{ args },
	);
	await hook.toolAfter(
		{ tool: 'Task', sessionID: 'parent', callID: 'coder-call-r2', args },
		{
			state: 'running',
			output:
				'<task id="coder-session" state="running">Background task started</task>',
			metadata: { background: true, jobId: 'coder-job' },
		},
	);
	return hook;
}

describe('legacy-dialect background coder opens a durable round (#4202 AC2)', () => {
	test('the dispatch records the open coder round', async () => {
		await dispatchLegacyBackgroundCoder();
		expect(workflow().openCoderDispatchId).toBe('coder:coder-call-r2');
		// Re-dispatch does not rotate the state or generation.
		expect(workflow()).toMatchObject({
			generation: 1,
			state: 'pre_check_passed',
		});
	});

	test('its completion settles instead of being refused as late', async () => {
		await dispatchLegacyBackgroundCoder();
		fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
		fs.writeFileSync(path.join(directory, 'src', 'feature.ts'), 'feature\n');
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.event({
			event: {
				type: 'message.part.updated',
				properties: {
					part: {
						type: 'text',
						synthetic: true,
						sessionID: 'parent',
						text:
							'<task id="coder-session" state="completed">\n' +
							'<task_result>done</task_result>\n</task>',
					},
				},
			},
		});
		const after = workflow();
		expect(after.generation).toBe(2);
		expect(after.state).toBe('coder_delegated');
		expect(after.openCoderDispatchId).toBeUndefined();
	});
});
