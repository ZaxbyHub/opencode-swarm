/**
 * #4204 — unread closeout advisories: more of them than fit, a pass while one
 * is out for delivery, a session that prepares forever, and prepare and release
 * cycles inside one millisecond.
 */

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
} from 'bun:test';
import { readDelegationHealthArtifact } from '../../../src/background/delegation-health';
import {
	advisory,
	checkpointIsComplete,
	checkpointPath,
	closed,
	DAY,
	fs,
	has,
	ids,
	MIN,
	makeStore,
	mutate,
	NOW,
	pd,
	present,
	type Rec,
	restoreNow,
	rows,
	running,
	SENTINEL,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-advisories-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

const LEASE_PARENT = 'sess_lease';

const live = (count: number, chars: number): Rec[] =>
	Array.from({ length: count }, (_, i) => running(`live-${i}`, chars));
const overBudgetLive = () => live(6, 400_000);
/** Leaves room for about 20 of the records below. */
const nearLimitLive = () => live(4, 430_000);

/** Old closed record of about 16 KB with one unread message, 5 days old. */
function unread(id: string, updatedAt: number, parentSessionId?: string): Rec {
	const parent = parentSessionId ? { parentSessionId } : {};
	return closed(id, updatedAt, {
		...parent,
		closeoutAdvisories: [
			advisory(`bgc1:${id}`, NOW - 5 * DAY, 'pending', 4_000),
			...Array.from({ length: 3 }, (_, n) =>
				advisory(`bgc1:${id}-d${n}`, NOW - 20 * DAY, 'delivered', 4_000),
			),
		].map((entry) => ({ ...entry, ...parent })),
	});
}
const burst = () =>
	Array.from({ length: 40 }, (_, i) =>
		unread(`unread-${i}`, NOW - 10 * DAY - i * MIN),
	);
/** Older than all of `burst`, and the only one of its session. */
const target = () => unread('target', NOW - 30 * DAY, LEASE_PARENT);

const prepare = (preparationId: string) =>
	pd.preparePendingBackgroundAdvisories(store.dir, LEASE_PARENT, {
		preparationId,
	});
const acknowledge = (message: string) =>
	pd.acknowledgeObservedBackgroundAdvisories(store.dir, LEASE_PARENT, [
		message,
	]);

describe('#4204 unread advisories in a pass', () => {
	it('more than fit: a normal checkpoint, the oldest are evicted first', async () => {
		const { dir } = store;
		const seeded = burst();
		await seedStore(dir, { rows: [...nearLimitLive(), ...seeded] });
		await mutate(dir, 'mut-1');
		expect(checkpointIsComplete(dir)).toBe(true);
		expect(
			readDelegationHealthArtifact(dir)?.lastUncertainty ?? null,
		).toBeNull();
		const kept = present(dir, ids(seeded));
		expect(kept.length).toBeGreaterThan(5);
		expect(kept.length).toBeLessThan(seeded.length);
		expect(kept).toEqual(ids(seeded.slice(0, kept.length)));
	}, 60_000);

	it('a normal pass keeps a leased message, which can then be acknowledged', async () => {
		const { dir } = store;
		await seedStore(dir, {
			rows: [...nearLimitLive(), target(), ...burst()],
		});
		// Prepare starts the pass itself, directly after it writes the lease.
		const [entry] = await prepare('p1');
		expect(fs.existsSync(checkpointPath(dir))).toBe(true);
		expect(has(dir, 'unread-39')).toBe(false);
		expect(has(dir, 'target')).toBe(true);
		expect(await acknowledge(entry!.message)).toBe(1);
	}, 60_000);

	it('an over-budget pass keeps a leased message, which can then be acknowledged', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: [...overBudgetLive(), target()] });
		const [entry] = await prepare('p1');
		expect(has(dir, SENTINEL)).toBe(false);
		expect(has(dir, 'target')).toBe(true);
		expect(await acknowledge(entry!.message)).toBe(1);
	}, 60_000);
});

describe('#4204 a session that prepares forever', () => {
	const EXPIRY = NOW + 9 * DAY;
	/** Past the 14 days, and 10 minutes after the pass before it. */
	const LATE = EXPIRY + 10 * MIN;
	/** The times at which the record was gone. */
	async function endless(rowsBeside: Rec[]): Promise<number[]> {
		const { dir } = store;
		await seedStore(dir, { rows: [...rowsBeside, target()] });
		const gone: number[] = [];
		for (const now of [NOW, NOW + 5 * DAY, EXPIRY - MIN, LATE]) {
			setNow(now);
			await prepare(`p-${now}`);
			pd.readDelegations(dir);
			if (!has(dir, 'target')) gone.push(now);
		}
		return gone;
	}

	it('near the limit: evicted after 14 days, then the checkpoint is published', async () => {
		// The live records fit alone, not together with the leased record.
		expect(await endless(live(4, 505_000))).toEqual([LATE]);
		expect(checkpointIsComplete(store.dir)).toBe(true);
	}, 60_000);

	it('over budget: evicted after 14 days', async () => {
		expect(await endless(overBudgetLive())).toEqual([LATE]);
	}, 60_000);
});

describe('#4204 prepare and release in one millisecond', () => {
	it('every write lands, also with equal payloads', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: [target()], arm: false });
		const entry = () => {
			const record = rows(dir).get('target')?.record;
			return {
				at: record?.updatedAt,
				leased: record?.closeoutAdvisories?.[0]?.preparation !== undefined,
			};
		};
		const first = entry().at!;
		const seen: unknown[] = [];
		const wanted: unknown[] = [];
		for (let i = 0; i < 4; i++) {
			expect(await prepare('same-id')).toHaveLength(1);
			seen.push(entry());
			expect(
				await pd.releasePreparedBackgroundAdvisories(
					dir,
					LEASE_PARENT,
					'same-id',
					['bgc1:target'],
				),
			).toBe(true);
			seen.push(entry());
			wanted.push(
				{ at: first + 2 * i + 1, leased: true },
				{ at: first + 2 * i + 2, leased: false },
			);
		}
		expect(seen).toEqual(wanted);
	}, 60_000);

	it('a live inbox slot still gets the present time', async () => {
		const { dir } = store;
		const { closeoutAdvisories, ...rest } = target();
		await seedStore(dir, {
			rows: [{ ...rest, advisoryInbox: closeoutAdvisories![0]! }],
			arm: false,
		});
		expect(await prepare('p1')).toHaveLength(1);
		expect(rows(dir).get('target')?.record.updatedAt).toBe(NOW);
	}, 60_000);
});
