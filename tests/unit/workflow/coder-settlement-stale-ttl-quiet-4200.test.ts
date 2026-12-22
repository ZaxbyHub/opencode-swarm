/**
 * PR #4200 round 10 (C2): the liveness quiet period comes from the coder
 * guardrails idle timeout, not a fixed 30 minutes. Guardrails treats a coder
 * as stuck only after `idle_timeout_minutes` (60 by default) without a
 * successful tool call, so a coder quiet for 31 to 59 minutes (a provider
 * backoff, a rate-limit wait, a long generation) with nothing in flight must
 * not be reclaimed.
 *
 * The TTL and the quiet period both come from the real per-root registry
 * (registerCoderDispatchStaleTtl, as plugin init calls it); only the
 * settlement clock is injected. A real delegation-gate dispatch makes the
 * claim.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import { GuardrailsConfigSchema } from '../../../src/config/schema';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import {
	listCoderSettlementWalStates,
	recoverCoderSettlement,
	registerCoderDispatchStaleTtl,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const MIN = 60_000;
const TIMEOUT_MS = 60_000;
const realNow = settlementInternals.now;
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
		timeout: 10_000,
		windowsHide: true,
	});
	if (result.status !== 0)
		throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`);
}

describe('liveness quiet period follows the coder idle timeout (#4200 round 10, C2)', () => {
	let directory = '';
	let cleanup = (): void => {};
	let nowMs = 0;

	const walState = (): unknown =>
		(
			JSON.parse(
				fs.readFileSync(
					path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
					'utf8',
				),
			) as { state: unknown }
		).state;

	/** A coder session, nothing in flight, last active `quietMs` ago. */
	function quietCoder(quietMs: number): void {
		const s = ensureAgentSession('child', 'coder', directory);
		s.lastToolCallTime = nowMs - quietMs;
		s.lastAgentEventTime = nowMs - quietMs;
		swarmState.activeAgent.set('child', 'coder');
	}

	async function dispatch(guardrails: Record<string, unknown>): Promise<void> {
		registerCoderDispatchStaleTtl(
			directory,
			GuardrailsConfigSchema.parse(guardrails),
		);
		ensureAgentSession('parent', 'architect', directory).currentTaskId = '1.1';
		await createDelegationGateHook(config, directory).toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'quiet' },
			{
				args: {
					subagent_type: 'coder',
					task_id: '1.1',
					prompt:
						'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
				},
			},
		);
		const recordedAt = JSON.parse(
			fs.readFileSync(
				path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
				'utf8',
			),
		).recordedAt as string;
		// Past the registered TTL (2 h with these limits).
		nowMs = Date.parse(recordedAt) + 2 * 60 * MIN + MIN;
		settlementInternals.now = () => nowMs;
	}

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.staleTtlByRoot.clear();
		({ dir: directory, cleanup } = createSafeTestDir('quiet-4200-'));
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
	}, TIMEOUT_MS);

	afterEach(() => {
		settlementInternals.now = realNow;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.staleTtlByRoot.clear();
		cleanup();
	});

	test(
		'default config: a coder quiet for 45 minutes (past the old 30) keeps the claim, and the message names 60 minutes',
		async () => {
			await dispatch({});
			quietCoder(45 * MIN);
			await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
				"coder session child (not necessarily this task's coder) was active 45 min ago (the veto lifts once no coder session in this process has been active for 60 minutes)",
			);
			expect(walState()).toBe('DISPATCHED');
			const { states } = await listCoderSettlementWalStates(directory);
			const entry = states.find((s) => s.taskId === '1.1');
			expect(entry?.ownedInProcess).toBe(true);
			expect(entry?.staleReclaimVeto).toContain(
				'has been active for 60 minutes',
			);
		},
		TIMEOUT_MS,
	);

	test(
		'default config: one ms inside 60 minutes still vetoes; at exactly 60 the claim is reclaimed',
		async () => {
			await dispatch({});
			quietCoder(60 * MIN - 1);
			await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
				'CODER_DISPATCH_IN_PROGRESS',
			);
			quietCoder(60 * MIN);
			await recoverCoderSettlement(directory, '1.1');
			expect(walState()).toBe('COMMITTED');
		},
		TIMEOUT_MS,
	);

	test(
		'a coder idle timeout of 120 keeps a coder quiet for 90 minutes; at 120 it is reclaimed',
		async () => {
			await dispatch({ profiles: { coder: { idle_timeout_minutes: 120 } } });
			quietCoder(90 * MIN);
			await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
				'has been active for 120 minutes',
			);
			quietCoder(120 * MIN);
			await recoverCoderSettlement(directory, '1.1');
			expect(walState()).toBe('COMMITTED');
		},
		TIMEOUT_MS,
	);

	test(
		'idle timeout 5 (below the floor): the 30-minute floor governs, one ms inside vetoes, at 30 it is reclaimed',
		async () => {
			await dispatch({ profiles: { coder: { idle_timeout_minutes: 5 } } });
			quietCoder(30 * MIN - 1);
			await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
				'has been active for 30 minutes',
			);
			quietCoder(30 * MIN);
			await recoverCoderSettlement(directory, '1.1');
			expect(walState()).toBe('COMMITTED');
		},
		TIMEOUT_MS,
	);

	test(
		'idle timeout 29 (just below the floor): 29 does not shorten the 30-minute veto; at 30 it is reclaimed',
		async () => {
			await dispatch({ profiles: { coder: { idle_timeout_minutes: 29 } } });
			quietCoder(30 * MIN - 1);
			await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
				'has been active for 30 minutes',
			);
			quietCoder(30 * MIN);
			await recoverCoderSettlement(directory, '1.1');
			expect(walState()).toBe('COMMITTED');
		},
		TIMEOUT_MS,
	);

	test(
		'idle timeout 31 vetoes one ms inside 31 minutes; at 31 it is reclaimed',
		async () => {
			await dispatch({ profiles: { coder: { idle_timeout_minutes: 31 } } });
			quietCoder(31 * MIN - 1);
			await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
				'has been active for 31 minutes',
			);
			quietCoder(31 * MIN);
			await recoverCoderSettlement(directory, '1.1');
			expect(walState()).toBe('COMMITTED');
		},
		TIMEOUT_MS,
	);
});
