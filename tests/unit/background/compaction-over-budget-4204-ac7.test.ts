/**
 * #4204 AC7 — no pass, over budget or not, evicts a held record; when the 14
 * days are over the record is evicted like other old closed records.
 *
 * Age comes from the pending advisory's own `createdAt` and, for a closeout
 * step, from `terminalResult.recordedAt`. `updatedAt` is set to contradict
 * those fields. Held records carry the OLDEST `updatedAt`, so a newest-first
 * byte budget evicts them first unless they are held.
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
	closeoutRec,
	DAY,
	HOUR,
	has,
	ids,
	lostBodies,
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
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-ac7-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

const TTL = 14 * DAY;
const INSIDE = NOW - TTL + 10 * MIN;
const OUTSIDE = NOW - TTL - 10 * MIN;

/** Retained by a closed summary, so these make a record about 16 KB. */
const delivered = (id: string, count: number) =>
	Array.from({ length: count }, (_, n) =>
		advisory(`bgc1:${id}-d${n}`, NOW - 20 * DAY, 'delivered', 4_000),
	);

const advisoryHeld = (id: string, createdAt: number, updatedAt: number): Rec =>
	closed(id, updatedAt, {
		closeoutAdvisories: [
			...delivered(id, 3),
			advisory(`bgc1:${id}-p`, createdAt, 'pending', 4_000),
		],
	});

const stepHeld = (id: string, recordedAt: number, updatedAt: number): Rec =>
	closeoutRec(id, {
		updatedAt,
		recordedAt,
		extra: { closeoutAdvisories: delivered(id, 4) },
	});

function held(): { kept: Rec[]; steps: Rec[]; expired: Rec[] } {
	const old = NOW - 40 * DAY;
	const steps = [stepHeld('step-inside', INSIDE, old)];
	return {
		// advisory inside 14 days, although the record itself is 40 days old
		kept: [advisoryHeld('adv-inside', INSIDE, old), ...steps],
		steps,
		// outside 14 days
		expired: [
			advisoryHeld('adv-outside', OUTSIDE, old - HOUR),
			stepHeld('step-outside', OUTSIDE, old - HOUR),
		],
	};
}

async function passes(dir: string): Promise<void> {
	await mutate(dir, 'mut-1');
	setNow(NOW + 1_000);
	await mutate(dir, 'mut-2');
	pd.readDelegations(dir);
}

function assertHeld(dir: string, kept: Rec[]): void {
	expect(
		missing(dir, ids(kept)),
		'AC7-DEFECT: held records were evicted',
	).toEqual([]);
	const stored = rows(dir);
	expect(
		kept
			.filter((r) => {
				const now = stored.get(r.correlationId)?.record;
				return (
					!Bun.deepEquals(now?.closeoutAdvisories, r.closeoutAdvisories) ||
					!Bun.deepEquals(now?.closeout, r.closeout)
				);
			})
			.map((r) => r.correlationId),
		'AC7-DEFECT: a held record lost what it still owes',
	).toEqual([]);
}

function overBudgetFixture() {
	const { kept, steps, expired } = held();
	const recent = NOW - 4 * DAY;
	const recordedAt = NOW - 2 * DAY;
	const notHeld: Rec[] = [
		...(['none', 'completed', 'orphaned', 'exhausted'] as const).map(
			(journal) =>
				closeoutRec(`journal-${journal}`, {
					updatedAt: recent,
					recordedAt,
					journal,
				}),
		),
		closed('only-delivered', recent, {
			closeoutAdvisories: delivered('only-delivered', 1),
		}),
		// expired by their own fields although updatedAt is only 4 days old
		advisoryHeld('adv-outside-recent', OUTSIDE, recent),
		stepHeld('step-outside-recent', OUTSIDE, recent),
	];
	const seeded = [
		...Array.from({ length: 6 }, (_, i) => running(`live-${i}`, 400_000)),
		...kept,
		...expired,
		...notHeld,
	];
	return { kept, steps, expired, notHeld, seeded };
}

describe('#4204 AC7 — held records', () => {
	it('target: over budget, held records stay and the others go', async () => {
		const { dir } = store;
		const { kept, steps, expired, notHeld, seeded } = overBudgetFixture();
		await seedStore(dir, { rows: seeded });
		await passes(dir);
		const gone = [SENTINEL, ...ids(expired), ...ids(notHeld)];

		expect(
			{
				heldMissing: missing(dir, ids(kept)),
				heldBodiesLost: lostBodies(dir, steps),
				notHeldStillThere: present(dir, gone),
			},
			'AC7-TARGET: held and not-held records were not told apart over budget',
		).toEqual({
			heldMissing: [],
			heldBodiesLost: [],
			notHeldStillThere: [],
		});
	}, 60_000);

	it('over budget: held records stay, records past 14 days or owing nothing go', async () => {
		const { dir } = store;
		const { kept, steps, expired, notHeld, seeded } = overBudgetFixture();
		await seedStore(dir, { rows: seeded });

		await passes(dir);
		expect(
			has(dir, SENTINEL),
			'AC7-DEFECT: no pass completed on the over-budget store',
		).toBe(false);
		assertHeld(dir, kept);
		expect(
			lostBodies(dir, steps),
			'AC7-DEFECT: bodies that a held closeout replay needs are gone',
		).toEqual([]);
		expect(
			present(dir, [...ids(expired), ...ids(notHeld)]),
			'AC7-DEFECT: records that are not held (or are past 14 days) were not evicted',
		).toEqual([]);
	}, 60_000);

	it('a little under budget: byte pressure evicts other closed records, never held ones', async () => {
		const { dir } = store;
		const { kept, expired } = held();
		const filler = Array.from({ length: 24 }, (_, i) =>
			closed(
				`filler-${String(i).padStart(2, '0')}`,
				NOW - 10 * DAY - i * HOUR,
				{
					closeoutAdvisories: delivered(`filler-${i}`, 4),
				},
			),
		);
		const live = Array.from({ length: 4 }, (_, i) =>
			running(`live-${i}`, 430_000),
		);
		await seedStore(dir, { rows: [...live, ...kept, ...expired, ...filler] });
		const bytes = (records: Rec[]) =>
			records.reduce((sum, r) => sum + JSON.stringify(r).length, 0);
		// Live plus held fit in one checkpoint; with the filler they do not.
		expect(bytes([...live, ...kept])).toBeLessThan(
			pd.MAX_CHECKPOINT_BYTES - 128 * 1024,
		);
		expect(bytes([...live, ...kept, ...filler])).toBeGreaterThan(
			pd.MAX_CHECKPOINT_BYTES,
		);

		await passes(dir);
		// Green today: a pass does complete here and evicts under byte pressure.
		expect(has(dir, 'filler-23')).toBe(false);
		assertHeld(dir, kept);
		expect(
			present(dir, ids(expired)),
			'AC7-DEFECT: records past 14 days survived a pass that evicts newer closed records',
		).toEqual([]);
	}, 60_000);

	// AMBIGUOUS against AC10 ("same content rules as before"): today a store
	// that fits sheds these bodies. Kept isolated so the caller can decide.
	it('a little under budget: the bodies a held closeout replay needs stay', async () => {
		const { dir } = store;
		const { kept, steps } = held();
		await seedStore(dir, {
			rows: [
				...Array.from({ length: 4 }, (_, i) => running(`live-${i}`, 430_000)),
				...kept,
			],
		});
		await passes(dir);
		expect(
			lostBodies(dir, steps),
			'AC7-DEFECT: bodies that a held closeout replay needs are gone',
		).toEqual([]);
	}, 60_000);
});
