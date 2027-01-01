import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	buildBackgroundCompletionEventId,
	claimCoderSettlement,
	claimDelegationIngestion,
	claimTerminalResult,
	findLatestSettledBackgroundCoderSettlement,
	type RecordPendingInput,
	recordDelegationIngestionResult,
	recordPendingDelegation,
	updateCoderSettlement,
} from '../../../src/background/pending-delegations';
import { resolveHiveDataDir } from '../../../src/knowledge/hive-paths';
import { resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';
import { freezeClock, type Restore } from '../../helpers/test-clock.js';

let directory = '';
let cleanupProject = (): void => {};
let restoreClock: Restore;

beforeEach(() => {
	restoreClock = freezeClock({ fixedNow: Date.now() });
	resetSwarmState();
	({ dir: directory, cleanup: cleanupProject } = createSafeTestDir(
		'bg-settlement-head-',
	));
	// Make the fixture an explicit project root so the runtime-state containment
	// guard (assertProjectRoot) accepts writes even when an ancestor of the system
	// carries a .swarm/ folder (e.g. a developer home). See isolated-test-env docs.
	fs.mkdirSync(path.join(directory, '.git'));
});

afterEach(() => {
	restoreClock();
	resetSwarmState();
	cleanupProject();
});

async function seedClaimedBackgroundRound(taskId: string): Promise<{
	correlationId: string;
	eventId: string;
}> {
	const correlationId = `ses-bg-${taskId}`;
	const input: RecordPendingInput = {
		correlationId,
		jobId: null,
		subagentSessionId: correlationId,
		parentSessionId: 'ses-arch-bg',
		callID: `call-bg-${taskId}`,
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'astra_coder',
		planTaskId: taskId,
		evidenceTaskId: taskId,
		taskChangeContext: {
			declaredFiles: ['src/credit.ts'],
			baseline: {
				directory,
				gitHead: 'b8c8890c1dbe828089be9f378e418950fcdd5c91',
				dirtyHash: 'clean',
				changedFiles: [],
				prHeadSha: null,
				scope: taskId,
			},
			workflowGeneration: 0,
		},
	};
	const recorded = await recordPendingDelegation(directory, input);
	expect(recorded).not.toBeNull();
	const eventId = buildBackgroundCompletionEventId({
		correlationId,
		jobId: null,
		status: 'completed',
		resultDigest: 'digest',
	});
	const terminal = await claimTerminalResult(directory, correlationId, {
		eventId,
		status: 'completed',
		recordedAt: Date.now(),
		result: { chars: 14, truncated: false, digest: 'digest' },
	});
	expect(terminal).not.toBeNull();
	const claim = await claimCoderSettlement(directory, correlationId, eventId);
	expect(claim?.disposition).toBe('claimed');
	return { correlationId, eventId };
}

async function seedSettledBackgroundRound(taskId: string): Promise<void> {
	const { correlationId, eventId } = await seedClaimedBackgroundRound(taskId);
	const settled = await updateCoderSettlement(directory, correlationId, {
		operationId: eventId,
		state: 'settled',
		observedFiles: [],
		outcome: { kind: 'shared-root', result: 'ready' },
	});
	expect(settled?.coderSettlement?.state).toBe('settled');
	const ingestion = await claimDelegationIngestion(directory, correlationId, {
		claimantId: eventId,
	});
	const claimToken = ingestion?.record.ingestion?.claimToken;
	if (!claimToken) throw new Error('test setup failed to claim ingestion');
	const consumed = await recordDelegationIngestionResult(
		directory,
		correlationId,
		claimToken,
		true,
		{ outcome: 'accepted' },
	);
	expect(consumed?.status).toBe('consumed');
}

function findSettlementHead(): string {
	const headDir = path.join(resolveHiveDataDir(), 'stage-b-evidence-heads');
	for (const name of fs.readdirSync(headDir)) {
		if (!name.endsWith('.json')) continue;
		const file = path.join(headDir, name);
		const head = JSON.parse(fs.readFileSync(file, 'utf8')) as {
			binding?: { projectRoot?: string; recordFamily?: string };
		};
		if (
			head.binding?.projectRoot === fs.realpathSync(directory) &&
			head.binding.recordFamily === 'background-coder-settlement'
		) {
			return file;
		}
	}
	throw new Error('settlement head not found');
}

describe('background settlement head rejection (FC-1)', () => {
	test('a tampered authenticated head cannot justify settlement recovery', async () => {
		await seedSettledBackgroundRound('4240.1');

		const baseline = findLatestSettledBackgroundCoderSettlement(
			directory,
			'4240.1',
		);
		expect(baseline.status).toBe('ok');
		if (baseline.status !== 'ok') throw new Error('unexpected uncertain read');
		expect(baseline.settlement).not.toBeNull();

		// Previous code trusted settled record fields without verifying this head.
		fs.writeFileSync(findSettlementHead(), Buffer.from('{"tampered":true}'));

		const rejected = findLatestSettledBackgroundCoderSettlement(
			directory,
			'4240.1',
		);
		expect(rejected).toEqual({ status: 'ok', settlement: null });
	});

	test('R7: a crash between append and seal is recovered by a marker-proven retry', async () => {
		const taskId = '4240.2';
		const { correlationId, eventId } = await seedClaimedBackgroundRound(taskId);
		// Make the head seal throw so the record is appended but the seal never
		// lands — the true crash window. The seal-intent marker (written before
		// appendRecord) persists, proving the interrupted trusted transition.
		const realRename = fs.renameSync;
		const spy = spyOn(fs, 'renameSync').mockImplementation(((
			from: fs.PathLike,
			to: fs.PathLike,
		) => {
			if (String(to).includes('stage-b-evidence-heads'))
				throw new Error('simulated seal crash');
			return realRename(from, to);
		}) as typeof fs.renameSync);
		const crashed = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		spy.mockRestore();
		// The seal failure surfaces as a null result; the record is appended.
		expect(crashed).toBeNull();
		// A retry with the persisted marker re-seals the head.
		const retried = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		expect(retried?.coderSettlement?.state).toBe('settled');
		expect(findSettlementHead()).toBeTruthy();
		const settled = findLatestSettledBackgroundCoderSettlement(
			directory,
			taskId,
		);
		expect(settled.status).toBe('ok');
		expect(settled.settlement?.correlationId).toBe(correlationId);
	});

	test('R16: a headless terminal record without a seal-intent marker fails closed', async () => {
		const taskId = '4240.3';
		const correlationId = `ses-bg-${taskId}`;
		// A completed settle+ingestion consumes the seal-intent marker to a
		// 'sealed' tombstone after the seal, so no live 'intent' remains.
		await seedSettledBackgroundRound(taskId);
		// Lose the head afterwards; the tombstone proves the seal already landed.
		fs.unlinkSync(findSettlementHead());
		const eventId = buildBackgroundCompletionEventId({
			correlationId,
			jobId: null,
			status: 'completed',
			resultDigest: 'digest',
		});
		const retried = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		// The retry returns the record but mints NO authority: the head stays absent.
		expect(retried?.coderSettlement?.state).toBe('settled');
		expect(() => findSettlementHead()).toThrow();
		expect(
			findLatestSettledBackgroundCoderSettlement(directory, taskId),
		).toEqual({ status: 'ok', settlement: null });
	});

	test('R17: a marker consumed by a successful re-seal cannot re-authorize a later headless retry', async () => {
		const taskId = '4240.4';
		const { correlationId, eventId } = await seedClaimedBackgroundRound(taskId);
		// Crash the seal so the record is appended with a live 'intent' marker.
		const realRename = fs.renameSync;
		const spy = spyOn(fs, 'renameSync').mockImplementation(((
			from: fs.PathLike,
			to: fs.PathLike,
		) => {
			if (String(to).includes('stage-b-evidence-heads'))
				throw new Error('simulated seal crash');
			return realRename(from, to);
		}) as typeof fs.renameSync);
		const crashed = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		spy.mockRestore();
		expect(crashed).toBeNull();
		// The retry re-seals and consumes the marker to a 'sealed' tombstone.
		const resealed = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		expect(resealed?.coderSettlement?.state).toBe('settled');
		expect(findSettlementHead()).toBeTruthy();
		// Lose the head AGAIN after the successful re-seal. The tombstone now
		// proves the seal already landed, so a further retry must NOT re-seal.
		fs.unlinkSync(findSettlementHead());
		const retried = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		expect(retried?.coderSettlement?.state).toBe('settled');
		expect(() => findSettlementHead()).toThrow();
		expect(
			findLatestSettledBackgroundCoderSettlement(directory, taskId),
		).toEqual({ status: 'ok', settlement: null });
	});
});
