/**
 * Issue #4233: a foreground coder Task that ends in a terminal provider
 * infrastructure failure is counted as a content failure.
 *
 * Defect: toolAfter settles a non-worktree foreground coder whose Task result
 * is a terminal failure (state 'failed'/'error') with settlementFailed=true.
 * The reducer books accepted_mutation_failed and increments retryCount with no
 * infra exemption. Only the background completion observer sets
 * context.infraFailure (via isInfraTransientProviderError).
 *
 * Expected at base: the infra-failure test FAILS (retryCount rises 0 -> 1).
 * Post-fix the foreground path mirrors the background behaviour: retryCount is
 * unchanged and a bounded infra-exempt streak is recorded. The content-failure
 * control must PASS both at base and post-fix (content failures keep counting).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
} from '../../../src/gate-evidence';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { resetStandardWorktreeIsolationState } from '../../../src/hooks/delegation-gate/worktree-isolation';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { releaseCoderDispatchOwnership } from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

function git(directory: string, args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf8',
		timeout: 5_000,
		maxBuffer: 128 * 1024,
	});
	if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'disabled' },
} as PluginConfig;

describe('#4233 foreground terminal coder failure retry accounting', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(async () => {
		resetSwarmState();
		const safe = createSafeTestDir('fg-infra-retry-4233-');
		directory = safe.dir;
		cleanup = safe.cleanup;
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
		git(directory, ['init']);
		git(directory, ['config', 'user.email', 'tests@example.com']);
		git(directory, ['config', 'user.name', 'Tests']);
		fs.writeFileSync(path.join(directory, 'base.txt'), 'base\n');
		git(directory, ['add', 'base.txt']);
		git(directory, ['commit', '-m', 'test: seed repository']);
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
	});

	afterEach(() => {
		releaseCoderDispatchOwnership(directory, '1.1', 'coder:coder-call');
		resetStandardWorktreeIsolationState();
		resetSwarmState();
		cleanup();
	});

	async function runForegroundCoder(
		terminalError: string,
		duringRound?: () => void,
	) {
		const hook = createDelegationGateHook(config, directory);
		const args = {
			subagent_type: 'coder',
			task_id: '1.1',
			prompt:
				'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented',
		};
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call' },
			{ args },
		);
		const before = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, '1.1'),
		);
		duringRound?.();
		await hook.toolAfter(
			{ tool: 'Task', sessionID: 'parent', callID: 'coder-call', args },
			{
				state: 'error',
				output: `<task id="coder-session" state="error">\n<task_error>${terminalError}</task_error>\n</task>`,
				metadata: {},
			},
		);
		const after = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, '1.1'),
		);
		return { before, after };
	}

	test('infra transient provider error is exempt from the content retry budget', async () => {
		const { before, after } = await runForegroundCoder(
			'ECONNREFUSED: Unable to connect. Is the computer able to access the url?',
		);
		expect(before.retryCount).toBe(0);
		// The failure was settled (the round is no longer open).
		expect(after.openCoderDispatchId).toBeUndefined();
		expect(after.retryCount).toBe(0);
		expect(after.infraExemptStreak).toBe(1);
	});

	test('control: a content terminal failure still consumes retry budget', async () => {
		const { before, after } = await runForegroundCoder(
			'The model produced an invalid patch and gave up.',
		);
		expect(before.retryCount).toBe(0);
		expect(after.openCoderDispatchId).toBeUndefined();
		expect(after.retryCount).toBe(1);
		expect(after.infraExemptStreak).toBeUndefined();
	});

	test('PR #4247 F-7: an out-of-scope write before the infra error still charges the budget', async () => {
		const { after } = await runForegroundCoder(
			'ECONNREFUSED: Unable to connect. Is the computer able to access the url?',
			() => fs.writeFileSync(path.join(directory, 'other.ts'), 'x\n'),
		);
		expect(after.openCoderDispatchId).toBeUndefined();
		expect(after.retryCount).toBe(1);
		expect(after.infraExemptStreak).toBeUndefined();
	});
});
