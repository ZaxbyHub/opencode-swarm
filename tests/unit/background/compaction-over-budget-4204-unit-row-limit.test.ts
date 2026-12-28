/**
 * #4204, plan item 12 — what an update does near and at the limit of 4,096 rows,
 * and which rows the clean-up before a write may delete.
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
import * as logger from '../../../src/utils/logger';
import {
	advisory,
	DAY,
	HOUR,
	ids,
	makeStore,
	NOW,
	PARENT,
	pd,
	present,
	restoreNow,
	rows,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';
import {
	dispatch,
	firstLive,
	live,
	old,
	stampRows,
	TIMEOUT,
	tieRows,
	withStatus,
	young,
} from './_compaction-over-budget-4204-row-limit';

const store = makeStore('swarm-bg-4204-row-limit-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
	pd._internals.resetOverBudgetPassMemo();
});
afterEach(() => {
	pd._internals.resetOverBudgetPassMemo();
	restoreNow();
});
afterAll(store.dispose);

describe('#4204 updates and the row limit', () => {
	it(
		'an update of the first row in line keeps it and the bound of 2,048',
		async () => {
			const { dir } = store;
			await seedStore(dir, {
				arm: false,
				ledger: firstLive(),
				rows: [...live(10), ...old(2_060)],
			});
			// A fast disk writes many rows in one millisecond: start from a full tie,
			// so that the order can only come from the stamps set here.
			tieRows(dir);
			stampRows(dir, old(2_060));
			const seeded = rows(dir).get('old-0')?.revision ?? 0;

			await pd.markLegacyCoderSettlementTransferPending(dir, 'old-0', {
				taskId: '1.1',
				transitionId: 'transition-1',
				updatedAt: NOW - HOUR,
			});

			// 12 too many: the 12 rows after the first one go.
			const left = withStatus(dir, 'cancelled');
			expect({
				revision: rows(dir).get('old-0')?.revision,
				closed: left.length,
				oldest: left.slice(0, 2),
			}).toEqual({
				revision: seeded + 1,
				closed: 2_048,
				oldest: ['old-0', 'old-13'],
			});
		},
		TIMEOUT,
	);

	it(
		'rows with one and the same write time: the bound and the updated row hold',
		async () => {
			const { dir } = store;
			await seedStore(dir, {
				arm: false,
				ledger: firstLive(),
				rows: [...live(10), ...old(2_060)],
			});
			tieRows(dir);

			await pd.markLegacyCoderSettlementTransferPending(dir, 'old-0', {
				taskId: '1.1',
				transitionId: 'transition-1',
				updatedAt: NOW - HOUR,
			});

			expect({
				closed: withStatus(dir, 'cancelled').length,
				updated: present(dir, ['old-0']),
				live: present(dir, ids(live(10))).length,
			}).toEqual({ closed: 2_048, updated: ['old-0'], live: 10 });
		},
		TIMEOUT,
	);

	it(
		'at the limit, a closing update as the first action starts the pass',
		async () => {
			const { dir } = store;
			const removable = old(2_100);
			// Armed: the ledger is over 1 MiB, and no pass ran in this process.
			await seedStore(dir, {
				ledger: firstLive(),
				rows: [...live(2_100), ...removable],
			});
			expect(pd._internals.overBudgetPassMemoSnapshot().size).toBe(0);

			const updated = await pd.appendDelegationTransition(dir, 'live-0', {
				status: 'completed',
			});

			const left = present(dir, ids(removable)).length;
			expect({
				updated: updated?.status,
				left,
				first: await dispatch(dir, 'new-1'),
			}).toEqual({ updated: 'completed', left: 0, first: true });
		},
		TIMEOUT,
	);

	it(
		'2,048 live and 2,048 young closed rows: no young row goes for a new delegation',
		async () => {
			const { dir } = store;
			const kept = young(2_048);
			await seedStore(dir, {
				arm: false,
				ledger: firstLive(),
				rows: [...live(2_046), ...kept],
			});
			expect(rows(dir).size).toBe(4_096);
			const warn = spyOn(logger, 'warn');
			try {
				expect(await dispatch(dir, 'new-1')).toBe(false);
				expect(warn.mock.calls.flat().join('\n')).toContain(
					'(4096 rows): new delegation new-1 refused; updates of recorded delegations are still accepted',
				);
			} finally {
				warn.mockRestore();
			}
			expect(present(dir, ids(kept)).length).toBe(2_048);

			const updated = await pd.appendDelegationTransition(dir, 'live-0', {
				status: 'completed',
			});
			expect({
				updated: updated?.status,
				young: present(dir, ids(kept)).length,
			}).toEqual({ updated: 'completed', young: 2_048 });
		},
		TIMEOUT,
	);

	it(
		'a batch of acknowledgements updates all its rows and creates none again',
		async () => {
			const { dir } = store;
			// The three rows of the batch are the first in line for deletion.
			const batch = ['old-0', 'old-1', 'old-2'];
			const message = (id: string) => `message of ${id}.`;
			const closedRows = old(2_060).map((record) => {
				const id = record.correlationId;
				if (!batch.includes(id)) return record;
				const unread = advisory(`bgc1:${id}`, NOW - 19 * DAY);
				return {
					...record,
					closeoutAdvisories: [{ ...unread, message: message(id) }],
				};
			});
			await seedStore(dir, {
				arm: false,
				ledger: firstLive(),
				rows: [...live(5), ...closedRows],
			});
			stampRows(dir, closedRows);
			const seeded = rows(dir);

			const count = await pd.acknowledgeObservedBackgroundAdvisories(
				dir,
				PARENT,
				[`host history: ${batch.map(message).join(' ')}`],
			);

			const after = rows(dir);
			expect({
				count,
				closed: withStatus(dir, 'cancelled').length,
				batch: batch.map((id) => [
					(after.get(id)?.revision ?? 0) - (seeded.get(id)?.revision ?? 0),
					after.get(id)?.record.closeoutAdvisories?.[0]?.state,
				]),
			}).toEqual({
				count: 3,
				closed: 2_048,
				batch: batch.map(() => [1, 'delivered']),
			});
		},
		TIMEOUT,
	);
});
