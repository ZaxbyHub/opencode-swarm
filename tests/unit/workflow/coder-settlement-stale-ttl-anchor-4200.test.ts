/**
 * PR #4200 round 6 (#4199) test-engineer pin for the anchoring of the refusal-code
 * regex that picks CODER_SETTLEMENT_ALREADY_SETTLED. A failure whose message only
 * contains a refusal code (a prefix, or a longer code) must keep the durability
 * advisory even though this transition's WAL is COMMITTED, so describeSuperseded
 * CoderCompletion would answer non-null. The failure is injected where the
 * toolAfter block reads the session's turbo flag, after the settle task is named
 * and before the settle (stack-matched on hasActiveTurboMode).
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

describe('ALREADY_SETTLED needs an exact refusal code (#4200 round 6)', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		({ dir: directory, cleanup } = createSafeTestDir('anchor-4200-'));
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

	for (const message of [
		'wrapped: CODER_SETTLEMENT_WAL_REPLACED',
		'CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT_EXTRA',
	]) {
		test(`a failure that only mentions a refusal code (${message}) keeps the durability advisory even though the WAL is COMMITTED`, async () => {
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
			fs.writeFileSync(
				walFile,
				JSON.stringify({
					...wal,
					state: 'COMMITTED',
					accepted: true,
					testEngineerExempt: false,
					settlementFailed: false,
				}),
			);
			fs.writeFileSync(
				path.join(directory, 'src', 'feature.ts'),
				'export const feature = 2;\n',
			);
			// The block reads the session's turbo flag right after it names the
			// settle task and before it settles; fail there, past the point where
			// the coder settle task is known and before this call can commit.
			// Why this seam (#4200 round 7): between naming the settle task and
			// the settle, hasActiveTurboMode is the only read of test-controlled
			// state that can carry an arbitrary message, and adding a production
			// seam for a test was ruled out. The stack match scopes the failure
			// to that call site. It fails closed: if the call site is renamed or
			// moved, the getter returns false, nothing throws, and
			// expect(error).toBe(message) fails instead of passing vacuously.
			// Expected throw site: the coder-settle `hasActiveTurboMode` read in
			// delegation-gate.ts toolAfter (:8877 at #4200 round 8, verified from
			// the thrown stack; the Stage B route-evidence read is not reached).
			Object.defineProperty(session, 'turboMode', {
				configurable: true,
				get() {
					if (!String(new Error().stack).includes('hasActiveTurboMode'))
						return false;
					throw new Error(message);
				},
			});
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
			expect(error).toBe(message);
			expect(JSON.parse(fs.readFileSync(walFile, 'utf8'))).toMatchObject({
				transitionId: 'coder:own',
				state: 'COMMITTED',
			});
			const advisories = session.pendingAdvisoryMessages ?? [];
			expect(
				advisories.some((m) =>
					m.startsWith(
						'CODER_SETTLEMENT_DURABILITY_FAILURE: task output remains fenced',
					),
				),
			).toBe(true);
			expect(
				advisories.some((m) => m.includes('CODER_SETTLEMENT_ALREADY_SETTLED')),
			).toBe(false);
		});
	}
});
