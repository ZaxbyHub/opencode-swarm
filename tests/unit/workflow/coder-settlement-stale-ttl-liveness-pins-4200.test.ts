/**
 * PR #4200 round 4 (#4199): pins for the stale-ttl liveness veto that the
 * round-4 suite (coder-settlement-stale-ttl-liveness-4200.test.ts) lets
 * survive. Round 5 rewrote the B2/B6 pin: the project filter it probed is
 * gone, so it now pins that a coder of another project vetoes. Each test names the mutant it kills (stage B mutation run on
 * d6f8b9731). Same harness shape as the sibling file: a real delegation-gate
 * coder dispatch creates the in-process claim; the settlement clock and TTL
 * come from the coder-settlement `_internals` seams.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { COMMAND_REGISTRY } from '../../../src/commands/registry';
import type { PluginConfig } from '../../../src/config';
import { GuardrailsConfigSchema } from '../../../src/config/schema';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { getDiagnoseData } from '../../../src/services/diagnose-service';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import {
	CODER_LIVENESS_QUIET_MS,
	describeLiveCoderActivity,
	listCoderSettlementWalStates,
	recoverCoderSettlement,
	registerCoderDispatchStaleTtl,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { classifySettlementWalState } from '../../../src/workflow/task-recovery-status';
import { commitWorkflowWalHead } from '../../../src/workflow/workflow-wal-file';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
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

describe('stale-ttl liveness veto: survivor pins (#4200 round 4)', () => {
	let directory = '';
	let cleanup = (): void => {};
	let nowMs = 0;

	const claimHeld = (): boolean =>
		settlementInternals.liveDispatches.has(
			settlementInternals.dispatchKey(
				directory,
				'1.1',
				String(walJson(directory).transitionId),
			),
		);

	function session(id: string, agent: string, idleMs: number) {
		const s = ensureAgentSession(id, agent, directory);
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

	async function vetoMessage(): Promise<string> {
		let message = '';
		try {
			await recoverCoderSettlement(directory, '1.1');
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain('CODER_DISPATCH_IN_PROGRESS');
		expect(claimHeld()).toBe(true);
		return message;
	}

	async function expectReclaimed(): Promise<void> {
		await recoverCoderSettlement(directory, '1.1');
		expect(claimHeld()).toBe(false);
		expect(walJson(directory).state).not.toBe('DISPATCHED');
	}

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.resolveDispatchStaleTtlMs = () => TTL_MS;
		({ dir: directory, cleanup } = createSafeTestDir('liveness-pins-4200-'));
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
			{ tool: 'Task', sessionID: 'parent', callID: 'pins' },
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
		session('parent', 'architect', 0);
		expect(claimHeld()).toBe(true);
	});

	afterEach(() => {
		settlementInternals.now = realNow;
		settlementInternals.resolveDispatchStaleTtlMs = realResolveTtl;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	// --- isCoderSession: each name source counts on its own (A1, A2, A8) ---

	test('a session named architect whose activeAgent entry says coder still vetoes (kills A1: activeAgent arm dropped)', async () => {
		session('child', 'architect', 5 * MIN);
		swarmState.activeAgent.set('child', 'coder');
		expect(await vetoMessage()).toContain(
			"coder session child (not necessarily this task's coder) was active 5 min ago",
		);
	});

	test('a session named coder whose activeAgent entry says architect still vetoes (kills A2: session.agentName arm dropped)', async () => {
		session('child', 'coder', 5 * MIN);
		swarmState.activeAgent.set('child', 'architect');
		expect(await vetoMessage()).toContain(
			"coder session child (not necessarily this task's coder) was active 5 min ago",
		);
	});

	test('a corrupt non-string agent name is skipped, not read as live (kills A8: typeof guard weakened)', async () => {
		const s = session('child', 'architect', 5 * MIN);
		(s as unknown as { agentName: unknown }).agentName = 12345;
		swarmState.activeAgent.set('child', 12345 as unknown as string);
		await expectReclaimed();
	});

	// --- unknownSession: needs BOTH the session and its activeAgent entry gone (B7, B8, B9) ---

	test('an in-flight call of a known non-coder session whose activeAgent entry is gone does not veto (kills B7, B8)', async () => {
		session('rev', 'reviewer', 0);
		swarmState.activeAgent.delete('rev');
		inFlight('rev', MIN);
		await expectReclaimed();
	});

	test('an in-flight call with no session but a non-coder activeAgent entry does not veto (kills B8, B9)', async () => {
		swarmState.activeAgent.set('ghost', 'reviewer');
		inFlight('ghost', MIN);
		await expectReclaimed();
	});

	test('an in-flight call with no session but a coder activeAgent entry vetoes', async () => {
		swarmState.activeAgent.set('ghost', 'coder');
		inFlight('ghost', 7 * MIN);
		expect(await vetoMessage()).toContain(
			"coder session ghost (not necessarily this task's coder) has a tool call in flight (started 7 min ago)",
		);
	});

	// --- recent-activity clock: the NEWER of the two stamps, absent stamps never count (B20-B24, B27) ---

	test('a fresh tool-call stamp alone vetoes even when the event stamp is old (kills B20 min, B22)', async () => {
		const s = session('child', 'coder', 0);
		s.lastToolCallTime = nowMs - 5 * MIN;
		s.lastAgentEventTime = nowMs - 3 * 60 * MIN;
		expect(await vetoMessage()).toContain('was active 5 min ago');
	});

	test('a fresh event stamp alone vetoes even when the tool-call stamp is old (kills B20 min, B21)', async () => {
		const s = session('child', 'coder', 0);
		s.lastToolCallTime = nowMs - 3 * 60 * MIN;
		s.lastAgentEventTime = nowMs - 5 * MIN;
		expect(await vetoMessage()).toContain('was active 5 min ago');
	});

	test('a missing event stamp is not read as activity now (kills B23)', async () => {
		const s = session('child', 'coder', 3 * 60 * MIN);
		(s as { lastAgentEventTime?: number }).lastAgentEventTime = undefined;
		await expectReclaimed();
	});

	test('a missing tool-call stamp is not read as activity now (kills B24)', async () => {
		const s = session('child', 'coder', 3 * 60 * MIN);
		(s as { lastToolCallTime?: number }).lastToolCallTime = undefined;
		await expectReclaimed();
	});

	test('one millisecond short of the quiet period still vetoes (kills B27: boundary off by one)', async () => {
		session('child', 'coder', CODER_LIVENESS_QUIET_MS - 1);
		expect(await vetoMessage()).toContain('was active 30 min ago');
	});

	// --- veto message and failing-guard payload (B32, D6-D9) ---

	test('the veto error carries state, pid, the --force remedy for THIS task and the do-not-delete warning (kills D6, D7, D8, D9)', async () => {
		session('child', 'coder', 10 * MIN);
		const message = await vetoMessage();
		expect(message).toContain('still owns task 1.1');
		expect(message).toContain(`state DISPATCHED, pid ${process.pid}`);
		expect(message).toContain(
			'Its WAL is past the stale-claim TTL, but the reclaim is vetoed while a coder may still be running: coder session child',
		);
		expect(message).toContain(
			"run /swarm recover 1.1 --force if this task's coder is not running (for example, the named session belongs to another task); do not remove the WAL by hand.",
		);
	});

	test('a failing guard vetoes as coder session unknown, active 0 min ago (kills B32)', async () => {
		const calls = swarmState.activeToolCalls as unknown as {
			values: () => never;
		};
		calls.values = () => {
			throw new Error('boom');
		};
		try {
			expect(await vetoMessage()).toContain(
				"coder session unknown (not necessarily this task's coder) was active 0 min ago",
			);
		} finally {
			delete (calls as { values?: unknown }).values;
		}
	});

	// --- every project counts (B2, B6; #4200 round 5 dropped the project filter) ---

	test('a coder of another project vetoes and a non-coder does not (kills B2, B6; the project filter is gone)', () => {
		const elsewhere = canonicalMkdtemp('liveness-pins-other-');
		try {
			expect(
				settlementInternals.findLiveCoderActivity(
					TTL_MS,
					CODER_LIVENESS_QUIET_MS,
				),
			).toBeNull();
			const s = ensureAgentSession('elsewhere', 'coder', elsewhere);
			s.lastToolCallTime = nowMs;
			s.lastAgentEventTime = nowMs;
			expect(
				settlementInternals.findLiveCoderActivity(
					TTL_MS,
					CODER_LIVENESS_QUIET_MS,
				),
			).toMatchObject({
				sessionId: 'elsewhere',
				reason: 'recent-activity',
			});
		} finally {
			fs.rmSync(elsewhere, { recursive: true, force: true });
		}
	});

	// --- inventory: only a claim past the TTL is vetoed (E1) ---

	test('a young claim with an active coder reports no veto: the veto text is only for a claim past the TTL (kills E1)', async () => {
		nowMs = Date.parse(String(walJson(directory).recordedAt)) + TTL_MS - MIN;
		session('child', 'coder', MIN);
		const { states } = await listCoderSettlementWalStates(directory);
		const entry = states.find((s) => s.taskId === '1.1');
		expect(entry?.ownedInProcess).toBe(true);
		expect(entry?.staleInProcessClaim).toBe(false);
		expect(entry?.staleReclaimVeto).toBeUndefined();
	});
});

describe('describeLiveCoderActivity rounding and clamping (#4200 round 4)', () => {
	test('minutes round to nearest, so 90 s reads 2 min (kills C1: floor)', () => {
		expect(
			describeLiveCoderActivity(
				{ sessionId: 's', reason: 'recent-activity', sinceMs: 90_000 },
				CODER_LIVENESS_QUIET_MS,
			),
		).toBe(
			"coder session s (not necessarily this task's coder) was active 2 min ago (the veto lifts once no coder session in this process has been active for 30 minutes)",
		);
		expect(
			describeLiveCoderActivity(
				{ sessionId: 's', reason: 'tool-call-in-flight', sinceMs: 90_000 },
				CODER_LIVENESS_QUIET_MS,
			),
		).toBe(
			"coder session s (not necessarily this task's coder) has a tool call in flight (started 2 min ago); the veto lifts when that call ends and no coder session is then active for 30 minutes, or once the call is older than the stale-claim TTL",
		);
	});

	test('a negative age (clock skew) clamps to 0 min (kills C2: clamp dropped)', () => {
		expect(
			describeLiveCoderActivity(
				{ sessionId: 's', reason: 'recent-activity', sinceMs: -5 * MIN },
				CODER_LIVENESS_QUIET_MS,
			),
		).toContain('was active 0 min ago');
		expect(
			describeLiveCoderActivity(
				{ sessionId: 's', reason: 'tool-call-in-flight', sinceMs: -5 * MIN },
				CODER_LIVENESS_QUIET_MS,
			),
		).toContain('started 0 min ago');
	});
});

describe('toolCallsTracked merge and wording surfaces (#4200 round 4)', () => {
	const roots: string[] = [];
	afterEach(() => {
		settlementInternals.staleTtlByRoot.clear();
		for (const root of roots.splice(0))
			fs.rmSync(root, { recursive: true, force: true });
	});

	test('an untracked registration disables the reclaim for the root whatever order it arrives in (kills F4)', () => {
		const guardrails = GuardrailsConfigSchema.parse({});
		const a = canonicalMkdtemp('liveness-pins-merge-a-');
		const b = canonicalMkdtemp('liveness-pins-merge-b-');
		roots.push(a, b);
		expect(
			registerCoderDispatchStaleTtl(a, guardrails, { toolCallsTracked: true }),
		).toBe(TTL_MS);
		expect(
			registerCoderDispatchStaleTtl(a, guardrails, { toolCallsTracked: false }),
		).toBeNull();
		expect(settlementInternals.resolveDispatchStaleTtlMs(a)).toBeNull();
		expect(
			registerCoderDispatchStaleTtl(b, guardrails, { toolCallsTracked: false }),
		).toBeNull();
		expect(
			registerCoderDispatchStaleTtl(b, guardrails, { toolCallsTracked: true }),
		).toBeNull();
		expect(settlementInternals.resolveDispatchStaleTtlMs(b)).toBeNull();
	});

	test('diagnose wording for a fresh claim names the 30-minute liveness window (kills H3)', () => {
		const status = classifySettlementWalState(
			{
				taskId: '1.1',
				state: 'DISPATCHED',
				transitionId: 'coder:x',
				processId: process.pid,
				ownedInProcess: true,
				ownedByLiveForeignPid: false,
				staleInProcessClaim: false,
				inProcessClaimTtlMs: TTL_MS,
			} as Parameters<typeof classifySettlementWalState>[0],
			null,
		);
		expect(status.explanation).toContain(
			'and no coder session in this process has a tool call in flight younger than the longest stale-claim TTL registered in this process, or activity within the liveness quiet period (the longest coder idle_timeout_minutes of any project or worktree lane loaded in this process, at least 30 minutes)',
		);
	});

	test('the /swarm recover registry details name the liveness guard and agent_activity (kills H13)', () => {
		const details =
			(COMMAND_REGISTRY.recover as { details?: string }).details ?? '';
		expect(details).toContain(
			"disabled when that limit is 0, a coder idle_timeout_minutes is above 120 (the process drops a session after 2 hours without activity, so a longer quiet period cannot be honoured), guardrails are off or agent_activity is off, in this project or in any other project or worktree lane loaded in this process; kept while a coder session in this process has a tool call in flight younger than the longest stale-claim TTL registered in this process, or activity within the liveness quiet period (the longest coder idle_timeout_minutes of any project or worktree lane loaded in this process, at least 30 minutes; any coder session, not only this task's);",
		);
	});
});

describe('diagnose Coder Settlements row names the recovery path (#4200 round 4)', () => {
	test('a stale settlement row says the next tool call naming the task recovers it, not that it blocks dispatches (kills H11)', async () => {
		const { dir, cleanup } = createSafeTestDir('liveness-pins-diagnose-');
		try {
			git(dir, ['init']);
			await writeApprovedPlan(dir, [{ id: '1.1', files: ['src/feature.ts'] }]);
			const dead = spawnSync(process.execPath, ['--version'], {
				stdin: 'ignore',
				encoding: 'utf8',
				timeout: 15_000,
				windowsHide: true,
			});
			fs.mkdirSync(path.join(dir, '.swarm', 'coder-settlements'), {
				recursive: true,
			});
			const walTarget = path.join(
				dir,
				'.swarm',
				'coder-settlements',
				'1.1.json',
			);
			fs.writeFileSync(
				walTarget,
				JSON.stringify({
					version: 1,
					state: 'DISPATCHED',
					taskId: '1.1',
					transitionId: 'coder:pins-stale',
					actor: 'architect',
					processId: dead.pid,
					runtimeId: 'runtime-pins',
					expectedGeneration: 1,
					context: {
						declaredFiles: [],
						baseline: {
							directory: dir,
							gitHead: null,
							dirtyHash: null,
							prHeadSha: null,
							scope: null,
							changedFiles: [],
						},
					},
					recordedAt: '2026-09-09T00:00:00.000Z',
				}),
			);
			// #4240: seal the head over the hand-written WAL bytes.
			commitWorkflowWalHead(
				'coder-settlement',
				walTarget,
				'1.1',
				fs.readFileSync(walTarget),
			);
			const data = await getDiagnoseData(dir);
			const check = data.checks.find((c) => c.name === 'Coder Settlements');
			expect(check?.detail).toContain('task 1.1 [stale]');
			expect(check?.detail).toContain(
				'a stale settlement is recovered by the next tool call that names its task; that call fails only if the recovery cannot finish.',
			);
			expect(check?.detail).not.toContain('block dispatches');
		} finally {
			cleanup();
		}
	}, 30_000);
});
