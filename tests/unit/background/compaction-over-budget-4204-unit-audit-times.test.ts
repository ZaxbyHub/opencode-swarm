/**
 * #4204, plan item 13 — an odd record time does not stop the checkpoint of a
 * store without a database either, and any other mismatch with the checkpoint
 * schema still stops the pass before it changes the store.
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
	closeoutRec,
	DAY,
	fs,
	HOUR,
	makeStore,
	NOW,
	pd,
	putRows,
	restoreNow,
	rows,
	running,
	seedStore,
	setNow,
	storeFiles,
	swarmPath,
	writeLedger,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-audit-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

const readCheckpoint = () =>
	JSON.parse(fs.readFileSync(checkpointPath(store.dir), 'utf-8'));

describe('#4204 the audit part of a checkpoint', () => {
	it('a store without a database publishes a checkpoint with odd record times', async () => {
		const { dir } = store;
		writeLedger(dir, [
			running('live-0', 10),
			{ ...running('odd-0', 10), createdAt: 0.5 },
			{
				...closed('odd-1', NOW - HOUR),
				status: 'cancelled',
				completedAt: NOW - HOUR + 0.75,
			},
		]);

		const result = await pd.compactBackgroundDelegations(dir, { force: true });

		expect({ status: result.status, reason: result.reason }).toEqual({
			status: 'compacted',
			reason: undefined,
		});
		expect(fs.existsSync(swarmPath(dir, 'swarm.db'))).toBe(false);
		const { audit, records } = readCheckpoint();
		expect({
			first: audit.firstDispatchAt,
			last: audit.lastTerminalAt,
			own: records.find(
				(record: { correlationId: string }) => record.correlationId === 'odd-0',
			)?.createdAt,
		}).toEqual({ first: 0, last: NOW - HOUR, own: 0.5 });
	}, 30_000);

	it('another mismatch skips the pass and changes no store file and no row', async () => {
		const { dir } = store;
		await seedStore(dir, { arm: false, rows: [running('live-0', 10)] });
		await pd.compactBackgroundDelegations(dir, { force: true });
		expect(checkpointIsComplete(dir)).toBe(true);
		// The largest count that the schema accepts: one more delegation is over it.
		const checkpoint = readCheckpoint();
		checkpoint.audit.dispatchCount = Number.MAX_SAFE_INTEGER;
		fs.writeFileSync(checkpointPath(dir), JSON.stringify(checkpoint));
		putRows(dir, [running('live-1', 10)]);
		const before = { files: storeFiles(dir), rows: rows(dir) };

		const result = await pd.compactBackgroundDelegations(dir, { force: true });

		expect(result).toEqual({
			status: 'skipped',
			reason: 'generated checkpoint failed schema normalization',
		});
		expect({ files: storeFiles(dir), rows: rows(dir) }).toEqual(before);
	}, 30_000);
});

describe('#4204 a store without a database keeps the closed order', () => {
	it('stores a record with a pending closeout step as a summary', async () => {
		const { dir } = store;
		const held = closeoutRec('held-0', {
			updatedAt: NOW - 4 * DAY,
			recordedAt: NOW - DAY,
		});
		// With a database this record is step-held and keeps its bodies.
		expect(pd._internals.closedRetentionClass(held, NOW)).toBe('step-held');
		writeLedger(dir, [running('live-0', 10), held]);

		const result = await pd.compactBackgroundDelegations(dir, { force: true });

		expect(result.status).toBe('compacted');
		const stored = readCheckpoint().closed.find(
			(record: { correlationId: string }) => record.correlationId === 'held-0',
		);
		expect(stored?.status).toBe('completed');
		expect({
			prompt: stored?.prompt,
			text: stored?.result?.text,
			terminalText: stored?.terminalResult?.result?.text,
		}).toEqual({});
	}, 30_000);
});
