/**
 * PR #4200 review R1 (#4199): the stale-claim TTL is an age heuristic, not a
 * bound on a live coder (the duration limit runs per invocation window, the
 * window restarts, and the limit is checked only at the next tool call). So
 * the stale-ttl reclaim is vetoed while any coder session in this process
 * (of any project: a worktree-lane coder is keyed to its lane) has a tool
 * call in flight or activity within the quiet period.
 *
 * A real delegation-gate coder dispatch creates the in-process claim; the
 * settlement clock and the TTL are injected through the coder-settlement
 * `_internals` seams, and session timestamps are set relative to that clock.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { handleRecoverCommand } from '../../../src/commands/recover';
import type { PluginConfig } from '../../../src/config';
import { GuardrailsConfigSchema } from '../../../src/config/schema';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import {
	CODER_LIVENESS_QUIET_MS,
	listCoderSettlementWalStates,
	recoverCoderSettlement,
	registerCoderDispatchStaleTtl,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { classifySettlementWalState } from '../../../src/workflow/task-recovery-status';
import { commitWorkflowWalHead } from '../../../src/workflow/workflow-wal-file';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import {
	createSafeTestDir,
	safeRmAllRecursive,
	safeRmRecursive,
} from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const TTL_MS = 2 * 60 * 60_000;
const MIN = 60_000;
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
// #4240: re-seal the head over the WAL bytes currently on disk.
function sealWal(directory: string): void {
	commitWorkflowWalHead(
		'coder-settlement',
		path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
		'1.1',
		fs.readFileSync(
			path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
		),
	);
}

function staleTtlEvents(directory: string): Record<string, unknown>[] {
	const file = path.join(directory, '.swarm', 'events.jsonl');
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.filter(
			(event) =>
				event.type === 'coder_settlement' &&
				JSON.stringify(event).includes('"stale-ttl"'),
		);
}

describe('stale-ttl reclaim liveness guard (#4200 review R1)', () => {
	let directory = '';
	let cleanup = (): void => {};
	let otherRoot = '';
	/** The injected settlement clock: the claim is just past the TTL. */
	let nowMs = 0;

	const claimHeld = (): boolean =>
		settlementInternals.liveDispatches.has(
			settlementInternals.dispatchKey(
				directory,
				'1.1',
				String(walJson(directory).transitionId),
			),
		);

	/** A session of the agent, last active `idleMs` ago (`dir` null: no project key). */
	function session(
		id: string,
		agent: string,
		idleMs: number,
		dir: string | null = directory,
	) {
		const s = ensureAgentSession(id, agent, dir ?? undefined);
		s.lastToolCallTime = nowMs - idleMs;
		s.lastAgentEventTime = nowMs - idleMs;
		return s;
	}

	function inFlight(sessionID: string, startedAgoMs: number): void {
		swarmState.activeToolCalls.set(`call-${sessionID}`, {
			tool: 'bash',
			sessionID,
			callID: `call-${sessionID}`,
			startTime: nowMs - startedAgoMs,
		});
	}

	async function expectVetoed(fragment: string): Promise<void> {
		await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
			'CODER_DISPATCH_IN_PROGRESS',
		);
		await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
			fragment,
		);
		expect(claimHeld()).toBe(true);
		expect(walJson(directory).state).toBe('DISPATCHED');
		expect(staleTtlEvents(directory)).toHaveLength(0);
	}

	async function expectReclaimed(): Promise<void> {
		await recoverCoderSettlement(directory, '1.1');
		expect(claimHeld()).toBe(false);
		expect(walJson(directory).state).not.toBe('DISPATCHED');
		expect(staleTtlEvents(directory)).toHaveLength(1);
	}

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.resolveDispatchStaleTtlMs = () => TTL_MS;
		({ dir: directory, cleanup } = createSafeTestDir('liveness-4200-'));
		otherRoot = canonicalMkdtemp('liveness-4200-other-');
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
			{ tool: 'Task', sessionID: 'parent', callID: 'liveness' },
			{
				args: {
					subagent_type: 'coder',
					task_id: '1.1',
					prompt:
						'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
				},
			},
		);
		nowMs = Date.parse(String(walJson(directory).recordedAt)) + TTL_MS + MIN;
		settlementInternals.now = () => nowMs;
		// The dispatching architect itself is always active; it never vetoes.
		session('parent', 'architect', 0);
		expect(claimHeld()).toBe(true);
	});

	afterEach(() => {
		settlementInternals.now = realNow;
		settlementInternals.resolveDispatchStaleTtlMs = realResolveTtl;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
		safeRmRecursive(otherRoot);
	});

	test('a coder tool call in flight vetoes the reclaim, even when the coder looks idle', async () => {
		session('child', 'mega_coder', 3 * 60 * MIN);
		inFlight('child', 90 * MIN);
		await expectVetoed(
			"coder session child (not necessarily this task's coder) has a tool call in flight (started 90 min ago)",
		);
	});

	test('recent coder activity vetoes the reclaim', async () => {
		session('child', 'coder', 10 * MIN);
		await expectVetoed(
			"coder session child (not necessarily this task's coder) was active 10 min ago",
		);
	});

	test('a coder re-owned by an agent-less turn still counts through its coder invocation history', async () => {
		const s = session('child', 'architect', 5 * MIN);
		s.lastInvocationIdByAgent.coder = 1;
		swarmState.activeAgent.set('child', 'architect');
		await expectVetoed(
			"coder session child (not necessarily this task's coder) was active 5 min ago",
		);
	});

	test('an in-flight call of a session that is no longer known at all vetoes too', async () => {
		inFlight('swept', 50 * MIN);
		await expectVetoed(
			"coder session swept (not necessarily this task's coder) has a tool call in flight",
		);
	});

	test('a coder session with no project key vetoes', async () => {
		session('child', 'coder', 10 * MIN, null);
		expect(swarmState.agentSessions.get('child')?.owningProjectKey).toBe(
			undefined,
		);
		await expectVetoed(
			"coder session child (not necessarily this task's coder) was active 10 min ago",
		);
	});

	test('a non-coder session in flight and active does not veto: the claim is reclaimed', async () => {
		session('rev', 'reviewer', 0);
		inFlight('rev', MIN);
		await expectReclaimed();
	});

	test('an idle coder (quiet for the full period, nothing in flight) is reclaimed', async () => {
		session('child', 'coder', CODER_LIVENESS_QUIET_MS);
		await expectReclaimed();
	});

	test('a live coder session keyed to another root vetoes too (#4200 round 5: lane coders are keyed to their lane)', async () => {
		session('elsewhere', 'coder', 3 * 60 * MIN, otherRoot);
		inFlight('elsewhere', MIN);
		expect(
			swarmState.agentSessions.get('elsewhere')?.owningProjectKey,
		).toBeDefined();
		await expectVetoed(
			"coder session elsewhere (not necessarily this task's coder) has a tool call in flight (started 1 min ago)",
		);
	});

	test('a failing guard reads as live, never as idle', async () => {
		session('child', 'coder', 3 * 60 * MIN);
		const calls = swarmState.activeToolCalls as unknown as {
			values: () => never;
		};
		calls.values = () => {
			throw new Error('boom');
		};
		try {
			await expect(recoverCoderSettlement(directory, '1.1')).rejects.toThrow(
				'CODER_DISPATCH_IN_PROGRESS',
			);
		} finally {
			delete (calls as { values?: unknown }).values;
		}
		expect(claimHeld()).toBe(true);
		expect(staleTtlEvents(directory)).toHaveLength(0);
	});

	test('inventory, diagnose and /swarm recover report a vetoed claim as owned in process, and --force releases it as operator-force', async () => {
		session('child', 'coder', 10 * MIN);
		const { states } = await listCoderSettlementWalStates(directory);
		const entry = states.find((s) => s.taskId === '1.1');
		expect(entry?.ownedInProcess).toBe(true);
		expect(entry?.staleInProcessClaim).toBe(false);
		expect(entry?.staleReclaimVeto).toBe(
			"coder session child (not necessarily this task's coder) was active 10 min ago (the veto lifts once no coder session in this process has been active for 30 minutes)",
		);
		const diagnosis = classifySettlementWalState(
			entry as NonNullable<typeof entry>,
			null,
		);
		expect(diagnosis.category).toBe('ambiguous');
		expect(diagnosis.explanation).toContain(
			"the WAL is past the 120-minute stale-claim TTL, but the reclaim is vetoed: coder session child (not necessarily this task's coder) was active 10 min ago",
		);
		expect(diagnosis.explanation).not.toContain('presumed dead');

		const safe = await handleRecoverCommand(directory, []);
		expect(safe).toContain('still registered as in flight');
		expect(safe).toContain(
			"Its WAL is past the stale-claim TTL (2h), but the reclaim is vetoed: coder session child (not necessarily this task's coder) was active 10 min ago",
		);
		expect(safe).toContain(
			'It stays claimed until no coder session in this process has a tool call in flight younger than the longest stale-claim TTL registered in this process, or activity within the liveness quiet period (the longest coder idle_timeout_minutes of any project or worktree lane loaded in this process, at least 30 minutes).',
		);
		expect(claimHeld()).toBe(true);

		const forced = await handleRecoverCommand(directory, ['--force']);
		expect(forced).toContain('in-process ownership released by --force');
		expect(claimHeld()).toBe(false);
		expect(staleTtlEvents(directory)).toHaveLength(0);
	});

	test('a dead-owner WAL does not block a dispatch retry with CODER_DISPATCH_IN_PROGRESS: the gate recovers it first', async () => {
		const wal = walJson(directory);
		settlementInternals.liveDispatches.clear();
		fs.writeFileSync(
			path.join(directory, '.swarm', 'coder-settlements', '1.1.json'),
			JSON.stringify({ ...wal, processId: 2_147_483_646 }),
		);
		sealWal(directory);
		session('child', 'coder', 0);
		let failure = '';
		try {
			await createDelegationGateHook(config, directory).toolBefore(
				{ tool: 'Task', sessionID: 'parent', callID: 'retry' },
				{
					args: {
						subagent_type: 'coder',
						task_id: '1.1',
						prompt:
							'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
					},
				},
			);
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}
		expect(failure).not.toContain('CODER_DISPATCH_IN_PROGRESS');
		expect(failure).not.toContain('CODER_SETTLEMENT_IN_PROGRESS');
		expect(walJson(directory).transitionId).toBe('coder:retry');
		expect(walJson(directory).state).toBe('DISPATCHED');
	});
});

describe('plugin init without tool-call tracking (#4200 review R1)', () => {
	const roots: string[] = [];
	afterEach(() => {
		settlementInternals.staleTtlByRoot.clear();
		safeRmAllRecursive(roots.splice(0));
	});

	test('toolCallsTracked: false registers the reclaim as disabled; the default and true keep the TTL', () => {
		const guardrails = GuardrailsConfigSchema.parse({});
		const off = canonicalMkdtemp('liveness-4200-untracked-');
		const on = canonicalMkdtemp('liveness-4200-tracked-');
		roots.push(off, on);
		expect(
			registerCoderDispatchStaleTtl(off, guardrails, {
				toolCallsTracked: false,
			}),
		).toBeNull();
		expect(settlementInternals.resolveDispatchStaleTtlMs(off)).toBeNull();
		expect(
			registerCoderDispatchStaleTtl(on, guardrails, { toolCallsTracked: true }),
		).toBe(TTL_MS);
		expect(registerCoderDispatchStaleTtl(on, guardrails)).toBe(TTL_MS);
	});
});
