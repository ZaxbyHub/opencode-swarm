/**
 * PR #4200 round 6 (#4199) test-engineer pin: the whole CODER_SETTLEMENT_ALREADY_SETTLED
 * operator message, so that no clause (the error, "nothing is fenced", the
 * not-attributed warning, "review the working tree") can be dropped unnoticed.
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
import { commitWorkflowWalHead } from '../../../src/workflow/workflow-wal-file';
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

describe('ALREADY_SETTLED advisory wording (#4200 round 6)', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		({ dir: directory, cleanup } = createSafeTestDir('advisory-text-4200-'));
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

	test('the advisory for a late completion carries the whole operator message', async () => {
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
		const wal = JSON.parse(fs.readFileSync(walFile, 'utf8'));
		// Settled without accepting any change, as a stale-ttl reclaim does.
		const serialized = JSON.stringify({
			...wal,
			state: 'COMMITTED',
			accepted: false,
			testEngineerExempt: false,
			settlementFailed: false,
		});
		fs.writeFileSync(walFile, serialized);
		// #4240: re-seal the head over the patched WAL bytes.
		commitWorkflowWalHead(
			'coder-settlement',
			walFile,
			'1.1',
			Buffer.from(serialized),
		);
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const feature = 2;\n',
		);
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
		expect(error).toBe('CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT');
		expect(session.pendingAdvisoryMessages).toEqual([
			"CODER_SETTLEMENT_ALREADY_SETTLED: task 1.1 dispatch own failed to settle (CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT), but its settlement WAL is already COMMITTED (accepted false), so nothing is fenced for this dispatch. If it was reclaimed as stale or recovered before it completed, changes the coder made after that are not attributed to the task and a worktree lane's checkout may already be removed: review the working tree before continuing.",
		]);
	});
});
