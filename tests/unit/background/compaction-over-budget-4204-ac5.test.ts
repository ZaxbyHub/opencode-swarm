/**
 * #4204 AC5 — a second pass with nothing to remove changes no store file and no
 * row (the health artifact is not a store file), and a store that stays over
 * budget does not run a full pass on every mutation.
 *
 * A full pass is detected by either of two effects inside the mutation itself:
 * it writes the health artifact (its `updatedAt` or the signal's `at`; the
 * clock advances before each mutation), or it reads the whole ledger more often
 * than an ordinary mutation on a small store does. So a pass that stays silent
 * when there is nothing to remove is still counted. Each mutation is followed
 * by an ordinary read, which keeps the ledger projection current (the field
 * cycle); that read is not counted. The limit (at most half of the mutations)
 * is deliberately loose: it does not fix a throttle design, it only rejects
 * "every mutation".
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
import { readDelegationHealthArtifact } from '../../../src/background/delegation-health';
import {
	fs,
	has,
	ledgerPath,
	makeStore,
	mutate,
	NOW,
	path,
	pd,
	restoreNow,
	rows,
	running,
	SENTINEL,
	seedStore,
	setNow,
	storeFiles,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-ac5-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

const MUTATIONS = 20;

async function seedOverBudget(): Promise<void> {
	const { dir } = store;
	await seedStore(dir, {
		rows: Array.from({ length: 6 }, (_, i) => running(`live-${i}`, 400_000)),
	});
	await mutate(dir, 'mut-first');
}

async function overBudgetAfterOnePass(): Promise<void> {
	const { dir } = store;
	await seedOverBudget();
	expect(
		has(dir, SENTINEL),
		'AC5-DEFECT: no first pass completes on the over-budget store',
	).toBe(false);
	pd.readDelegations(dir);
}

function rowStamps(): Record<string, string> {
	return Object.fromEntries(
		[...rows(store.dir)].map(([id, r]) => [
			id,
			`${r.revision}:${r.updatedAt}:${Bun.hash(r.payload)}`,
		]),
	);
}

/** Counts synchronous reads of the whole ledger until `stop` is called. */
function watchLedgerReads(dir: string): { stop: () => number } {
	const target = path.resolve(ledgerPath(dir)).toLowerCase();
	const isLedger = (file: unknown): boolean =>
		typeof file === 'string' && path.resolve(file).toLowerCase() === target;
	const open = new Map<number, { size: number; read: number }>();
	let count = 0;
	const real = {
		readFileSync: fs.readFileSync,
		openSync: fs.openSync,
		readSync: fs.readSync,
		closeSync: fs.closeSync,
	};
	type Fake = (...args: never[]) => unknown;
	const wrap = (name: keyof typeof real, fake: Fake) => {
		const spy = spyOn(fs, name);
		(
			spy as never as { mockImplementation: (f: Fake) => void }
		).mockImplementation(fake);
		return spy;
	};
	const call = (name: keyof typeof real, args: unknown[]): unknown =>
		(real[name] as (...a: unknown[]) => unknown)(...args);
	const spies = [
		wrap('readFileSync', (...args: unknown[]) => {
			if (isLedger(args[0]) || open.has(args[0] as number)) count++;
			return call('readFileSync', args);
		}),
		wrap('openSync', (...args: unknown[]) => {
			const fd = call('openSync', args) as number;
			if (isLedger(args[0]) && /^r/.test(String(args[1] ?? 'r'))) {
				open.set(fd, { size: fs.statSync(args[0] as string).size, read: 0 });
			}
			return fd;
		}),
		wrap('readSync', (...args: unknown[]) => {
			const n = call('readSync', args) as number;
			const file = open.get(args[0] as number);
			if (file && file.read < file.size) {
				file.read += n;
				if (file.read >= file.size) count++;
			}
			return n;
		}),
		wrap('closeSync', (...args: unknown[]) => {
			open.delete(args[0] as number);
			return call('closeSync', args);
		}),
	];
	return {
		stop: () => {
			for (const spy of spies) spy.mockRestore();
			return count;
		},
	};
}

/** Run one mutation and return how often it read the whole ledger. */
async function ledgerReadsOfMutation(id: string): Promise<number> {
	const watch = watchLedgerReads(store.dir);
	let reads = 0;
	try {
		await mutate(store.dir, id);
	} finally {
		reads = watch.stop();
	}
	return reads;
}

/** What an ordinary mutation reads when no pass can start. */
async function ordinaryReads(): Promise<number> {
	await mutate(store.dir, 'small-first');
	pd.readDelegations(store.dir);
	return ledgerReadsOfMutation('small-second');
}

/** Run mutations; stop once more than `stopAfter` of them ran a full pass. */
async function countFullPasses(ordinary: number, stopAfter: number) {
	const { dir } = store;
	let fullPasses = 0;
	const reads: number[] = [];
	for (let i = 0; i < MUTATIONS && fullPasses <= stopAfter; i++) {
		const now = NOW + (i + 1) * 1_000;
		setNow(now);
		const read = await ledgerReadsOfMutation(`mut-${i}`);
		reads.push(read);
		const health = readDelegationHealthArtifact(dir);
		const wrote =
			health?.updatedAt === now || health?.lastUncertainty?.at === now;
		if (wrote || read > ordinary) fullPasses++;
		pd.readDelegations(dir);
	}
	return { fullPasses, reads };
}

describe('#4204 AC5 — no repeated work on an over-budget store', () => {
	it('target: completes a first pass and then does not pass every time', async () => {
		const ordinary = await ordinaryReads();
		store.reset();
		await seedOverBudget();
		const firstPassCompleted = !has(store.dir, SENTINEL);
		pd.readDelegations(store.dir);
		const { fullPasses } = await countFullPasses(ordinary, MUTATIONS / 2);

		expect(
			{ firstPassCompleted, withinLimit: fullPasses <= MUTATIONS / 2 },
			'AC5-TARGET: no first pass, or a full pass on most mutations',
		).toEqual({ firstPassCompleted: true, withinLimit: true });
	}, 60_000);

	it('a second pass with nothing to remove changes no store file and no row', async () => {
		const { dir } = store;
		await overBudgetAfterOnePass();
		const files = storeFiles(dir);
		const before = rowStamps();
		expect(Object.keys(files).length).toBeGreaterThan(0);

		setNow(NOW + 1_000);
		await pd.compactBackgroundDelegations(dir, { force: true });
		expect(
			storeFiles(dir),
			'AC5-DEFECT: a pass with nothing to remove changed a store file',
		).toEqual(files);
		expect(
			rowStamps(),
			'AC5-DEFECT: a pass with nothing to remove changed a row',
		).toEqual(before);
	}, 60_000);

	it('does not run a full pass on every mutation, and leaves existing rows alone', async () => {
		const { dir } = store;
		const ordinary = await ordinaryReads();

		store.reset();
		await overBudgetAfterOnePass();
		const overDir = store.dir;
		const before = rowStamps();
		const { fullPasses, reads } = await countFullPasses(ordinary, MUTATIONS);
		console.log(
			`whole-ledger reads per mutation: small store ${ordinary}, over budget ${reads.join(',')}`,
		);
		expect(
			fullPasses,
			`AC5-DEFECT: ${fullPasses} of ${MUTATIONS} mutations ran a full pass on a store with nothing to remove`,
		).toBeLessThanOrEqual(MUTATIONS / 2);
		const after = rowStamps();
		expect(
			Object.keys(before).filter((id) => after[id] !== before[id]),
			'AC5-DEFECT: mutations changed rows that had nothing to change',
		).toEqual([]);
	}, 60_000);
});
