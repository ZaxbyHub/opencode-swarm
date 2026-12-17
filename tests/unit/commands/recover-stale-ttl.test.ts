/**
 * #4199 / PR #4200 review F6: the /swarm recover operator surface tells a
 * stale-ttl reclaim apart from an operator --force release, warns about a
 * late CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT after either, and names when
 * (or whether) a fresh in-process claim will be reclaimed without --force.
 * The TTL and the settlement clock are injected through the coder-settlement
 * `_internals` seams; the clock is pinned relative to the WAL's recordedAt.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { handleRecoverCommand } from '../../../src/commands/recover';
import type { PluginConfig } from '../../../src/config';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { _internals as settlementInternals } from '../../../src/workflow/coder-settlement';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const TTL_MS = 2 * 60 * 60_000;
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
		maxBuffer: 1024 * 1024,
		windowsHide: true,
	});
	if (result.status !== 0)
		throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`);
}

function walJson(directory: string): Record<string, unknown> {
	return JSON.parse(
		fs.readFileSync(
			path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
			'utf8',
		),
	) as Record<string, unknown>;
}

function ageClaim(directory: string, ageMs: number): void {
	const recordedAt = Date.parse(String(walJson(directory).recordedAt));
	settlementInternals.now = () => recordedAt + ageMs;
}

describe('/swarm recover stale-ttl surface (#4199)', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.resolveDispatchStaleTtlMs = () => TTL_MS;
		({ dir: directory, cleanup } = createSafeTestDir('recover-stale-ttl-'));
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
		const session = ensureAgentSession('parent', 'architect', directory);
		session.currentTaskId = '1.1';
		const hook = createDelegationGateHook(config, directory);
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'cmd-ttl' },
			{
				args: {
					subagent_type: 'coder',
					task_id: '1.1',
					prompt:
						'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
				},
			},
		);
	});

	afterEach(() => {
		settlementInternals.now = realNow;
		settlementInternals.resolveDispatchStaleTtlMs = realResolveTtl;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	test('a stale reclaim is reported as automatic, not as --force, and still warns about a late completion', async () => {
		ageClaim(directory, TTL_MS + 60_000);
		const out = await handleRecoverCommand(directory, []);
		expect(out).toContain('Task 1.1: settlement recovered');
		expect(out).toContain(
			'stale in-process ownership (WAL older than the stale-claim TTL) reclaimed without --force',
		);
		expect(out).not.toContain('released by --force');
		expect(out).toContain(
			'Stale in-process ownership (older than the stale-claim TTL) was reclaimed before recovery',
		);
		expect(out).toContain('CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT');
		expect(walJson(directory).state).toBe('COMMITTED');
	});

	test('--force on a fresh claim keeps the operator wording', async () => {
		ageClaim(directory, 60_000);
		const out = await handleRecoverCommand(directory, ['--force']);
		expect(out).toContain('in-process ownership released by --force');
		expect(out).toContain(
			'--force released in-process ownership before recovery',
		);
		expect(out).not.toContain('reclaimed without --force');
		expect(out).not.toContain('Stale in-process ownership (older than');
	});

	test('a fresh claim names its automatic reclaim horizon', async () => {
		ageClaim(directory, 60_000);
		const out = await handleRecoverCommand(directory, []);
		expect(out).toContain('still registered as in flight');
		expect(out).toContain(
			'the next recovery of this task reclaims it once its WAL is older than 2h (the longest coder max_duration_minutes + 30m of any project or worktree lane loaded in this process, at least 2h) and no coder session in this process has a tool call in flight younger than the longest stale-claim TTL registered in this process, or activity within the liveness quiet period (the longest coder idle_timeout_minutes of any project or worktree lane loaded in this process, at least 30 minutes). Recovery runs on any tool call that names the task (a dispatch retry, update_task_status, declare_scope), on /swarm close and on /swarm recover',
		);
		expect(out).toContain('nothing reclaims it on a timer');
		expect(out).toContain('re-run with --force to release it now');
		expect(out).not.toContain('CODER_SETTLEMENT_IDEMPOTENCY_CONFLICT');
		expect(walJson(directory).state).toBe('DISPATCHED');
	});

	test('a disabled TTL says only --force releases the claim', async () => {
		settlementInternals.resolveDispatchStaleTtlMs = () => null;
		ageClaim(directory, 365 * 24 * 60 * 60_000);
		const out = await handleRecoverCommand(directory, []);
		expect(out).toContain('Stale reclaim is disabled for this project');
		expect(out).toContain('only --force releases it');
		expect(walJson(directory).state).toBe('DISPATCHED');
	});
});
