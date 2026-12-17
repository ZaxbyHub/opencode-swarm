/**
 * PR #4200 round 6 (#4199) test-engineer pin for the `!coderSettlementCommitted`
 * guard on CODER_SETTLEMENT_ALREADY_SETTLED.
 *
 * Once this call's own settle committed the WAL, a later failure in the same
 * toolAfter block that happens to carry a refusal code must keep the durability
 * advisory: the WAL says COMMITTED and describeSupersededCoderCompletion would
 * answer non-null for this very transition, so only the guard stops the
 * advisory from claiming that "nothing is fenced" for a call that did settle.
 * The post-commit failure is injected through the session's workflow-state map,
 * which the block writes right after the settle succeeds.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	deleteStoredInputArgs,
	setStoredInputArgs,
} from '../../../src/hooks/guardrails/stored-input-args';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { _internals as settlementInternals } from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'disabled' },
} as PluginConfig;
const CODER_ARGS = {
	subagent_type: 'coder',
	task_id: '1.1',
	prompt:
		'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
};

function git(directory: string, args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		encoding: 'utf8',
		timeout: 10_000,
		maxBuffer: 1024 * 1024,
		windowsHide: true,
	});
	if (result.status !== 0)
		throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`);
}

describe('ALREADY_SETTLED is withheld once this call committed (#4200 round 6)', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		({ dir: directory, cleanup } = createSafeTestDir('committed-guard-4200-'));
		git(directory, ['init']);
		git(directory, ['config', 'user.email', 'tests@example.com']);
		git(directory, ['config', 'user.name', 'Tests']);
		fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = 1;\n',
		);
		git(directory, ['add', '.']);
		git(directory, ['commit', '-m', 'seed']);
		fs.appendFileSync(
			path.join(directory, '.git', 'info', 'exclude'),
			'\n.swarm/\n',
		);
		await writeApprovedPlan(directory, [
			{ id: '1.1', files: ['src/feature.ts'] },
		]);
	});

	afterEach(() => {
		deleteStoredInputArgs('own');
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	for (const code of [
		'CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT',
		'CODER_SETTLEMENT_WAL_REPLACED',
		'CODER_SETTLEMENT_ATTRIBUTION_UNCERTAIN',
	]) {
		test(`a refusal-coded failure after this call committed (${code}) keeps the durability advisory`, async () => {
			const session = ensureAgentSession('parent', 'architect', directory);
			session.currentTaskId = '1.1';
			const hook = createDelegationGateHook(config, directory);
			await hook.toolBefore(
				{ tool: 'Task', sessionID: 'parent', callID: 'own' },
				{ args: { ...CODER_ARGS } },
			);
			const walFile = path.join(
				directory,
				'.swarm',
				'coder-settlements',
				'1.1.json',
			);
			fs.writeFileSync(
				path.join(directory, 'src', 'feature.ts'),
				'export const feature = 2;\n',
			);
			// Fails only after the settle committed the WAL: the block writes the
			// task's workflow state right after settleCoderDispatch returns.
			class PostCommitFailure extends Map<string, string> {
				override set(key: string, value: string): this {
					const wal = JSON.parse(fs.readFileSync(walFile, 'utf8')) as {
						state: string;
					};
					if (wal.state === 'COMMITTED') throw new Error(code);
					return super.set(key, value);
				}
			}
			(
				session as unknown as { taskWorkflowStates: Map<string, string> }
			).taskWorkflowStates = new PostCommitFailure();
			setStoredInputArgs('own', { ...CODER_ARGS });
			let error = '';
			try {
				await hook.toolAfter(
					{ tool: 'Task', sessionID: 'parent', callID: 'own' },
					{ state: 'completed', output: 'implemented feature' },
				);
			} catch (caught) {
				error = caught instanceof Error ? caught.message : String(caught);
			}
			expect(error).toBe(code);
			expect(JSON.parse(fs.readFileSync(walFile, 'utf8'))).toMatchObject({
				transitionId: 'coder:own',
				state: 'COMMITTED',
			});
			const advisories = session.pendingAdvisoryMessages ?? [];
			expect(
				advisories.some((message) =>
					message.startsWith(
						'CODER_SETTLEMENT_DURABILITY_FAILURE: task output remains fenced',
					),
				),
			).toBe(true);
			expect(
				advisories.some((message) =>
					message.includes('CODER_SETTLEMENT_ALREADY_SETTLED'),
				),
			).toBe(false);
		});
	}
});
