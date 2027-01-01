import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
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

// The durable seal log (#4240 R18) for this fixture's project root.
function settlementSealLogFile(): string {
	const rootTag = createHash('sha256')
		.update(fs.realpathSync(directory))
		.digest('hex')
		.slice(0, 16);
	return path.join(
		resolveHiveDataDir(),
		'stage-b-settlement-seal-log',
		`${rootTag}.jsonl`,
	);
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

	test('R16: a headless terminal record with no seal proof fails closed', async () => {
		const taskId = '4240.3';
		const correlationId = `ses-bg-${taskId}`;
		// A completed settle+ingestion consumes the seal-intent marker to a
		// 'sealed' tombstone and writes a seal-log entry.
		await seedSettledBackgroundRound(taskId);
		// Remove the head AND the seal log so the record is genuinely headless with
		// no durable evidence of an intended seal. The 'sealed' tombstone is not a
		// live 'intent', so neither proof path applies.
		fs.unlinkSync(findSettlementHead());
		fs.unlinkSync(settlementSealLogFile());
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

	test('R17: a crash between append and seal is recovered by the live intent marker', async () => {
		const taskId = '4240.4';
		const { correlationId, eventId } = await seedClaimedBackgroundRound(taskId);
		// Crash the seal at its rename step so the record is appended but the head
		// never lands. The seal-log entry (written before the rename) and the live
		// 'intent' marker both prove the interrupted transition.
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
		// The retry re-seals via the live 'intent' marker and consumes it.
		const resealed = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		expect(resealed?.coderSettlement?.state).toBe('settled');
		expect(findSettlementHead()).toBeTruthy();
		const settled = findLatestSettledBackgroundCoderSettlement(
			directory,
			taskId,
		);
		expect(settled.status).toBe('ok');
		expect(settled.settlement?.correlationId).toBe(correlationId);
	});

	test('R18: a seal-log entry recovers a head lost after a successful seal', async () => {
		const taskId = '4240.5';
		const correlationId = `ses-bg-${taskId}`;
		// A completed settle writes the seal-log entry and the head.
		await seedSettledBackgroundRound(taskId);
		// Lose the head. The seal-log entry — written before the head rename — is
		// still durable, so the retry re-seals instead of failing closed.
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
		expect(retried?.coderSettlement?.state).toBe('settled');
		expect(findSettlementHead()).toBeTruthy();
		const settled = findLatestSettledBackgroundCoderSettlement(
			directory,
			taskId,
		);
		expect(settled.status).toBe('ok');
		expect(settled.settlement?.correlationId).toBe(correlationId);
	});

	test('R19: an older logged authority cannot authorize recovery after a newer seal', async () => {
		const taskId = '4240.6';
		const correlationId = `ses-bg-${taskId}`;
		// Settle+ingest logs the settle and ingest authorities; the latest is the
		// ingest authority. Append a NEWER distinct entry to move the freshness
		// boundary past the record's current authority.
		await seedSettledBackgroundRound(taskId);
		fs.appendFileSync(
			settlementSealLogFile(),
			`${JSON.stringify({
				correlationId,
				digest: 'newer-authority-digest',
				sealedAtMs: Date.now(),
			})}\n`,
		);
		// Lose the head. The record's authority is now OLDER than the latest log
		// entry, so the retry must NOT authenticate it (no replay of the older
		// settlement).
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
		expect(retried?.coderSettlement?.state).toBe('settled');
		expect(() => findSettlementHead()).toThrow();
		expect(
			findLatestSettledBackgroundCoderSettlement(directory, taskId),
		).toEqual({ status: 'ok', settlement: null });
	});

	test('R20: a live intent with no seal log recovers (intent-only path)', async () => {
		const taskId = '4240.7';
		const { correlationId, eventId } = await seedClaimedBackgroundRound(taskId);
		// Crash the seal at the seal-log append so the record is appended with a
		// live 'intent' marker but NO seal-log entry — isolating the intent-only
		// recovery path (the log branch cannot carry it).
		const realAppend = fs.appendFileSync;
		const spy = spyOn(fs, 'appendFileSync').mockImplementation(((
			file: fs.PathLike,
			data: string,
			options?: unknown,
		) => {
			if (String(file).includes('stage-b-settlement-seal-log'))
				throw new Error('simulated seal-log crash');
			return realAppend(file, data, options as never);
		}) as typeof fs.appendFileSync);
		const crashed = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		spy.mockRestore();
		expect(crashed).toBeNull();
		// No seal log exists; only the intent marker proves the transition.
		expect(fs.existsSync(settlementSealLogFile())).toBe(false);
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

	test('R20 negative: a live intent with a mismatched operationId fails closed', async () => {
		const taskId = '4240.8';
		const { correlationId, eventId } = await seedClaimedBackgroundRound(taskId);
		// Crash the seal at the seal-log append: live 'intent' marker, NO seal log,
		// no head — so only the intent branch could carry recovery.
		const realAppend = fs.appendFileSync;
		const spy = spyOn(fs, 'appendFileSync').mockImplementation(((
			file: fs.PathLike,
			data: string,
			options?: unknown,
		) => {
			if (String(file).includes('stage-b-settlement-seal-log'))
				throw new Error('simulated seal-log crash');
			return realAppend(file, data, options as never);
		}) as typeof fs.appendFileSync);
		const crashed = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		spy.mockRestore();
		expect(crashed).toBeNull();
		expect(fs.existsSync(settlementSealLogFile())).toBe(false);
		// Corrupt the marker's operationId so it no longer matches the record.
		const markerDir = path.join(
			resolveHiveDataDir(),
			'stage-b-settlement-seal-intent',
		);
		const markerFile = fs
			.readdirSync(markerDir)
			.map((name) => path.join(markerDir, name))
			.find((file) => fs.readFileSync(file, 'utf8').includes(correlationId))!;
		const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8')) as {
			operationId: string;
		};
		marker.operationId = 'a-mismatched-operation-id';
		fs.writeFileSync(markerFile, `${JSON.stringify(marker)}\n`);
		// Retry: the live intent's operationId does not match and there is no seal
		// log, so the retry must NOT re-seal.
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

	test('R19b: a surviving intent cannot re-authorize after a later seal and rollback', async () => {
		const taskId = '4240.9';
		const { correlationId, eventId } = await seedClaimedBackgroundRound(taskId);
		// Clean settle: logs the settle authority, commits the head, consumes the
		// marker to 'sealed'.
		const settled = await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		expect(settled?.coderSettlement?.state).toBe('settled');
		// Simulate a crash between the head commit and marker consumption: reset
		// the marker to a live 'intent'.
		const markerDir = path.join(
			resolveHiveDataDir(),
			'stage-b-settlement-seal-intent',
		);
		const markerFile = fs
			.readdirSync(markerDir)
			.map((name) => path.join(markerDir, name))
			.find((file) => fs.readFileSync(file, 'utf8').includes(correlationId))!;
		const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8')) as {
			state: string;
			operationId: string;
		};
		marker.state = 'intent';
		fs.writeFileSync(markerFile, `${JSON.stringify(marker)}\n`);
		// A later ingestion seal logs a NEWER authority, shifting the freshness
		// boundary past this record's authority.
		fs.appendFileSync(
			settlementSealLogFile(),
			`${JSON.stringify({
				correlationId,
				digest: 'newer-authority-digest',
				sealedAtMs: Date.now(),
			})}\n`,
		);
		// Lose the head; the record's authority is now older than the latest log
		// entry AND a live intent survives. The retry must NOT re-seal it.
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
