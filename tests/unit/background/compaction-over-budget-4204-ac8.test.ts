/**
 * #4204 AC8 — clearing a legacy coder-settlement transfer that is not there
 * does not change the record, so its 72 h window does not start again.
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
	closed,
	DAY,
	makeStore,
	NOW,
	pd,
	type Rec,
	restoreNow,
	rows,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-ac8-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

const OLD = NOW - 10 * DAY;

describe('#4204 AC8 — clearing a transfer marker that is not there', () => {
	it('target: clearing an absent marker writes nothing', async () => {
		const { dir } = store;
		const records: Rec[] = ([1, 2, 3, 4] as const).map((schemaVersion) =>
			closed(`v${schemaVersion}`, OLD, { schemaVersion }),
		);
		await seedStore(dir, { rows: records, arm: false });
		const written: string[] = [];
		for (const { correlationId } of records) {
			const before = rows(dir).get(correlationId)!;
			await pd.clearLegacyCoderSettlementTransferPending(dir, correlationId);
			const after = rows(dir).get(correlationId)!;
			const same = Bun.deepEquals(after.record, before.record, true);
			if (!same || after.revision !== before.revision) {
				written.push(correlationId);
			}
		}

		expect(written, 'AC8-TARGET: an absent marker clear wrote rows').toEqual(
			[],
		);
	}, 60_000);

	it('leaves the row, its age and its revision unchanged for every schema version', async () => {
		const { dir } = store;
		const records: Rec[] = ([1, 2, 3, 4] as const).map((schemaVersion) =>
			closed(`v${schemaVersion}`, OLD, { schemaVersion }),
		);
		await seedStore(dir, { rows: records, arm: false });
		for (const record of records) {
			const before = rows(dir).get(record.correlationId)!;
			await pd.clearLegacyCoderSettlementTransferPending(
				dir,
				record.correlationId,
			);
			const after = rows(dir).get(record.correlationId)!;
			expect(
				after.record,
				`AC8-DEFECT: clearing nothing changed ${record.correlationId}`,
			).toEqual(before.record);
			expect(
				after.revision,
				`AC8-DEFECT: clearing nothing wrote ${record.correlationId} again`,
			).toBe(before.revision);
			expect(after.record.updatedAt).toBe(OLD);
		}
	}, 60_000);

	// Control, green today: a marker that is there is still cleared.
	it('still clears a marker that is there', async () => {
		const { dir } = store;
		await seedStore(dir, {
			rows: [
				closed('marked', OLD, {
					status: 'completed',
					schemaVersion: 3,
					legacyCoderSettlementTransfer: {
						taskId: '1.1',
						transitionId: 't-1',
						updatedAt: OLD,
					},
				}),
			],
			arm: false,
		});
		await pd.clearLegacyCoderSettlementTransferPending(dir, 'marked');
		const after = rows(dir).get('marked')!.record;
		expect(after.legacyCoderSettlementTransfer).toBeUndefined();
	}, 60_000);
});
