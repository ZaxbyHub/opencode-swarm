/**
 * #4204 AC1 — on an over-budget store an ordinary mutation makes a pass that
 * completes: old closed records that are not held leave the database, closed
 * records that stay shed their large bodies (a record held for a closeout step
 * keeps them), every live record keeps its full content, and all of this still
 * holds after one more mutation and one ordinary read.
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
	differing,
	HOUR,
	has,
	ids,
	largeBodies,
	lostBodies,
	makeStore,
	missing,
	mutate,
	NOW,
	pd,
	pinned,
	present,
	type Rec,
	restoreNow,
	rows,
	running,
	SENTINEL,
	seedStore,
	sentinel,
	setNow,
	unshed,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-ac1-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

function fixture() {
	const live: Rec[] = [
		...Array.from({ length: 6 }, (_, i) => running(`live-run-${i}`, 400_000)),
		...Array.from({ length: 3 }, (_, i) => pinned(`live-adv-${i}`)),
	];
	const oldClosed = Array.from({ length: 10 }, (_, i) =>
		closed(`old-${i}`, NOW - 4 * DAY - i * HOUR),
	);
	const young = [closed('young-0', NOW - HOUR), closed('young-1', NOW - DAY)];
	const heldStep = closeoutRec('held-step', {
		updatedAt: NOW - 5 * DAY,
		recordedAt: NOW - 2 * DAY,
	});
	const heldAdvisory = closed('held-adv', NOW - 5 * DAY, {
		closeoutAdvisories: [advisory('bgc1:held-adv', NOW - 2 * DAY)],
	});
	return { live, oldClosed, young, heldStep, heldAdvisory };
}

describe('#4204 AC1 — an ordinary mutation completes an over-budget pass', () => {
	it('target: a mutation completes the pass and keeps what it must', async () => {
		const { dir } = store;
		const { live, oldClosed, young, heldStep, heldAdvisory } = fixture();
		await seedStore(dir, {
			rows: [...live, ...oldClosed, ...young, heldStep, heldAdvisory],
		});
		await mutate(dir, 'mut-1');

		expect(
			{
				completed: !has(dir, SENTINEL),
				oldStillThere: present(dir, ids(oldClosed)),
				missing: missing(dir, [...ids(young), 'held-step', 'held-adv']),
				unshed: unshed(dir, [...ids(young), 'held-adv']),
				heldBodiesLost: lostBodies(dir, [heldStep]),
				liveChanged: differing(dir, live),
			},
			'AC1-TARGET: the over-budget pass did not complete as specified',
		).toEqual({
			completed: true,
			oldStillThere: [],
			missing: [],
			unshed: [],
			heldBodiesLost: [],
			liveChanged: [],
		});
	}, 60_000);

	it('removes old closed records, sheds closed bodies, keeps live and held records', async () => {
		const { dir } = store;
		const { live, oldClosed, young, heldStep, heldAdvisory } = fixture();
		await seedStore(dir, {
			rows: [...live, ...oldClosed, ...young, heldStep, heldAdvisory],
		});

		const check = (when: string): void => {
			const gone = [SENTINEL, ...ids(oldClosed)];
			expect(
				present(dir, gone),
				`AC1-DEFECT: ${when}: old closed records that are not held still have rows`,
			).toEqual([]);
			expect(
				missing(dir, [...ids(young), 'held-step', 'held-adv']),
				`AC1-DEFECT: ${when}: young or held records were removed`,
			).toEqual([]);
			expect(
				unshed(dir, [...ids(young), 'held-adv']),
				`AC1-DEFECT: ${when}: closed records kept large bodies`,
			).toEqual([]);
			expect(
				lostBodies(dir, [heldStep]),
				`AC1-DEFECT: ${when}: the record held for a closeout step lost bodies`,
			).toEqual([]);
			expect(
				rows(dir).get('held-adv')?.record.closeoutAdvisories,
				`AC1-DEFECT: ${when}: the held advisory changed`,
			).toEqual(heldAdvisory.closeoutAdvisories);
			expect(
				differing(dir, live),
				`AC1-DEFECT: ${when}: live records lost content`,
			).toEqual([]);
		};

		await mutate(dir, 'mut-1');
		expect(
			has(dir, SENTINEL),
			'AC1-DEFECT: the mutation completed no pass (old closed sentinel still has a row)',
		).toBe(false);
		check('after the first mutation');

		setNow(NOW + 1_000);
		await mutate(dir, 'mut-2');
		const read = pd.readDelegationsDetailed(dir);
		expect(read.status).toBe('ok');
		check('after one more mutation and one read');
		const byId = new Map(
			(read.status === 'ok' ? read.records : []).map((r) => [
				r.correlationId,
				r,
			]),
		);
		expect(
			live
				.filter((r) => !Bun.deepEquals(byId.get(r.correlationId), r, true))
				.map((r) => r.correlationId),
			'AC1-DEFECT: the ordinary read does not return the live records in full',
		).toEqual([]);
		expect(
			['mut-1', 'mut-2'].filter((id) => !byId.has(id)),
			'AC1-DEFECT: the records written by the mutations are lost',
		).toEqual([]);
		// Sanity: the closed records really had large bodies when seeded.
		expect(largeBodies(sentinel()).length).toBeGreaterThan(0);
	}, 60_000);
});
