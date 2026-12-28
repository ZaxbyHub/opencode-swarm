/**
 * The bounded gate-state cache is an eviction aid, never an authority: a
 * session that falls out of it must still read its state from the store.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readPrWorkflowGateState } from '../../../src/hooks/pr-workflow-gate.js';
import {
	MAX_TRACKED_SESSIONS,
	rememberState,
	resetPrReviewPersistenceCaches,
	stateCacheKey,
	trackedStatesByProjectSession,
} from '../../../src/pr-review/persistence.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';
import {
	buildStateWithRevision,
	writeStateWithRevision,
} from '../hooks/pr-workflow-response-gate-test-helpers.js';

let directory = '';
let cleanup = () => {};

beforeEach(() => {
	resetPrReviewPersistenceCaches();
	({ dir: directory, cleanup } = createSafeTestDir('tracked-state-cap-'));
});

afterEach(() => {
	resetPrReviewPersistenceCaches();
	cleanup();
});

describe('tracked gate-state cache cap', () => {
	test('a session that fell out of the full cache reads its durable state again', async () => {
		await writeStateWithRevision(directory, 'first', 7, 'M');
		expect(await readPrWorkflowGateState(directory, 'first')).toMatchObject({
			revision: 7,
		});
		// The durable state moves on while 'first' is cached: a read that trusts
		// the cache would still return revision 7.
		await writeStateWithRevision(directory, 'first', 8, 'M');
		const before = await readPrWorkflowGateState(directory, 'first');
		expect(before).toMatchObject({ revision: 8, prReviewDepthTier: 'M' });

		const firstKey = stateCacheKey(directory, 'first');
		for (let i = 1; i < MAX_TRACKED_SESSIONS; i++) {
			rememberState(directory, buildStateWithRevision(`filler-${i}`, 1));
		}
		expect(trackedStatesByProjectSession.size).toBe(MAX_TRACKED_SESSIONS);
		expect(trackedStatesByProjectSession.has(firstKey)).toBe(true);

		rememberState(directory, buildStateWithRevision('one-too-many', 1));
		expect(trackedStatesByProjectSession.size).toBe(MAX_TRACKED_SESSIONS);
		expect(trackedStatesByProjectSession.has(firstKey)).toBe(false);

		expect(await readPrWorkflowGateState(directory, 'first')).toEqual(before);
		expect(trackedStatesByProjectSession.size).toBe(MAX_TRACKED_SESSIONS);
		expect(trackedStatesByProjectSession.has(firstKey)).toBe(true);

		// filler-2 is now the oldest entry. Remembering it again must protect it,
		// so the next overflow drops filler-3.
		rememberState(directory, buildStateWithRevision('filler-2', 2));
		rememberState(directory, buildStateWithRevision('after-refresh', 1));
		expect(trackedStatesByProjectSession.size).toBe(MAX_TRACKED_SESSIONS);
		expect(
			trackedStatesByProjectSession.has(stateCacheKey(directory, 'filler-2')),
		).toBe(true);
		expect(
			trackedStatesByProjectSession.has(stateCacheKey(directory, 'filler-3')),
		).toBe(false);
	});
});
