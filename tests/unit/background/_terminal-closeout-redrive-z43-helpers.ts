/**
 * Shared fixtures for the Z43 bounded terminal-closeout re-drive suites
 * (underscore-prefixed so bun does not treat this as a test file).
 */

import { Database } from 'bun:sqlite';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	type BackgroundDelegationRecord,
	findByCorrelationId,
	hasPendingTerminalCloseout,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { ensureAgentSession } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { seedStageAPassed } from '../../helpers/task-workflow-evidence';

export const Z43_PARENT = 'ses_z43_parent';

export interface Z43Fixture {
	dir: string;
	cleanup: () => void;
	correlationId: string;
	/** Stage-A workflow generation of task 1.1 (for sibling delegations). */
	generation: number;
	observer: ReturnType<typeof createBackgroundCompletionObserver>;
}

type ObserverSeams = Pick<
	Parameters<typeof createBackgroundCompletionObserver>[0],
	'initializeTerminalCloseoutImpl'
>;

/** Record one reviewer delegation for task 1.1 (no terminal yet). */
export async function recordZ43Delegation(
	dir: string,
	correlationId: string,
	generation: number,
): Promise<void> {
	await recordPendingDelegation(dir, {
		correlationId,
		jobId: `job-${correlationId}`,
		subagentSessionId: correlationId,
		parentSessionId: Z43_PARENT,
		callID: `call-${correlationId}`,
		normalizedAgent: 'reviewer',
		swarmPrefixedAgent: 'reviewer',
		planTaskId: '1.1',
		evidenceTaskId: '1.1',
		workflowGeneration: generation,
		workspace: captureWorkspaceSnapshot(dir),
	});
}

/** Deliver the host's trusted completion notification for one delegation. */
export async function deliverZ43Completion(
	observer: Z43Fixture['observer'],
	correlationId: string,
): Promise<void> {
	await observer.event({
		event: {
			type: 'message.part.updated',
			properties: {
				part: {
					type: 'text',
					synthetic: true,
					sessionID: Z43_PARENT,
					text: `<task id="${correlationId}" state="completed">\n<task_result>[REVIEWED] | 1.1 | APPROVED | fine</task_result>\n</task>`,
				},
			},
		},
	});
}

/**
 * Seed one reviewer delegation whose terminal landed with a closeout journal
 * and at least one pending step (the advisory sink is stubbed to null, so the
 * parent_advisory effect stays retryable-pending — the field shape). The
 * observer registers itself as the directory's terminal-closeout reconciler.
 */
export async function seedTerminalRecordWithPendingCloseout(
	prefix: string,
	seams: ObserverSeams = {},
): Promise<Z43Fixture> {
	const { dir, cleanup } = createSafeTestDir(`bg-z43-${prefix}-`);
	const parent = ensureAgentSession(Z43_PARENT, 'architect', dir);
	parent.taskWorkflowStates.set('1.1', 'coder_delegated');
	const generation = await seedStageAPassed(dir, '1.1');
	const correlationId = `ses_z43_${prefix}`;
	await recordZ43Delegation(dir, correlationId, generation);
	const observer = createBackgroundCompletionObserver({
		config: { enabled: true },
		directory: dir,
		contextMap: { enabled: true },
		putPendingBackgroundAdvisoryImpl: async () => null,
		...seams,
	});
	await deliverZ43Completion(observer, correlationId);
	const record = findByCorrelationId(dir, correlationId);
	if (!record?.terminalResult) throw new Error('seed failed: no terminal');
	if (!record.closeout) throw new Error('seed failed: no closeout journal');
	if (!hasPendingTerminalCloseout(record)) {
		throw new Error('seed failed: closeout not pending (fixture invariant)');
	}
	return { dir, cleanup, correlationId, generation, observer };
}

/**
 * Overwrite the authoritative coordination_state row payload of one record.
 * Injection goes through the store's own authoritative surface, not a bypass
 * of the schema: callers must keep the mutated record RecordSchema-valid. The
 * row's status column is rewritten with the payload (the read path binds the
 * two and refuses a mismatch).
 */
export function overwriteRecordPayload(
	dir: string,
	correlationId: string,
	next: BackgroundDelegationRecord,
): void {
	closeAllProjectDbs();
	const db = new Database(path.join(dir, '.swarm', 'swarm.db'));
	try {
		const res = db
			.query(
				`UPDATE coordination_state SET payload = ?, status = ? WHERE namespace = 'background.pending-delegation' AND entity_key = ?`,
			)
			.run(JSON.stringify(next), next.status, correlationId);
		if (res.changes !== 1) {
			throw new Error(`payload injection updated ${res.changes} rows`);
		}
	} finally {
		db.close();
	}
}

/** Number of coordination events appended so far (churn probe). */
export function countCoordinationEvents(dir: string): number {
	closeAllProjectDbs();
	const db = new Database(path.join(dir, '.swarm', 'swarm.db'), {
		readonly: true,
	});
	try {
		const row = db
			.query('SELECT COUNT(*) AS n FROM coordination_event')
			.get() as { n: number };
		return row.n;
	} finally {
		db.close();
	}
}

/**
 * Inject the orphaned-journal state: the record's terminal event no longer
 * matches the one its closeout journal was initialized for, leaving
 * `closeout.terminalEventId !== terminalResult.eventId`.
 *
 * Field forensics (59 of 82 churn records, 2026-12-09) found this shape in
 * long-lived stores. The live non-batch writer that produced it was the stale
 * sweep, which replaced an `ingestion_error` record's trusted terminal with a
 * stale terminal while carrying the old journal along; it now drops the
 * journal. (The verdict-lane supersession and the claim-first receipt
 * admission also replace a terminal, but only on batch-lane records, which
 * never enter the recovery set; they drop it too, as hygiene.) The retirement
 * must heal already-persisted orphans regardless of which writer made them.
 */
export function appendOrphanedTerminalVariant(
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
	overwriteRecordPayload(dir, correlationId, {
		...record,
		terminalResult: {
			...record.terminalResult,
			eventId: 'bgc1:z43-superseded-terminal-event',
		},
		updatedAt: record.updatedAt + 1000,
	});
}
