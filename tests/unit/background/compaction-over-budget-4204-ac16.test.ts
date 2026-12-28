/**
 * #4204 AC16 — a record whose timestamps are fractional, negative or too large
 * for the audit schema does not stop the checkpoint. The audit gets nonnegative
 * safe integers; the record keeps its own values.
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
	base,
	body,
	checkpointIsComplete,
	checkpointPath,
	closed,
	DAY,
	deleteDb,
	fs,
	HOUR,
	makeStore,
	mutate,
	NOW,
	pd,
	type Rec,
	restoreNow,
	running,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';

const TIMEOUT = 30_000;
const ODD = 'odd-timestamps';

const store = makeStore('swarm-bg-4204-ac16-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

/** Enough closed bodies to arm the trigger; as summaries they always fit. */
const filler = (): Rec[] =>
	Array.from({ length: 4 }, (_, i) =>
		closed(`filler-${i}`, NOW - DAY - i * HOUR, { prompt: body(400_000, 'p') }),
	);

/** Terminal, without a typed result: `completedAt` is the terminal time. */
const terminal = (extra: Partial<Rec>): Rec => ({
	...base(ODD, NOW - HOUR),
	status: 'cancelled',
	completedAt: NOW - HOUR,
	...extra,
});

/**
 * One ordinary mutation on a store with `record`: the audit times of the
 * checkpoint, and whether the record reads back unchanged from the files alone.
 */
async function publish(record: Rec) {
	const { dir } = store;
	await seedStore(dir, { rows: [...filler(), record] });
	await mutate(dir, 'mut-1');
	if (!checkpointIsComplete(dir)) return 'no complete checkpoint';
	const { audit } = JSON.parse(fs.readFileSync(checkpointPath(dir), 'utf-8'));
	deleteDb(dir);
	const back = pd
		.readDelegations(dir)
		.find((candidate) => candidate.correlationId === ODD);
	return {
		first: audit.firstDispatchAt,
		last: audit.lastTerminalAt,
		unchanged:
			back?.createdAt === record.createdAt &&
			back?.completedAt === record.completedAt,
	};
}

// The oldest ordinary record of every store here is the sentinel (30 days).
const OLDEST = NOW - 30 * DAY;
const CASES: Array<[string, Partial<Rec>, { first: number; last: number }]> = [
	['createdAt 0.5', { createdAt: 0.5 }, { first: 0, last: NOW - HOUR }],
	['createdAt -1', { createdAt: -1 }, { first: 0, last: NOW - HOUR }],
	[
		'completedAt with a fraction',
		{ completedAt: NOW - HOUR + 0.75 },
		{ first: OLDEST, last: NOW - HOUR },
	],
	[
		'completedAt over the safe integers',
		{ completedAt: 1e300 },
		{ first: OLDEST, last: Number.MAX_SAFE_INTEGER },
	],
];

describe('#4204 AC16 — timestamps that the audit schema rejects', () => {
	for (const [name, extra, times] of CASES) {
		it(
			`${name}: the checkpoint is published`,
			async () => {
				const result = await publish(terminal(extra));

				expect(
					result,
					'AC16-TARGET: a timestamp of one record stopped the checkpoint',
				).toEqual({ ...times, unchanged: true });
			},
			TIMEOUT,
		);
	}

	it(
		'a live record with such timestamps keeps its own values',
		async () => {
			// A pending advisory keeps the record live: the checkpoint holds it in
			// full, not as a summary copy.
			const result = await publish(
				terminal({
					schemaVersion: 3,
					createdAt: 0.5,
					completedAt: NOW - HOUR + 0.75,
					advisoryInbox: advisory(`bgc1:${ODD}`, NOW - HOUR),
				}),
			);

			expect(
				result,
				'AC16-TARGET: a timestamp of one record stopped the checkpoint',
			).toEqual({ first: 0, last: NOW - HOUR, unchanged: true });
		},
		TIMEOUT,
	);

	it(
		'a store without a terminal record has no last terminal time',
		async () => {
			const { dir } = store;
			await seedStore(dir, {
				ledger: [running('live-first', 1)],
				rows: Array.from({ length: 4 }, (_, i) => running(`big-${i}`, 400_000)),
			});
			await mutate(dir, 'mut-1');
			expect(checkpointIsComplete(dir)).toBe(true);
			const { audit } = JSON.parse(
				fs.readFileSync(checkpointPath(dir), 'utf-8'),
			);

			expect(
				{ first: audit.firstDispatchAt, last: audit.lastTerminalAt },
				'AC16-DEFECT: ordinary timestamps are not kept in the audit',
			).toEqual({ first: NOW - HOUR, last: null });
		},
		TIMEOUT,
	);

	it(
		'ordinary timestamps reach the audit unchanged',
		async () => {
			const created = NOW - 40 * DAY;
			const result = await publish(terminal({ createdAt: created }));

			expect(
				result,
				'AC16-DEFECT: ordinary timestamps are not kept in the audit',
			).toEqual({ first: created, last: NOW - HOUR, unchanged: true });
		},
		TIMEOUT,
	);
});
