/**
 * Stale-terminal parent advisory enrichment (2026-12-03 consumer field
 * incident, session 4cf2e1b2).
 *
 * Field arc this pins: the age-sweep terminalized a still-running 3.22 coder
 * (and a 3.21 test_engineer that had abandoned mid-work) and the parent
 * advisory said only "coder task 3.22 failed." / "test_engineer task 3.21
 * failed." — no reason, no remedy. The architect could not distinguish a real
 * failure from a liveness flip and had no recovery pointer. The #4014
 * reason+remedy enrichment only covered the freshness pre-flip arm; this test
 * pins the sweep-terminal arm: the advisory names the liveness reason stored
 * in the typed terminal and the re-dispatch remedy.
 *
 * Falsification: with the pre-fix one-word outcome these assertions fail (the
 * message was exactly "reviewer task 1.1 failed.").
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	findByCorrelationId,
	recordPendingDelegation,
	sweepStaleDelegations,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { seedStageAPassed } from '../../helpers/task-workflow-evidence';

const PARENT = 'ses_staleadv_parent_0000000000000001';
// Deterministic fixture instant (test-clock discipline: no bare Date.now()).
const FIXTURE_NOW = 1_800_000_000_000;

describe('stale-terminal parent advisory (2026-12-03 field incident)', () => {
	let directory: string;
	let cleanup: () => void;

	beforeEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		({ dir: directory, cleanup } = createSafeTestDir('stale-advisory-'));
	});

	afterEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		cleanup();
	});

	async function seedGateRecord(
		taskId: string,
		childSessionId: string,
	): Promise<void> {
		const parent = ensureAgentSession(PARENT, 'architect', directory);
		parent.taskWorkflowStates.set(taskId, 'coder_delegated');
		const generation = await seedStageAPassed(directory, taskId);
		await recordPendingDelegation(directory, {
			correlationId: childSessionId,
			jobId: `job-${childSessionId}`,
			subagentSessionId: childSessionId,
			parentSessionId: PARENT,
			callID: `call-${childSessionId}`,
			normalizedAgent: 'reviewer',
			swarmPrefixedAgent: 'reviewer',
			planTaskId: taskId,
			evidenceTaskId: taskId,
			workflowGeneration: generation,
			workspace: captureWorkspaceSnapshot(directory),
		});
	}

	test('a sweep-flipped stale terminal publishes reason + remedy, not the bare "failed."', async () => {
		await seedGateRecord('1.1', 'ses_staleadv_child_00000000001');
		// Age the record past a 5 ms sweep timeout with no child activity.
		await Bun.sleep(10);
		const swept = await sweepStaleDelegations(directory, 5);
		expect(swept).toBe(1);
		const staleRecord = await findByCorrelationId(
			directory,
			'ses_staleadv_child_00000000001',
		);
		expect(staleRecord?.status).toBe('stale');
		expect(staleRecord?.terminalResult?.status).toBe('stale');

		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		const reconciled = await observer.reconcilePending(staleRecord!);
		expect(reconciled).toBe(false);

		const after = await findByCorrelationId(
			directory,
			'ses_staleadv_child_00000000001',
		);
		const message = after?.advisoryInbox?.message ?? '';
		expect(message).toContain('reviewer task 1.1');
		expect(message).toContain('stale — result not recorded');
		expect(message).toContain(
			'lane presumed stale after 5ms without a terminal event',
		);
		expect(message).toContain('Remedy: re-dispatch the gate');
		// The historical one-word outcome is gone for stale terminals.
		expect(message).not.toMatch(/task 1\.1 failed\.$/);
	});

	test('a genuine error terminal keeps the historical "failed." label', async () => {		await seedGateRecord('1.2', 'ses_staleadv_child_00000000002');
		// Flip the record to error with a typed terminal via the generic
		// transition writer, then reconcile — the advisory must keep the
		// one-word outcome (only 'stale' is enriched).
		const { appendDelegationTransition } = await import(
			'../../../src/background/pending-delegations'
		);
		await appendDelegationTransition(
			directory,
			'ses_staleadv_child_00000000002',
			{
				status: 'error',
				terminalResult: {
					eventId: 'bgc1:error-terminal-manual-000000000000000000',
					status: 'error',
					recordedAt: FIXTURE_NOW,
					result: {
						error: 'child crashed',
						chars: 13,
						truncated: false,
						digest: 'a'.repeat(64),
					},
				},
			},
		);
		const errored = await findByCorrelationId(
			directory,
			'ses_staleadv_child_00000000002',
		);
		expect(errored?.status).toBe('error');

		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.reconcilePending(errored!);

		const after = await findByCorrelationId(
			directory,
			'ses_staleadv_child_00000000002',
		);
		const message = after?.advisoryInbox?.message ?? '';
		expect(message).toContain('reviewer task 1.2 failed.');
		expect(message).not.toContain('Remedy:');
	});

	test('a stale terminal with an UNRELATED prior-result error quotes the generic liveness reason', async () => {
		// Cubic review on #4032: the sweep only writes the liveness reason into
		// result.error when the record had NO prior result — a swept record
		// that already carried a result keeps its ORIGINAL error, and quoting
		// that unrelated error as the staleness cause would mislead the
		// parent. The advisory must fall back to the generic reason.
		await seedGateRecord('1.3', 'ses_staleadv_child_00000000003');
		const { appendDelegationTransition } = await import(
			'../../../src/background/pending-delegations'
		);
		await appendDelegationTransition(
			directory,
			'ses_staleadv_child_00000000003',
			{
				status: 'stale',
				terminalResult: {
					eventId: 'bgc1:stale-terminal-manual-00000000000000000',
					status: 'stale',
					recordedAt: FIXTURE_NOW,
					result: {
						// A prior partial-transcript preview — NOT the sweep's
						// liveness reason.
						error: 'partial transcript preview: model output cut off',
						chars: 41,
						truncated: false,
						digest: 'b'.repeat(64),
						workflowLaneFailureClass: 'liveness',
					},
				},
			},
		);
		const staleRecord = await findByCorrelationId(
			directory,
			'ses_staleadv_child_00000000003',
		);
		expect(staleRecord?.status).toBe('stale');

		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});
		await observer.reconcilePending(staleRecord!);

		const after = await findByCorrelationId(
			directory,
			'ses_staleadv_child_00000000003',
		);
		const message = after?.advisoryInbox?.message ?? '';
		expect(message).toContain('stale — result not recorded');
		expect(message).toContain(
			'(lane presumed stale without a terminal event)',
		);
		expect(message).toContain('Remedy: re-dispatch the gate');
		// The unrelated prior-result error is NOT quoted as the reason.
		expect(message).not.toContain('partial transcript preview');
	});
});
