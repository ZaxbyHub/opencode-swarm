/**
 * PR #4200 round-5 test-engineer survivor pins (#4199), folded into round 6:
 * direct findLiveCoderActivity probes and the agent-activity hook's
 * agentRole recording. No WAL, no git, no real clock: the settlement clock
 * is injected.
 *
 * Round 6 made a recorded agentRole win over the session (F6). The H4 pin
 * protects the hook's output (no role is recorded for a session it does not
 * know), not the guard's outcome: an unknown session vetoes either way,
 * through the unknown-session fallback or a recorded coder role.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { PluginConfig } from '../../../src/config';
import {
	createAgentActivityHooks,
	type InFlightToolCallEntry,
} from '../../../src/hooks/agent-activity';
import {
	ensureAgentSession,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import {
	CODER_LIVENESS_QUIET_MS,
	_internals as settlementInternals,
} from '../../../src/workflow/coder-settlement';
import { fileTempRoot } from '../../helpers/file-temp-root';

// Absolute on every OS.
const PROJECT = fileTempRoot('coder-liveness-');
const MIN = 60_000;
const TTL = 2 * 60 * MIN;
const NOW = 1_800_000_000_000;
const realNow = settlementInternals.now;

function call(
	sessionID: string,
	startedAgoMs: number,
	agentRole?: string,
	callID = `call-${sessionID}-${startedAgoMs}`,
): void {
	const entry: InFlightToolCallEntry = {
		tool: 'bash',
		sessionID,
		callID,
		startTime: NOW - startedAgoMs,
		...(agentRole === undefined ? {} : { agentRole }),
	};
	swarmState.activeToolCalls.set(callID, entry);
}

function idleSession(id: string, agent: string, idleMs = 5 * 60 * MIN) {
	const s = ensureAgentSession(id, agent, PROJECT);
	s.lastToolCallTime = NOW - idleMs;
	s.lastAgentEventTime = NOW - idleMs;
	swarmState.activeAgent.set(id, agent);
	return s;
}

describe('round-5 survivor pins: liveness guard', () => {
	beforeEach(() => {
		resetSwarmState();
		settlementInternals.now = () => NOW;
	});
	afterEach(() => {
		settlementInternals.now = realNow;
		resetSwarmState();
	});

	// kills S2 (isFinite dropped from newestFiniteStamp: Infinity read as newest)
	test('an Infinity activity stamp is ignored, not read as activity now', () => {
		const s = idleSession('child', 'coder');
		s.lastToolCallTime = Number.POSITIVE_INFINITY;
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS),
		).toBeNull();
		s.lastAgentEventTime = NOW - MIN;
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS)
				?.sinceMs,
		).toBe(MIN);
	});

	// kills S6 (stale-entry `continue` -> `break`)
	test('a stale in-flight entry ahead of a fresh one does not hide it', () => {
		idleSession('child', 'coder');
		call('child', 3 * TTL, undefined, 'a-old');
		call('child', Number.NaN, undefined, 'b-nan');
		call('child', 5 * MIN, undefined, 'c-fresh');
		const live = settlementInternals.findLiveCoderActivity(
			TTL,
			CODER_LIVENESS_QUIET_MS,
		);
		expect(live?.reason).toBe('tool-call-in-flight');
		expect(live?.sinceMs).toBe(5 * MIN);
	});

	// kills S7/S8/S8b/S8c (isCoderName matching) and S9 (exact-match agentRole)
	test('a swarm-prefixed coder (recorded agent or session name) counts; lookalikes do not', () => {
		for (const prefixed of ['mega_coder', 'cloud-coder', 'Mega_Coder']) {
			resetSwarmState();
			idleSession('child', 'architect');
			call('child', 5 * MIN, prefixed);
			expect(
				settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS)
					?.sessionId,
			).toBe('child');
			resetSwarmState();
			idleSession('child', prefixed, MIN);
			expect(
				settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS)
					?.sessionId,
			).toBe('child');
		}
		for (const lookalike of [
			'coder-fast',
			'coder_fast',
			'autocoder',
			'coders',
			'mega_reviewer',
		]) {
			resetSwarmState();
			idleSession('child', 'architect');
			call('child', 5 * MIN, lookalike);
			expect(
				settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS),
			).toBeNull();
			resetSwarmState();
			idleSession('child', lookalike, MIN);
			expect(
				settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS),
			).toBeNull();
		}
	});

	// kills S3b / S5 (windows shrunk by 1 ms)
	test('one ms inside each window vetoes', () => {
		idleSession('child', 'coder');
		call('child', TTL - 1);
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS)
				?.reason,
		).toBe('tool-call-in-flight');
		resetSwarmState();
		const s = idleSession('child', 'coder');
		s.lastToolCallTime = NOW - (CODER_LIVENESS_QUIET_MS - 1);
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS)
				?.reason,
		).toBe('recent-activity');
		s.lastToolCallTime = NOW - CODER_LIVENESS_QUIET_MS;
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS),
		).toBeNull();
	});
});

describe('round-5 survivor pins: hook agentRole recording', () => {
	beforeEach(() => resetSwarmState());
	afterEach(() => resetSwarmState());
	const hooks = () =>
		createAgentActivityHooks(
			{ hooks: { agent_activity: true } } as PluginConfig,
			PROJECT,
		);
	const roleOf = (id: string) =>
		(swarmState.activeToolCalls.get(id) as InFlightToolCallEntry | undefined)
			?.agentRole;
	const before = (sessionID: string, callID: string) =>
		hooks().toolBefore({ tool: 'bash', sessionID, callID }, { args: {} });

	// kills H1 (agentSessions fallback dropped) and H4 (default 'coder')
	test('records the session agent when activeAgent is missing; omits it when the session is unknown', async () => {
		ensureAgentSession('s1', 'mega_coder', PROJECT);
		swarmState.activeAgent.delete('s1');
		await before('s1', 'c1');
		expect(roleOf('c1')).toBe('mega_coder');
		await before('ghost', 'c2');
		expect(swarmState.activeToolCalls.has('c2')).toBe(true);
		expect('agentRole' in (swarmState.activeToolCalls.get('c2') ?? {})).toBe(
			false,
		);
	});

	// kills H2 (precedence swapped)
	test('activeAgent wins over the session agentName', async () => {
		ensureAgentSession('s2', 'architect', PROJECT);
		swarmState.activeAgent.set('s2', 'coder');
		await before('s2', 'c3');
		expect(roleOf('c3')).toBe('coder');
	});
});
