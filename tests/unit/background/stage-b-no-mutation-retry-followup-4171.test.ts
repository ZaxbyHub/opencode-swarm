/**
 * Issue #4202 AC3 (follow-up to #4171): a no-mutation background coder
 * completion must be charged to the retry budget exactly once, even after an
 * id-less event lands between the first and the second ingestion.
 *
 * Defect: isDuplicateTransition (src/gate-evidence.ts) reads only
 * lastTransitionId/lastOutcome. An id-less recordAgentDispatch (critic verifier)
 * carries lastTransitionId forward but rewrites lastOutcome, so the replay of
 * the SAME completion is no longer detected as a duplicate and is charged again.
 *
 * Expected at base: the second ingest returns { ok: true, consumed: true },
 * retryCount becomes 3 and retryHistory holds dispatch_no_mutation twice.
 * Post-fix: the second ingest charges nothing (retryCount stays 2, one entry).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	recordAgentDispatch,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import {
	baseline,
	coderRecord,
	fixtureDir,
	ingest,
	readWorkflow,
	setupFixture4170,
	startCoder,
	teardownFixture4170,
} from './_stage-b-current-round-4170-helpers';

beforeEach(setupFixture4170);
afterEach(teardownFixture4170);

describe('no-mutation completion replay is not charged twice (#4202 AC3)', () => {
	test('an id-less verifier dispatch between two ingests of one completion charges once', async () => {
		const snapshot = baseline(['src/a.ts']);
		// Round 1: dispatched, accepted, then Stage A fails -> rework_required.
		await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'coder:call-r1',
		});
		await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'coder:call-r1',
		});
		await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
			type: 'stage_a_failed',
			expectedGeneration: 1,
			transitionId: 'pre-check-tool:r1',
		});
		expect(readWorkflow()).toMatchObject({
			state: 'rework_required',
			retryCount: 1,
		});

		// Round 2: dispatched; its no-mutation completion is ingested.
		await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:call-r2',
		});
		startCoder('call-r2', ['src/a.ts']);
		const record = coderRecord({
			callID: 'call-r2',
			baseline: snapshot,
			declaredFiles: ['src/a.ts'],
		});

		const first = await ingest(record, false);
		expect(first).toEqual({ ok: true, consumed: true });
		expect(readWorkflow()).toMatchObject({
			retryCount: 2,
			lastOutcome: 'dispatch_no_mutation',
			lastTransitionId: 'background-coder:child-call-r2',
		});

		// Id-less verifier dispatch: carries lastTransitionId, rewrites lastOutcome.
		await recordAgentDispatch(fixtureDir(), '1.1', 'critic_drift_verifier');
		expect(readWorkflow().lastTransitionId).toBe(
			'background-coder:child-call-r2',
		);
		expect(readWorkflow().lastOutcome).toBe('dispatch_attempted');

		// Replay of the SAME completion record.
		const second = await ingest(record, false);
		const after = readWorkflow();
		expect(second.ok).toBe(true);
		expect(after.retryCount).toBe(2);
		expect(
			after.retryHistory.filter((o) => o === 'dispatch_no_mutation'),
		).toHaveLength(1);
	});
});
