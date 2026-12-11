/**
 * #4128 review F-3 — a disposal burst must not hold compaction back for the
 * 72 h young-tombstone window.
 *
 * The liveness give-ups turn every disposed record into a CLOSED summary.
 * Had the give-up append stamped `updatedAt: now`, each of those summaries
 * would be YOUNG, and TOMBSTONE_MIN_AGE_MS refuses to evict a young summary
 * while the checkpoint is over its byte budget — field probe: "checkpoint
 * byte budget would evict a young closed summary", ~0.8 MB live plus ~1.3 MB
 * of young summaries against 2 MiB. The give-up keeps the record's
 * pre-disposal age instead (the records were idle for the whole TTL), so the
 * SAME pass compacts: the budget evicts the oldest summaries, the checkpoint
 * lands under budget, and `closedSummaries` grows — with the clock frozen,
 * i.e. without waiting out the 72 h window.
 *
 * Shape: the rehomed advisory bodies are what the closed summaries retain
 * (prompts are shed), so a burst of large advisory bodies makes the closed
 * set alone exceed the selection budget, forcing evictions.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readDelegationHealthArtifact } from '../../../src/background/delegation-health';
import {
	_internals,
	BACKGROUND_DELEGATIONS_FILE,
	compactBackgroundDelegations,
	expireStaleTerminalAdvisories,
	MAX_BACKGROUND_ADVISORY_CHARS,
	MAX_CHECKPOINT_BYTES,
	maintainBackgroundDelegations,
	STALE_TERMINAL_ADVISORY_TTL_MS,
	TOMBSTONE_MIN_AGE_MS,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { freezeClock } from '../../helpers/test-clock.js';
import {
	DAY_MS,
	NOW_4128,
} from './_checkpoint-compaction-unblock-4128-helpers';

const { dir, cleanup } = createSafeTestDir('swarm-bg-4128-young-');
const realBeforeAppend = _internals.livenessExpiryStore.beforeAppend;
let restoreClock: () => void;
beforeEach(() => {
	restoreClock = freezeClock({ fixedNow: NOW_4128 });
	fs.rmSync(path.join(dir, '.swarm'), { recursive: true, force: true });
	fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
});
afterEach(() => {
	_internals.livenessExpiryStore.beforeAppend = realBeforeAppend;
	restoreClock();
	closeAllProjectDbs();
	cleanup();
});

const PARENT = 'sess_parent_young';
const BURST = 600;
const IDLE_SINCE = NOW_4128 - STALE_TERMINAL_ADVISORY_TTL_MS - DAY_MS;

function staleAdvisoryLine(correlationId: string): string {
	return JSON.stringify({
		schemaVersion: 1,
		correlationId,
		jobId: null,
		subagentSessionId: correlationId,
		parentSessionId: PARENT,
		callID: `call_${correlationId}`,
		normalizedAgent: 'reviewer',
		swarmPrefixedAgent: 'reviewer',
		planTaskId: null,
		evidenceTaskId: null,
		status: 'completed',
		createdAt: IDLE_SINCE,
		updatedAt: IDLE_SINCE,
		completedAt: IDLE_SINCE,
		advisoryInbox: {
			eventId: `bgc1:${correlationId}`,
			parentSessionId: PARENT,
			state: 'pending',
			message: `${correlationId} ${'m'.repeat(MAX_BACKGROUND_ADVISORY_CHARS - 200)}`,
			createdAt: IDLE_SINCE,
		},
	});
}

describe('#4128 F-3 — compaction completes in the same pass after a disposal burst', () => {
	it('evicts the (old) disposed summaries instead of skipping on young ones', async () => {
		expect(NOW_4128 - IDLE_SINCE).toBeGreaterThan(TOMBSTONE_MIN_AGE_MS);
		const ids = Array.from(
			{ length: BURST },
			(_, i) => `young-${String(i).padStart(3, '0')}`,
		);
		fs.writeFileSync(
			path.join(dir, '.swarm', BACKGROUND_DELEGATIONS_FILE),
			`${ids.map(staleAdvisoryLine).join('\n')}\n`,
		);
		// PRE: the live set (every record held by its slot) is over budget.
		const pre = await compactBackgroundDelegations(dir, { force: true });
		expect(pre.status).toBe('skipped');
		expect(readDelegationHealthArtifact(dir)?.checkpoint).toBeFalsy();

		const pass = await maintainBackgroundDelegations(dir, {
			reason: 'test-4128-young',
			maxRecords: BURST,
		});
		expect(pass.status).toBe('ok');
		expect(pass.expiredTerminalAdvisories).toBe(BURST);

		// The same pass compacted: a checkpoint under budget, holding a
		// strictly smaller closed set than the burst (the byte budget evicted
		// the oldest summaries — impossible had they all been young).
		const health = readDelegationHealthArtifact(dir);
		const checkpoint = health?.checkpoint;
		if (!checkpoint) {
			throw new Error(
				`the pass published no checkpoint (lastUncertainty: ${health?.lastUncertainty?.reason ?? 'none'})`,
			);
		}
		expect(checkpoint.liveRecords).toBe(0);
		expect(checkpoint.closedSummaries).toBeGreaterThan(0);
		expect(checkpoint.closedSummaries).toBeLessThan(BURST);
		expect(checkpoint.bytes).toBeGreaterThan(0);
		expect(checkpoint.bytes).toBeLessThanOrEqual(MAX_CHECKPOINT_BYTES);
		expect(health?.lastUncertainty?.reason ?? '').not.toContain(
			'young closed summary',
		);

		// And a later forced compaction (still at the frozen instant) completes
		// too — the disposed summaries are evictable, not young.
		const again = await compactBackgroundDelegations(dir, { force: true });
		expect(again.status).toBe('compacted');
	}, 120_000);

	it('a store-wide append failure stops the phase after a bounded number of attempts', async () => {
		const ids = Array.from({ length: 20 }, (_, i) => `fail-${i}`);
		fs.writeFileSync(
			path.join(dir, '.swarm', BACKGROUND_DELEGATIONS_FILE),
			`${ids.map(staleAdvisoryLine).join('\n')}\n`,
		);
		let attempts = 0;
		_internals.livenessExpiryStore.beforeAppend = () => {
			attempts += 1;
			throw new Error('store unavailable');
		};
		const outcome = await expireStaleTerminalAdvisories(dir, {});
		expect(outcome.expired).toBe(0);
		expect(outcome.appendFailures).toBe(16);
		expect(attempts).toBe(16);
	});
});
