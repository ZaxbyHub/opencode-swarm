/**
 * #4204 AC13 — preparing or releasing a pending closeout advisory does not start
 * the 72 h window of an old closed record again. While the advisory is held
 * (14 days from its own createdAt) the record stays, however often it is
 * prepared and released; after that a pass evicts it like other old closed
 * records.
 *
 * Byte pressure: large live records leave room for only part of a fresh batch of
 * closed filler records, which are old but newer than the record under test. So
 * a pass that evicts by age alone takes the record under test first.
 */

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
} from 'bun:test';
import {
	advisory,
	closed,
	DAY,
	HOUR,
	has,
	MIN,
	makeStore,
	mutate,
	NOW,
	pd,
	putRows,
	type Rec,
	restoreNow,
	rows,
	running,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-ac13-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

const ADV_PARENT = 'sess_adv';
const ID = 'adv-old';
const EVENT = `bgc1:${ID}`;

/** Delivered advisories of 4 KB each; a closed summary keeps them. */
const delivered = (id: string, count: number) =>
	Array.from({ length: count }, (_, n) =>
		advisory(`bgc1:${id}-d${n}`, NOW - 20 * DAY, 'delivered', 4_000),
	);

/**
 * 8 days old at NOW; the record itself has been closed for 30 days. Its summary
 * (about 20 KB) is larger than one filler, so it cannot slip into the gap that
 * the fillers leave.
 */
function target(): Rec {
	const own = (value: ReturnType<typeof advisory>) => ({
		...value,
		parentSessionId: ADV_PARENT,
	});
	return closed(ID, NOW - 30 * DAY, {
		parentSessionId: ADV_PARENT,
		closeoutAdvisories: [
			advisory(EVENT, NOW - 8 * DAY, 'pending', 4_000),
			...delivered(ID, 3),
		].map(own),
		advisoryInbox: own(delivered(`${ID}-inbox`, 1)[0]!),
	});
}

/** About 16 KB each when summarised; old, but newer than the target. */
function fillers(day: number): Rec[] {
	const now = NOW + day * DAY;
	return Array.from({ length: 24 }, (_, i) =>
		closed(`filler-${day}-${i}`, now - 4 * DAY - i * MIN, {
			closeoutAdvisories: delivered(`f-${day}-${i}`, 4),
		}),
	);
}

const lastFiller = (day: number): string => `filler-${day}-23`;

async function seedUnderPressure(): Promise<void> {
	await seedStore(store.dir, {
		rows: [
			...Array.from({ length: 4 }, (_, i) => running(`live-${i}`, 430_000)),
			target(),
		],
	});
}

const stored = (): Rec | undefined => rows(store.dir).get(ID)?.record;

/** The advisory without its lease, which may or may not be set. */
function entry(record: Rec | undefined) {
	const found = record?.closeoutAdvisories?.[0];
	if (!found) return undefined;
	const { preparation: _lease, ...rest } = found;
	return rest;
}

const prepare = (preparationId: string) =>
	pd.preparePendingBackgroundAdvisories(store.dir, ADV_PARENT, {
		preparationId,
	});

const release = (preparationId: string) =>
	pd.releasePreparedBackgroundAdvisories(store.dir, ADV_PARENT, preparationId, [
		EVENT,
	]);

/** One day of traffic: fresh pressure, prepare/release twice, one mutation. */
async function round(day: number) {
	setNow(NOW + day * DAY);
	putRows(store.dir, fillers(day));
	pd.readDelegations(store.dir);
	const failed: string[] = [];
	for (const k of [1, 2]) {
		setNow(NOW + day * DAY + k * MIN);
		const got = await prepare(`p-${day}-${k}`);
		if (got[0]?.eventId !== EVENT) failed.push(`day ${day}: not prepared`);
		if (!(await release(`p-${day}-${k}`))) {
			failed.push(`day ${day}: not released`);
		}
	}
	const at = stored()?.updatedAt;
	const restarted =
		at !== undefined &&
		NOW + day * DAY + 2 * MIN - at < pd.TOMBSTONE_MIN_AGE_MS;
	await mutate(store.dir, `mut-${day}`);
	return { failed, restarted };
}

/** Days 0 and 3: the advisory is 8 and 11 days old, so it is held. */
async function heldPhase() {
	const lost: string[] = [];
	const restarted: number[] = [];
	const want = entry(target());
	for (const day of [0, 3]) {
		const result = await round(day);
		lost.push(...result.failed);
		if (result.restarted) restarted.push(day);
		if (!Bun.deepEquals(entry(stored()), want, true)) {
			lost.push(`day ${day}: record or advisory not intact`);
		}
		// The batch did exceed the room: its oldest filler was evicted.
		if (has(store.dir, lastFiller(day))) {
			lost.push(`day ${day}: no byte pressure`);
		}
	}
	return { lost, restarted };
}

/** Days 7 and 9 (15 and 17 days old) with traffic, then one more pass. */
async function expiredPhase(): Promise<void> {
	await round(7);
	await round(9);
	setNow(NOW + 9 * DAY + HOUR);
	putRows(store.dir, fillers(10));
	pd.readDelegations(store.dir);
	await mutate(store.dir, 'mut-final');
}

describe('#4204 AC13 — prepare and release do not restart the 72 h window', () => {
	it('target: held while pending, evicted once the 14 days are over', async () => {
		await seedUnderPressure();
		const held = await heldPhase();
		await expiredPhase();

		expect(
			{
				lostWhileHeld: held.lost,
				windowRestartedOnDays: held.restarted,
				storedAfter14Days: has(store.dir, ID),
			},
			'AC13-TARGET: prepare and release changed how long the record stays',
		).toEqual({
			lostWhileHeld: [],
			windowRestartedOnDays: [],
			storedAfter14Days: false,
		});
	}, 60_000);

	// Green on the present code (there the refreshed stamp keeps the record).
	it('the held record stays with its advisory on a store under byte pressure', async () => {
		await seedUnderPressure();
		const held = await heldPhase();
		expect(
			held.lost,
			'AC13-DEFECT: the held record or its advisory was lost',
		).toEqual([]);
	}, 60_000);

	it('one prepare and one release leave an old record old', async () => {
		await seedStore(store.dir, { rows: [target()], arm: false });
		expect((await prepare('p-1'))[0]?.eventId).toBe(EVENT);
		expect(
			NOW - (stored()?.updatedAt ?? 0),
			'AC13-DEFECT: prepare made an old closed record young again',
		).toBeGreaterThanOrEqual(pd.TOMBSTONE_MIN_AGE_MS);
		setNow(NOW + MIN);
		expect(await release('p-1')).toBe(true);
		expect(
			NOW - (stored()?.updatedAt ?? 0),
			'AC13-DEFECT: release made an old closed record young again',
		).toBeGreaterThanOrEqual(pd.TOMBSTONE_MIN_AGE_MS);
	}, 60_000);

	it('after the 14 days a pass evicts it although traffic went on', async () => {
		await seedUnderPressure();
		await heldPhase();
		await expiredPhase();
		expect(has(store.dir, 'filler-10-23')).toBe(false);
		expect(
			has(store.dir, ID),
			'AC13-DEFECT: the expired record was not evicted',
		).toBe(false);
	}, 60_000);

	// Control, green today.
	it('a lease blocks a second preparer until release or expiry', async () => {
		await seedStore(store.dir, { rows: [target()], arm: false });
		expect((await prepare('first')).length).toBe(1);
		setNow(NOW + 1_000);
		expect(await prepare('second')).toEqual([]);
		expect(await release('second')).toBe(false);
		expect(await release('first')).toBe(true);
		expect((await prepare('second'))[0]?.eventId).toBe(EVENT);

		setNow(NOW + 2_000);
		expect(await prepare('third')).toEqual([]);
		// The default lease is far shorter than the 5 minute maximum.
		setNow(NOW + 6 * MIN);
		expect((await prepare('third'))[0]?.eventId).toBe(EVENT);
	}, 60_000);

	// Control, green today.
	it('a delivered acknowledgement still works', async () => {
		await seedStore(store.dir, { rows: [target()], arm: false });
		const [got] = await prepare('first');
		setNow(NOW + 1_000);
		expect(
			await pd.acknowledgeObservedBackgroundAdvisories(store.dir, ADV_PARENT, [
				got!.message,
			]),
		).toBe(1);
		const after = stored()?.closeoutAdvisories?.[0];
		expect(after?.state).toBe('delivered');
		expect(after?.deliveredAt).toBe(NOW + 1_000);
		expect(after?.preparation).toBeUndefined();
		expect(await prepare('second')).toEqual([]);
	}, 60_000);
});
