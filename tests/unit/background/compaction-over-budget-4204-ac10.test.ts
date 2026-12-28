/**
 * #4204 AC10 — unchanged behavior (green on the present code): a store that
 * fits publishes a checkpoint with the same content rules as before, and a
 * store without a database still skips with the present reasons.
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
	checkpointPath,
	closed,
	closeoutRec,
	DAY,
	deleteDb,
	fs,
	HOUR,
	ids,
	ledgerPath,
	makeStore,
	manifestPath,
	mutate,
	NOW,
	pd,
	pinned,
	type Rec,
	restoreNow,
	running,
	seedStore,
	sentinel,
	setNow,
	swarmPath,
	writeLedger,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-ac10-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

function readCheckpoint() {
	return JSON.parse(fs.readFileSync(checkpointPath(store.dir), 'utf-8')) as {
		sequence: number;
		records: Rec[];
		closed: Rec[];
		payloadChecksum: string;
	};
}

/** The present summary rule: drop prompt and result text, keep the rest. */
function summary(record: Rec): Rec {
	const { prompt: _p, taskChangeContext: _t, ...rest } = record;
	const strip = <T extends { text?: string; error?: string }>(r: T) => {
		const { text: _x, error: _e, ...kept } = r;
		return kept;
	};
	return {
		...rest,
		...(rest.result ? { result: strip(rest.result) } : {}),
		...(rest.terminalResult
			? {
					terminalResult: {
						...rest.terminalResult,
						result: strip(rest.terminalResult.result),
					},
				}
			: {}),
	} as Rec;
}

const byId = (records: readonly Rec[]) =>
	[...records].sort((a, b) => a.correlationId.localeCompare(b.correlationId));

describe('#4204 AC10 — a store that fits', () => {
	it('publishes full live records and body-less summaries of every closed record', async () => {
		const { dir } = store;
		const live = [
			running('live-0', 600_000),
			running('live-1', 600_000),
			pinned('live-adv'),
		];
		const closedSet = [
			closed('old-1', NOW - 40 * DAY),
			closed('young-1', NOW - HOUR),
			closeoutRec('no-journal', {
				updatedAt: NOW - 5 * DAY,
				recordedAt: NOW - 5 * DAY,
				journal: 'none',
			}),
		];
		await seedStore(dir, { rows: [...live, ...closedSet] });
		await mutate(dir, 'mut-1');

		const checkpoint = readCheckpoint();
		const manifest = JSON.parse(fs.readFileSync(manifestPath(dir), 'utf-8'));
		expect(manifest.sequence).toBe(checkpoint.sequence);
		expect(manifest.checkpointChecksum).toBe(checkpoint.payloadChecksum);
		expect(checkpoint.records.map((r) => r.correlationId).sort()).toEqual(
			[...ids(live), 'mut-1', 'seed-mutation'].sort(),
		);
		for (const want of live) {
			expect(
				Bun.deepEquals(
					checkpoint.records.find(
						(r) => r.correlationId === want.correlationId,
					),
					want,
					true,
				),
			).toBe(true);
		}
		expect(byId(checkpoint.closed)).toEqual(
			byId([sentinel(), ...closedSet].map(summary)),
		);

		deleteDb(dir);
		const scan = pd.scanDelegationsForRecovery(dir);
		expect(scan.status).toBe('ok');
		expect(scan.status === 'ok' ? scan.owners.length : 0).toBe(9);
	}, 60_000);

	it('under byte pressure from closed records alone, keeps the newest and evicts the oldest', async () => {
		const { dir } = store;
		const filler = Array.from({ length: 24 }, (_, i) =>
			closed(
				`filler-${String(i).padStart(2, '0')}`,
				NOW - 10 * DAY - i * HOUR,
				{
					closeoutAdvisories: [1, 2, 3, 4].map((n) =>
						advisory(`bgc1:f-${i}-${n}`, NOW - 20 * DAY, 'delivered', 4_000),
					),
				},
			),
		);
		await seedStore(dir, {
			rows: [
				...Array.from({ length: 4 }, (_, i) => running(`live-${i}`, 430_000)),
				...filler,
			],
		});
		await mutate(dir, 'mut-1');
		const kept = new Set(readCheckpoint().closed.map((r) => r.correlationId));
		expect(kept.has('filler-00')).toBe(true);
		expect(kept.has('filler-23')).toBe(false);
	}, 60_000);
});

describe('#4204 AC10 — a store without a database', () => {
	async function skipsWith(
		records: Rec[] | null,
		reason: string,
		force = true,
	): Promise<void> {
		store.reset();
		const { dir } = store;
		if (records) writeLedger(dir, records);
		const before = records ? fs.readFileSync(ledgerPath(dir), 'utf-8') : null;
		const result = await pd.compactBackgroundDelegations(dir, { force });
		expect(result).toEqual({ status: 'skipped', reason });
		expect(fs.existsSync(swarmPath(dir, 'swarm.db'))).toBe(false);
		expect(fs.existsSync(checkpointPath(dir))).toBe(false);
		if (before !== null) {
			expect(fs.readFileSync(ledgerPath(dir), 'utf-8') === before).toBe(true);
		}
	}

	it('no ledger, and a small ledger without force', async () => {
		await skipsWith(null, 'no ledger to compact');
		await skipsWith(
			[running('a', 10)],
			'ledger below the compaction high-water mark',
			false,
		);
	}, 60_000);

	it('the three over-budget reasons', async () => {
		await skipsWith(
			Array.from({ length: 2_100 }, (_, i) => running(`live-${i}`, 10)),
			`live record count 2100 exceeds the checkpoint budget ${pd.MAX_CHECKPOINT_RECORDS}`,
		);
		await skipsWith(
			Array.from({ length: 6 }, (_, i) => running(`live-${i}`, 400_000)),
			'serialized checkpoint exceeds the byte budget',
		);
		await skipsWith(
			Array.from({ length: 140 }, (_, i) =>
				closed(`young-${i}`, NOW - HOUR, {
					closeoutAdvisories: [1, 2, 3, 4].map((n) =>
						advisory(`bgc1:y-${i}-${n}`, NOW - DAY, 'delivered', 4_000),
					),
				}),
			),
			'checkpoint byte budget would evict a young closed summary',
		);
	}, 60_000);
});
