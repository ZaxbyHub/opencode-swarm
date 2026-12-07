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
 *  - PHASE 2 (shipped, follow-up #4070): the write gate
 *    (_internals.persistTerminalIngestionReason) defaults to `true`, so a
 *    terminal-negative consumed commit (rejected/stale/skipped) persists
 *    its bounded reason on the same atomic write as the consumed flip. The
 *    forward-compatible reader shipped one release earlier (v7.206.2),
 *    which is the one-release window the two-phase plan prescribed;
 *  - GATE OFF (the phase-1 rollback shape, pinned explicitly for builds
 *    that still run with the gate disabled): a terminal-negative consumed
 *    commit persists NO reason — the reason reaches the parent advisory
 *    instead. The reader accepts both shapes;
 *  - an accepted consumed commit still never carries one (schema-refinement
 *    parity — a success has no failure reason);
 *  - the retryable arm is unchanged;
 *  - the reason is single-line, control-stripped, bounded to 256 chars on the
 *    terminal path, surrogate-safe, and never inherited from an earlier
 *    retryable attempt;
 *  - the schema refinement allows lastReason on a consumed row only with a
 *    terminal-negative outcome.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	_internals,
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
import { closeAllProjectDbs, getProjectDb } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { freezeClock } from '../../helpers/test-clock';

// The shipped default of the phase gate (true since phase 2, follow-up
// #4070); restored after every test so the gate-off tests stay hermetic.
const SHIPPED_GATE = _internals.persistTerminalIngestionReason;

const PARENT = 'ses-reject-parent';
const CORR = 'ses-reject-child';
const ROUTE_BLOCKED_REASON =
	"route receipt blocked before Stage-B evidence publication: this dispatch's routing faulted before its receipt persisted; a prior receipt does not authorize the background completion";

describe('terminal-negative consumed commits: phase-2 write gate and forward-compatible reader', () => {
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
		_internals.persistTerminalIngestionReason = SHIPPED_GATE;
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

	test('phase 2 shipped: the write gate defaults to true', () => {
		// The flip itself is the contract (follow-up #4070): without this pin
		// a silent revert of the gate would leave every terminal-negative
		// rejection undiagnosable from the store again (2026-12-07 field
		// incident: l34 consumed a reviewer rejection with a reason the
		// advisory carried but the durable ledger dropped).
		expect(_internals.persistTerminalIngestionReason).toBe(true);
	});

	test('gate off (phase-1 rollback shape): a rejected consumed commit persists NO reason', async () => {
		_internals.persistTerminalIngestionReason = false;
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
		// Base-compatible shape: an older build's strict schema refuses a
		// consumed ingestion carrying lastReason, so the gate-off writer
		// persists none (the reason still reaches the parent advisory).
		expect(record?.ingestion?.lastReason).toBeUndefined();
	});

	test('gate off (phase-1 rollback shape): a stale consumed commit persists no reason either', async () => {
		_internals.persistTerminalIngestionReason = false;
		await seedClaimableCoderRecord();
		const token = await claimToken();

		await recordDelegationIngestionResult(directory, CORR, token, true, {
			outcome: 'stale',
			reason: 'workspace changed while gate was running',
		});
		const record = findByCorrelationId(directory, CORR);
		expect(record?.ingestion?.outcome).toBe('stale');
		expect(record?.ingestion?.lastReason).toBeUndefined();
	});

	test('phase 2 (shipped default): a rejected consumed commit persists the bounded reason', async () => {
		await seedClaimableCoderRecord();
		const token = await claimToken();

		await recordDelegationIngestionResult(directory, CORR, token, true, {
			outcome: 'rejected',
			reason: ROUTE_BLOCKED_REASON,
		});
		const record = findByCorrelationId(directory, CORR);
		expect(record?.ingestion?.outcome).toBe('rejected');
		expect(record?.ingestion?.lastReason).toContain(
			'route receipt blocked before Stage-B evidence publication',
		);
		expect((record?.ingestion?.lastReason ?? '').length).toBeLessThanOrEqual(
			256,
		);
	});

	test('phase 2 (shipped default): a stale consumed commit persists the bounded reason', async () => {
		await seedClaimableCoderRecord();
		const token = await claimToken();

		await recordDelegationIngestionResult(directory, CORR, token, true, {
			outcome: 'stale',
			reason: 'workspace changed while gate was running',
		});
		const record = findByCorrelationId(directory, CORR);
		expect(record?.status).toBe('consumed');
		expect(record?.ingestion?.outcome).toBe('stale');
		expect(record?.ingestion?.lastReason).toBe(
			'workspace changed while gate was running',
		);
	});

	test('an accepted consumed commit still never carries a failure reason', async () => {
		_internals.persistTerminalIngestionReason = true;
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

	test('the 256-char bound holds on the terminal-negative path', async () => {
		_internals.persistTerminalIngestionReason = true;
		await seedClaimableCoderRecord();
		const token = await claimToken();

		await recordDelegationIngestionResult(directory, CORR, token, true, {
			outcome: 'rejected',
			reason: 'x'.repeat(400),
		});
		const reason = findByCorrelationId(directory, CORR)?.ingestion?.lastReason;
		expect(reason).toBeTruthy();
		expect(reason!.length).toBeLessThanOrEqual(256);
		expect(reason!.endsWith('...')).toBe(true);
	});

	test('the bounded cut never orphans a surrogate half (E09)', async () => {
		_internals.persistTerminalIngestionReason = true;
		await seedClaimableCoderRecord();
		const token = await claimToken();

		// The emoji's high surrogate lands on index 252 and its low surrogate
		// on 253 — a plain slice(0, 253) would end on a lone high surrogate.
		const emoji = String.fromCodePoint(0x1f600);
		await recordDelegationIngestionResult(directory, CORR, token, true, {
			outcome: 'rejected',
			reason: 'a'.repeat(252) + emoji + 'b'.repeat(60),
		});
		const reason = findByCorrelationId(directory, CORR)?.ingestion?.lastReason;
		expect(reason).toBeTruthy();
		expect(reason!.length).toBeLessThanOrEqual(256);
		const units = Array.from(reason!, (_, i) => reason!.charCodeAt(i));
		for (let i = 0; i < units.length; i++) {
			const unit = units[i];
			if (unit >= 0xd800 && unit <= 0xdbff) {
				// every high surrogate is followed by its low half
				expect(units[i + 1] >= 0xdc00 && units[i + 1] <= 0xdfff).toBe(true);
			}
		}
		// a high surrogate as the very last unit would also be orphaned
		const last = units[units.length - 1];
		expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
	});

	test('control and bidi characters are stripped before persistence (E08)', async () => {
		_internals.persistTerminalIngestionReason = true;
		await seedClaimableCoderRecord();
		const token = await claimToken();

		const newline = String.fromCharCode(10);
		const bell = String.fromCharCode(7);
		const rtlOverride = String.fromCharCode(0x202e);
		await recordDelegationIngestionResult(directory, CORR, token, true, {
			outcome: 'rejected',
			reason: `first line${newline}second${bell} line ${rtlOverride}evil`,
		});
		const reason = findByCorrelationId(directory, CORR)?.ingestion?.lastReason;
		expect(reason).toBeTruthy();
		expect(reason).not.toContain(newline);
		expect(reason).not.toContain(bell);
		expect(reason).not.toContain(rtlOverride);
		expect(reason).toBe('first line?second? line ?evil');
	});

	test('a terminal-negative commit without a reason does not inherit a stale retryable reason (E10)', async () => {
		_internals.persistTerminalIngestionReason = true;
		await seedClaimableCoderRecord();
		const token1 = await claimToken();
		await recordDelegationIngestionResult(directory, CORR, token1, false, {
			reason: 'transient: scope handoff not yet reconstructable',
		});
		expect(findByCorrelationId(directory, CORR)?.ingestion?.lastReason).toBe(
			'transient: scope handoff not yet reconstructable',
		);

		const claim2 = await claimDelegationIngestion(directory, CORR, {
			claimantId: 'observer-reject-2',
		});
		expect(claim2?.disposition).toBe('retry');
		await recordDelegationIngestionResult(
			directory,
			CORR,
			claim2!.record.ingestion!.claimToken,
			true,
			{ outcome: 'rejected' },
		);
		const record = findByCorrelationId(directory, CORR);
		expect(record?.ingestion?.outcome).toBe('rejected');
		expect(record?.ingestion?.lastReason).toBeUndefined();
	});

	test('schema refinement: a consumed row carries lastReason only with a terminal-negative outcome (E13)', async () => {
		await seedClaimableCoderRecord();
		const token = await claimToken();
		await recordDelegationIngestionResult(directory, CORR, token, true, {
			outcome: 'rejected',
		});
		expect(
			findByCorrelationId(directory, CORR)?.ingestion?.lastReason,
		).toBeUndefined();

		const rewrite = (mutate: (ingestion: Record<string, unknown>) => void) => {
			const db = getProjectDb(directory);
			const row = db
				.query<{ payload: string }, [string]>(
					`SELECT payload FROM coordination_state
					 WHERE namespace = 'background.pending-delegation' AND entity_key = ?`,
				)
				.get(CORR);
			const payload = JSON.parse(row!.payload) as {
				ingestion: Record<string, unknown>;
			};
			mutate(payload.ingestion);
			db.run(
				`UPDATE coordination_state SET payload = ?
				 WHERE namespace = 'background.pending-delegation' AND entity_key = ?`,
				[JSON.stringify(payload), CORR],
			);
		};

		// Reader forward-compat (phase 1 reader, phase 2 writer): a consumed
		// REJECTED row carrying lastReason, exactly as the phase-2 writer
		// persists it, parses.
		rewrite((ingestion) => {
			ingestion.lastReason = 'route blocked';
		});
		const forward = findByCorrelationId(directory, CORR);
		expect(forward?.ingestion?.outcome).toBe('rejected');
		expect(forward?.ingestion?.lastReason).toBe('route blocked');

		// consumed + accepted + lastReason: refused by the refinement.
		rewrite((ingestion) => {
			ingestion.outcome = 'accepted';
		});
		expect(findByCorrelationId(directory, CORR)).toBeFalsy();

		// consumed + NO outcome + lastReason (hand edit): refused too.
		rewrite((ingestion) => {
			delete ingestion.outcome;
		});
		expect(findByCorrelationId(directory, CORR)).toBeFalsy();

		// consumed + terminal-negative outcome + lastReason: the one valid shape.
		rewrite((ingestion) => {
			ingestion.outcome = 'skipped';
		});
		expect(findByCorrelationId(directory, CORR)?.ingestion?.lastReason).toBe(
			'route blocked',
		);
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
