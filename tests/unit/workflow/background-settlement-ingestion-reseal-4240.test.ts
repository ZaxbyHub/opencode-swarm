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
	readRegisteredIngestionOutcome,
	recordDelegationIngestionResult,
	recordPendingDelegation,
	updateCoderSettlement,
} from '../../../src/background/pending-delegations.js';
import { resolveHiveDataDir } from '../../../src/knowledge/hive-paths.js';
import { resetSwarmState } from '../../../src/state.js';
import { createSafeTestDir } from '../../helpers/safe-test-dir.js';
import { freezeClock, type Restore } from '../../helpers/test-clock.js';

let directory = '';
let cleanup = () => {};
let restoreClock: Restore;
beforeEach(() => {
	restoreClock = freezeClock({ fixedNow: Date.now() });
	resetSwarmState();
	({ dir: directory, cleanup } = createSafeTestDir('ingest-head-repair-'));
	fs.mkdirSync(path.join(directory, '.git'));
});
afterEach(() => {
	restoreClock();
	resetSwarmState();
	cleanup();
});

describe('ingestion re-seal recovery', () => {
	test('repairs consumed record when outcome registration was interrupted (R29)', async () => {
		const taskId = '9300.2';
		const correlationId = `ses-bg-${taskId}`;
		const input: RecordPendingInput = {
			correlationId,
			jobId: null,
			subagentSessionId: correlationId,
			parentSessionId: 'ses-parent',
			callID: 'call-ingest-retry',
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'astra_coder',
			planTaskId: taskId,
			evidenceTaskId: taskId,
			taskChangeContext: {
				declaredFiles: ['src/a.ts'],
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
		await recordPendingDelegation(directory, input);
		const eventId = buildBackgroundCompletionEventId({
			correlationId,
			jobId: null,
			status: 'completed',
			resultDigest: 'digest',
		});
		await claimTerminalResult(directory, correlationId, {
			eventId,
			status: 'completed',
			recordedAt: Date.now(),
			result: { chars: 1, truncated: false, digest: 'digest' },
		});
		await claimCoderSettlement(directory, correlationId, eventId);
		await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		const claim = await claimDelegationIngestion(directory, correlationId, {
			claimantId: eventId,
		});
		const token = claim?.record.ingestion?.claimToken;
		if (!token) throw new Error('missing ingestion claim');
		const realAppend = fs.appendFileSync;
		const interrupted = spyOn(fs, 'appendFileSync').mockImplementation(((
			file: fs.PathOrFileDescriptor,
			data: string | NodeJS.ArrayBufferView,
			...args: unknown[]
		) => {
			if (String(file).includes('stage-b-ingestion-results'))
				throw new Error('simulated outcome log interruption');
			return (realAppend as (...values: unknown[]) => void)(
				file,
				data,
				...args,
			);
		}) as typeof fs.appendFileSync);
		const first = await recordDelegationIngestionResult(
			directory,
			correlationId,
			token,
			true,
			{ outcome: 'accepted' },
		);
		interrupted.mockRestore();
		expect(first).toBeNull();
		const retry = await recordDelegationIngestionResult(
			directory,
			correlationId,
			token,
			true,
			{ outcome: 'accepted' },
		);
		expect(retry?.status).toBe('consumed');
		expect(readRegisteredIngestionOutcome(directory, retry!)).toBe('accepted');
	});

	test('recovers registered default accepted outcome and re-seals once', async () => {
		const taskId = '9300.3';
		const correlationId = `ses-bg-${taskId}`;
		const input: RecordPendingInput = {
			correlationId,
			jobId: null,
			subagentSessionId: correlationId,
			parentSessionId: 'ses-parent',
			callID: 'call-ingest-default-retry',
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'astra_coder',
			planTaskId: taskId,
			evidenceTaskId: taskId,
			taskChangeContext: {
				declaredFiles: ['src/a.ts'],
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
		await recordPendingDelegation(directory, input);
		const eventId = buildBackgroundCompletionEventId({
			correlationId,
			jobId: null,
			status: 'completed',
			resultDigest: 'digest-default',
		});
		await claimTerminalResult(directory, correlationId, {
			eventId,
			status: 'completed',
			recordedAt: Date.now(),
			result: { chars: 1, truncated: false, digest: 'digest-default' },
		});
		await claimCoderSettlement(directory, correlationId, eventId);
		await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		const claim = await claimDelegationIngestion(directory, correlationId, {
			claimantId: eventId,
		});
		const token = claim?.record.ingestion?.claimToken;
		if (!token) throw new Error('missing ingestion claim');
		const realAppend = fs.appendFileSync;
		const interrupted = spyOn(fs, 'appendFileSync').mockImplementation(
			(
				file: fs.PathOrFileDescriptor,
				data: string | NodeJS.ArrayBufferView,
				...args: unknown[]
			) => {
				if (String(file).includes('stage-b-ingestion-results')) {
					(realAppend as (...values: unknown[]) => void)(file, data, ...args);
					throw new Error('simulated post-registration interruption');
				}
				return (realAppend as (...values: unknown[]) => void)(
					file,
					data,
					...args,
				);
			},
		) as typeof fs.appendFileSync;
		const first = await recordDelegationIngestionResult(
			directory,
			correlationId,
			token,
			true,
		);
		interrupted.mockRestore();
		// The outcome is durable even though the caller observed an interruption.
		expect(first).toBeNull();
		const retry = await recordDelegationIngestionResult(
			directory,
			correlationId,
			token,
			true,
		);
		expect(retry?.status).toBe('consumed');
		expect(readRegisteredIngestionOutcome(directory, retry!)).toBe('accepted');
	});

	test('same accepted-token retry repairs a verified pre-ingestion head', async () => {
		const taskId = '9300.1';
		const correlationId = `ses-bg-${taskId}`;
		const input: RecordPendingInput = {
			correlationId,
			jobId: null,
			subagentSessionId: correlationId,
			parentSessionId: 'ses-parent',
			callID: 'call-ingest',
			normalizedAgent: 'coder',
			swarmPrefixedAgent: 'astra_coder',
			planTaskId: taskId,
			evidenceTaskId: taskId,
			taskChangeContext: {
				declaredFiles: ['src/a.ts'],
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
		await recordPendingDelegation(directory, input);
		const eventId = buildBackgroundCompletionEventId({
			correlationId,
			jobId: null,
			status: 'completed',
			resultDigest: 'digest',
		});
		await claimTerminalResult(directory, correlationId, {
			eventId,
			status: 'completed',
			recordedAt: Date.now(),
			result: { chars: 1, truncated: false, digest: 'digest' },
		});
		await claimCoderSettlement(directory, correlationId, eventId);
		await updateCoderSettlement(directory, correlationId, {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'ready' },
		});
		const ingestion = await claimDelegationIngestion(directory, correlationId, {
			claimantId: eventId,
		});
		const token = ingestion?.record.ingestion?.claimToken;
		if (!token) throw new Error('missing ingestion claim');
		const logPath = path.join(
			resolveHiveDataDir(),
			'stage-b-evidence-commit-log.jsonl',
		);
		const beforeLog = fs.existsSync(logPath)
			? fs.readFileSync(logPath, 'utf8')
			: '';
		const realRename = fs.renameSync;
		const failSeal = spyOn(fs, 'renameSync').mockImplementation(((
			from: fs.PathLike,
			to: fs.PathLike,
		) => {
			if (
				String(to).includes('stage-b-evidence-heads') &&
				String(from).includes('.stage')
			)
				throw new Error('simulated head commit failure');
			return realRename(from, to);
		}) as typeof fs.renameSync);
		const first = await recordDelegationIngestionResult(
			directory,
			correlationId,
			token,
			true,
			{ outcome: 'accepted' },
		);
		failSeal.mockRestore();
		expect(first).toBeNull();
		if (fs.existsSync(logPath)) {
			const lines = fs.readFileSync(logPath, 'utf8').split('\n');
			const headToken = lines
				.map((line) => {
					try {
						const entry = JSON.parse(line) as {
							kind?: string;
							serialized?: string;
						};
						if (entry.kind !== 'commit' || !entry.serialized) return null;
						return (
							JSON.parse(entry.serialized) as {
								binding?: { recordFamily?: string };
								transactionToken?: string;
							}
						).binding?.recordFamily === 'background-coder-settlement'
							? (JSON.parse(entry.serialized) as { transactionToken?: string })
									.transactionToken
							: null;
					} catch {
						return null;
					}
				})
				.find(Boolean);
			const preserved = lines
				.filter((line) => !line.includes(String(headToken)))
				.join('\n');
			fs.writeFileSync(
				logPath,
				`${beforeLog}${preserved ? `${preserved}\n` : ''}`,
			);
		}

		const retry = await recordDelegationIngestionResult(
			directory,
			correlationId,
			token,
			true,
			{ outcome: 'accepted' },
		);
		expect(retry?.status).toBe('consumed');
		expect(readRegisteredIngestionOutcome(directory, retry!)).toBe('accepted');
		const modifiedConsumed = {
			...retry!,
			ingestion: { ...retry!.ingestion!, outcome: 'rejected' as const },
		};
		expect(
			readRegisteredIngestionOutcome(directory, modifiedConsumed),
		).toBeNull();
		const retryWithModifiedOutcome = await recordDelegationIngestionResult(
			directory,
			correlationId,
			token,
			true,
			{ outcome: 'rejected' },
		);
		expect(retryWithModifiedOutcome).toBeNull();
		const confirmed = await recordDelegationIngestionResult(
			directory,
			correlationId,
			token,
			true,
			{ outcome: 'accepted' },
		);
		expect(confirmed?.ingestion?.outcome).toBe('accepted');
		expect(
			findLatestSettledBackgroundCoderSettlement(directory, taskId),
		).toMatchObject({
			status: 'ok',
			settlement: { correlationId, ingestionOutcome: 'accepted' },
		});
	});
});
