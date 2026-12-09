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
 *    journal BEFORE re-driving (visible give-up reason, r14 P0-2 semantics).
 *
 * 2. UNCLOSEABLE PENDING STEPS (22 ingestion_commit / 13 parent_advisory / 1
 *    sounding_board): the full-pipeline replay ends in a terminal-status
 *    sub-failure BEFORE any closeout step runs (stale coder fails the
 *    settlement claim, gate records fail workspace freshness or a not_ready
 *    ingestion), so a pending step the replay cannot ack was re-driven
 *    forever. The registered reconciler body now counts each re-drive attempt
 *    against a bounded journal budget (MAX_CLOSEOUT_REDRIVE_ATTEMPTS); past
 *    the bound the pending steps are terminally failed (F-002 give-up
 *    semantics) and the record leaves the recovery set.
 *
 * Falsification (git-stash): without the fix this suite cannot load — the
 * store API is new; with only the observer wiring reverted, exactly the
 * bounded-budget end-to-end test is red; with only the reconciliation
 * mismatch branch reverted, exactly the orphaned-journal maintenance test is
 * red.
 */

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	CLOSEOUT_REDRIVE_EXHAUSTED_REASON,
	findByCorrelationId,
	hasPendingTerminalCloseout,
	maintainBackgroundDelegations,
	noteTerminalCloseoutRedriveAttempt,
	ORPHANED_CLOSEOUT_RETIREMENT_REASON,
	recordPendingDelegation,
	retireOrphanedTerminalCloseout,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { seedStageAPassed } from '../../helpers/task-workflow-evidence';

const PARENT = 'ses_z43_parent';

interface Fixture {
	dir: string;
	cleanup: () => void;
	correlationId: string;
}

/**
 * Seed one reviewer delegation whose terminal landed with a closeout journal
 * and at least one pending step (the advisory sink is stubbed to null, so the
 * parent_advisory effect stays retryable-pending — the field shape).
 */
async function seedTerminalRecordWithPendingCloseout(
	prefix: string,
): Promise<Fixture> {
	const { dir, cleanup } = createSafeTestDir(`bg-z43-${prefix}-`);
	const parent = ensureAgentSession(PARENT, 'architect', dir);
	parent.taskWorkflowStates.set('1.1', 'coder_delegated');
	const generation = await seedStageAPassed(dir, '1.1');
	const correlationId = `ses_z43_${prefix}`;
	await recordPendingDelegation(dir, {
		correlationId,
		jobId: `job-${correlationId}`,
		subagentSessionId: correlationId,
		parentSessionId: PARENT,
		callID: `call-${correlationId}`,
		normalizedAgent: 'reviewer',
		swarmPrefixedAgent: 'reviewer',
		planTaskId: '1.1',
		evidenceTaskId: '1.1',
		workflowGeneration: generation,
		workspace: captureWorkspaceSnapshot(dir),
	});
	const observer = createBackgroundCompletionObserver({
		config: { enabled: true },
		directory: dir,
		contextMap: { enabled: true },
		putPendingBackgroundAdvisoryImpl: async () => null,
	});
	await observer.event({
		event: {
			type: 'message.part.updated',
			properties: {
				part: {
					type: 'text',
					synthetic: true,
					sessionID: PARENT,
					text: `<task id="${correlationId}" state="completed">\n<task_result>[REVIEWED] | 1.1 | APPROVED | fine</task_result>\n</task>`,
				},
			},
		},
	});
	const record = findByCorrelationId(dir, correlationId);
	if (!record?.terminalResult) throw new Error('seed failed: no terminal');
	if (!record.closeout) throw new Error('seed failed: no closeout journal');
	if (!hasPendingTerminalCloseout(record)) {
		throw new Error('seed failed: closeout not pending (fixture invariant)');
	}
	return { dir, cleanup, correlationId };
}

/**
 * Inject the orphaned-journal field state directly into the authoritative
 * coordination row: a later terminal event superseded the one the journal was
 * initialized for, leaving `closeout.terminalEventId !== terminalResult.eventId`.
 *
 * The field produced this state through a historical superseded-terminal path
 * (59 of 82 churn records, 2026-12-09 forensics); the modern claim path
 * refuses a different terminal, so no public writer reproduces it — the
 * retirement must heal the state regardless of how it arose. Injection goes
 * through the store's own authoritative surface (the coordination_state row
 * payload), not a bypass of the schema: the mutated record stays
 * RecordSchema-valid.
 */
function appendOrphanedTerminalVariant(
	dir: string,
	correlationId: string,
): void {
	const record = findByCorrelationId(dir, correlationId);
	if (!record?.terminalResult || !record.closeout) {
		throw new Error('orphan variant seed failed: no terminal/journal');
	}
	if (record.closeout.terminalEventId !== record.terminalResult.eventId) {
		throw new Error('unexpected seed state: mismatch already present');
	}
	const variant = {
		...record,
		terminalResult: {
			...record.terminalResult,
			eventId: 'bgc1:z43-superseded-terminal-event',
		},
		updatedAt: record.updatedAt + 1000,
	};
	closeAllProjectDbs();
	const db = new Database(path.join(dir, '.swarm', 'swarm.db'));
	try {
		const res = db
			.query(
				`UPDATE coordination_state SET payload = ? WHERE namespace = 'background.pending-delegation' AND entity_key = ?`,
			)
			.run(JSON.stringify(variant), correlationId);
		if (res.changes !== 1) {
			throw new Error(`orphan variant injection updated ${res.changes} rows`);
		}
	} finally {
		db.close();
	}
}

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

		// MAX attempts are granted (each pass may re-drive)…
		for (let pass = 1; pass <= 5; pass += 1) {
			await maintainBackgroundDelegations(fx.dir, {
				maxRecords: 8,
				reason: `z43-bound-pass-${pass}`,
			});
			const mid = findByCorrelationId(fx.dir, fx.correlationId);
			if (!mid?.closeout) throw new Error('journal lost mid-budget');
			expect(mid.closeout.redriveAttempts).toBe(pass);
			expect(hasPendingTerminalCloseout(mid)).toBe(true);
		}

		// …the attempt past the bound is refused and fails the pending steps.
		await maintainBackgroundDelegations(fx.dir, {
			maxRecords: 8,
			reason: 'z43-bound-exhaustion-pass',
		});
		const after = findByCorrelationId(fx.dir, fx.correlationId);
		if (!after?.closeout) throw new Error('journal lost after budget');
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
