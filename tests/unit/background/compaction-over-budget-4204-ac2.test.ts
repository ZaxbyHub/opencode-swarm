/**
 * #4204 AC2 — a young closed record (updatedAt less than 72 h ago) never stops
 * a pass and is never evicted by it.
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
	differing,
	HOUR,
	has,
	ids,
	MIN,
	makeStore,
	missing,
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
	unshed,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-ac2-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

/** Young/old boundary margin: far larger than any clock step used below. */
const MARGIN = 5 * MIN;

async function runPasses(dir: string): Promise<void> {
	await mutate(dir, 'mut-1');
	expect(
		has(dir, SENTINEL),
		'AC2-DEFECT: the young closed records stopped the pass (old closed sentinel still has a row)',
	).toBe(false);
	setNow(NOW + 1_000);
	await mutate(dir, 'mut-2');
	pd.readDelegations(dir);
}

function assertYoungKept(dir: string, young: readonly Rec[]): void {
	expect(
		missing(dir, ids(young)),
		'AC2-DEFECT: young closed records were evicted',
	).toEqual([]);
	const stored = rows(dir);
	expect(
		young
			.filter((r) => {
				const now = stored.get(r.correlationId)?.record;
				return now?.status !== r.status || now?.updatedAt !== r.updatedAt;
			})
			.map((r) => r.correlationId),
		'AC2-DEFECT: young closed records changed status or age',
	).toEqual([]);
}

describe('#4204 AC2 — young closed records', () => {
	it('target: the pass completes and keeps young closed records', async () => {
		const { dir } = store;
		const live = Array.from({ length: 6 }, (_, i) =>
			running(`live-${i}`, 400_000),
		);
		const young = [
			closed('young-new', NOW - MIN),
			closed('young-edge', NOW - pd.TOMBSTONE_MIN_AGE_MS + MARGIN),
		];
		const edgeOld = closed('old-edge', NOW - pd.TOMBSTONE_MIN_AGE_MS - MARGIN);
		await seedStore(dir, { rows: [...live, ...young, edgeOld] });
		await mutate(dir, 'mut-1');

		expect(
			{
				completed: !has(dir, SENTINEL),
				youngMissing: missing(dir, ids(young)),
				youngUnshed: unshed(dir, ids(young)),
				oldStillThere: present(dir, ['old-edge']),
				liveChanged: differing(dir, live),
			},
			'AC2-TARGET: the pass with young closed records did not complete',
		).toEqual({
			completed: true,
			youngMissing: [],
			youngUnshed: [],
			oldStillThere: [],
			liveChanged: [],
		});
	}, 60_000);

	it('live set over budget plus young closed records: the pass completes and keeps them', async () => {
		const { dir } = store;
		const live = Array.from({ length: 6 }, (_, i) =>
			running(`live-${i}`, 400_000),
		);
		const young = [
			closed('young-new', NOW - MIN),
			closed('young-edge', NOW - pd.TOMBSTONE_MIN_AGE_MS + MARGIN),
		];
		const edgeOld = closed('old-edge', NOW - pd.TOMBSTONE_MIN_AGE_MS - MARGIN);
		await seedStore(dir, { rows: [...live, ...young, edgeOld] });

		await runPasses(dir);
		assertYoungKept(dir, young);
		expect(
			unshed(dir, ids(young)),
			'AC2-DEFECT: young closed records that stay kept large bodies',
		).toEqual([]);
		expect(
			present(dir, ['old-edge']),
			'AC2-DEFECT: a record just over 72 h old was treated as young',
		).toEqual([]);
		expect(differing(dir, live), 'AC2-DEFECT: live records changed').toEqual(
			[],
		);
	}, 60_000);

	it('young closed summaries that alone do not fit neither stop the pass nor get evicted', async () => {
		const { dir } = store;
		// 140 summaries of about 16 KB (four delivered closeout advisories,
		// which a summary retains) are over 2 MiB with almost no live record.
		const young = Array.from({ length: 140 }, (_, i) =>
			closed(`young-${String(i).padStart(3, '0')}`, NOW - HOUR - i * 1_000, {
				closeoutAdvisories: [1, 2, 3, 4].map((n) =>
					advisory(`bgc1:y-${i}-${n}`, NOW - DAY, 'delivered', 4_000),
				),
			}),
		);
		await seedStore(dir, { rows: young });
		expect(
			[...rows(dir).values()].reduce((sum, r) => sum + r.payload.length, 0),
		).toBeGreaterThan(pd.MAX_CHECKPOINT_BYTES);

		await runPasses(dir);
		assertYoungKept(dir, young);
		const stored = rows(dir);
		expect(
			young
				.filter(
					(r) =>
						stored.get(r.correlationId)?.record.closeoutAdvisories?.length !==
						4,
				)
				.map((r) => r.correlationId),
			'AC2-DEFECT: young closed summaries lost their advisories',
		).toEqual([]);
	}, 60_000);
});
