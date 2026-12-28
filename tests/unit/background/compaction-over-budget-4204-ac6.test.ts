/**
 * #4204 AC6 — when the records fit again, ordinary mutations lead to a normal
 * checkpoint, and the store reads back complete from it with the database
 * deleted.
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
	checkpointIsComplete,
	checkpointPath,
	closed,
	DAY,
	deleteDb,
	fs,
	HOUR,
	has,
	makeStore,
	mutate,
	NOW,
	pd,
	type Rec,
	restoreNow,
	rows,
	running,
	SENTINEL,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-ac6-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

/** Ordinary mutations: the large delegations finish one by one. */
async function finishLargeDelegations() {
	const { dir } = store;
	let clock = NOW;
	let published = false;
	for (let i = 0; i < 40 && !published; i++) {
		clock += 60_000;
		setNow(clock);
		if (i < 5) {
			const done = await pd.appendDelegationTransition(dir, `live-${i}`, {
				status: 'cancelled',
			});
			expect(done?.status).toBe('cancelled');
		} else {
			await mutate(dir, `mut-${i}`);
		}
		published = checkpointIsComplete(dir);
		if (!published) pd.readDelegations(dir);
	}
	return { published, clock };
}

/** Ids that do not read back; live records must come back in full. */
function incomplete(expected: Rec[], records: Rec[]): string[] {
	const byId = new Map(records.map((r) => [r.correlationId, r]));
	return expected
		.filter((want) => {
			const got = byId.get(want.correlationId);
			if (!got || got.status !== want.status) return true;
			return (
				(want.status === 'running' || want.status === 'pending') &&
				!Bun.deepEquals(got, want, true)
			);
		})
		.map((r) => r.correlationId);
}

describe('#4204 AC6 — back under budget', () => {
	it('target: completes over budget, then publishes a complete checkpoint', async () => {
		const { dir } = store;
		const live = Array.from({ length: 6 }, (_, i) =>
			running(`live-${i}`, 400_000),
		);
		await seedStore(dir, { rows: [...live, closed('young', NOW - HOUR)] });
		await mutate(dir, 'mut-over');
		const completedOverBudget = !has(dir, SENTINEL);
		const { published } = await finishLargeDelegations();
		const expected = [...rows(dir).values()].map((r) => r.record);
		deleteDb(dir);
		const scan = pd.scanDelegationsForRecovery(dir);
		const strict = scan.status === 'ok' ? scan.owners : [];

		expect(
			{
				completedOverBudget,
				published,
				strictLost: incomplete(expected, strict),
				lenientLost: incomplete(expected, pd.readDelegations(dir)),
			},
			'AC6-TARGET: no completed pass followed by a complete checkpoint',
		).toEqual({
			completedOverBudget: true,
			published: true,
			strictLost: [],
			lenientLost: [],
		});
	}, 60_000);

	it('publishes a normal checkpoint from which the store reads back complete', async () => {
		const { dir } = store;
		const live = Array.from({ length: 6 }, (_, i) =>
			running(`live-${i}`, 400_000),
		);
		await seedStore(dir, { rows: [...live, closed('young', NOW - HOUR)] });
		await mutate(dir, 'mut-over');
		expect(
			has(dir, SENTINEL),
			'AC6-DEFECT: no pass completes while the store is over budget',
		).toBe(false);

		const { published, clock } = await finishLargeDelegations();
		expect(
			published,
			'AC6-DEFECT: no normal checkpoint was published after the records fit again',
		).toBe(true);
		expect(fs.statSync(checkpointPath(dir)).size).toBeLessThanOrEqual(
			pd.MAX_CHECKPOINT_BYTES,
		);
		const expected = [...rows(dir).values()].map((r) => r.record);
		expect(expected.map((r) => r.correlationId)).toContain('live-5');
		expect(expected.map((r) => r.correlationId)).toContain('young');
		expect(clock - NOW).toBeLessThan(DAY);

		deleteDb(dir);
		const scan = pd.scanDelegationsForRecovery(dir);
		expect(scan.status, 'AC6-DEFECT: the strict reader refuses').toBe('ok');
		const readers: Array<[string, Rec[]]> = [
			['strict', scan.status === 'ok' ? scan.owners : []],
			['lenient', pd.readDelegations(dir)],
		];
		for (const [name, records] of readers) {
			expect(
				incomplete(expected, records),
				`AC6-DEFECT: the ${name} reader does not read the store back complete`,
			).toEqual([]);
		}
	}, 60_000);
});
