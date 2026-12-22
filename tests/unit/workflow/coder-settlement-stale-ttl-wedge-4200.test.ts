/**
 * PR #4200 round 7 (N1) documented residual: an in-flight tool call of a
 * session that ever ran a coder (invocation history) vetoes the stale-ttl
 * reclaim whatever agent the call recorded, with no quiet-period bound. That
 * includes the dispatching session's own call (for example the
 * `/swarm recover` call itself): a self-veto.
 *
 * Pinned so the behaviour cannot change silently: the veto lasts exactly one
 * claim TTL from the call's start, the TTL edge reclaims, and an operator
 * `--force` releases it. A real delegation-gate coder dispatch creates the
 * claim; the settlement clock and TTL are injected.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { handleRecoverCommand } from '../../../src/commands/recover';
import type { PluginConfig } from '../../../src/config';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import {
	CODER_LIVENESS_QUIET_MS,
	recoverCoderSettlement,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const MIN = 60_000;
const TTL_MS = 2 * 60 * MIN;
const realNow = settlementInternals.now;
const realResolveTtl = settlementInternals.resolveDispatchStaleTtlMs;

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

function walState(directory: string): unknown {
	return (
		JSON.parse(
			fs.readFileSync(
				path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
				'utf8',
			),
		) as { state: unknown }
	).state;
}

describe('in-flight self-veto residual: coder history, no quiet bound, TTL-bounded, --force releases (#4200 round 7)', () => {
	let directory = '';
	let cleanup = (): void => {};
	let nowMs = 0;

	const claimHeld = (): boolean =>
		[...settlementInternals.liveDispatches.keys()].some((k) =>
			k.includes('1.1'),
		);

	/** A coder-history session; its stamps are hours old, so only the call can veto. */
	function historySession(id: string, agent: string) {
		const s = ensureAgentSession(id, agent, directory);
		s.lastInvocationIdByAgent = { coder: 1 };
		s.lastToolCallTime = nowMs - 3 * 60 * MIN;
		s.lastAgentEventTime = nowMs - 3 * 60 * MIN;
		swarmState.activeAgent.set(id, agent);
		return s;
	}

	function call(sessionID: string, startedAgoMs: number, agentRole: string) {
		swarmState.activeToolCalls.set(`call-${sessionID}`, {
			tool: 'bash',
			sessionID,
			callID: `call-${sessionID}`,
			startTime: nowMs - startedAgoMs,
			agentRole,
		});
	}

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.resolveDispatchStaleTtlMs = () => TTL_MS;
		({ dir: directory, cleanup } = createSafeTestDir('wedge-4200-'));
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
		ensureAgentSession('parent', 'architect', directory).currentTaskId = '1.1';
		await createDelegationGateHook(config, directory).toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'wedge' },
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
		nowMs = Date.parse(recordedAt) + TTL_MS + MIN;
		settlementInternals.now = () => nowMs;
		expect(claimHeld()).toBe(true);
	});

	afterEach(() => {
		settlementInternals.now = realNow;
		settlementInternals.resolveDispatchStaleTtlMs = realResolveTtl;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	test('a history session whose call recorded the architect vetoes while the call is younger than the TTL, however old its stamps', async () => {
		historySession('child', 'architect');
		call('child', TTL_MS - 1, 'architect');
		await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
			"coder session child (not necessarily this task's coder) has a tool call in flight (started 120 min ago)",
		);
		expect(claimHeld()).toBe(true);
		expect(walState(directory)).toBe('DISPATCHED');
	});

	test('the same call at exactly the TTL no longer vetoes: the claim is reclaimed', async () => {
		historySession('child', 'architect');
		call('child', TTL_MS, 'architect');
		await recoverCoderSettlement(directory, '1.1');
		expect(claimHeld()).toBe(false);
		expect(walState(directory)).not.toBe('DISPATCHED');
	});

	test('guard edges: one ms past the TTL is not live, one ms inside is', () => {
		historySession('child', 'architect');
		call('child', TTL_MS + 1, 'architect');
		expect(
			settlementInternals.findLiveCoderActivity(
				TTL_MS,
				CODER_LIVENESS_QUIET_MS,
			),
		).toBeNull();
		call('child', TTL_MS - 1, 'architect');
		expect(
			settlementInternals.findLiveCoderActivity(TTL_MS, CODER_LIVENESS_QUIET_MS)
				?.reason,
		).toBe('tool-call-in-flight');
	});

	test('self-veto: the dispatching session, once it carries coder history, vetoes the reclaim with its own in-flight call', async () => {
		historySession('parent', 'architect');
		call('parent', MIN, 'architect');
		await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
			"coder session parent (not necessarily this task's coder) has a tool call in flight (started 1 min ago)",
		);
		expect(claimHeld()).toBe(true);
	});

	test('control: the identical call without coder history does not veto', async () => {
		const s = historySession('child', 'architect');
		s.lastInvocationIdByAgent = {};
		call('child', MIN, 'architect');
		await recoverCoderSettlement(directory, '1.1');
		expect(claimHeld()).toBe(false);
	});

	test('--force releases the self-veto while the call is still in flight', async () => {
		historySession('parent', 'architect');
		call('parent', MIN, 'architect');
		await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
			'CODER_DISPATCH_IN_PROGRESS',
		);
		const forced = await handleRecoverCommand(directory, ['--force']);
		expect(forced).toContain('in-process ownership released by --force');
		expect(claimHeld()).toBe(false);
		expect(swarmState.activeToolCalls.has('call-parent')).toBe(true);
	});
});
