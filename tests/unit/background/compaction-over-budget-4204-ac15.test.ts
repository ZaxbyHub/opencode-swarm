/**
 * #4204 AC15 — at the row limit of the delegation store (4,096 rows), an update
 * of a recorded delegation still lands, so the store can recover. Only a
 * delegation without a row is refused. The clean-up that runs before each write
 * never deletes the row that the write updates, nor a row that a later write of
 * the same batch updates. The row decides, not the status: a `pending` row takes
 * its update.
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
	base,
	body,
	closed,
	DAY,
	HOUR,
	ids,
	makeStore,
	NOW,
	PARENT,
	pd,
	pendingInput,
	present,
	putRows,
	type Rec,
	restoreNow,
	rows,
	running,
	SENTINEL,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';

const TIMEOUT = 60_000;
const LIMIT = 4_096;

const store = makeStore('swarm-bg-4204-ac15-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

const live = (count: number): Rec[] =>
	Array.from({ length: count }, (_, i) => running(`live-${i}`, 1));

/** Old, closed, owes nothing. `old-0` is the oldest. */
const old = (count: number): Rec[] =>
	Array.from({ length: count }, (_, i) =>
		closed(`old-${i}`, NOW - 20 * DAY + i * 1_000, {
			status: 'cancelled',
			prompt: body(1, 'p'),
			result: body(1, 'r'),
		}),
	);

/** Try to record a new delegation: true when it is accepted and has a row. */
async function dispatch(id: string): Promise<boolean> {
	const record = await pd.recordPendingDelegation(store.dir, pendingInput(id));
	return record !== null && rows(store.dir).has(id);
}

/** Close a live delegation; the status that its row has afterwards. */
async function close(id: string): Promise<string | undefined> {
	await pd.appendDelegationTransition(store.dir, id, { status: 'stale' });
	return rows(store.dir).get(id)?.record.status;
}

const budgetSignal = (): boolean => {
	const signal = readDelegationHealthArtifact(store.dir)?.lastUncertainty;
	return signal?.source === 'compaction' && /budget/i.test(signal.reason);
};

describe('#4204 AC15 — the row limit', () => {
	it(
		'2,100 live and 2,100 old closed rows: one closing update starts the recovery',
		async () => {
			const oldRows = old(2_100);
			await seedStore(store.dir, { rows: [...live(2_100), ...oldRows] });

			const newBefore = await dispatch('new-before');
			const closing = await close('live-7');
			const oldLeft = present(store.dir, ids(oldRows)).length;
			const newAfter = await dispatch('new-after');
			const liveLeft = [...rows(store.dir).values()].filter(
				({ record }) => record.status === 'running',
			).length;

			expect(
				{
					newBefore,
					closing,
					oldLeft,
					signal: budgetSignal(),
					newAfter,
					liveLeft,
				},
				'AC15-TARGET: an update was refused at the row limit',
			).toEqual({
				newBefore: false,
				closing: 'stale',
				oldLeft: 0,
				signal: true,
				newAfter: true,
				liveLeft: 2_099,
			});
		},
		TIMEOUT,
	);

	it(
		'4,200 live rows: the update lands and a pass runs, new delegations stay refused',
		async () => {
			await seedStore(store.dir, { rows: live(4_200) });

			const newBefore = await dispatch('new-before');
			const closing = await close('live-7');
			const passRan = !rows(store.dir).has(SENTINEL);
			const newAfter = await dispatch('new-after');

			expect(
				{ newBefore, closing, passRan, signal: budgetSignal(), newAfter },
				'AC15-TARGET: an update was refused at the row limit',
			).toEqual({
				newBefore: false,
				closing: 'stale',
				passRan: true,
				signal: true,
				newAfter: false,
			});
		},
		TIMEOUT,
	);

	it(
		'an update of the closed row that is first in line for deletion keeps that row',
		async () => {
			await seedStore(store.dir, {
				ledger: [running('live-first', 1)],
				rows: [...live(2_100), ...old(2_060)],
			});
			const seeded = rows(store.dir).get('old-0')?.revision ?? 0;

			await pd.markLegacyCoderSettlementTransferPending(store.dir, 'old-0', {
				taskId: '1.1',
				transitionId: 'transition-1',
				updatedAt: NOW - HOUR,
			});
			const row = rows(store.dir).get('old-0');

			expect(
				{
					marker: row?.record.legacyCoderSettlementTransfer?.transitionId,
					revision: row?.revision,
				},
				'AC15-TARGET: an update was refused at the row limit',
			).toEqual({ marker: 'transition-1', revision: seeded + 1 });
		},
		TIMEOUT,
	);

	it(
		'a pending row updated at the limit stays pending and its revision rises',
		async () => {
			const review: Rec = {
				...base('review-lane', NOW - HOUR),
				status: 'pending',
				batchId: 'batch-1',
				laneId: 'lane-1',
				workflowLane: 'base',
				mode: 'swarm-pr-review:base',
				workspace: {
					directory: store.dir,
					gitHead: null,
					dirtyHash: null,
					prHeadSha: 'a'.repeat(40),
					scope: null,
				},
			};
			await seedStore(store.dir, { rows: [...live(4_200), review] });
			const seeded = rows(store.dir).get('review-lane')?.revision ?? 0;

			const failure = await pd
				.recordPrReviewBudgetExhaustion(store.dir, 'review-lane', 'duration')
				.then(
					() => null,
					(error: Error) => error.message,
				);
			const row = rows(store.dir).get('review-lane');
			const newAfter = await dispatch('new-after');

			expect(
				{
					failure,
					status: row?.record.status,
					exhausted: row?.record.prReviewBudgetExhausted,
					revision: row?.revision,
					newAfter,
				},
				'AC15-TARGET: an update was refused at the row limit',
			).toEqual({
				failure: null,
				status: 'pending',
				exhausted: 'duration',
				revision: seeded + 1,
				newAfter: false,
			});
		},
		TIMEOUT,
	);

	it(
		'a batch at the limit keeps and updates every row that it writes',
		async () => {
			// One batch writes both records from one snapshot. They are first in line
			// for deletion, so a clean-up before one write could delete the row of
			// the other.
			const owing = ['owing-0', 'owing-1'].map((id) =>
				closed(id, NOW - 5 * DAY, {
					closeoutAdvisories: [advisory(`bgc1:${id}`, NOW - 2 * DAY)],
				}),
			);
			const young = Array.from({ length: 2_060 }, (_, i) =>
				closed(`young-${i}`, NOW - HOUR, {
					prompt: body(1, 'p'),
					result: body(1, 'r'),
				}),
			);
			await seedStore(store.dir, {
				ledger: [running('live-first', 1)],
				rows: [...live(2_100), ...young, ...owing],
				// No compaction after the batch: only the batch writes these rows.
				arm: false,
			});
			// Seeded twice: a row that is deleted and written again restarts at 1.
			putRows(store.dir, owing);
			const seeded = ids(owing).map((id) => rows(store.dir).get(id)?.revision);

			await pd.acknowledgeObservedBackgroundAdvisories(store.dir, PARENT, [
				advisory('bgc1:owing-0', NOW).message,
			]);
			const stored = rows(store.dir);
			const after = ids(owing).map((id) => {
				const row = stored.get(id);
				return {
					advisory: row?.record.closeoutAdvisories?.[0]?.state,
					revisionRose: (row?.revision ?? 0) > 2,
				};
			});

			expect(
				{ seeded, after },
				'AC15-TARGET: an update was refused at the row limit',
			).toEqual({
				seeded: [2, 2],
				after: [
					{ advisory: 'delivered', revisionRose: true },
					{ advisory: 'delivered', revisionRose: true },
				],
			});
		},
		TIMEOUT,
	);

	it(
		'the limit is exact: the row that reaches it is accepted, the next one is refused',
		async () => {
			// `seedStore` adds two rows; nothing here can be cleaned up.
			await seedStore(store.dir, {
				ledger: [running('live-first', 1)],
				rows: live(LIMIT - 3),
			});

			const reaches = await dispatch('new-reaches');
			const exceeds = await dispatch('new-exceeds');
			const closing = await close('live-7');

			expect(
				{ reaches, exceeds, closing, rows: rows(store.dir).size },
				'AC15-TARGET: an update was refused at the row limit',
			).toEqual({
				reaches: true,
				exceeds: false,
				closing: 'stale',
				rows: LIMIT,
			});
		},
		TIMEOUT,
	);
});
