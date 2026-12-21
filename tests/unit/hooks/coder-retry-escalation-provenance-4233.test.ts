/**
 * PR #4247 review F-2: the retry-threshold refusals name the latest entry of
 * the durable retryProvenance ledger so an operator can see what charged.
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
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'disabled' },
} as PluginConfig;

function git(directory: string, args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf8',
		timeout: 5_000,
		maxBuffer: 128 * 1024,
		windowsHide: true,
	});
	if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

describe('#4233 retry escalation refusals name the latest charge', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(async () => {
		resetSwarmState();
		({ dir: directory, cleanup } = createSafeTestDir('coder-retry-prov-4233-'));
		git(directory, ['init']);
		git(directory, ['config', 'user.email', 'tests@example.com']);
		git(directory, ['config', 'user.name', 'Tests']);
		git(directory, ['config', 'commit.gpgsign', 'false']);
		git(directory, ['config', 'core.autocrlf', 'false']);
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
	});

	afterEach(() => {
		resetSwarmState();
		cleanup();
	});

	async function dispatchCoder(
		hook: ReturnType<typeof createDelegationGateHook>,
		callID: string,
	): Promise<void> {
		const args = {
			subagent_type: 'coder',
			task_id: '1.1',
			prompt:
				'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
		};
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID },
			{ args },
		);
		await hook.toolAfter(
			{ tool: 'Task', sessionID: 'parent', callID, args },
			{ state: 'completed', output: 'no changes required' },
		);
	}

	test('TASK_RETRY_CRITIC_REQUIRED carries the latest provenance entry', async () => {
		const hook = createDelegationGateHook(config, directory);
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			await dispatchCoder(hook, `no-op-${attempt}`);
		}
		const workflow = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, '1.1'),
		);
		const last = workflow.retryProvenance?.at(-1);
		expect(last).toEqual({
			outcome: 'dispatch_no_mutation',
			transitionId: 'coder:no-op-3',
			count: 3,
		});

		const error = await dispatchCoder(hook, 'threshold-probe').catch(
			(e: unknown) => e as Error,
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain('TASK_RETRY_CRITIC_REQUIRED');
		expect((error as Error).message).toContain(
			' Latest charge: dispatch_no_mutation (transition coder:no-op-3), retry count 3.',
		);

		// The next attempt, still without a critic verdict, takes the
		// exact-generation branch, which names the same latest charge.
		const waiting = await dispatchCoder(hook, 'threshold-probe-2').catch(
			(e: unknown) => e as Error,
		);
		expect(waiting).toBeInstanceOf(Error);
		expect((waiting as Error).message).toContain(
			'waiting for an exact-generation critic_sounding_board APPROVED verdict',
		);
		expect((waiting as Error).message).toContain(
			' Latest charge: dispatch_no_mutation (transition coder:no-op-3), retry count 3.',
		);
	});
});
