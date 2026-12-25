import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { closeProjectDb } from '../../../src/db/project-db.js';
import {
	commitDisplayedMembership,
	type ReceiptLedgerResult,
} from '../../../src/hooks/knowledge-receipt-ledger.js';
import { resetSwarmState } from '../../../src/state';
import {
	executePhaseComplete,
	phaseCompleteCommitInternals,
	phaseCompletePreflightInternals,
	phaseCompleteReceiptInternals,
} from '../../../src/tools/phase-complete';
import type { GateResult } from '../../../src/tools/phase-complete/gates/types';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { writeRetroBundle } from './_phase-complete-test-helpers';

const originalPreflight = { ...phaseCompletePreflightInternals };
const originalReceipts = { ...phaseCompleteReceiptInternals };
const originalCommit = { ...phaseCompleteCommitInternals };

function pass(): GateResult {
	return {
		blocked: false,
		agentsDispatched: [],
		agentsMissing: [],
		warnings: [],
	};
}

function unwrap<T>(result: ReceiptLedgerResult<T>): T {
	if (!result.ok) throw new Error(`${result.code}: ${result.detail}`);
	return result;
}

describe('phase snapshot final receipt lock (#4270)', () => {
	let directory: string;
	let cleanupDirectory: (() => void) | undefined;

	beforeEach(() => {
		resetSwarmState();
		const fixture = createSafeTestDir(
			'phase-snapshot-final-receipt-lock-4270-',
		);
		directory = fixture.dir;
		cleanupDirectory = fixture.cleanup;
		fs.mkdirSync(path.join(directory, '.swarm', 'evidence'), {
			recursive: true,
		});
		fs.mkdirSync(path.join(directory, '.opencode'), { recursive: true });
		fs.writeFileSync(
			path.join(directory, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({
				knowledge: { enabled: false },
				phase_complete: {
					enabled: true,
					required_agents: [],
					require_docs: false,
					policy: 'enforce',
				},
			}),
		);
		fs.writeFileSync(
			path.join(directory, '.swarm', 'plan.json'),
			JSON.stringify({
				schema_version: '1.0.0',
				title: 'Receipt lock phase transition',
				swarm: 'test-swarm',
				current_phase: 1,
				migration_status: 'migrated',
				phases: [
					{
						id: 1,
						name: 'Phase 1',
						status: 'in_progress',
						tasks: [],
					},
				],
			}),
		);
		writeRetroBundle(directory, 1, 'pass');
		Object.assign(phaseCompletePreflightInternals, originalPreflight);
		Object.assign(phaseCompleteReceiptInternals, originalReceipts);
		Object.assign(phaseCompleteCommitInternals, originalCommit);
	});

	afterEach(() => {
		Object.assign(phaseCompletePreflightInternals, originalPreflight);
		Object.assign(phaseCompleteReceiptInternals, originalReceipts);
		Object.assign(phaseCompleteCommitInternals, originalCommit);
		resetSwarmState();
		closeProjectDb(directory);
		cleanupDirectory?.();
		cleanupDirectory = undefined;
	});

	test('holds receipt correctness lock after preCommitCheck and through the managed plan write', async () => {
		phaseCompletePreflightInternals.runCompletionVerifyGate = async () =>
			pass();
		phaseCompletePreflightInternals.runDriftGate = async () => pass();
		phaseCompletePreflightInternals.runFinalReviewGate = async () => pass();
		phaseCompletePreflightInternals.runHallucinationGate = async () => pass();
		phaseCompletePreflightInternals.runMutationGate = async () => pass();
		phaseCompletePreflightInternals.runPhaseCouncilGate = async () => pass();
		phaseCompletePreflightInternals.runArchitectureSupervisorGate = async () =>
			pass();
		phaseCompletePreflightInternals.runFinalCouncilGate = async () => pass();

		const receiptLock = path.join(
			directory,
			'.swarm',
			'knowledge-receipts-v2.lock',
		);
		let lockHeldAfterPreCommit = false;
		let lockHeldAfterManagedSave = false;
		let writerFinishedBeforeManagedSave = false;
		let managedSaveReturned = false;
		let competingWriter:
			| Promise<Awaited<ReturnType<typeof commitDisplayedMembership>>>
			| undefined;

		phaseCompleteCommitInternals.savePlan = async (root, plan, options) => {
			const check = options?.preCommitCheck;
			let startedCompetitor = false;
			const guardedOptions = options
				? {
						...options,
						preCommitCheck: () => {
							check?.();
							if (startedCompetitor || !options.completedPhaseIds?.includes(1))
								return;
							startedCompetitor = true;
							lockHeldAfterPreCommit = fs.existsSync(receiptLock);
							competingWriter = commitDisplayedMembership(root, {
								trace_id: 'concurrent-receipt-trace',
								session_id: 'concurrent-receipt-session',
								phase: 'concurrent-receipt-phase',
								entries: [
									{ entry_id: 'concurrent-receipt-entry', critical: true },
								],
							});
							void competingWriter.then(
								() => {
									if (!managedSaveReturned)
										writerFinishedBeforeManagedSave = true;
								},
								() => undefined,
							);
						},
					}
				: options;
			const result = await originalCommit.savePlan(root, plan, guardedOptions);
			if (startedCompetitor) {
				lockHeldAfterManagedSave = fs.existsSync(receiptLock);
				managedSaveReturned = true;
			}
			return result;
		};

		let writerResult:
			| Awaited<ReturnType<typeof commitDisplayedMembership>>
			| undefined;
		try {
			const result = JSON.parse(
				await executePhaseComplete(
					{ phase: 1, sessionID: 'final-receipt-lock-session' },
					directory,
				),
			);
			expect(result.success).toBe(true);
			expect(lockHeldAfterPreCommit).toBe(true);
			expect(lockHeldAfterManagedSave).toBe(true);
			expect(writerFinishedBeforeManagedSave).toBe(false);
		} finally {
			if (competingWriter) writerResult = await competingWriter;
		}
		if (!writerResult)
			throw new Error('competing receipt writer did not start');
		unwrap(writerResult);
	});
});
