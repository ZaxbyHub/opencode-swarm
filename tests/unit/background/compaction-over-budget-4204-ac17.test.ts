/**
 * #4204 AC17 — a store at the row limit of the delegation store recovers with
 * new delegations only: a refused one starts the clean-up, and the sweep of
 * overdue rows that a new delegation runs stops early and continues with the
 * next one.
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
	body,
	closed,
	DAY,
	HOUR,
	ids,
	makeStore,
	NOW,
	pd,
	pendingInput,
	present,
	type Rec,
	restoreNow,
	rows,
	running,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';

const TIMEOUT = 120_000;

const store = makeStore('swarm-bg-4204-ac17-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

const many = (prefix: string, count: number, at: number): Rec[] =>
	Array.from({ length: count }, (_, i) => running(`${prefix}-${i}`, 1, at));

describe('#4204 AC17 — recovery at the row limit with new delegations', () => {
	it(
		'a refused delegation removes the old closed rows, the next one is accepted',
		async () => {
			const live = many('live', 2_100, NOW - HOUR);
			const old = Array.from({ length: 2_100 }, (_, i) =>
				closed(`old-${i}`, NOW - 20 * DAY + i * 1_000, {
					status: 'cancelled',
					prompt: body(1, 'p'),
					result: body(1, 'r'),
				}),
			);
			await seedStore(store.dir, { rows: [...live, ...old] });

			const first = await pd.recordPendingDelegation(
				store.dir,
				pendingInput('new-1'),
			);
			const firstHasRow = rows(store.dir).has('new-1');
			const oldLeft = present(store.dir, ids(old)).length;
			const liveLeft = present(store.dir, ids(live)).length;
			const second = await pd.recordPendingDelegation(
				store.dir,
				pendingInput('new-2'),
			);

			expect(
				{
					first,
					firstHasRow,
					oldLeft,
					liveLeft,
					second: second?.correlationId,
					secondHasRow: rows(store.dir).has('new-2'),
				},
				'AC17-TARGET: a store at the row limit did not recover with new delegations',
			).toEqual({
				first: null,
				firstHasRow: false,
				oldLeft: 0,
				liveLeft: 2_100,
				second: 'new-2',
				secondHasRow: true,
			});
		},
		TIMEOUT,
	);

	it(
		'one dispatch closes only some overdue rows, the next one closes more',
		async () => {
			const fresh = many('fresh', 4_140, NOW - HOUR);
			const overdue = many('overdue', 60, NOW - 3 * DAY);
			await seedStore(store.dir, { rows: [...fresh, ...overdue] });
			const notRunning = (records: Rec[]): number => {
				const stored = rows(store.dir);
				return ids(records).filter(
					(id) => stored.get(id)?.record.status !== 'running',
				).length;
			};
			const dispatch = async (id: string): Promise<number> => {
				await pd.recordPendingDelegation(store.dir, pendingInput(id), {
					staleTimeoutMs: 2 * HOUR,
				});
				return notRunning(overdue);
			};

			const afterFirst = await dispatch('new-1');
			const afterSecond = await dispatch('new-2');

			expect(
				{
					firstClosedSome: afterFirst > 0,
					firstLeftSome: afterFirst < overdue.length,
					secondClosedMore: afterSecond > afterFirst,
					freshClosed: notRunning(fresh),
				},
				'AC17-TARGET: a store at the row limit did not recover with new delegations',
			).toEqual({
				firstClosedSome: true,
				firstLeftSome: true,
				secondClosedMore: true,
				freshClosed: 0,
			});
		},
		TIMEOUT,
	);
});
