/**
 * #4204, plan item 12 — a new delegation that is refused at the row limit starts
 * a pass, also when the ledger is small, so that the next one can be accepted.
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
	fs,
	ids,
	ledgerPath,
	MIN,
	makeStore,
	NOW,
	pd,
	pendingInput,
	present,
	type Rec,
	restoreNow,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';
import {
	dispatch,
	firstLive,
	live,
	old,
	TIMEOUT,
	withStatus,
} from './_compaction-over-budget-4204-row-limit';

const store = makeStore('swarm-bg-4204-refusal-');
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

const signal = () => readDelegationHealthArtifact(store.dir)?.lastUncertainty;

/** A ledger below 1 MiB and no memo: soon after a checkpoint and a restart. */
async function seedSmallLedger(records: Rec[]): Promise<void> {
	await seedStore(store.dir, {
		arm: false,
		ledger: firstLive(),
		rows: records,
	});
	expect(fs.statSync(ledgerPath(store.dir)).size).toBeLessThan(
		pd.DELEGATION_COMPACTION_HIGH_WATER_BYTES,
	);
	expect(pd._internals.overBudgetPassMemoSnapshot().size).toBe(0);
}

describe('#4204 a refused new delegation starts a pass', () => {
	it(
		'two dispatches with no update between them',
		async () => {
			const { dir } = store;
			const removable = old(2_100);
			await seedSmallLedger([...live(2_100), ...removable]);

			const first = await dispatch(dir, 'new-1');
			const left = present(dir, ids(removable)).length;

			expect({ first, left, second: await dispatch(dir, 'new-2') }).toEqual({
				first: false,
				left: 0,
				second: true,
			});
		},
		TIMEOUT,
	);

	it(
		'a refused fallback promotion and its second try',
		async () => {
			const { dir } = store;
			const removable = old(2_100);
			await seedSmallLedger([...live(2_100), ...removable]);
			await pd.writeDelegationFallback(dir, pendingInput('fallback-1'));

			const first = await pd.promoteDelegationFallback(dir, 'fallback-1');
			const left = present(dir, ids(removable)).length;
			await pd.promoteDelegationFallback(dir, 'fallback-1');

			expect({
				first,
				left,
				recorded: present(dir, ['fallback-1']),
			}).toEqual({ first: null, left: 0, recorded: ['fallback-1'] });
		},
		TIMEOUT,
	);

	it(
		'two dispatches with exactly 2,048 live rows',
		async () => {
			const { dir } = store;
			const removable = old(2_100);
			// `seedStore` adds two live rows.
			await seedSmallLedger([...live(2_046), ...removable]);
			expect(withStatus(dir, 'running', 'pending').length).toBe(2_048);

			const first = await dispatch(dir, 'new-1');
			const left = present(dir, ids(removable)).length;
			const cause = signal()?.reason;

			expect({ first, left, second: await dispatch(dir, 'new-2') }).toEqual({
				first: false,
				left: 0,
				second: true,
			});
			expect(cause).toContain(
				'2048 live records and a refused new one, at most 2048 fit',
			);
		},
		TIMEOUT,
	);

	it(
		'two refusals with nothing to free: one pass, not two',
		async () => {
			const { dir } = store;
			await seedSmallLedger(live(4_200));

			const first = await dispatch(dir, 'new-1');
			expect({ first, pass: signal()?.at }).toEqual({
				first: false,
				pass: NOW,
			});
			setNow(NOW + MIN);
			const second = await dispatch(dir, 'new-2');

			// Every pass writes its own time into the signal.
			expect({ second, pass: signal()?.at }).toEqual({
				second: false,
				pass: NOW,
			});
		},
		TIMEOUT,
	);
});
