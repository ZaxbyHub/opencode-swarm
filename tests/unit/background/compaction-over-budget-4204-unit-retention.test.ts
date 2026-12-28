/**
 * #4204 — the retention class of a closed record: its limits, and that both
 * compaction passes and the row pruning use this one function.
 */

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
} from 'bun:test';
import { encodePrReviewCollectionReceiptFooter } from '../../../src/background/pr-review-collection-receipt';
import {
	advisory,
	body,
	checkpointIsComplete,
	closed,
	closeoutRec,
	DAY,
	getProjectDb,
	HOUR,
	has,
	ids,
	lostBodies,
	makeStore,
	missing,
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
	sha,
	storeFiles,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-retention-');
const realClass = pd._internals.closedRetentionClass;
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(() => {
	pd._internals.closedRetentionClass = realClass;
	restoreNow();
});
afterAll(store.dispose);

const HOLD = 14 * DAY;
const OLD = NOW - 30 * DAY;

const leased = (createdAt: number, leaseExpiresAt: number) => ({
	...advisory('bgc1:lease', createdAt),
	preparation: { id: 'p', preparedAt: NOW, leaseExpiresAt },
});

const overBudgetLive = (): Rec[] =>
	Array.from({ length: 6 }, (_, i) => running(`live-${i}`, 400_000));

describe('#4204 closedRetentionClass', () => {
	const step = (recordedAt: number, updatedAt = OLD) =>
		closeoutRec('r', { updatedAt, recordedAt });
	const throttled = step(NOW - DAY);
	throttled.closeout = {
		...throttled.closeout!,
		redriveAttempts: 1,
		lastRedriveAt: NOW,
	};
	const messages = (
		...closeoutAdvisories: NonNullable<Rec['closeoutAdvisories']>
	) => closed('r', OLD, { closeoutAdvisories });
	const cases: Array<[string, Rec, string]> = [
		['a pending step', step(NOW - HOLD + 1), 'step-held'],
		['a pending step of 14 days', step(NOW - HOLD), 'other'],
		['a pending step on a young record', step(NOW - DAY, NOW), 'step-held'],
		['a throttled replay', throttled, 'step-held'],
		['just under 72 h', closed('r', NOW - 72 * HOUR + 1), 'young'],
		['72 h', closed('r', NOW - 72 * HOUR), 'other'],
		['a live lease', messages(leased(NOW - HOLD + 1, NOW + 1)), 'young'],
		[
			'a lease that ends now',
			messages(leased(NOW - DAY, NOW)),
			'advisory-held',
		],
		[
			'a live lease on a message of 14 days',
			messages(leased(NOW - HOLD, NOW + HOUR)),
			'other',
		],
		[
			'a lease on an expired message beside an unread one',
			messages(leased(NOW - HOLD, NOW + HOUR), advisory('bgc1:b', NOW - DAY)),
			'advisory-held',
		],
		[
			'a delivered message',
			messages(advisory('bgc1:b', NOW, 'delivered')),
			'other',
		],
		...(['none', 'completed', 'orphaned', 'exhausted'] as const).map(
			(journal): [string, Rec, string] => [
				`a journal that is ${journal}`,
				closeoutRec('r', { updatedAt: OLD, recordedAt: NOW - DAY, journal }),
				'other',
			],
		),
	];
	for (const [name, record, expected] of cases) {
		it(`${name} is ${expected}`, () => {
			expect(realClass(record, NOW) as string).toBe(expected);
		});
	}
});

describe('#4204 one retention decision for every deletion', () => {
	it('the over-budget pass keeps and evicts by the class', async () => {
		const { dir } = store;
		await seedStore(dir, {
			rows: [...overBudgetLive(), closed('young', NOW - HOUR)],
		});
		pd._internals.closedRetentionClass = (record) =>
			record.correlationId === SENTINEL ? 'step-held' : 'other';
		await mutate(dir, 'mut-1');
		expect(has(dir, 'young')).toBe(false);
		expect(rows(dir).get(SENTINEL)?.record.prompt?.text).toBeDefined();
	}, 60_000);

	it('the normal pass keeps the bodies by the class', async () => {
		const { dir } = store;
		await seedStore(dir, {
			rows: [running('live-0', 600_000), running('live-1', 600_000)],
		});
		pd._internals.closedRetentionClass = () => 'step-held';
		await mutate(dir, 'mut-1');
		expect(checkpointIsComplete(dir)).toBe(true);
		expect(rows(dir).get(SENTINEL)?.record.prompt?.text).toBeDefined();
	}, 60_000);

	/** Closed rows whose row stamps have the order of `records`, oldest first. */
	async function closedRows(records: Rec[]): Promise<void> {
		const { dir } = store;
		await seedStore(dir, { rows: records, arm: false });
		const db = getProjectDb(dir);
		const stamp = db.query(
			"UPDATE coordination_state SET updated_at = ? WHERE namespace = 'background.pending-delegation' AND entity_key = ?",
		);
		db.transaction(() => {
			// The sentinel is the newest row, so it never decides a result here.
			for (const [i, id] of [...ids(records), SENTINEL].entries()) {
				expect(
					stamp.run(new Date(OLD + i * 1000).toISOString(), id).changes,
				).toBe(1);
			}
		})();
	}
	const small = (id: string): Rec => {
		const { prompt: _prompt, result: _result, ...rest } = closed(id, OLD);
		return rest;
	};
	const LIMIT = pd.MAX_CHECKPOINT_RECORDS;

	it('pruning deletes other rows before held ones, oldest first', async () => {
		const { dir } = store;
		const held = [
			closeoutRec('step', { updatedAt: OLD, recordedAt: NOW - DAY }),
			closed('young', NOW - HOUR),
			closed('unread', OLD, {
				closeoutAdvisories: [advisory('bgc1:unread', NOW - DAY)],
			}),
		];
		// With the sentinel: three closed rows over the bound.
		const plain = Array.from({ length: LIMIT - 1 }, (_, i) =>
			small(`plain-${i}`),
		);
		await closedRows([...held, ...plain]);
		await mutate(dir, 'mut-1');
		expect(missing(dir, ids(held))).toEqual([]);
		expect(missing(dir, ids(plain))).toEqual(['plain-0', 'plain-1', 'plain-2']);
	}, 60_000);

	it('pruning keeps its bound and takes the classes in order', async () => {
		const { dir } = store;
		pd._internals.closedRetentionClass = (record) => {
			const name = record.correlationId;
			if (name === 'other' || name === 'young') return name;
			return name === 'unread' ? 'advisory-held' : 'step-held';
		};
		const seeded = [
			...Array.from({ length: LIMIT - 1 }, (_, i) => small(`step-${i}`)),
			small('young'),
			small('unread'),
			small('other'),
		];
		// Each append removes the excess: three rows, then none.
		await closedRows(seeded);
		await mutate(dir, 'mut-1');
		expect(missing(dir, ids(seeded))).toEqual(['young', 'unread', 'other']);
		expect(
			[...rows(dir).values()].filter((r) => r.record.status === 'consumed')
				.length,
		).toBe(LIMIT);
	}, 60_000);

	it('pruning takes step-held rows last, but does take them', async () => {
		const { dir } = store;
		pd._internals.closedRetentionClass = (record) =>
			record.correlationId === 'young' ? 'young' : 'step-held';
		const seeded = [
			...Array.from({ length: LIMIT }, (_, i) => small(`step-${i}`)),
			small('young'),
		];
		await closedRows(seeded);
		await mutate(dir, 'mut-1');
		expect(missing(dir, ids(seeded))).toEqual(['step-0', 'young']);
	}, 60_000);
});

describe('#4204 a second over-budget pass finds nothing', () => {
	it('also with a step-held record and a young record that keeps its review receipt', async () => {
		const { dir } = store;
		const receipt: Rec = {
			...closed('receipt', NOW - HOUR),
			batchId: 'batch',
			laneId: 'lane',
			mode: 'swarm-pr-review:reviewer',
			workflowLane: 'wf',
		};
		const digest = sha('out');
		const footer = encodePrReviewCollectionReceiptFooter(
			receipt,
			{ digest },
			{
				assignedReviewItemIds: ['C-1'],
				acceptedReviewItemIds: ['C-1'],
				rejectedReviewItemIds: [],
			},
		);
		const text = `transcript\n${footer}`;
		receipt.result = { ...body(1, 'x'), text, chars: text.length, digest };
		const step = closeoutRec('step', { updatedAt: OLD, recordedAt: NOW - DAY });
		await seedStore(dir, { rows: [...overBudgetLive(), receipt, step] });
		await mutate(dir, 'mut-1');
		expect(has(dir, SENTINEL)).toBe(false);
		expect(rows(dir).get('receipt')?.record.result?.text).toBe(footer!);
		expect(lostBodies(dir, [step])).toEqual([]);

		pd.readDelegations(dir);
		const files = storeFiles(dir);
		const revisions = () => [...rows(dir)].map(([id, r]) => [id, r.revision]);
		const before = revisions();
		setNow(NOW + 1_000);
		const second = await pd.compactBackgroundDelegations(dir, { force: true });
		expect(second.status).toBe('compacted');
		expect(second.reason).toContain(', 0 removed');
		expect(storeFiles(dir)).toEqual(files);
		expect(revisions()).toEqual(before);
	}, 60_000);
});
