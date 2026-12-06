/**
 * Terminal-negative consumed ingestion commits persist their rejection
 * reason (2026-12-05 consumer field incident, 3.9 Reviewer-Slot-2).
 *
 * Field incident, ledger-proven: a reviewer completion carrying a valid
 * `[REVIEWED] | task-3.9 | APPROVED |` verdict was consumed by the Stage-B
 * ingestion with outcome:'rejected' (route-admission refused the evidence
 * publication — the dispatch's route receipt had not persisted across the
 * stage-a repair window). The durable record carried ONLY the outcome — no
 * reason — so the rejection was undiagnosable from the store (the whole
 * chain had to be reconstructed from the transcript), and the parent
 * advisory said a bare "ingestion failed" while the architect read the
 * subagent message as success and discovered the missing gate hours later.
 *
 * These tests pin the widened F3 contract:
 *  - a terminal-negative consumed commit (rejected/stale/skipped) persists
 *    the bounded reason on the same atomic write as the consumed flip;
 *  - an accepted consumed commit still never carries one (schema-refinement
 *    parity — a success has no failure reason);
 *  - the retryable arm is unchanged.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	buildBackgroundCompletionEventId,
	claimCoderSettlement,
	claimDelegationIngestion,
	claimTerminalResult,
	findByCorrelationId,
	recordDelegationIngestionResult,
	recordPendingDelegation,
	updateCoderSettlement,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { freezeClock } from '../../helpers/test-clock';

const PARENT = 'ses-reject-parent';
const CORR = 'ses-reject-child';
const ROUTE_BLOCKED_REASON =
	"route receipt blocked before Stage-B evidence publication: this dispatch's routing faulted before its receipt persisted; a prior receipt does not authorize the background completion";

describe('terminal-negative consumed commits persist the rejection reason', () => {
	let directory = '';
	let cleanup: () => void;
	let restoreClock: () => void;

	beforeEach(() => {
		restoreClock = freezeClock({ fixedNow: Date.now() });
		resetSwarmState();
		resetStartupLedgerCheck();
		({ dir: directory, cleanup } = createSafeTestDir('bg-ingest-reject-'));
	});

	afterEach(() => {
		restoreClock();
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		cleanup();
	});

	async function seedClaimableCoderRecord(): Promise<void> {
		ensureAgentSession(PARENT, 'architect', directory);
		const baseline = captureWorkspaceSnapshot(directory);
		await recordPendingDelegation(directory, {
			correlationId: CORR,
			jobId: null,
			subagentSessionId: CORR,
			parentSessionId: PARENT,
			callID: 'call-reject',
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'coder',
			planTaskId: '1.1',
			evidenceTaskId: '1.1',
			workspace: baseline,
			taskChangeContext: {
				declaredFiles: ['a.ts'],
				baseline,
			},
		});
		const resultDigest = createHash('sha256')
			.update('coder finished')
			.digest('hex');
		const eventId = buildBackgroundCompletionEventId({
			correlationId: CORR,
			jobId: null,
			status: 'completed',
			resultDigest,
		});
		await claimTerminalResult(directory, CORR, {
			eventId,
			status: 'completed',
			recordedAt: Date.now(),
			result: {
				text: 'coder finished',
				chars: 14,
				truncated: false,
				digest: resultDigest,
			},
		});
		await claimCoderSettlement(directory, CORR, eventId);
		await updateCoderSettlement(directory, CORR, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
	}

	const claimToken = async (): Promise<string> => {
		const claim = await claimDelegationIngestion(directory, CORR, {
			claimantId: 'observer-reject',
		});
		expect(claim?.disposition).toBe('claimed');
		const token = claim?.record.ingestion?.claimToken;
		expect(token).toBeTruthy();
		return token!;
	};

	test('regression: a rejected consumed commit persists the bounded rejection reason', async () => {
		await seedClaimableCoderRecord();
		const token = await claimToken();

		const committed = await recordDelegationIngestionResult(
			directory,
			CORR,
			token,
			true,
			{ outcome: 'rejected', reason: ROUTE_BLOCKED_REASON },
		);
		expect(committed).not.toBeNull();
		const record = findByCorrelationId(directory, CORR);
		expect(record?.status).toBe('consumed');
		expect(record?.ingestion?.state).toBe('consumed');
		expect(record?.ingestion?.outcome).toBe('rejected');
		// Previous behavior: the consumed flip dropped the reason entirely —
		// the field record carried a bare outcome:'rejected' and the rejection
		// chain was undiagnosable from the store.
		expect(record?.ingestion?.lastReason).toContain(
			'route receipt blocked before Stage-B evidence publication',
		);
		expect(record?.ingestion?.lastReason!.length).toBeLessThanOrEqual(256);
	});

	test('a stale consumed commit persists its reason too', async () => {
		await seedClaimableCoderRecord();
		const token = await claimToken();

		await recordDelegationIngestionResult(directory, CORR, token, true, {
			outcome: 'stale',
			reason: 'workspace changed while gate was running',
		});
		const record = findByCorrelationId(directory, CORR);
		expect(record?.ingestion?.outcome).toBe('stale');
		expect(record?.ingestion?.lastReason).toBe(
			'workspace changed while gate was running',
		);
	});

	test('an accepted consumed commit still never carries a failure reason', async () => {
		await seedClaimableCoderRecord();
		const token = await claimToken();

		// Even a caller that mistakenly passes a reason with an accepted
		// success must not corrupt the record: the schema refinement refuses
		// a last-failure reason on an accepted consumed ingestion.
		await recordDelegationIngestionResult(directory, CORR, token, true, {
			outcome: 'accepted',
			reason: 'should be dropped',
		});
		const record = findByCorrelationId(directory, CORR);
		expect(record?.ingestion?.outcome).toBe('accepted');
		expect(record?.ingestion?.lastReason).toBeUndefined();
	});

	test('retryable commits keep the existing reason contract', async () => {
		await seedClaimableCoderRecord();
		const token = await claimToken();

		await recordDelegationIngestionResult(directory, CORR, token, false, {
			reason: 'stage-b ingestion failed: deterministic',
		});
		const record = findByCorrelationId(directory, CORR);
		expect(record?.status).toBe('ingestion_error');
		expect(record?.ingestion?.lastReason).toBe(
			'stage-b ingestion failed: deterministic',
		);
	});
});
