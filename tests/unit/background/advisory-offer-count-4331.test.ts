/**
 * Issue #4331 part B — the offers of a background advisory in the store:
 * one lease counts once, writes in one millisecond are kept, and the count
 * survives the move of an expired slot to the closeout list.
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
	acknowledgeObservedBackgroundAdvisories,
	BACKGROUND_DELEGATIONS_FILE,
	buildBackgroundCompletionEventId,
	claimTerminalResult,
	commitPreparedBackgroundAdvisoryOffers,
	expireStaleTerminalAdvisories,
	findByCorrelationId,
	LEGACY_CODER_SETTLEMENT_PENDING_ADVISORY_MARKER,
	preparePendingBackgroundAdvisories,
	putPendingBackgroundAdvisory,
	putTerminalCloseoutAdvisory,
	recordPendingDelegation,
	releasePreparedBackgroundAdvisories,
	replacePendingBackgroundAdvisory,
	STALE_TERMINAL_ADVISORY_TTL_MS,
} from '../../../src/background/pending-delegations';
import { withEvidenceLock } from '../../../src/evidence/lock';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const PARENT = 'parent';
const LANE = 'lane';
const MESSAGE = `explorer lane: ${LEGACY_CODER_SETTLEMENT_PENDING_ADVISORY_MARKER}`;
const EVENT_ID = buildBackgroundCompletionEventId({
	correlationId: LANE,
	jobId: null,
	status: 'completed',
	resultDigest: 'done',
});

describe('advisory offer count (#4331)', () => {
	let directory = '';
	let cleanup = (): void => {};
	let clock = Date.UTC(2030, 0, 1);

	/** The clock is frozen between calls: every write shares one millisecond. */
	function advance(milliseconds: number): void {
		clock += milliseconds;
		setSystemTime(new Date(clock));
	}

	beforeEach(async () => {
		advance(1);
		const safe = createSafeTestDir('advisory-offers-4331-');
		directory = safe.dir;
		cleanup = safe.cleanup;
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
		await recordPendingDelegation(directory, {
			correlationId: LANE,
			jobId: null,
			subagentSessionId: LANE,
			parentSessionId: PARENT,
			callID: 'call',
			normalizedAgent: 'explorer',
			swarmPrefixedAgent: 'explorer',
			planTaskId: null,
			evidenceTaskId: null,
			// A batch lane has no closeout re-drive that would hold the slot.
			batchId: 'batch',
		});
		advance(1);
		await claimTerminalResult(directory, LANE, {
			eventId: EVENT_ID,
			status: 'completed',
			recordedAt: clock,
			result: { text: 'done', chars: 4, truncated: false, digest: 'done' },
		});
		advance(1);
		await putPendingBackgroundAdvisory(directory, LANE, {
			eventId: EVENT_ID,
			parentSessionId: PARENT,
			message: MESSAGE,
		});
		advance(1);
	});

	afterEach(() => {
		setSystemTime();
		cleanup();
	});

	const inbox = () => findByCorrelationId(directory, LANE)?.advisoryInbox;
	const prepare = (preparationId: string) =>
		preparePendingBackgroundAdvisories(directory, PARENT, { preparationId });
	const commit = (preparationId: string) =>
		commitPreparedBackgroundAdvisoryOffers(directory, PARENT, preparationId, [
			EVENT_ID,
		]);

	test('two offers in one millisecond are both stored and deliver the notice', async () => {
		expect(await prepare('one')).toHaveLength(1);
		expect(await commit('one')).toBe(true);
		expect(inbox()).toMatchObject({ state: 'pending', deliveredAt: clock });
		expect(inbox()?.preparation).toBeUndefined();

		expect(await prepare('two')).toHaveLength(1);
		expect(await commit('two')).toBe(true);
		expect(inbox()).toMatchObject({
			state: 'delivered',
			deliveredAt: clock,
		});
		expect(await prepare('three')).toHaveLength(0);
	});

	test('one lease counts once, and a released lease counts nothing', async () => {
		await prepare('one');
		expect(await commit('one')).toBe(true);
		expect(await commit('one')).toBe(false);
		expect(inbox()).toMatchObject({ state: 'pending', deliveredAt: clock });

		await prepare('two');
		expect(await commit('other-lease')).toBe(false);
		expect(
			await releasePreparedBackgroundAdvisories(directory, PARENT, 'two', [
				EVENT_ID,
			]),
		).toBe(true);
		expect(await commit('two')).toBe(false);
		expect(inbox()).toMatchObject({ state: 'pending', deliveredAt: clock });
	});

	test('text that does come back in the history still delivers after one offer', async () => {
		await prepare('one');
		await commit('one');
		expect(
			await acknowledgeObservedBackgroundAdvisories(directory, PARENT, [
				`host history: ${MESSAGE}`,
			]),
		).toBe(1);
		expect(inbox()?.state).toBe('delivered');
	});

	test('the count survives the move of an expired slot to the closeout list', async () => {
		await prepare('one');
		await commit('one');
		const offeredAt = clock;
		advance(STALE_TERMINAL_ADVISORY_TTL_MS + 1);
		const expired = await expireStaleTerminalAdvisories(directory, {
			now: clock,
		});
		expect(expired.rehomed).toBe(1);
		expect(inbox()).toBeUndefined();
		const moved = () =>
			findByCorrelationId(directory, LANE)?.closeoutAdvisories?.[0];
		expect(moved()).toMatchObject({ state: 'pending', deliveredAt: offeredAt });

		expect(await prepare('two')).toHaveLength(1);
		expect(await commit('two')).toBe(true);
		expect(moved()?.state).toBe('delivered');
	});

	test('a busy store ends the count quickly, and the notice is offered again', async () => {
		setSystemTime(); // the lock timeout needs a running clock
		await prepare('one');
		const counted = await withEvidenceLock(
			directory,
			BACKGROUND_DELEGATIONS_FILE,
			'test',
			'holds-the-store',
			() => commit('one'),
		);
		expect(counted).toBe(false);
		expect(inbox()?.deliveredAt).toBeUndefined();

		const leaseEnd = inbox()?.preparation?.leaseExpiresAt ?? 0;
		setSystemTime(leaseEnd + 1);
		expect(await prepare('two')).toHaveLength(1);
		expect(await commit('two')).toBe(true);
		expect(inbox()?.state).toBe('pending');
	}, 20_000);

	test('new notices are newer than the offers of the same millisecond', async () => {
		for (const lease of ['one', 'two']) {
			await prepare(lease);
			await commit(lease);
		}
		const updatedAt = () =>
			findByCorrelationId(directory, LANE)?.updatedAt ?? 0;
		const offered = updatedAt();
		expect(offered).toBeGreaterThan(clock);
		await putTerminalCloseoutAdvisory(directory, LANE, {
			eventId: 'closeout',
			parentSessionId: PARENT,
			message: 'closeout step failed',
		});
		const before = updatedAt();
		expect(before).toBeGreaterThan(offered);
		const final = 'explorer lane requires manual recovery';
		await replacePendingBackgroundAdvisory(directory, LANE, {
			eventId: EVENT_ID,
			parentSessionId: PARENT,
			message: final,
		});
		expect(inbox()).toMatchObject({ state: 'pending', message: final });
		expect(updatedAt()).toBeGreaterThan(before);
	});

	test('a first notice is newer than a record that is ahead of the clock', async () => {
		const lane = 'ahead';
		await recordPendingDelegation(directory, {
			correlationId: lane,
			jobId: null,
			subagentSessionId: lane,
			parentSessionId: PARENT,
			callID: 'call-ahead',
			normalizedAgent: 'explorer',
			swarmPrefixedAgent: 'explorer',
			planTaskId: null,
			evidenceTaskId: null,
			batchId: 'batch',
		});
		advance(1);
		await claimTerminalResult(directory, lane, {
			eventId: EVENT_ID,
			status: 'completed',
			recordedAt: clock,
			result: { text: 'done', chars: 4, truncated: false, digest: 'done' },
		});
		const notice = { parentSessionId: PARENT, message: 'a closeout notice' };
		for (const eventId of ['first', 'second']) {
			await putTerminalCloseoutAdvisory(directory, lane, {
				...notice,
				eventId,
			});
		}
		const before = findByCorrelationId(directory, lane)?.updatedAt ?? 0;
		expect(before).toBeGreaterThan(clock);
		await putPendingBackgroundAdvisory(directory, lane, {
			...notice,
			eventId: EVENT_ID,
		});
		expect(
			findByCorrelationId(directory, lane)?.updatedAt ?? 0,
		).toBeGreaterThan(before);
	});

	test('two entries with one event id are counted by their own lease', async () => {
		await putTerminalCloseoutAdvisory(directory, LANE, {
			eventId: EVENT_ID,
			parentSessionId: PARENT,
			message: 'rehomed notice of the same event',
			createdAt: clock + 1,
		});
		advance(1);
		expect((await prepare('one'))[0]?.message).toBe(MESSAGE);
		expect(await commit('one')).toBe(true);
		expect((await prepare('two'))[0]?.message).toBe(
			'rehomed notice of the same event',
		);
		expect(await commit('two')).toBe(true);
	});
});
