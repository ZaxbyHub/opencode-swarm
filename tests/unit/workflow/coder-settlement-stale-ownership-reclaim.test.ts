/**
 * Stale in-process ownership reclaim for coder-settlement WALs
 * (2026-12-15 field incident, companion to the pending-completions
 * capacity saturation): a background coder completion was lost to a
 * capacity-refused capture, so the DISPATCHED settlement WAL and its
 * in-process liveDispatches key were never released. Every later dispatch
 * for the task failed CODER_DISPATCH_IN_PROGRESS and a non-force
 * /swarm recover refused as owned_in_process — the task stayed wedged
 * until a human ran --force.
 *
 * These tests pin the TTL reclaim: an in-process-owned non-terminal WAL
 * older than CODER_DISPATCH_STALE_TTL_MS is reclaimable WITHOUT --force
 * (the recover path releases the key and settles the WAL) and no longer
 * blocks the dispatch retry path (recoverCoderSettlement falls through to
 * the existing DISPATCHED retry). A FRESH in-process wedge is still
 * refused without --force; a foreign live pid is still never released.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import {
	CODER_DISPATCH_STALE_TTL_MS,
	listCoderSettlementWalStates,
	recoverStaleCoderSettlements,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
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

const realRecoverCoderSettlement = settlementInternals.recoverCoderSettlement;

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

function writeFile(directory: string, file: string, content: string): void {
	const absolute = path.join(directory, file);
	fs.mkdirSync(path.dirname(absolute), { recursive: true });
	fs.writeFileSync(absolute, content);
}

function walPath(directory: string, taskId: string): string {
	return path.join(directory, '.swarm', 'coder-settlements', `${taskId}.json`);
}

function readWalJson(
	directory: string,
	taskId: string,
): Record<string, unknown> {
	return JSON.parse(
		fs.readFileSync(walPath(directory, taskId), 'utf8'),
	) as Record<string, unknown>;
}

function backdateWal(directory: string, taskId: string, ageMs: number): void {
	const wal = readWalJson(directory, taskId);
	wal.recordedAt = new Date(Date.now() - ageMs).toISOString();
	fs.writeFileSync(walPath(directory, taskId), JSON.stringify(wal));
}

describe('stale in-process ownership reclaim (2026-12-15 field incident)', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.recoverCoderSettlement = realRecoverCoderSettlement;
		({ dir: directory, cleanup } = createSafeTestDir('coder-stale-reclaim-'));
		git(directory, ['init']);
		git(directory, ['config', 'user.email', 'tests@example.com']);
		git(directory, ['config', 'user.name', 'Tests']);
		writeFile(directory, 'src/feature.ts', 'export const feature = 1;\n');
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
	});

	afterEach(() => {
		settlementInternals.recoverCoderSettlement = realRecoverCoderSettlement;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	async function beginRealDispatch(callID: string): Promise<void> {
		const hook = createDelegationGateHook(config, directory);
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID },
			{ args: { ...CODER_ARGS } },
		);
	}

	test('an in-process-owned WAL older than the TTL is reclaimed WITHOUT --force', async () => {
		await beginRealDispatch('stale-reclaim');
		expect(readWalJson(directory, '1.1').state).toBe('DISPATCHED');
		backdateWal(directory, '1.1', 2 * 60 * 60_000 + 60_000);

		const { results } = await recoverStaleCoderSettlements(directory);
		expect(results).toEqual([
			{ taskId: '1.1', outcome: 'recovered', accepted: false, forced: true },
		]);
		expect(readWalJson(directory, '1.1').state).toBe('COMMITTED');
		expect(
			settlementInternals.liveDispatches.has(
				settlementInternals.dispatchKey(
					directory,
					'1.1',
					'coder:stale-reclaim',
				),
			),
		).toBe(false);

		const events = fs.readFileSync(
			path.join(directory, '.swarm', 'events.jsonl'),
			'utf8',
		);
		expect(events).toContain('"action":"recovered"');
		expect(events).toContain('"forced":true');
		expect(events).toContain('"mode":"stale-ttl"');
	});

	test('a fresh in-process-owned WAL is still refused without --force (control)', async () => {
		await beginRealDispatch('fresh-keep');
		const { results } = await recoverStaleCoderSettlements(directory);
		expect(results).toEqual([
			{
				taskId: '1.1',
				outcome: 'owned_in_process',
				transitionId: 'coder:fresh-keep',
			},
		]);
		expect(readWalJson(directory, '1.1').state).toBe('DISPATCHED');
		expect(
			settlementInternals.liveDispatches.has(
				settlementInternals.dispatchKey(
					directory,
					'1.1',
					'coder:fresh-keep',
				),
			),
		).toBe(true);
	});

	test('stale in-process ownership no longer blocks the dispatch retry path', async () => {
		await beginRealDispatch('retry-path');
		backdateWal(directory, '1.1', 2 * 60 * 60_000 + 60_000);

		// Before the fix this threw CODER_DISPATCH_IN_PROGRESS forever.
		await settlementInternals.recoverCoderSettlement(directory, '1.1');
		expect(readWalJson(directory, '1.1').state).toBe('COMMITTED');
		expect(
			settlementInternals.liveDispatches.has(
				settlementInternals.dispatchKey(
					directory,
					'1.1',
					'coder:retry-path',
				),
			),
		).toBe(false);
		const { states } = await listCoderSettlementWalStates(directory);
		expect(states).toHaveLength(1);
		expect(states[0]?.ownedInProcess).toBe(false);
	});

	test('the production TTL default is at least 2h (longer than any live coder horizon)', () => {
		expect(CODER_DISPATCH_STALE_TTL_MS).toBeGreaterThanOrEqual(2 * 60 * 60_000);
	});
});
