/**
 * Stale in-process ownership reclaim for coder-settlement WALs
 * (#4199, 2026-12-15 field incident, companion to the pending-completions
 * capacity saturation): a background coder completion was lost to a
 * capacity-refused capture, so the DISPATCHED settlement WAL and its
 * in-process liveDispatches key were never released. Every later dispatch
 * for the task failed CODER_DISPATCH_IN_PROGRESS and a non-force
 * /swarm recover refused as owned_in_process — the task stayed wedged
 * until a human ran --force.
 *
 * These tests pin the reclaim at recoverCoderSettlement's single reclaim
 * point: a claim whose WAL is at least the TTL old is released, audited once
 * as `mode: "stale-ttl"` with its age, and recovered WITHOUT --force, on both
 * the /swarm recover path and the implicit (dispatch / update_task_status /
 * close-terminal) path. One millisecond younger is still refused, a disabled
 * TTL never reclaims, an operator --force is labelled `operator-force`, and a
 * foreign live pid is refused by the guard itself. The TTL and the clock are
 * injected through `_internals` (resolveDispatchStaleTtlMs, now): the clock
 * is pinned relative to the WAL's own recordedAt, never read from the wall.
 * Config derivation of the TTL is pinned in coder-settlement-stale-ttl-config.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import {
	beginCoderSettlement,
	listCoderSettlementWalStates,
	recordCoderMergeProvenance,
	recoverStaleCoderSettlements,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { commitWorkflowWalHead } from '../../../src/workflow/workflow-wal-file';
import type { CoderSettlementWal } from '../../../src/workflow/workflow-wal-schema';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import {
	createStaleWorktreeFixture,
	git as fixtureGit,
	readWal as readFixtureWal,
	STALE_WORKTREE_TASK_ID,
} from '../../helpers/stale-worktree-2236';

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

/** Injected stale-claim TTL for this file (config derivation is pinned elsewhere). */
const TTL_MS = 2 * 60 * 60_000;

const realRecoverCoderSettlement = settlementInternals.recoverCoderSettlement;
const realNow = settlementInternals.now;
const realResolveTtl = settlementInternals.resolveDispatchStaleTtlMs;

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

/**
 * Pin the settlement clock `ageMs` after the WAL's own recordedAt, so the
 * claim's age is exact and no wall-clock read is involved.
 */
function ageClaim(directory: string, taskId: string, ageMs: number): void {
	const recordedAt = Date.parse(
		String(readWalJson(directory, taskId).recordedAt),
	);
	settlementInternals.now = () => recordedAt + ageMs;
}

function writeWalProcessId(
	directory: string,
	taskId: string,
	processId: number,
): void {
	const wal = readWalJson(directory, taskId);
	wal.processId = processId;
	const serialized = JSON.stringify(wal);
	const target = walPath(directory, taskId);
	fs.writeFileSync(target, serialized);
	// #4240: re-seal the head over the patched WAL bytes.
	commitWorkflowWalHead(
		'coder-settlement',
		target,
		taskId,
		Buffer.from(serialized),
	);
}

type SettlementEvent = Record<string, unknown>;

function settlementEvents(directory: string): SettlementEvent[] {
	const file = path.join(directory, '.swarm', 'events.jsonl');
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as SettlementEvent)
		.filter((event) => event.type === 'coder_settlement');
}

function releaseEvents(directory: string): SettlementEvent[] {
	return settlementEvents(directory).filter(
		(event) =>
			event.action === 'recovered' && event.stage === 'ownership-release',
	);
}

describe('stale in-process ownership reclaim (#4199)', () => {
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.recoverCoderSettlement = realRecoverCoderSettlement;
		settlementInternals.resolveDispatchStaleTtlMs = () => TTL_MS;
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
		settlementInternals.now = realNow;
		settlementInternals.resolveDispatchStaleTtlMs = realResolveTtl;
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

	function claimHeld(transitionId: string): boolean {
		return settlementInternals.liveDispatches.has(
			settlementInternals.dispatchKey(directory, '1.1', transitionId),
		);
	}

	test('/swarm recover path: a claim past the TTL is reclaimed WITHOUT --force and audited once as stale-ttl', async () => {
		await beginRealDispatch('stale-reclaim');
		expect(readWalJson(directory, '1.1').state).toBe('DISPATCHED');
		ageClaim(directory, '1.1', TTL_MS + 60_000);

		const { states } = await listCoderSettlementWalStates(directory);
		expect(states[0]).toMatchObject({
			ownedInProcess: false,
			staleInProcessClaim: true,
			inProcessClaimTtlMs: TTL_MS,
		});

		const { results } = await recoverStaleCoderSettlements(directory);
		expect(results).toEqual([
			{
				taskId: '1.1',
				outcome: 'recovered',
				accepted: false,
				forced: true,
				releaseMode: 'stale-ttl',
			},
		]);
		expect(readWalJson(directory, '1.1').state).toBe('COMMITTED');
		expect(claimHeld('coder:stale-reclaim')).toBe(false);
		// Exactly ONE ownership-release event: the reclaim point emits it,
		// recoverStaleCoderSettlements does not add a second one.
		expect(releaseEvents(directory)).toEqual([
			expect.objectContaining({
				taskId: '1.1',
				transitionId: 'coder:stale-reclaim',
				forced: true,
				mode: 'stale-ttl',
				ageMs: TTL_MS + 60_000,
				ttlMs: TTL_MS,
			}),
		]);
		const final = settlementEvents(directory).filter(
			(event) => event.action === 'recovered' && event.stage === undefined,
		);
		expect(final).toEqual([
			expect.objectContaining({ forced: true, releaseMode: 'stale-ttl' }),
		]);
	});

	test('implicit path (dispatch / update_task_status / close-terminal): recoverCoderSettlement reclaims, releases and audits the stale claim', async () => {
		await beginRealDispatch('retry-path');
		ageClaim(directory, '1.1', TTL_MS + 5 * 60_000);

		// Before #4199 this threw CODER_DISPATCH_IN_PROGRESS forever.
		await settlementInternals.recoverCoderSettlement(directory, '1.1');
		expect(readWalJson(directory, '1.1').state).toBe('COMMITTED');
		expect(claimHeld('coder:retry-path')).toBe(false);
		expect(releaseEvents(directory)).toEqual([
			expect.objectContaining({
				transitionId: 'coder:retry-path',
				actor: 'swarm-recovery',
				mode: 'stale-ttl',
				ageMs: TTL_MS + 5 * 60_000,
				ttlMs: TTL_MS,
			}),
		]);
		const { states } = await listCoderSettlementWalStates(directory);
		expect(states).toHaveLength(1);
		expect(states[0]?.ownedInProcess).toBe(false);
		expect(states[0]?.staleInProcessClaim).toBeUndefined();
	});

	test('TTL boundary: one millisecond under the TTL is refused; exactly the TTL is reclaimed', async () => {
		await beginRealDispatch('boundary');
		ageClaim(directory, '1.1', TTL_MS - 1);
		await expect(
			settlementInternals.recoverCoderSettlement(directory, '1.1'),
		).rejects.toThrow('CODER_DISPATCH_IN_PROGRESS');
		expect(claimHeld('coder:boundary')).toBe(true);
		expect(releaseEvents(directory)).toHaveLength(0);
		const { results } = await recoverStaleCoderSettlements(directory);
		expect(results).toEqual([
			{
				taskId: '1.1',
				outcome: 'owned_in_process',
				transitionId: 'coder:boundary',
				staleTtlMs: TTL_MS,
			},
		]);

		ageClaim(directory, '1.1', TTL_MS);
		await settlementInternals.recoverCoderSettlement(directory, '1.1');
		expect(readWalJson(directory, '1.1').state).toBe('COMMITTED');
		expect(claimHeld('coder:boundary')).toBe(false);
	});

	test('a disabled TTL (unlimited coder duration / guardrails off) never reclaims, however old', async () => {
		settlementInternals.resolveDispatchStaleTtlMs = () => null;
		await beginRealDispatch('disabled');
		ageClaim(directory, '1.1', 365 * 24 * 60 * 60_000);

		await expect(
			settlementInternals.recoverCoderSettlement(directory, '1.1'),
		).rejects.toThrow('CODER_DISPATCH_IN_PROGRESS');
		const { states } = await listCoderSettlementWalStates(directory);
		expect(states[0]).toMatchObject({
			ownedInProcess: true,
			staleInProcessClaim: false,
			inProcessClaimTtlMs: null,
		});
		const { results } = await recoverStaleCoderSettlements(directory);
		expect(results).toEqual([
			{
				taskId: '1.1',
				outcome: 'owned_in_process',
				transitionId: 'coder:disabled',
				staleTtlMs: null,
			},
		]);
		expect(readWalJson(directory, '1.1').state).toBe('DISPATCHED');
		expect(claimHeld('coder:disabled')).toBe(true);
		expect(releaseEvents(directory)).toHaveLength(0);
	});

	test('a fresh claim is still refused without --force; --force is audited as operator-force', async () => {
		await beginRealDispatch('fresh-keep');
		ageClaim(directory, '1.1', 60_000);
		const refused = await recoverStaleCoderSettlements(directory);
		expect(refused.results).toEqual([
			{
				taskId: '1.1',
				outcome: 'owned_in_process',
				transitionId: 'coder:fresh-keep',
				staleTtlMs: TTL_MS,
			},
		]);
		expect(claimHeld('coder:fresh-keep')).toBe(true);

		const forced = await recoverStaleCoderSettlements(directory, {
			force: true,
		});
		expect(forced.results).toEqual([
			{
				taskId: '1.1',
				outcome: 'recovered',
				accepted: false,
				forced: true,
				releaseMode: 'operator-force',
			},
		]);
		expect(claimHeld('coder:fresh-keep')).toBe(false);
		expect(releaseEvents(directory)).toEqual([
			expect.objectContaining({ mode: 'operator-force', forced: true }),
		]);
	});

	test('the dispatch guard itself refuses a live foreign pid (no in-process claim)', async () => {
		await beginRealDispatch('foreign-live');
		settlementInternals.liveDispatches.clear();
		// process.ppid is alive for the whole test run and is not this process.
		writeWalProcessId(directory, '1.1', process.ppid);
		ageClaim(directory, '1.1', 365 * 24 * 60 * 60_000);

		await expect(
			settlementInternals.recoverCoderSettlement(directory, '1.1'),
		).rejects.toThrow('CODER_DISPATCH_IN_PROGRESS');
		expect(readWalJson(directory, '1.1').state).toBe('DISPATCHED');
		expect(releaseEvents(directory)).toHaveLength(0);
	});
});

describe('stale reclaim exits after the up-front release (#4200 NF5)', () => {
	const roots: string[] = [];
	let directory = '';
	let cleanup = (): void => {};

	beforeEach(() => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.resolveDispatchStaleTtlMs = () => TTL_MS;
	});

	afterEach(() => {
		settlementInternals.now = realNow;
		settlementInternals.resolveDispatchStaleTtlMs = realResolveTtl;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		for (const root of roots.splice(0)) {
			fs.rmSync(root, { recursive: true, force: true });
		}
		cleanup();
		cleanup = () => {};
	});

	test('a recovery that throws CODER_SETTLEMENT_RECOVERY_UNCERTAIN after the release: claim gone, one stale-ttl event, WAL still DISPATCHED, a different transition is refused IN_PROGRESS', async () => {
		({ dir: directory, cleanup } = createSafeTestDir('coder-stale-uncertain-'));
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
		ensureAgentSession('parent', 'architect', directory).currentTaskId = '1.1';
		await createDelegationGateHook(config, directory).toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'nf5-uncertain' },
			{ args: { ...CODER_ARGS } },
		);
		const wal = readWalJson(directory, '1.1') as unknown as CoderSettlementWal;
		const key = settlementInternals.dispatchKey(
			directory,
			'1.1',
			wal.transitionId,
		);
		expect(settlementInternals.liveDispatches.has(key)).toBe(true);
		ageClaim(directory, '1.1', TTL_MS);
		// Without .git the workspace cannot be attributed: recovery fails closed
		// AFTER the up-front release.
		fs.rmSync(path.join(directory, '.git'), { recursive: true, force: true });

		await expect(
			settlementInternals.recoverCoderSettlement(directory, '1.1'),
		).rejects.toThrow('CODER_SETTLEMENT_RECOVERY_UNCERTAIN');

		expect(settlementInternals.liveDispatches.has(key)).toBe(false);
		const released = releaseEvents(directory);
		expect(released).toHaveLength(1);
		expect(released[0]).toMatchObject({
			mode: 'stale-ttl',
			ageMs: TTL_MS,
			ttlMs: TTL_MS,
			transitionId: wal.transitionId,
		});
		expect(readWalJson(directory, '1.1').state).toBe('DISPATCHED');
		// The WAL itself still fences the task: no other transition may start.
		await expect(
			beginCoderSettlement({
				directory,
				taskId: '1.1',
				transitionId: 'coder:nf5-other',
				actor: wal.actor,
				expectedGeneration: wal.expectedGeneration,
				context: wal.context,
			}),
		).rejects.toThrow('CODER_SETTLEMENT_IN_PROGRESS');
		expect(readWalJson(directory, '1.1').transitionId).toBe(wal.transitionId);
	});

	test('the self-heal exit (lane worktree, branch and source all gone) releases the stale claim and audits it once', async () => {
		const fixture = await createStaleWorktreeFixture('nf5-heal');
		roots.push(fixture.root);
		fs.writeFileSync(
			path.join(fixture.worktree, 'src', 'nested', 'feature.ts'),
			'export const feature = 2;\n',
		);
		fixtureGit(fixture.worktree, ['add', '.']);
		fixtureGit(fixture.worktree, ['commit', '-m', 'feat: isolated mutation']);
		await recordCoderMergeProvenance({
			directory: fixture.repo,
			taskId: STALE_WORKTREE_TASK_ID,
			transitionId: fixture.transitionId,
			provenance: {
				operationId: fixture.transitionId,
				sourceHead: fixtureGit(fixture.worktree, ['rev-parse', 'HEAD']),
				targetHeadBefore: fixtureGit(fixture.repo, ['rev-parse', 'HEAD']),
				branchName: fixture.branch,
				strategy: 'merge',
			},
			observedFiles: ['src/nested/feature.ts'],
		});
		const key = settlementInternals.dispatchKey(
			fixture.repo,
			STALE_WORKTREE_TASK_ID,
			fixture.transitionId,
		);
		settlementInternals.liveDispatches.add(key);
		fs.rmSync(fixture.worktree, { recursive: true, force: true });
		fixtureGit(fixture.repo, ['worktree', 'prune']);
		fixtureGit(fixture.repo, ['branch', '-D', fixture.branch]);
		fixtureGit(fixture.repo, ['reflog', 'expire', '--expire=now', '--all']);
		fixtureGit(fixture.repo, ['prune', '--expire=now']);
		const recordedAt = Date.parse(String(readFixtureWal(fixture).recordedAt));
		settlementInternals.now = () => recordedAt + TTL_MS + 1;

		expect(
			await settlementInternals.recoverCoderSettlement(
				fixture.repo,
				STALE_WORKTREE_TASK_ID,
			),
		).toBeNull();

		expect(readFixtureWal(fixture)).toMatchObject({ state: 'ABORTED' });
		expect(String(readFixtureWal(fixture).abortReason)).toContain(
			'CODER_SETTLEMENT_SELF_HEALED_MISSING_WORKTREE',
		);
		expect(settlementInternals.liveDispatches.has(key)).toBe(false);
		const released = releaseEvents(fixture.repo);
		expect(released).toHaveLength(1);
		expect(released[0]).toMatchObject({
			mode: 'stale-ttl',
			ttlMs: TTL_MS,
			ageMs: TTL_MS + 1,
		});
	});
});
