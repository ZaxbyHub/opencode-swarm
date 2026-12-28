/**
 * #4204 AC3 — more than 2,048 live records do not stop a pass. The records are
 * small: only their number, not their size, is over the checkpoint budget.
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
	differing,
	has,
	makeStore,
	mutate,
	NOW,
	pd,
	restoreNow,
	rows,
	running,
	SENTINEL,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-ac3-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

const LIVE = pd.MAX_CHECKPOINT_RECORDS + 52;

describe('#4204 AC3 — live record count over the checkpoint budget', () => {
	it('target: the pass completes with more than 2,048 live records', async () => {
		const { dir } = store;
		const live = Array.from({ length: LIVE }, (_, i) =>
			running(`live-${String(i).padStart(4, '0')}`, 200),
		);
		await seedStore(dir, { rows: live });
		await mutate(dir, 'mut-1');

		expect(
			{
				completed: !has(dir, SENTINEL),
				liveChanged: differing(dir, live).slice(0, 5),
			},
			'AC3-TARGET: the record count budget stopped the pass',
		).toEqual({ completed: true, liveChanged: [] });
	}, 90_000);

	it('an ordinary mutation completes a pass and keeps every live row', async () => {
		const { dir } = store;
		const live = Array.from({ length: LIVE }, (_, i) =>
			running(`live-${String(i).padStart(4, '0')}`, 200),
		);
		await seedStore(dir, { rows: live });
		const seeded = [...rows(dir).values()];
		expect(seeded.filter((r) => r.record.status !== 'consumed').length).toBe(
			LIVE + 1,
		);
		expect(LIVE).toBeGreaterThan(2_048);
		// Only the count is over budget, not the bytes.
		expect(seeded.reduce((sum, r) => sum + r.payload.length, 0)).toBeLessThan(
			pd.MAX_CHECKPOINT_BYTES - 128 * 1024,
		);

		await mutate(dir, 'mut-1');
		expect(
			has(dir, SENTINEL),
			'AC3-DEFECT: more than 2,048 live records stopped the pass (old closed sentinel still has a row)',
		).toBe(false);
		setNow(NOW + 1_000);
		await mutate(dir, 'mut-2');
		expect(pd.readDelegations(dir).length).toBe(LIVE + 3);
		expect(
			differing(dir, live).slice(0, 5),
			'AC3-DEFECT: live records were removed or changed',
		).toEqual([]);
	}, 90_000);
});
