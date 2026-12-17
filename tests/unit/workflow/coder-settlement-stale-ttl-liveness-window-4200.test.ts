/**
 * PR #4200 round 5 (#4199): bounds and identity of the stale-ttl liveness
 * veto's in-flight arm.
 *
 * - An in-flight entry vetoes only while it started less than one stale
 *   TTL ago. toolAfter is the only thing that clears an entry, and a killed
 *   coder may never fire it, so an unbounded in-flight veto would bring the
 *   #4199 wedge back.
 * - The agent-activity hook records the agent on the entry at
 *   tool.execute.before, so a session swept and re-bootstrapped under
 *   another agent mid-call still counts as a coder.
 * - A non-finite activity stamp is ignored, never read as now or as idle.
 *
 * A real delegation-gate coder dispatch creates the in-process claim; the
 * settlement clock and the TTL come from the coder-settlement `_internals`
 * seams.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import {
	createAgentActivityHooks,
	type InFlightToolCallEntry,
} from '../../../src/hooks/agent-activity';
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

describe('stale-ttl liveness veto: in-flight window, recorded agent, non-finite stamps (#4200 round 5)', () => {
	let directory = '';
	let cleanup = (): void => {};
	let recordedAtMs = 0;
	let ttlMs = TTL_MS;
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

	/** Re-time the claim to be one minute past a TTL of `ttl`. */
	function useTtl(ttl: number): void {
		ttlMs = ttl;
		nowMs = recordedAtMs + ttl + MIN;
		ensureAgentSession('parent', 'architect', directory).lastToolCallTime =
			nowMs;
	}

	function session(id: string, agent: string, idleMs: number) {
		const s = ensureAgentSession(id, agent, directory);
		s.lastToolCallTime = nowMs - idleMs;
		s.lastAgentEventTime = nowMs - idleMs;
		return s;
	}

	function inFlight(
		sessionID: string,
		startedAgoMs: number,
		agentRole?: string,
	): void {
		const entry: InFlightToolCallEntry = {
			tool: 'bash',
			sessionID,
			callID: `call-${sessionID}`,
			startTime: nowMs - startedAgoMs,
			...(agentRole === undefined ? {} : { agentRole }),
		};
		swarmState.activeToolCalls.set(entry.callID, entry);
	}

	async function expectVetoed(fragment: string): Promise<void> {
		let message = '';
		try {
			await recoverCoderSettlement(directory, '1.1');
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain('CODER_DISPATCH_IN_PROGRESS');
		expect(message).toContain(fragment);
		expect(claimHeld()).toBe(true);
		expect(walJson(directory).state).toBe('DISPATCHED');
	}

	async function expectReclaimed(): Promise<void> {
		await recoverCoderSettlement(directory, '1.1');
		expect(claimHeld()).toBe(false);
		expect(walJson(directory).state).not.toBe('DISPATCHED');
	}

	beforeEach(async () => {
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		settlementInternals.resolveDispatchStaleTtlMs = () => ttlMs;
		({ dir: directory, cleanup } = createSafeTestDir('liveness-window-4200-'));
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
			{ tool: 'Task', sessionID: 'parent', callID: 'window' },
			{
				args: {
					subagent_type: 'coder',
					task_id: '1.1',
					prompt:
						'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
				},
			},
		);
		recordedAtMs = Date.parse(String(walJson(directory).recordedAt));
		settlementInternals.now = () => nowMs;
		useTtl(TTL_MS);
		expect(claimHeld()).toBe(true);
	});

	afterEach(() => {
		settlementInternals.now = realNow;
		settlementInternals.resolveDispatchStaleTtlMs = realResolveTtl;
		resetSwarmState();
		settlementInternals.liveDispatches.clear();
		cleanup();
	});

	// --- the in-flight window is the claim's own TTL ---

	test('a fresh orphaned in-flight call of an idle coder vetoes', async () => {
		session('child', 'coder', 3 * 60 * MIN);
		inFlight('child', 5 * MIN);
		await expectVetoed(
			"coder session child (not necessarily this task's coder) has a tool call in flight (started 5 min ago)",
		);
	});

	test('one millisecond inside the window still vetoes; at exactly one TTL the call is presumed dead and the claim is reclaimed', async () => {
		session('child', 'coder', 3 * 60 * MIN);
		inFlight('child', TTL_MS - 1);
		await expectVetoed(
			"coder session child (not necessarily this task's coder) has a tool call in flight",
		);
		inFlight('child', TTL_MS);
		await expectReclaimed();
	});

	test('a 30-day-old orphaned in-flight call no longer vetoes: the claim is reclaimed', async () => {
		session('child', 'coder', 40 * 24 * 60 * MIN);
		inFlight('child', 30 * 24 * 60 * MIN);
		await expectReclaimed();
	});

	test('an in-flight call of an unknown session vetoes only inside the window', async () => {
		inFlight('swept', 50 * MIN);
		await expectVetoed(
			"coder session swept (not necessarily this task's coder) has a tool call in flight",
		);
		inFlight('swept', TTL_MS + MIN);
		await expectReclaimed();
	});

	test('the window follows the TTL, not the quiet period: inventory and recovery agree on a call between the two', async () => {
		session('child', 'coder', 3 * 60 * MIN);
		inFlight('child', 60 * MIN);
		expect(60 * MIN).toBeGreaterThan(CODER_LIVENESS_QUIET_MS);
		const { states } = await listCoderSettlementWalStates(directory);
		const entry = states.find((s) => s.taskId === '1.1');
		expect(entry?.ownedInProcess).toBe(true);
		expect(entry?.staleInProcessClaim).toBe(false);
		expect(entry?.staleReclaimVeto).toBe(
			"coder session child (not necessarily this task's coder) has a tool call in flight (started 60 min ago); the veto lifts when that call ends and no coder session is then active for 30 minutes, or once the call is older than the stale-claim TTL",
		);
		await expectVetoed('(started 60 min ago)');
	});

	test('a call with a non-finite start time (NaN, or Infinity, which would never age out) is ignored', async () => {
		session('child', 'coder', 3 * 60 * MIN);
		for (const startTime of [Number.POSITIVE_INFINITY, Number.NaN]) {
			swarmState.activeToolCalls.set('call-child', {
				tool: 'bash',
				sessionID: 'child',
				callID: 'call-child',
				startTime,
			});
			expect(
				settlementInternals.findLiveCoderActivity(
					TTL_MS,
					CODER_LIVENESS_QUIET_MS,
				),
			).toBeNull();
		}
		await expectReclaimed();
	});

	// --- the agent recorded on the entry (swept and re-bootstrapped session) ---

	test('a coder call still in flight after its session was swept and re-bootstrapped as architect vetoes through the recorded agent', async () => {
		// The sweep evicts a session idle for over 2 h; a call that old is
		// inside the window only when the TTL is longer than the 2 h floor.
		useTtl(4 * 60 * MIN);
		const s = session('child', 'architect', 0);
		s.lastAgentEventTime = nowMs - 3 * 60 * MIN;
		swarmState.activeAgent.set('child', 'architect');
		inFlight('child', 150 * MIN, 'coder');
		await expectVetoed(
			"coder session child (not necessarily this task's coder) has a tool call in flight (started 150 min ago)",
		);
	});

	test('the same re-bootstrapped call with no recorded agent, or recorded as architect, does not veto', async () => {
		useTtl(4 * 60 * MIN);
		session('child', 'architect', 0);
		swarmState.activeAgent.set('child', 'architect');
		inFlight('child', 150 * MIN);
		expect(
			settlementInternals.findLiveCoderActivity(
				4 * 60 * MIN,
				CODER_LIVENESS_QUIET_MS,
			),
		).toBeNull();
		inFlight('child', 150 * MIN, 'architect');
		await expectReclaimed();
	});

	test('a recorded coder call older than the window does not veto', async () => {
		useTtl(4 * 60 * MIN);
		session('child', 'architect', 0);
		swarmState.activeAgent.set('child', 'architect');
		inFlight('child', 4 * 60 * MIN, 'mega_coder');
		await expectReclaimed();
	});

	test('the agent-activity hook records the agent at tool.execute.before, and the guard uses it after the session is swept and re-bootstrapped', async () => {
		useTtl(4 * 60 * MIN);
		session('child', 'coder', 0);
		swarmState.activeAgent.set('child', 'coder');
		const hooks = createAgentActivityHooks(
			{ hooks: { agent_activity: true } } as PluginConfig,
			directory,
		);
		await hooks.toolBefore(
			{ tool: 'bash', sessionID: 'child', callID: 'real-call' },
			{ args: {} },
		);
		await hooks.toolBefore(
			{ tool: 'bash', sessionID: 'parent', callID: 'parent-call' },
			{ args: {} },
		);
		const recorded = swarmState.activeToolCalls.get('real-call') as
			| InFlightToolCallEntry
			| undefined;
		expect(recorded?.agentRole).toBe('coder');
		expect(
			(
				swarmState.activeToolCalls.get('parent-call') as
					| InFlightToolCallEntry
					| undefined
			)?.agentRole,
		).toBe('architect');
		// The hook stamps the real clock; place the call on the settlement clock.
		for (const call of swarmState.activeToolCalls.values())
			call.startTime = nowMs - 150 * MIN;
		// Sweep and re-bootstrap the session under the architect.
		swarmState.agentSessions.delete('child');
		swarmState.activeAgent.delete('child');
		const rebooted = session('child', 'architect', 3 * 60 * MIN);
		swarmState.activeAgent.set('child', 'architect');
		expect(rebooted.lastInvocationIdByAgent.coder ?? 0).toBe(0);
		await expectVetoed(
			"coder session child (not necessarily this task's coder) has a tool call in flight",
		);
		// The architect's own in-flight call never vetoes.
		swarmState.activeToolCalls.delete('real-call');
		await expectReclaimed();
	});

	// --- non-finite activity stamps ---

	test('a NaN tool-call stamp does not hide a fresh agent-event stamp', async () => {
		const s = session('child', 'coder', 0);
		s.lastToolCallTime = Number.NaN;
		s.lastAgentEventTime = nowMs - MIN;
		await expectVetoed(
			"coder session child (not necessarily this task's coder) was active 1 min ago",
		);
	});

	test('a NaN agent-event stamp does not hide a fresh tool-call stamp', async () => {
		const s = session('child', 'coder', 0);
		s.lastToolCallTime = nowMs - 2 * MIN;
		s.lastAgentEventTime = Number.NaN;
		await expectVetoed(
			"coder session child (not necessarily this task's coder) was active 2 min ago",
		);
	});

	test('a NaN stamp beside an old one is not read as activity now: the claim is reclaimed', async () => {
		const s = session('child', 'coder', 0);
		s.lastToolCallTime = Number.NaN;
		s.lastAgentEventTime = nowMs - 3 * 60 * MIN;
		await expectReclaimed();
	});

	// --- a young claim is not a "vetoed stale reclaim" ---

	test('a young claim with an active coder is refused as plain in-progress, not worded as a vetoed stale reclaim', async () => {
		nowMs = recordedAtMs + 5 * MIN;
		session('child', 'coder', MIN);
		let message = '';
		try {
			await recoverCoderSettlement(directory, '1.1');
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain('CODER_DISPATCH_IN_PROGRESS');
		expect(message).not.toContain('stale-claim TTL');
		expect(message).not.toContain('vetoed');
		expect(message).not.toContain('coder session child');
		expect(claimHeld()).toBe(true);
	});
});
