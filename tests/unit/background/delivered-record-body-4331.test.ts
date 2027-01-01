/**
 * Issue #4331 part B: a delivered notice no longer keeps its record full, but
 * two readers still need the record body for some time: the sounding-board proof
 * of a manual retry approval, and the repair of a coder round that was settled wrongly.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	test,
} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	type BackgroundDelegationRecord,
	buildBackgroundCompletionEventId,
	claimCoderSettlement,
	claimDelegationIngestion,
	claimTerminalResult,
	commitPreparedBackgroundAdvisoryOffers,
	compactBackgroundDelegations,
	findByCorrelationId,
	preparePendingBackgroundAdvisories,
	putPendingBackgroundAdvisory,
	type RecordPendingInput,
	recordDelegationIngestionResult,
	recordPendingDelegation,
	STALE_TERMINAL_ADVISORY_TTL_MS,
	sweepStaleDelegations,
	updateCoderSettlement,
} from '../../../src/background/pending-delegations';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const PARENT = 'parent';
const TEXT = 'VERDICT: APPROVED';

describe('record body after delivery (#4331)', () => {
	let directory = '';
	let cleanup = (): void => {};
	let clock = Date.UTC(2030, 0, 1);

	function advance(milliseconds: number): void {
		clock += milliseconds;
		setSystemTime(new Date(clock));
	}

	beforeEach(() => {
		advance(1);
		const safe = createSafeTestDir('delivered-body-4331-');
		directory = safe.dir;
		cleanup = safe.cleanup;
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	});

	afterEach(() => {
		setSystemTime();
		cleanup();
	});

	/** Finish a delegation, offer its notice twice, then compact the store. */
	async function deliverAndCompact(
		agent: string,
		status: 'completed' | 'stale',
		extra: Partial<RecordPendingInput> = {},
		settle: (eventId: string) => Promise<void> = async () => {},
	): Promise<BackgroundDelegationRecord> {
		await recordPendingDelegation(directory, {
			correlationId: agent,
			jobId: null,
			subagentSessionId: agent,
			parentSessionId: PARENT,
			callID: `call-${agent}`,
			normalizedAgent: agent,
			swarmPrefixedAgent: agent,
			planTaskId: null,
			evidenceTaskId: null,
			batchId: 'batch',
			...extra,
		});
		advance(1);
		if (status === 'stale') {
			advance(1);
			expect(await sweepStaleDelegations(directory, 1)).toBe(1);
		} else {
			await claimTerminalResult(directory, agent, {
				eventId: buildBackgroundCompletionEventId({
					correlationId: agent,
					jobId: null,
					status,
					resultDigest: TEXT,
				}),
				status,
				recordedAt: clock,
				result: {
					text: TEXT,
					chars: TEXT.length,
					truncated: false,
					digest: TEXT,
				},
			});
		}
		const eventId = findByCorrelationId(directory, agent)?.terminalResult
			?.eventId;
		if (!eventId) throw new Error(`${agent} has no terminal result`);
		await settle(eventId);
		advance(1);
		await putPendingBackgroundAdvisory(directory, agent, {
			eventId,
			parentSessionId: PARENT,
			message: `${agent} finished`,
		});
		for (const preparationId of ['one', 'two']) {
			advance(1);
			await preparePendingBackgroundAdvisories(directory, PARENT, {
				preparationId,
			});
			await commitPreparedBackgroundAdvisoryOffers(
				directory,
				PARENT,
				preparationId,
				[eventId],
			);
		}
		return compacted(agent);
	}

	async function settleCoder(eventId: string): Promise<void> {
		advance(1);
		await claimCoderSettlement(directory, 'coder', eventId);
		advance(1);
		await updateCoderSettlement(directory, 'coder', {
			operationId: eventId,
			state: 'settled',
			observedFiles: [],
			outcome: { kind: 'shared-root', result: 'unchanged' },
		});
		advance(1);
		const claim = await claimDelegationIngestion(directory, 'coder', {
			claimantId: 'test',
		});
		const token = claim?.record.ingestion?.claimToken;
		if (!token) return; // only a completed round is ingested
		advance(1);
		await recordDelegationIngestionResult(directory, 'coder', token, true, {
			outcome: 'accepted',
		});
	}

	async function compacted(agent: string): Promise<BackgroundDelegationRecord> {
		const outcome = await compactBackgroundDelegations(directory, {
			force: true,
		});
		expect(outcome.status).toBe('compacted');
		const record = findByCorrelationId(directory, agent);
		if (!record) throw new Error(`${agent} is missing`);
		expect(record.advisoryInbox?.state).toBe('delivered');
		return record;
	}

	test('an ordinary delivered record gives up its text', async () => {
		const record = await deliverAndCompact('explorer', 'completed');
		expect(record.terminalResult?.result.text).toBeUndefined();
	});

	test.each([
		null,
		'1.1',
	])('a sounding board (task %p) keeps its verdict text for 7 days', async (planTaskId) => {
		const record = await deliverAndCompact(
			'critic_sounding_board',
			'completed',
			{ planTaskId, evidenceTaskId: planTaskId },
		);
		expect(record.terminalResult?.result.text).toBe(TEXT);

		advance(STALE_TERMINAL_ADVISORY_TTL_MS);
		await recordPendingDelegation(directory, {
			correlationId: 'later',
			jobId: null,
			subagentSessionId: 'later',
			parentSessionId: PARENT,
			callID: 'call-later',
			normalizedAgent: 'explorer',
			swarmPrefixedAgent: 'explorer',
			planTaskId: null,
			evidenceTaskId: null,
		});
		const old = await compacted('critic_sounding_board');
		expect(old.terminalResult?.result.text).toBeUndefined();
	});

	test.each([
		'coder',
		'critic_sounding_board',
	])('a stale %s without a later reader gives up its body', async (agent) => {
		const record = await deliverAndCompact(agent, 'stale');
		expect(record.terminalResult).toBeDefined();
		expect(record.terminalResult?.result.error).toBeUndefined();
	});

	test.each([
		['completed', 'consumed'],
		['stale', 'stale'],
	] as const)('a %s coder (then %s) keeps its change context', async (status, settled) => {
		const record = await deliverAndCompact(
			'coder',
			status,
			{
				planTaskId: '1.1',
				evidenceTaskId: '1.1',
				taskChangeContext: {
					baseline: {
						directory,
						gitHead: null,
						dirtyHash: null,
						prHeadSha: null,
						scope: null,
					},
					declaredFiles: ['src/feature.ts'],
				},
			},
			settleCoder,
		);
		// An unsettled record would stay full as an active owner instead.
		expect(record.status).toBe(settled);
		expect(record.taskChangeContext?.declaredFiles).toEqual(['src/feature.ts']);
	});
});
