/**
 * #4128 AC3 — the over-budget end-to-end: an uncheckpointed legacy ledger
 * whose terminal records are ALL checkpoint-live through exactly the two
 * field liveness reasons (a stale pending `advisoryInbox` slot, an
 * unclaimable preserved `coderSettlement`) serializes to a checkpoint over
 * MAX_CHECKPOINT_BYTES, so compaction skips forever — the field condition
 * (consumer project 2026-11-30..12-10: 439/439 records live, 4.59 MB ledger,
 * `lastUncertainty` active, `closedSummaries: 0`).
 *
 * The maintenance liveness-expiry phase must break the loop: each pass
 * expires a bounded batch, the records leave the live checkpoint, and a
 * later compaction completes — `closedSummaries` grows and the live set
 * shrinks to the genuinely-live records.
 *
 * Seed mechanics (mirror the field, not an idealized store): all history is
 * raw JSONL first; the first mutation imports it into the coordination
 * authority, so appends land in the DB while the ledger FILE only moves
 * through the shadow projection (an ordinary `readDelegations` reconciles
 * it — the field's 4.59 MB file is exactly that projection). The oversized
 * bodies are PROMPTS (dropped by `buildClosedSummary`), not oversized
 * advisory messages: a young closed summary is never evicted
 * (TOMBSTONE_MIN_AGE_MS), so retained large bodies would trade the byte
 * budget skip for the young-tombstone skip. In the field the records'
 * advisory messages are small; their bulk is prompt/result bodies, which is
 * exactly what summarization sheds.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readDelegationHealthArtifact } from '../../../src/background/delegation-health';
import {
	BACKGROUND_DELEGATIONS_FILE,
	type BackgroundDelegationRecord,
	compactBackgroundDelegations,
	MAX_CHECKPOINT_BYTES,
	maintainBackgroundDelegations,
	readDelegations,
	scanDelegationsForRecovery,
} from '../../../src/background/pending-delegations';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { freezeClock } from '../../helpers/test-clock.js';
import { NOW_4128 } from './_checkpoint-compaction-unblock-4128-helpers';

const { dir, cleanup } = createSafeTestDir('swarm-bg-4128-');
let restoreClock: (() => void) | null = null;
afterEach(() => {
	restoreClock?.();
	restoreClock = null;
	cleanup();
});
beforeEach(() => {
	restoreClock = freezeClock({ fixedNow: NOW_4128 });
	fs.rmSync(path.join(dir, '.swarm'), { recursive: true, force: true });
	fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
	fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
});

const PARENT = 'sess_parent';
const PROMPT = {
	text: 'P'.repeat(7_000),
	chars: 7_000,
	truncated: false,
	digest: 'p'.repeat(64),
};

function baseLine(
	correlationId: string,
	status: 'completed' | 'stale' | 'pending',
): Record<string, unknown> {
	return {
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
		status,
		createdAt: status === 'pending' ? NOW_4128 : 1,
		updatedAt: status === 'pending' ? NOW_4128 : 2,
		...(status === 'pending' ? {} : { completedAt: 2 }),
		promptHash: 'x'.repeat(72),
		prompt: PROMPT,
	};
}

/** One terminal record held live ONLY by a stale pending advisory slot. */
function advisoryLine(correlationId: string): string {
	return JSON.stringify({
		...baseLine(correlationId, 'completed'),
		advisoryInbox: {
			eventId: `bgc1:${correlationId}`,
			parentSessionId: PARENT,
			state: 'pending',
			message: `advisory-body-${correlationId}`,
			createdAt: 1,
		},
	} satisfies Partial<BackgroundDelegationRecord> & Record<string, unknown>);
}

/** One terminal record held live ONLY by an unclaimable preserved settlement. */
function settlementLine(correlationId: string): string {
	return JSON.stringify({
		...baseLine(correlationId, 'stale'),
		coderSettlement: {
			state: 'preserved',
			provenance: {
				correlationId,
				parentSessionId: PARENT,
				callID: `call_${correlationId}`,
				planTaskId: null,
				baseline: {
					directory: dir,
					gitHead: null,
					dirtyHash: null,
					prHeadSha: null,
					scope: null,
				},
				worktree: null,
			},
			operationId: `op_${correlationId}`,
			observedFiles: null,
			outcome: { kind: 'shared-root', result: 'failed' },
			updatedAt: 1,
		},
	} satisfies Partial<BackgroundDelegationRecord> & Record<string, unknown>);
}

describe('#4128 AC3 — over-budget checkpoint of the two liveness shapes compacts', () => {
	it('skips on the byte budget before the fix, then completes and grows closedSummaries', async () => {
		// One genuinely-live record (fresh timestamps so the stale sweep keeps
		// it), 600 terminal records held only by a stale pending advisory
		// slot, 3 held only by an unclaimable preserved settlement: the live
		// set alone serializes over MAX_CHECKPOINT_BYTES.
		const advisoryIds = Array.from(
			{ length: 300 },
			(_, i) => `adv-${String(i).padStart(3, '0')}`,
		);
		const settlementIds = ['set-0', 'set-1', 'set-2'];
		const lines = [
			JSON.stringify(baseLine('live-1', 'pending')),
			...advisoryIds.map((id) => advisoryLine(id)),
			...settlementIds.map((id) => settlementLine(id)),
		];
		const ledger = path.join(dir, '.swarm', BACKGROUND_DELEGATIONS_FILE);
		fs.writeFileSync(ledger, `${lines.join('\n')}\n`);

		// PRE (the field condition): the live set alone exceeds the byte
		// budget, so even a forced compaction skips.
		const pre = await compactBackgroundDelegations(dir, { force: true });
		expect(pre.status).toBe('skipped');
		if (pre.status === 'skipped') {
			expect(pre.reason).toBe('serialized checkpoint exceeds the byte budget');
		}

		// Pass 1: a bounded batch expires — the phase's own compaction
		// attempt completes mid-incident (the first append also materializes
		// the shadow projection, so the high-water mark fires).
		const pass1 = await maintainBackgroundDelegations(dir, {
			reason: 'test-4128-pass1',
			maxRecords: 150,
		});
		expect(pass1.status).toBe('ok');
		expect(pass1.expiredTerminalAdvisories).toBe(150);
		expect(pass1.abandonedSettlements).toBe(3);

		const checkpoint1 = readDelegationHealthArtifact(dir)?.checkpoint;
		if (!checkpoint1) throw new Error('pass 1 published no checkpoint');
		expect(checkpoint1.closedSummaries).toBeGreaterThanOrEqual(150);
		expect(checkpoint1.bytes).toBeGreaterThan(0);
		expect(checkpoint1.bytes).toBeLessThanOrEqual(MAX_CHECKPOINT_BYTES);

		// Pass 2: the remaining advisory slots expire (the appends land in
		// the coordination authority; the ledger file follows via the shadow
		// projection, which the ordinary read below reconciles).
		const pass2 = await maintainBackgroundDelegations(dir, {
			reason: 'test-4128-pass2',
			maxRecords: 150,
		});
		expect(pass2.status).toBe('ok');
		expect(pass2.expiredTerminalAdvisories).toBe(150);
		expect(pass2.abandonedSettlements).toBeUndefined();
		void (await readDelegations(dir));

		// Pass 3: converged — nothing left to expire, and the reconciled
		// projection puts the compaction high-water mark back over 1 MiB, so
		// the final compaction completes: the live set shrinks to the
		// genuinely-live record and the closed summaries accumulate.
		const pass3 = await maintainBackgroundDelegations(dir, {
			reason: 'test-4128-pass3',
		});
		expect(pass3.expiredTerminalAdvisories).toBeUndefined();

		const checkpoint3 = readDelegationHealthArtifact(dir)?.checkpoint;
		if (!checkpoint3) throw new Error('pass 3 published no checkpoint');
		expect(checkpoint3.liveRecords).toBeGreaterThanOrEqual(1);
		expect(checkpoint3.liveRecords).toBeLessThanOrEqual(45);
		expect(checkpoint3.closedSummaries).toBeGreaterThanOrEqual(300);

		// Converged: no pending advisory slot survives anywhere, every
		// expired body was rehomed (nothing silently dropped), the settlement
		// records carry their visible abandonment announcement, the one
		// genuinely-live record survived every compaction, and recovery
		// stays healthy off the checkpoint + tail.
		const records = readDelegations(dir);
		expect(records.length).toBe(304);
		expect(records.filter((r) => r.advisoryInbox !== undefined)).toHaveLength(
			0,
		);
		const rehomed = records.filter(
			(r) => (r.closeoutAdvisories?.length ?? 0) > 0,
		);
		expect(rehomed.length).toBe(303);
		const settled = records.find((r) => r.correlationId === 'set-0');
		expect(settled?.coderSettlement).toBeUndefined();
		expect(settled?.closeoutAdvisories?.[0]?.eventId).toBe(
			'bgc1:settlement-abandoned:set-0',
		);
		expect(records.find((r) => r.correlationId === 'live-1')?.status).toBe(
			'pending',
		);

		const scan = scanDelegationsForRecovery(dir);
		expect(scan.status).toBe('ok');
	}, 120_000);
});
