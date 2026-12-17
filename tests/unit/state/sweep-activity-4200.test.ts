/**
 * PR #4200 round 14: the idle-session sweep measures a session's staleness
 * from its newest activity, not from when its last tool call started, and a
 * tool call still in flight keeps its session for a bounded time.
 *
 * The coder-settlement liveness guard reads only sessions still in memory,
 * so a sweep that dropped a coder 2 h after a long call STARTED (although it
 * completed minutes before) took guardrails' idle clock with it, and the
 * guard reclaimed a coder guardrails still treats as live.
 *
 * - Activity: `lastToolCallTime`, `lastToolCompletionTime` and every
 *   invocation window's `lastSuccessTimeMs`.
 * - In flight: an activeToolCalls entry younger than
 *   STALE_SESSION_IN_FLIGHT_MAX_MS keeps the session; an older one (a killed
 *   call whose entry is never cleared) does not, so nothing is kept forever.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { GuardrailsConfigSchema } from '../../../src/config/schema';
import {
	beginInvocation,
	ensureAgentSession,
	getActiveWindow,
	resetSwarmState,
	STALE_SESSION_IN_FLIGHT_MAX_MS,
	STALE_SESSION_TTL_MS,
	swarmState,
	sweepStaleSessions,
} from '../../../src/state';
import { computeCoderDispatchStaleTtlMs } from '../../../src/workflow/coder-settlement';
import { withFrozenClock } from '../../helpers/test-clock';

const NOW = 1_700_000_000_000;
const TTL_MS = 7_200_000; // matches STALE_SESSION_TTL_MS
const MIN = 60_000;

/** A coder session whose every stamp is `ms`, created under a frozen clock. */
function coderSession(id: string, ms: number) {
	return withFrozenClock(() => {
		const session = ensureAgentSession(id, 'coder');
		session.lastAgentEventTime = ms;
		session.lastToolCallTime = ms;
		return session;
	});
}

function inFlight(sessionID: string, callID: string, startTime: number): void {
	swarmState.activeToolCalls.set(callID, {
		tool: 'bash',
		sessionID,
		callID,
		startTime,
	});
}

beforeEach(() => resetSwarmState());
afterEach(() => resetSwarmState());

describe('idle-session sweep measures from the newest activity (#4200 round 14)', () => {
	it('sweeps a session with no activity of any kind for more than 2 h', () => {
		coderSession('quiet', NOW - TTL_MS - 1);
		coderSession('fresh', NOW);
		expect(sweepStaleSessions(TTL_MS, NOW)).toEqual(['quiet']);
		expect(swarmState.agentSessions.has('quiet')).toBe(false);
		expect(swarmState.agentSessions.has('fresh')).toBe(true);
	});

	it('keeps a session whose call started more than 2 h ago but completed within 2 h (window stamp)', () => {
		coderSession('long-call', NOW - 3 * 60 * MIN);
		withFrozenClock(() => beginInvocation('long-call', 'coder'));
		const window = getActiveWindow('long-call');
		if (!window) throw new Error('no window');
		window.lastSuccessTimeMs = NOW - 60 * MIN;
		expect(sweepStaleSessions(TTL_MS, NOW)).toEqual([]);
		// 2 h after that completion it is swept like any other.
		expect(sweepStaleSessions(TTL_MS, NOW + 60 * MIN + 1)).toEqual([
			'long-call',
		]);
	});

	it('counts every window, not only the active one', () => {
		coderSession('two-windows', NOW - 3 * 60 * MIN);
		withFrozenClock(() => beginInvocation('two-windows', 'coder'));
		const first = getActiveWindow('two-windows');
		if (!first) throw new Error('no window');
		first.lastSuccessTimeMs = NOW - 30 * MIN;
		withFrozenClock(() => beginInvocation('two-windows', 'coder'));
		const second = getActiveWindow('two-windows');
		if (!second || second === first) throw new Error('no second window');
		second.lastSuccessTimeMs = NOW - 3 * 60 * MIN;
		expect(sweepStaleSessions(TTL_MS, NOW)).toEqual([]);
	});

	it('keeps a session whose last completion of any outcome is within 2 h (completion stamp)', () => {
		const session = coderSession('failed-call', NOW - 3 * 60 * MIN);
		session.lastToolCompletionTime = NOW - 60 * MIN;
		expect(sweepStaleSessions(TTL_MS, NOW)).toEqual([]);
		expect(sweepStaleSessions(TTL_MS, NOW + 60 * MIN + 1)).toEqual([
			'failed-call',
		]);
	});

	it('ignores a non-finite activity stamp rather than keeping the session forever', () => {
		const session = coderSession('bad-stamp', NOW - TTL_MS - 1);
		session.lastToolCompletionTime = Number.POSITIVE_INFINITY;
		expect(sweepStaleSessions(TTL_MS, NOW)).toEqual(['bad-stamp']);
	});

	it('keeps a session with a call in flight younger than the in-flight bound, however old its stamps', () => {
		coderSession('running', NOW - 5 * 60 * MIN);
		inFlight('running', 'call-running', NOW - 5 * 60 * MIN);
		coderSession('other', NOW - 5 * 60 * MIN);
		expect(sweepStaleSessions(TTL_MS, NOW)).toEqual(['other']);
		expect(swarmState.agentSessions.has('running')).toBe(true);
	});

	it('does not keep a session for a call in flight past the bound (a killed call never clears its entry)', () => {
		coderSession('killed', NOW - STALE_SESSION_IN_FLIGHT_MAX_MS);
		inFlight('killed', 'call-killed', NOW - STALE_SESSION_IN_FLIGHT_MAX_MS);
		expect(sweepStaleSessions(TTL_MS, NOW)).toEqual(['killed']);
	});

	it('measures the in-flight exemption from the NEWEST call in flight, not a killed older one (#4200 round 15)', () => {
		// Every stamp is older than 2 h; each session has a killed entry 600
		// min old (past the bound) and a fresh one 10 min old, recorded in
		// both orders, so neither the oldest nor the first entry may decide.
		coderSession('killed-first', NOW - 600 * MIN);
		inFlight('killed-first', 'kf-old', NOW - 600 * MIN);
		inFlight('killed-first', 'kf-new', NOW - 10 * MIN);
		coderSession('fresh-first', NOW - 600 * MIN);
		inFlight('fresh-first', 'ff-new', NOW - 10 * MIN);
		inFlight('fresh-first', 'ff-old', NOW - 600 * MIN);
		expect(sweepStaleSessions(TTL_MS, NOW)).toEqual([]);
		expect(swarmState.agentSessions.has('killed-first')).toBe(true);
		expect(swarmState.agentSessions.has('fresh-first')).toBe(true);
	});

	it('the local TTL mirror matches the exported sweep TTL', () => {
		expect(STALE_SESSION_TTL_MS).toBe(TTL_MS);
	});

	it('bounds the in-flight exemption by the longest stale-claim TTL any config can produce', () => {
		expect(() =>
			GuardrailsConfigSchema.parse({
				profiles: { coder: { max_duration_minutes: 481 } },
			}),
		).toThrow();
		expect(STALE_SESSION_IN_FLIGHT_MAX_MS).toBe(
			computeCoderDispatchStaleTtlMs(
				GuardrailsConfigSchema.parse({
					profiles: { coder: { max_duration_minutes: 480 } },
				}),
			),
		);
	});
});
