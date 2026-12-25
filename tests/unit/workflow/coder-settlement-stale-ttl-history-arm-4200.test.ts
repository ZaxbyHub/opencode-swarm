/**
 * PR #4200 round 6 test-engineer pins for the invocation-history arm of
 * isCoderSession (#4199), folded in at round 7: a session that only ran a
 * coder before counts as a coder session while its NEWEST finite activity
 * stamp is less than CODER_LIVENESS_QUIET_MS old. Direct
 * findLiveCoderActivity probes with an injected settlement clock; no WAL, no
 * git.
 *
 * The existing late-completion suite pins 5 min (live) and exactly 30 min
 * (not live) with both stamps equal. These pin the one-millisecond edge below
 * the bound, and that the newest of two different stamps, or the only one set,
 * decides.
 *
 * Round 7 (N1) changed the in-flight side: an in-flight call of a session
 * with coder history counts whatever the session's stamps say (the call's own
 * window is the TTL), even when the call recorded a non-coder agent. Two
 * round-6 expectations flipped deliberately: an in-flight call at exactly the
 * quiet bound now vetoes, and the "stamps decide an in-flight call" test is
 * replaced by the stamp-independent one below. The quiet bound still decides
 * a history session with nothing in flight.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { InFlightToolCallEntry } from '../../../src/hooks/agent-activity';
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
const QUIET = CODER_LIVENESS_QUIET_MS;
const realNow = settlementInternals.now;

function historySession(
	id: string,
	toolCallAgoMs: number | undefined,
	eventAgoMs: number | undefined,
) {
	const s = ensureAgentSession(id, 'architect', PROJECT);
	s.lastInvocationIdByAgent = { coder: 1 };
	s.lastToolCallTime =
		toolCallAgoMs === undefined
			? (undefined as unknown as number)
			: NOW - toolCallAgoMs;
	s.lastAgentEventTime =
		eventAgoMs === undefined
			? (undefined as unknown as number)
			: NOW - eventAgoMs;
	swarmState.activeAgent.set(id, 'architect');
	return s;
}

function inFlight(sessionID: string, startedAgoMs: number): void {
	const entry: InFlightToolCallEntry = {
		tool: 'bash',
		sessionID,
		callID: `call-${sessionID}`,
		startTime: NOW - startedAgoMs,
	};
	swarmState.activeToolCalls.set(entry.callID, entry);
}

describe('history arm of isCoderSession: newest stamp, 30-minute bound (#4200 round 6)', () => {
	beforeEach(() => {
		resetSwarmState();
		settlementInternals.now = () => NOW;
	});
	afterEach(() => {
		settlementInternals.now = realNow;
		resetSwarmState();
	});

	test('one ms inside the bound vetoes, exactly at it does not (sweep path)', () => {
		historySession('h', QUIET - 1, QUIET - 1);
		const live = settlementInternals.findLiveCoderActivity(
			TTL,
			CODER_LIVENESS_QUIET_MS,
		);
		expect(live?.reason).toBe('recent-activity');
		expect(live?.sinceMs).toBe(QUIET - 1);
		resetSwarmState();
		historySession('h', QUIET, QUIET);
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS),
		).toBeNull();
	});

	test('an in-flight call of a history session vetoes inside, at and far past the quiet bound (N1)', () => {
		for (const quietMs of [QUIET - 1, QUIET, 3 * 60 * MIN]) {
			resetSwarmState();
			historySession('h', quietMs, quietMs);
			inFlight('h', 5 * MIN);
			expect(
				settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS)
					?.reason,
			).toBe('tool-call-in-flight');
		}
		// The call's own window still bounds it.
		resetSwarmState();
		historySession('h', 3 * 60 * MIN, 3 * 60 * MIN);
		inFlight('h', TTL);
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS),
		).toBeNull();
	});

	test('the newer of two different stamps decides, whichever field holds it', () => {
		// tool call long ago, chat event fresh
		historySession('h', 3 * 60 * MIN, 5 * MIN);
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS)
				?.sinceMs,
		).toBe(5 * MIN);
		resetSwarmState();
		// tool call fresh, chat event long ago
		historySession('h', 5 * MIN, 3 * 60 * MIN);
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS)
				?.sinceMs,
		).toBe(5 * MIN);
	});

	test('a single fresh stamp is enough when the other is unset', () => {
		historySession('h', 5 * MIN, undefined);
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS)
				?.sinceMs,
		).toBe(5 * MIN);
		resetSwarmState();
		historySession('h', undefined, 5 * MIN);
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS)
				?.sinceMs,
		).toBe(5 * MIN);
	});

	test('a session with no history never counts on activity alone', () => {
		const s = historySession('h', MIN, MIN);
		s.lastInvocationIdByAgent = { coder: 0 };
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS),
		).toBeNull();
		s.lastInvocationIdByAgent = {};
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS),
		).toBeNull();
	});

	function emptyRoleCall(coderHistory: boolean): void {
		const s = ensureAgentSession('h', 'coder', PROJECT);
		s.lastToolCallTime = NOW - 3 * 60 * MIN;
		s.lastAgentEventTime = NOW - 3 * 60 * MIN;
		if (coderHistory) s.lastInvocationIdByAgent = { coder: 1 };
		swarmState.activeAgent.set('h', 'coder');
		const entry: InFlightToolCallEntry = {
			tool: 'bash',
			sessionID: 'h',
			callID: 'call-h',
			startTime: NOW - 5 * MIN,
			agentRole: '',
		};
		swarmState.activeToolCalls.set(entry.callID, entry);
	}

	test('an empty recorded agent on a session with no coder history: the current agent is not consulted', () => {
		emptyRoleCall(false);
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS),
		).toBeNull();
	});

	test('an empty recorded agent on a session with coder history vetoes', () => {
		emptyRoleCall(true);
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS),
		).toEqual({
			sessionId: 'h',
			reason: 'tool-call-in-flight',
			sinceMs: 5 * MIN,
		});
	});

	// --- N1: a recorded non-coder agent on a session with coder history ---

	test('a coder child re-owned to the architect still vetoes with a call recorded as architect', () => {
		historySession('child', 3 * 60 * MIN, 3 * 60 * MIN);
		const entry: InFlightToolCallEntry = {
			tool: 'bash',
			sessionID: 'child',
			callID: 'call-child',
			startTime: NOW - 5 * MIN,
			agentRole: 'architect',
		};
		swarmState.activeToolCalls.set(entry.callID, entry);
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS),
		).toEqual({
			sessionId: 'child',
			reason: 'tool-call-in-flight',
			sinceMs: 5 * MIN,
		});
	});

	test('an architect session with no coder history does not veto with a call recorded as architect', () => {
		const s = ensureAgentSession('arch', 'architect', PROJECT);
		s.lastToolCallTime = NOW - MIN;
		s.lastAgentEventTime = NOW - MIN;
		swarmState.activeAgent.set('arch', 'architect');
		const entry: InFlightToolCallEntry = {
			tool: 'bash',
			sessionID: 'arch',
			callID: 'call-arch',
			startTime: NOW - 5 * MIN,
			agentRole: 'architect',
		};
		swarmState.activeToolCalls.set(entry.callID, entry);
		expect(
			settlementInternals.findLiveCoderActivity(TTL, CODER_LIVENESS_QUIET_MS),
		).toBeNull();
	});
});
