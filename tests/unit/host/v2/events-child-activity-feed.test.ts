/**
 * Child-activity envelope feed (2026-12-03 consumer field incident, session
 * 4cf2e1b2).
 *
 * Field arc this pins: the 3.22 coder child was dispatched at 15:39Z, worked
 * continuously (host-side messages through 16:21:53Z, idle rounds at 15:57 and
 * 16:06), and the 30-minute stale sweep terminalized its record at 16:10:02 —
 * eleven minutes before the child delivered its committed work. The activity
 * guard existed, but the only envelopes that prove a native child is alive on
 * OpenCode 2.3 (`session.tool.progress` and the subagent
 * `session.inbox.enqueued` idle-round notices) carry the PARENT's sessionID at
 * the payload top level and name the child only under metadata, so the child's
 * registry entry stayed cold and the sweep fail-opened.
 *
 * Pins: the child named under host-labelled subagent metadata is noted (and
 * blocks the sweep), the parent-attributed payload sessionID keeps its
 * historical note, a TERMINAL child notice clears the open-tool window
 * ('session_end'), an UNlabelled synthetic childID is ignored (cubic review on
 * #4032), and malformed envelopes never crash the pump. Recency windows are
 * wide (60 s) for "recent" assertions so scheduler pauses cannot flake them;
 * the stale/aging assertions use the frozen clock.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	_resetChildActivityForTesting,
	childActivityState,
	childBlocksStaleSweep,
	noteChildSessionEvent,
} from '../../../../src/background/child-activity';
import { _internals } from '../../../../src/host/v2/events';
import { freezeClock } from '../../../helpers/test-clock.js';

const PARENT = 'ses-feed-parent-0000000000000000001';
const CHILD = 'ses-feed-child-00000000000000000001';
const RECENT_WINDOW_MS = 60_000;

beforeEach(() => {
	_resetChildActivityForTesting();
});

afterEach(() => {
	_resetChildActivityForTesting();
});

describe('child-activity envelope feed (2026-12-03 field incident)', () => {
	test('session.tool.progress notes the CHILD named under metadata, not only the parent', () => {
		_internals.noteChildActivityFromEnvelope({
			type: 'session.tool.progress',
			data: {
				sessionID: PARENT,
				id: 'call-progress-1',
				metadata: { sessionID: CHILD },
			},
		});
		// The child is alive: a recent event blocks a sweep.
		expect(childBlocksStaleSweep(CHILD, RECENT_WINDOW_MS)).toBe(true);
		expect(childActivityState(CHILD, RECENT_WINDOW_MS)).toBe('recent');
		// The parent-attributed payload sessionID keeps its historical note.
		expect(childActivityState(PARENT, RECENT_WINDOW_MS)).toBe('recent');
	});

	test('a subagent inbox idle-round notice (state=running) notes the child as live', () => {
		_internals.noteChildActivityFromEnvelope({
			type: 'session.inbox.enqueued',
			data: {
				sessionID: PARENT,
				item: {
					type: 'synthetic',
					payload: {
						metadata: { source: 'subagent', childID: CHILD, state: 'running' },
						text: '<subagent sessionID="…" state="running">working</subagent>',
					},
				},
			},
		});
		expect(childBlocksStaleSweep(CHILD, RECENT_WINDOW_MS)).toBe(true);
	});

	test('a TERMINAL subagent notice clears an OPEN tool call — the sweep window applies from then', () => {
		// Seed an open tool call directly: the terminal notice must clear it,
		// and an open call alone would otherwise block the sweep forever.
		noteChildSessionEvent(CHILD, 'tool_open');
		expect(childBlocksStaleSweep(CHILD, RECENT_WINDOW_MS)).toBe(true);

		_internals.noteChildActivityFromEnvelope({
			type: 'session.inbox.enqueued',
			data: {
				sessionID: PARENT,
				item: {
					type: 'synthetic',
					payload: {
						metadata: {
							source: 'subagent',
							childID: CHILD,
							state: 'completed',
						},
						text: '<subagent sessionID="…" state="completed">done</subagent>',
					},
				},
			},
		});
		// Right after the notice (real clock, wide window): still recent.
		const noticedAt = Date.now();
		expect(childBlocksStaleSweep(CHILD, RECENT_WINDOW_MS)).toBe(true);

		// Frozen 10 s past the notice: no open tool call, the idle window has
		// elapsed — the child no longer blocks the sweep.
		const restore = freezeClock({ fixedNow: noticedAt + 10_000 });
		try {
			expect(childBlocksStaleSweep(CHILD, 5_000)).toBe(false);
			expect(childActivityState(CHILD, 5_000)).toBe('stale');
		} finally {
			restore();
		}
	});

	test('an UNlabelled synthetic childID is ignored (host-label discipline)', () => {
		_internals.noteChildActivityFromEnvelope({
			type: 'session.synthetic',
			properties: {
				sessionID: PARENT,
				// source is NOT 'subagent' — an ordinary synthetic message
				// must not be able to keep a stale delegation alive.
				metadata: { childID: CHILD, state: 'running' },
				text: 'ordinary user-facing synthetic notice',
			},
		});
		expect(childActivityState(CHILD, RECENT_WINDOW_MS)).toBe('unknown');
		expect(childActivityState(PARENT, RECENT_WINDOW_MS)).toBe('recent');
	});

	test('envelopes without a payload sessionID and without child metadata are inert', () => {
		_internals.noteChildActivityFromEnvelope({
			type: 'session.text.delta',
			data: { text: 'ignored' },
		});
		expect(childActivityState(CHILD, RECENT_WINDOW_MS)).toBe('unknown');
		expect(childActivityState(PARENT, RECENT_WINDOW_MS)).toBe('unknown');
	});

	test('malformed metadata shapes never crash the feed', () => {
		expect(() => {
			_internals.noteChildActivityFromEnvelope({
				type: 'session.tool.progress',
				data: { sessionID: PARENT, metadata: 'not-an-object' },
			});
			_internals.noteChildActivityFromEnvelope({
				type: 'session.inbox.enqueued',
				data: {
					sessionID: PARENT,
					item: { type: 'synthetic', payload: { metadata: 42 } },
				},
			});
			_internals.noteChildActivityFromEnvelope({
				type: 'session.inbox.enqueued',
				data: { item: null },
			});
			_internals.noteChildActivityFromEnvelope({ type: 7 });
		}).not.toThrow();
		expect(childActivityState(CHILD, RECENT_WINDOW_MS)).toBe('unknown');
	});

	test('the SDK-fallback session.synthetic shape feeds the child too (with the subagent label)', () => {
		_internals.noteChildActivityFromEnvelope({
			type: 'session.synthetic',
			properties: {
				sessionID: PARENT,
				metadata: { source: 'subagent', childID: CHILD, state: 'running' },
				text: '<subagent sessionID="…" state="running">…</subagent>',
			},
		});
		expect(childBlocksStaleSweep(CHILD, RECENT_WINDOW_MS)).toBe(true);
	});
});
