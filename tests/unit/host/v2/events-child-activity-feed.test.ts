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
 * Pins: the child named under metadata is noted (and blocks the sweep), the
 * parent-attributed payload sessionID keeps its historical note, a TERMINAL
 * child notice clears the open-tool window ('session_end'), and malformed
 * envelopes never crash the pump.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	_resetChildActivityForTesting,
	childActivityState,
	childBlocksStaleSweep,
} from '../../../../src/background/child-activity';
import { _internals } from '../../../../src/host/v2/events';

const PARENT = 'ses-feed-parent-0000000000000000001';
const CHILD = 'ses-feed-child-00000000000000000001';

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
		// The child is alive: a recent event blocks a sweep with a tiny window.
		expect(childBlocksStaleSweep(CHILD, 5)).toBe(true);
		expect(childActivityState(CHILD, 5)).toBe('recent');
		// The parent-attributed payload sessionID keeps its historical note.
		expect(childActivityState(PARENT, 5)).toBe('recent');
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
		expect(childBlocksStaleSweep(CHILD, 5)).toBe(true);
	});

	test('a TERMINAL subagent notice notes the child as session_end — the sweep window applies from then', async () => {
		// An open tool call from earlier rounds must not block forever after
		// the child's own terminal notice.
		_internals.noteChildActivityFromEnvelope({
			type: 'session.tool.progress',
			data: {
				sessionID: PARENT,
				id: 'call-progress-2',
				metadata: { sessionID: CHILD },
			},
		});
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
		await Bun.sleep(10);
		// Terminal note → 'session_end' semantics: no open tool call, and the
		// small window has elapsed — the child no longer blocks the sweep.
		expect(childBlocksStaleSweep(CHILD, 5)).toBe(false);
		expect(childActivityState(CHILD, 5)).toBe('stale');
	});

	test('envelopes without a payload sessionID and without child metadata are inert', () => {
		_internals.noteChildActivityFromEnvelope({
			type: 'session.text.delta',
			data: { text: 'ignored' },
		});
		expect(childActivityState(CHILD, 5)).toBe('unknown');
		expect(childActivityState(PARENT, 5)).toBe('unknown');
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
		expect(childActivityState(CHILD, 5)).toBe('unknown');
	});

	test('the SDK-fallback session.synthetic shape feeds the child too', () => {
		_internals.noteChildActivityFromEnvelope({
			type: 'session.synthetic',
			properties: {
				sessionID: PARENT,
				metadata: { source: 'subagent', childID: CHILD, state: 'running' },
				text: '<subagent sessionID="…" state="running">…</subagent>',
			},
		});
		expect(childBlocksStaleSweep(CHILD, 5)).toBe(true);
	});
});
