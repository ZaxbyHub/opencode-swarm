/**
 * Z43 regression (consumer coordination-event churn, Wirtschaftssimulation
 * field evidence 2026-11-28..12-09): the terminal-closeout recovery set kept
 * terminal records FOREVER, and every maintenance pass re-drove each member —
 * appending a fresh record-snapshot coordination event per record per pass
 * (field: 82 members, ~968 stale events/day, 56% of the coordination_event
 * table, checkpoint compaction skipped on the byte budget with
 * `lastUncertainty`).
 *
 * Two field shapes drove the churn, both fixed here:
 *
 * 1. ORPHANED JOURNAL (59 of 82 field records): `closeout.terminalEventId`
 *    references a terminal event the record no longer carries (superseded
 *    terminal). `initializeTerminalCloseout` refuses a different terminal and
 *    every step claim/ack is fenced against the journal's event, so the
 *    replay can never close it — the record re-entered the recovery set on
 *    every pass forever. `reconcileTerminalCloseouts` now retires an orphaned
 *    journal instead of re-driving it (visible give-up reason, r14 P0-2
 *    semantics); an orphan is never replayed.
 *
 * 2. UNCLOSEABLE PENDING STEPS (22 ingestion_commit / 13 parent_advisory / 1
 *    sounding_board): the full-pipeline replay ends in a terminal-status
 *    sub-failure BEFORE any closeout step runs (stale coder fails the
 *    settlement claim, gate records fail workspace freshness or a not_ready
 *    ingestion), so a pending step the replay cannot ack was re-driven
 *    forever. `reconcileTerminalCloseouts` — the choke point every maintenance
 *    caller shares — now charges each replay that actually ran against a
 *    bounded journal budget (MAX_CLOSEOUT_REDRIVE_ATTEMPTS); at the bound the
 *    pending steps are terminally failed (F-002 give-up semantics) and the
 *    record leaves the recovery set.
 *
 * The PR #4127 review hardening (bypassing overrides, Layer-23 shape, live
 * leases, uncharged skips, retirement preservation) is pinned in
 * terminal-closeout-redrive-bound-z43-hardening.test.ts.
 *
 * Falsification (git-stash): without the fix this suite cannot load — the
 * store API is new; with the post-replay charge in reconcileTerminalCloseouts
 * removed, the bounded-budget end-to-end test is red; with only the
 * reconciliation mismatch branch reverted, exactly the orphaned-journal
 * maintenance test is red.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	CLOSEOUT_REDRIVE_EXHAUSTED_REASON,
	CLOSEOUT_REDRIVE_MIN_INTERVAL_MS,
	findByCorrelationId,
	hasPendingTerminalCloseout,
	MAX_CLOSEOUT_REDRIVE_ATTEMPTS,
	maintainBackgroundDelegations,
	noteTerminalCloseoutRedriveAttempt,
	ORPHANED_CLOSEOUT_RETIREMENT_REASON,
	retireOrphanedTerminalCloseout,
} from '../../../src/background/pending-delegations';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { resetSwarmState } from '../../../src/state';
import {
	appendOrphanedTerminalVariant,
	seedTerminalRecordWithPendingCloseout,
} from './_terminal-closeout-redrive-z43-helpers';

describe('Z43 — bounded terminal-closeout re-drive (churn stop)', () => {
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

	test('an orphaned journal is retired onto the current terminal with a visible give-up reason', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('orphan');
		fixtures.push(fx.cleanup);
		appendOrphanedTerminalVariant(fx.dir, fx.correlationId);

		const mismatched = findByCorrelationId(fx.dir, fx.correlationId);
		if (!mismatched?.terminalResult || !mismatched.closeout) {
			throw new Error('mismatch seed failed');
		}
		expect(mismatched.closeout.terminalEventId).not.toBe(
			mismatched.terminalResult.eventId,
		);
		expect(hasPendingTerminalCloseout(mismatched)).toBe(true);

		const retired = await retireOrphanedTerminalCloseout(
			fx.dir,
			fx.correlationId,
		);
		expect(retired).toBe(true);

		const after = findByCorrelationId(fx.dir, fx.correlationId);
		if (!after?.closeout || !after.terminalResult) {
			throw new Error('retire lost the journal/terminal');
		}
		expect(after.closeout.terminalEventId).toBe(after.terminalResult.eventId);
		expect(hasPendingTerminalCloseout(after)).toBe(false);
		const steps = Object.values(after.closeout.steps);
		for (const step of steps) {
			if (step.state === 'failed') {
				expect(step.reason).toBeDefined();
			}
		}
		const failedReasons = steps.filter((s) => s.state === 'failed');
		expect(failedReasons.length).toBeGreaterThan(0);
		expect(
			failedReasons.some(
				(s) => s.reason === ORPHANED_CLOSEOUT_RETIREMENT_REASON,
			),
		).toBe(true);

		// Idempotent: a matching journal is a no-op.
		const again = await retireOrphanedTerminalCloseout(
			fx.dir,
			fx.correlationId,
		);
		expect(again).toBe(false);
	});

	test('the maintenance pass retires an orphaned journal instead of re-driving it', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('maint');
		fixtures.push(fx.cleanup);
		appendOrphanedTerminalVariant(fx.dir, fx.correlationId);

		const driven: string[] = [];
		await maintainBackgroundDelegations(fx.dir, {
			maxRecords: 8,
			reason: 'z43-orphan-retirement-pass',
			onTerminalCloseoutPending: async (pending) => {
				driven.push(pending.correlationId);
			},
		});

		expect(driven).not.toContain(fx.correlationId);
		const after = findByCorrelationId(fx.dir, fx.correlationId);
		if (!after?.closeout || !after.terminalResult) {
			throw new Error('retire lost the journal/terminal');
		}
		expect(after.closeout.terminalEventId).toBe(after.terminalResult.eventId);
		expect(hasPendingTerminalCloseout(after)).toBe(false);
	});

	test('the re-drive budget runs MAX attempts, then terminally fails the pending steps', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('bound');
		fixtures.push(fx.cleanup);
		expect(MAX_CLOSEOUT_REDRIVE_ATTEMPTS).toBe(5);
		// Passes are spaced by the wall-clock floor (explicit `now`, derived
		// from the durable record timestamp): inside it a pass is throttled.
		const seeded = findByCorrelationId(fx.dir, fx.correlationId);
		if (!seeded) throw new Error('seed lost');
		const at = (pass: number) =>
			seeded.updatedAt + pass * CLOSEOUT_REDRIVE_MIN_INTERVAL_MS;

		// Each pass replays the record once and charges that replay; the
		// replays before the bound leave the journal pending…
		for (let pass = 1; pass < MAX_CLOSEOUT_REDRIVE_ATTEMPTS; pass += 1) {
			await maintainBackgroundDelegations(fx.dir, {
				maxRecords: 8,
				reason: `z43-bound-pass-${pass}`,
				now: at(pass),
			});
			const mid = findByCorrelationId(fx.dir, fx.correlationId);
			if (!mid?.closeout) throw new Error('journal lost mid-budget');
			expect(mid.closeout.redriveAttempts).toBe(pass);
			expect(hasPendingTerminalCloseout(mid)).toBe(true);
		}

		// …the MAX-th charged replay exhausts the budget and fails the pending
		// steps in the same pass: exactly MAX replays ran before the give-up.
		await maintainBackgroundDelegations(fx.dir, {
			maxRecords: 8,
			reason: 'z43-bound-exhaustion-pass',
			now: at(MAX_CLOSEOUT_REDRIVE_ATTEMPTS),
		});
		const after = findByCorrelationId(fx.dir, fx.correlationId);
		if (!after?.closeout) throw new Error('journal lost after budget');
		expect(after.closeout.redriveAttempts).toBe(MAX_CLOSEOUT_REDRIVE_ATTEMPTS);
		expect(hasPendingTerminalCloseout(after)).toBe(false);
		const failed = Object.values(after.closeout.steps).filter(
			(s) => s.state === 'failed',
		);
		expect(failed.length).toBeGreaterThan(0);
		expect(
			failed.some((s) => s.reason === CLOSEOUT_REDRIVE_EXHAUSTED_REASON),
		).toBe(true);

		// The record is out of the recovery set: a further pass is a no-op and
		// the budget does not keep counting.
		await maintainBackgroundDelegations(fx.dir, {
			maxRecords: 8,
			reason: 'z43-bound-post-pass',
			now: at(MAX_CLOSEOUT_REDRIVE_ATTEMPTS + 1),
		});
		const post = findByCorrelationId(fx.dir, fx.correlationId);
		if (!post?.closeout) throw new Error('journal lost post budget');
		expect(post.closeout.redriveAttempts).toBe(after.closeout.redriveAttempts);
	});

	test('attempt counting is journaled per record and ignored without a journal', async () => {
		const fx = await seedTerminalRecordWithPendingCloseout('count');
		fixtures.push(fx.cleanup);

		const first = await noteTerminalCloseoutRedriveAttempt(
			fx.dir,
			fx.correlationId,
		);
		expect(first).toBe('continue');
		const counted = findByCorrelationId(fx.dir, fx.correlationId);
		expect(counted?.closeout?.redriveAttempts).toBe(1);

		// Unknown record / missing journal: ignored, nothing counted.
		const unknown = await noteTerminalCloseoutRedriveAttempt(
			fx.dir,
			'ses_z43_does_not_exist',
		);
		expect(unknown).toBe('ignored');
	});
});
