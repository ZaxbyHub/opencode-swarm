/**
 * Z43 hardening (PR #4127 review F-2/F-3/F-5/F-6/F-4): the bounded
 * terminal-closeout re-drive must hold on EVERY maintenance path and for
 * EVERY shape that keeps a record in the recovery set.
 *
 * - F-2: the trusted-terminal / ingestion-rejection maintenance passes supply
 *   their own `onTerminalCloseoutPending`; the budget is charged in the shared
 *   `reconcileTerminalCloseouts` choke point, so those passes are bounded too.
 * - F-5: a pass that deliberately skips the replay (record in flight) is not
 *   charged; a replay that throws is.
 * - F-6: the give-up never fails a step under a live execution lease; the
 *   lease holder's later ack is still accepted.
 * - F-3: the Layer-23 shape (completed terminal, un-consumed ingestion, no
 *   ingestion_commit step) leaves the recovery set at exhaustion; the counter
 *   is clamped at the bound and an unchanged pass appends nothing.
 * - F-4: an exhausted journal is never replayed again (replay spy), and orphan
 *   retirement preserves completed step states without carrying the budget.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	type BackgroundDelegationCloseout,
	CLOSEOUT_REDRIVE_EXHAUSTED_REASON,
	CLOSEOUT_REDRIVE_MIN_INTERVAL_MS,
	claimTerminalCloseoutStep,
	findByCorrelationId,
	hasPendingTerminalCloseout,
	initializeTerminalCloseout,
	MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
	maintainBackgroundDelegations,
	markTerminalCloseoutStepCompleted,
	noteTerminalCloseoutRedriveAttempt,
	ORPHANED_CLOSEOUT_RETIREMENT_REASON,
	retireOrphanedTerminalCloseout,
	type TerminalCloseoutStep,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { resetSwarmState } from '../../../src/state';
import {
	appendOrphanedTerminalVariant,
	countCoordinationEvents,
	deliverZ43Completion,
	overwriteRecordPayload,
	recordZ43Delegation,
	seedTerminalRecordWithPendingCloseout,
} from './_terminal-closeout-redrive-z43-helpers';

function mustRecord(dir: string, correlationId: string) {
	const record = findByCorrelationId(dir, correlationId);
	if (!record?.terminalResult || !record.closeout) {
		throw new Error(`record ${correlationId} lost its terminal/journal`);
	}
	return {
		...record,
		terminalResult: record.terminalResult,
		closeout: record.closeout,
	};
}

describe('Z43 hardening — the re-drive bound holds on every path and shape', () => {
	let fixtures: Array<() => void>;

	beforeEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		fixtures = [];
	});

	afterEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		for (const cleanup of fixtures) cleanup();
	});

	test('F-2/F-5: a trusted-terminal override pass charges the replay it ran and not the in-flight record it skipped', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('override');
		fixtures.push(fx.cleanup);
		expect(
			mustRecord(fx.dir, fx.correlationId).closeout.redriveAttempts,
		).toBeUndefined();

		// A second delegation's live completion runs the trusted-terminal
		// maintenance pass, which re-drives through the observer's OWN
		// onTerminalCloseoutPending override (not the registered reconciler).
		const sibling = 'ses_z43_override_sibling';
		await recordZ43Delegation(fx.dir, sibling, fx.generation);
		await deliverZ43Completion(fx.observer, sibling);

		// The pending record was replayed through the override: charged once.
		expect(mustRecord(fx.dir, fx.correlationId).closeout.redriveAttempts).toBe(
			1,
		);
		// The sibling was in flight during its own pass: skipped, not charged.
		const siblingRecord = mustRecord(fx.dir, sibling);
		expect(hasPendingTerminalCloseout(siblingRecord)).toBe(true);
		expect(siblingRecord.closeout.redriveAttempts).toBeUndefined();
	});

	test('F-5: an override that skips is free; one that throws is charged', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('skipthrow');
		fixtures.push(fx.cleanup);

		await maintainBackgroundDelegations(fx.dir, {
			maxRecords: 8,
			reason: 'z43-skip-pass',
			onTerminalCloseoutPending: async () => 'skipped',
		});
		expect(
			mustRecord(fx.dir, fx.correlationId).closeout.redriveAttempts,
		).toBeUndefined();

		await maintainBackgroundDelegations(fx.dir, {
			maxRecords: 8,
			reason: 'z43-throw-pass',
			onTerminalCloseoutPending: async () => {
				throw new Error('z43 replay failure');
			},
		});
		expect(mustRecord(fx.dir, fx.correlationId).closeout.redriveAttempts).toBe(
			1,
		);
	});

	test('F-4/F-6: an exhausted journal is not replayed again, and a step under a live lease survives the give-up', async () => {
		let replays = 0;
		let seeded = false;
		const fx = await seedTerminalRecordWithPendingCloseout('lease', {
			initializeTerminalCloseoutImpl: async (...args) => {
				// Every replay re-establishes the journal first: count them.
				if (seeded) replays += 1;
				return initializeTerminalCloseout(...args);
			},
		});
		fixtures.push(fx.cleanup);
		seeded = true;
		const seededRecord = mustRecord(fx.dir, fx.correlationId);
		const eventId = seededRecord.terminalResult.eventId;
		expect(seededRecord.closeout.steps.parent_advisory?.state).toBe('pending');

		// Passes are spaced by the wall-clock floor (explicit `now`, derived
		// from the durable record timestamp).
		const at = (pass: number) =>
			seededRecord.updatedAt + pass * CLOSEOUT_REDRIVE_MIN_INTERVAL_MS;
		// A live worker holds the parent_advisory execution lease, still live
		// at the exhausting pass (claimed at the 4th pass instant, 5-min lease).
		const claim = await claimTerminalCloseoutStep(
			fx.dir,
			fx.correlationId,
			eventId,
			'parent_advisory',
			{
				claimantId: 'z43-live-lease-holder',
				now: at(MAX_CLOSEOUT_REDRIVE_ATTEMPTS - 1),
				leaseMs: 5 * 60_000,
			},
		);
		expect(claim?.disposition).toBe('claimed');

		for (let pass = 1; pass <= MAX_CLOSEOUT_REDRIVE_ATTEMPTS; pass += 1) {
			await maintainBackgroundDelegations(fx.dir, {
				maxRecords: 8,
				reason: `z43-lease-pass-${pass}`,
				now: at(pass),
			});
		}
		expect(replays).toBe(MAX_CLOSEOUT_REDRIVE_ATTEMPTS);
		const exhausted = mustRecord(fx.dir, fx.correlationId);
		expect(exhausted.closeout.redriveAttempts).toBe(
			MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
		);
		// F-6: the leased step was NOT failed under its live holder…
		const leased = exhausted.closeout.steps.parent_advisory;
		expect(leased?.state).toBe('pending');
		expect(leased?.leaseToken).toBe(claim?.leaseToken);
		// …so the record stays in the recovery set until the lease resolves.
		expect(hasPendingTerminalCloseout(exhausted)).toBe(true);

		// F-4: further passes neither replay the exhausted journal nor append.
		const eventsBefore = countCoordinationEvents(fx.dir);
		for (let pass = 1; pass <= 2; pass += 1) {
			await maintainBackgroundDelegations(fx.dir, {
				maxRecords: 8,
				reason: `z43-lease-post-pass-${pass}`,
				now: at(MAX_CLOSEOUT_REDRIVE_ATTEMPTS + pass),
			});
		}
		expect(replays).toBe(MAX_CLOSEOUT_REDRIVE_ATTEMPTS);
		expect(countCoordinationEvents(fx.dir)).toBe(eventsBefore);

		// The live holder's ack is still accepted, closing the journal.
		const acked = await markTerminalCloseoutStepCompleted(
			fx.dir,
			fx.correlationId,
			eventId,
			'parent_advisory',
			{ leaseToken: claim?.leaseToken },
		);
		expect(acked).toBe(true);
		expect(
			hasPendingTerminalCloseout(mustRecord(fx.dir, fx.correlationId)),
		).toBe(false);
	});

	test('F-3: the Layer-23 shape leaves the recovery set at exhaustion; the counter is clamped and an unchanged pass appends nothing', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('layer23');
		fixtures.push(fx.cleanup);
		const seeded = mustRecord(fx.dir, fx.correlationId);
		const t0 = seeded.updatedAt;
		const leaseExpiresAt = t0 + 20 * CLOSEOUT_REDRIVE_MIN_INTERVAL_MS;
		const steps: BackgroundDelegationCloseout['steps'] = {};
		for (const [step, state] of Object.entries(seeded.closeout.steps)) {
			if (step === 'ingestion_commit') continue;
			steps[step as TerminalCloseoutStep] =
				state.state === 'pending'
					? { state: 'completed', completedAt: t0, updatedAt: t0 }
					: state;
		}
		// Every journaled step completed, no ingestion_commit step, and an
		// ingestion that never committed — held by a LIVE claim for now.
		overwriteRecordPayload(fx.dir, fx.correlationId, {
			...seeded,
			closeout: { ...seeded.closeout, steps },
			ingestion: {
				state: 'claimed',
				attempt: 1,
				updatedAt: t0,
				claimToken: 'z43-layer23-claim',
				leaseExpiresAt,
			},
		});
		const shaped = mustRecord(fx.dir, fx.correlationId);
		expect(shaped.terminalResult.status).toBe('completed');
		expect(shaped.closeout.steps.ingestion_commit).toBeUndefined();
		expect(hasPendingTerminalCloseout(shaped)).toBe(true);

		const outcomes: string[] = [];
		for (let i = 0; i < MAX_CLOSEOUT_REDRIVE_ATTEMPTS + 3; i += 1) {
			outcomes.push(
				await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
					now: t0 + i * CLOSEOUT_REDRIVE_MIN_INTERVAL_MS,
				}),
			);
		}
		expect(outcomes.slice(0, MAX_CLOSEOUT_REDRIVE_ATTEMPTS - 1)).toEqual(
			Array(MAX_CLOSEOUT_REDRIVE_ATTEMPTS - 1).fill('continue'),
		);
		expect(outcomes.slice(MAX_CLOSEOUT_REDRIVE_ATTEMPTS - 1)).toEqual(
			Array(4).fill('exhausted'),
		);
		// The live ingestion claim defers the give-up; the counter is clamped.
		const deferred = mustRecord(fx.dir, fx.correlationId);
		expect(deferred.closeout.redriveAttempts).toBe(
			MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
		);
		expect(deferred.closeout.steps.ingestion_commit).toBeUndefined();
		expect(hasPendingTerminalCloseout(deferred)).toBe(true);
		// An exhausted pass that changes nothing appends nothing.
		const eventsWhileDeferred = countCoordinationEvents(fx.dir);
		expect(
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: t0,
			}),
		).toBe('exhausted');
		expect(countCoordinationEvents(fx.dir)).toBe(eventsWhileDeferred);

		// Once the claim lease has expired the give-up records ingestion_commit
		// as failed and the record leaves the recovery set.
		expect(
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: leaseExpiresAt + 1,
			}),
		).toBe('exhausted');
		const closed = mustRecord(fx.dir, fx.correlationId);
		expect(closed.closeout.steps.ingestion_commit).toMatchObject({
			state: 'failed',
			reason: CLOSEOUT_REDRIVE_EXHAUSTED_REASON,
		});
		expect(hasPendingTerminalCloseout(closed)).toBe(false);
		const eventsClosed = countCoordinationEvents(fx.dir);
		expect(
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: leaseExpiresAt + 2,
			}),
		).toBe('ignored');
		expect(countCoordinationEvents(fx.dir)).toBe(eventsClosed);
	});

	test('F-4: orphan retirement preserves completed step states verbatim and starts a fresh budget', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('retire');
		fixtures.push(fx.cleanup);
		const t0 = mustRecord(fx.dir, fx.correlationId).updatedAt;
		for (let i = 0; i < 2; i += 1) {
			await noteTerminalCloseoutRedriveAttempt(fx.dir, fx.correlationId, {
				now: t0 + 1 + i * CLOSEOUT_REDRIVE_MIN_INTERVAL_MS,
			});
		}
		const before = mustRecord(fx.dir, fx.correlationId);
		expect(before.closeout.redriveAttempts).toBe(2);
		const beforeSteps = Object.entries(before.closeout.steps);
		const completedBefore = beforeSteps.filter(
			([, state]) => state.state === 'completed',
		);
		const pendingBefore = beforeSteps.filter(
			([, state]) => state.state === 'pending',
		);
		expect(completedBefore.length).toBeGreaterThan(0);
		expect(pendingBefore.length).toBeGreaterThan(0);

		appendOrphanedTerminalVariant(fx.dir, fx.correlationId);
		expect(await retireOrphanedTerminalCloseout(fx.dir, fx.correlationId)).toBe(
			true,
		);

		const after = mustRecord(fx.dir, fx.correlationId);
		expect(after.closeout.terminalEventId).toBe(after.terminalResult.eventId);
		expect(after.closeout.redriveAttempts).toBeUndefined();
		for (const [step, state] of completedBefore) {
			expect(after.closeout.steps[step as TerminalCloseoutStep]).toEqual(state);
		}
		for (const [step] of pendingBefore) {
			expect(after.closeout.steps[step as TerminalCloseoutStep]).toMatchObject({
				state: 'failed',
				reason: ORPHANED_CLOSEOUT_RETIREMENT_REASON,
			});
		}
		expect(hasPendingTerminalCloseout(after)).toBe(false);
	});
});
