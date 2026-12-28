/**
 * #4204, plan item 12 — how many overdue rows one run closes: 32 before a new
 * delegation, a time limit for each automatic phase, none for an operator or for
 * a caller that gives its own bound.
 */

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	spyOn,
} from 'bun:test';
import '../../../src/background/delegation-lifecycle';
import {
	MIN,
	makeStore,
	NOW,
	pd,
	type Rec,
	restoreNow,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';
import {
	dispatch,
	expiring,
	firstLive,
	live,
	TIMEOUT,
	unclaimable,
	withStatus,
} from './_compaction-over-budget-4204-row-limit';

const store = makeStore('swarm-bg-4204-sweep-');
const { lockedSweepBudgetMs } = pd._internals;
const registeredObserver = () => {
	const observer = pd.registerStaleSweepObserver(null);
	pd.registerStaleSweepObserver(observer);
	return observer;
};
const productionObserver = registeredObserver();
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(() => {
	pd._internals.lockedSweepBudgetMs = lockedSweepBudgetMs;
	restoreNow();
});
afterAll(store.dispose);

const seed = (records: Rec[]) =>
	seedStore(store.dir, { arm: false, ledger: firstLive(), rows: records });
const stale = () => withStatus(store.dir, 'stale');

/** Work for each of the three phases: 3 overdue, 2 expired, 2 unclaimable. */
const threePhases = (): Rec[] => [
	...live(10, 3),
	expiring('message-0'),
	expiring('message-1'),
	unclaimable(store.dir, 'settlement-0'),
	unclaimable(store.dir, 'settlement-1'),
];
async function maintain(maxRecords?: number): Promise<number[]> {
	const result = await pd.maintainBackgroundDelegations(store.dir, {
		now: NOW,
		maxRecords,
	});
	return [
		result.sweptStale,
		result.expiredTerminalAdvisories ?? 0,
		result.abandonedSettlements ?? 0,
	];
}

describe('#4204 limits of the sweeps under the store lock', () => {
	it(
		'one dispatch closes exactly 32 overdue rows, the next one the rest',
		async () => {
			// Only the row count limits this run, however slow the machine is.
			pd._internals.lockedSweepBudgetMs = Number.POSITIVE_INFINITY;
			await seed(live(100, 40));

			const seen: unknown[] = [];
			for (const id of ['new-1', 'new-2']) {
				seen.push([await dispatch(store.dir, id), stale().length]);
			}

			expect(seen).toEqual([
				[true, 32],
				[true, 40],
			]);
		},
		TIMEOUT,
	);

	it(
		'the sweep before a dispatch has the time limit too, oldest row first',
		async () => {
			pd._internals.lockedSweepBudgetMs = 0;
			await seed(live(10, 3));

			const seen: unknown[] = [];
			for (const id of ['new-1', 'new-2']) {
				seen.push([await dispatch(store.dir, id), stale()]);
			}

			expect(seen).toEqual([
				[true, ['live-0']],
				[true, ['live-0', 'live-1']],
			]);
		},
		TIMEOUT,
	);

	it(
		'each phase of a maintenance closes at least one row, and the next run continues',
		async () => {
			pd._internals.lockedSweepBudgetMs = 0;
			await seed(threePhases());

			expect([await maintain(), await maintain(), await maintain()]).toEqual([
				[1, 1, 1],
				[1, 1, 1],
				[1, 0, 0],
			]);
		},
		TIMEOUT,
	);

	it(
		'an explicit maxRecords has no time limit in any of the three phases',
		async () => {
			pd._internals.lockedSweepBudgetMs = 0;
			await seed(threePhases());

			expect(await maintain(10)).toEqual([3, 2, 2]);
		},
		TIMEOUT,
	);

	it(
		'a sweep of named lanes has the time limit, an operator sweep reaches all of them',
		async () => {
			pd._internals.lockedSweepBudgetMs = 0;
			await seed(live(10));
			const { dir } = store;
			const named = {
				includeCorrelationIds: new Set(['live-5', 'live-6', 'live-7']),
			};

			const automatic = await pd.sweepStaleDelegations(dir, MIN / 2, named);
			const operator = await pd.sweepStaleDelegations(dir, MIN / 2, {
				...named,
				failureClass: 'operator_cancelled',
				reasonPrefix: 'operator',
			});

			expect({ automatic, operator, stale: stale().sort() }).toEqual({
				automatic: 1,
				operator: 2,
				stale: ['live-5', 'live-6', 'live-7'],
			});
		},
		TIMEOUT,
	);
});

/**
 * The default limit with a controlled monotonic clock: every row that a phase
 * writes takes 5 s. The seams that run once per written row advance the clock,
 * so the result does not depend on how often production reads it.
 */
describe('#4204 the 15 s limit counts from the start of each phase', () => {
	const { beforeAppend } = pd._internals.livenessExpiryStore;
	let elapsed = 0;
	let clock: { mockRestore: () => void } | undefined;
	let observer: pd.StaleSweepObserver | null = null;
	const rowTakes5s = () => {
		elapsed += 5_000;
	};
	beforeEach(() => {
		elapsed = 0;
		clock = spyOn(performance, 'now').mockImplementation(() => elapsed);
		// One per row of the stale sweep, then one per row of each give-up.
		observer = pd.registerStaleSweepObserver(rowTakes5s);
		pd._internals.livenessExpiryStore.beforeAppend = rowTakes5s;
	});
	afterEach(() => {
		clock?.mockRestore();
		expect(pd.registerStaleSweepObserver(observer)).toBe(rowTakes5s);
		pd._internals.livenessExpiryStore.beforeAppend = beforeAppend;
	});

	it(
		'each phase of a maintenance writes three rows of 5 s, then stops',
		async () => {
			await seed([
				...live(10, 6),
				...Array.from({ length: 6 }, (_, i) => expiring(`message-${i}`)),
				...Array.from({ length: 6 }, (_, i) =>
					unclaimable(store.dir, `settlement-${i}`),
				),
			]);

			expect([await maintain(), await maintain()]).toEqual([
				[3, 3, 3],
				[3, 3, 3],
			]);
			expect(pd._internals.lockedSweepBudgetMs).toBe(15_000);
		},
		TIMEOUT,
	);
});

describe('#4204 the sweep observer after the cases above', () => {
	it('is the one that delegation-lifecycle registered', () => {
		expect(productionObserver).toBeFunction();
		expect(registeredObserver()).toBe(productionObserver);
	});
});
