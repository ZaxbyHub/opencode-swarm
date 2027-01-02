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
		const realRename = fs.renameSync;
		const failSeal = spyOn(fs, 'renameSync').mockImplementation(((
			from: fs.PathLike,
			to: fs.PathLike,
		) => {
			if (String(to).includes('stage-b-evidence-heads'))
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
