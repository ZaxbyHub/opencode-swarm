/**
 * #4204 AC12 — a forced pass on a store whose database has no delegation rows
 * yet, beside a ledger with records, loses no record.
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
	fs,
	getProjectDb,
	HOUR,
	ids,
	ledgerPath,
	makeStore,
	mutate,
	NOW,
	pd,
	pinned,
	type Rec,
	restoreNow,
	rows,
	running,
	setNow,
	writeLedger,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-ac12-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

async function forcedPassKeepsAll(records: Rec[]): Promise<void> {
	const { dir } = store;
	getProjectDb(dir);
	writeLedger(dir, records);
	expect(rows(dir).size).toBe(0);

	await pd.compactBackgroundDelegations(dir, { force: true });

	const lost = (found: readonly Rec[]): string[] => {
		const have = new Set(found.map((r) => r.correlationId));
		return ids(records).filter((id) => !have.has(id));
	};
	expect(
		lost(pd.readDelegations(dir)),
		'AC12-DEFECT: records are lost after a forced pass on an empty database',
	).toEqual([]);
	const scan = pd.scanDelegationsForRecovery(dir);
	expect(scan.status).toBe('ok');
	expect(
		lost(scan.status === 'ok' ? scan.owners : []),
		'AC12-DEFECT: the strict reader has lost records',
	).toEqual([]);
	await mutate(dir, 'after');
	expect(
		lost(pd.readDelegations(dir)),
		'AC12-DEFECT: records are lost after the next mutation',
	).toEqual([]);
	const stored = new Map(
		pd.readDelegations(dir).map((r) => [r.correlationId, r]),
	);
	expect(
		records
			.filter(
				(r) =>
					r.status === 'running' &&
					!Bun.deepEquals(stored.get(r.correlationId), r, true),
			)
			.map((r) => r.correlationId),
		'AC12-DEFECT: live records lost content',
	).toEqual([]);
}

describe('#4204 AC12 — forced pass before the import', () => {
	it('target: a forced pass on an empty database loses nothing', async () => {
		const { dir } = store;
		const records = [
			running('live', 100),
			pinned('live-adv'),
			closed('young', NOW - HOUR),
			closed('old', NOW - 30 * DAY),
		];
		getProjectDb(dir);
		writeLedger(dir, records);
		await pd.compactBackgroundDelegations(dir, { force: true });
		const have = new Set(pd.readDelegations(dir).map((r) => r.correlationId));

		expect(
			ids(records).filter((id) => !have.has(id)),
			'AC12-TARGET: a forced pass on an empty database lost records',
		).toEqual([]);
	}, 60_000);

	it('a small ledger with live, young and old closed records', async () => {
		await forcedPassKeepsAll([
			running('live', 100),
			pinned('live-adv'),
			closed('young', NOW - HOUR),
			closed('old', NOW - 30 * DAY),
		]);
	}, 60_000);

	it('a ledger over the compaction trigger', async () => {
		const records = [running('big-0', 600_000), running('big-1', 600_000)];
		await forcedPassKeepsAll(records);
		expect(fs.existsSync(ledgerPath(store.dir))).toBe(true);
	}, 60_000);
});
