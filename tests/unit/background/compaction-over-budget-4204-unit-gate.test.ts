/**
 * #4204 — when a pass is repeated: by size and time after an over-budget pass,
 * also below the 1 MiB mark and when a pass fails; at once in a new process.
 * A pass is counted by its first act, the note that it leaves in the memo.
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
import {
	readDelegationHealthArtifact,
	writeDelegationHealthArtifact,
} from '../../../src/background/delegation-health';
import * as logger from '../../../src/utils/logger';
import {
	checkpointIsComplete,
	checkpointPath,
	closed,
	DAY,
	fs,
	HOUR,
	has,
	ids,
	ledgerPath,
	MIN,
	makeStore,
	manifestPath,
	missing,
	mutate,
	NOW,
	path,
	pd,
	putRows,
	type Rec,
	restoreNow,
	rows,
	running,
	SENTINEL,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-gate-');
const files = pd._checkpointInternals;
const real = { ...files };
beforeEach(() => {
	store.reset();
	setNow(NOW);
	pd._internals.resetOverBudgetPassMemo();
	files.syncSleep = () => {};
});
afterEach(() => {
	Object.assign(files, real);
	pd._internals.resetOverBudgetPassMemo();
	restoreNow();
});
afterAll(store.dispose);

const PREFIX = 'delegation records exceed the checkpoint budget';
const overBudgetLive = (): Rec[] =>
	Array.from({ length: 6 }, (_, i) => running(`live-${i}`, 400_000));

const memo = () => [...pd._internals.overBudgetPassMemoSnapshot().values()];
const signal = () => readDelegationHealthArtifact(store.dir)?.lastUncertainty;
const ledgerSize = () => fs.statSync(ledgerPath(store.dir)).size;

/** Mutations at the given times; returns the times that started a pass. */
async function passesAt(times: number[], read = true): Promise<number[]> {
	const started: number[] = [];
	for (const now of times) {
		setNow(now);
		await mutate(store.dir, `mut-${now}`);
		if (memo()[0]?.at === now) started.push(now);
		if (read) pd.readDelegations(store.dir);
	}
	return started;
}

const seconds = (count: number) =>
	Array.from({ length: count }, (_, i) => NOW + (i + 1) * 1_000);

describe('#4204 the gate after an over-budget pass', () => {
	it('repeats after 10 minutes, in both directions of the clock', async () => {
		await seedStore(store.dir, { rows: overBudgetLive() });
		expect(
			await passesAt([
				NOW,
				NOW + 10 * MIN - 1,
				NOW - 10 * MIN + 1,
				NOW - 10 * MIN,
				NOW + 1,
			]),
		).toEqual([NOW, NOW - 10 * MIN, NOW + 1]);
	}, 60_000);

	it('repeats when the ledger moved by 256 KiB, up or down', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: overBudgetLive() });
		await mutate(dir, 'mut-0');
		pd.readDelegations(dir);
		const before = ledgerSize();
		putRows(dir, [running('grow-0', 200_000)]);
		pd.readDelegations(dir);
		expect(await passesAt([NOW + 1_000])).toEqual([]);
		putRows(dir, [running('grow-1', 100_000)]);
		pd.readDelegations(dir);
		expect(ledgerSize() - before).toBeGreaterThan(256 * 1024);
		expect(await passesAt([NOW + 2_000, NOW + 3_000])).toEqual([NOW + 2_000]);

		putRows(dir, [closed('grow-0', NOW), closed('grow-1', NOW)]);
		pd.readDelegations(dir);
		expect(await passesAt([NOW + 4_000, NOW + 5_000])).toEqual([NOW + 4_000]);
	}, 60_000);

	it('a process without a memo runs a pass at once', async () => {
		await seedStore(store.dir, { rows: overBudgetLive() });
		await mutate(store.dir, 'mut-0');
		pd.readDelegations(store.dir);
		expect(await passesAt([NOW + 1_000])).toEqual([]);
		pd._internals.resetOverBudgetPassMemo();
		expect(await passesAt([NOW + 2_000])).toEqual([NOW + 2_000]);
	}, 60_000);

	it('a ledger that falls below 1 MiB gives one checkpoint and no signal', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: overBudgetLive() });
		await mutate(dir, 'mut-0');
		expect(signal()?.reason).toStartWith(PREFIX);
		putRows(
			dir,
			Array.from({ length: 6 }, (_, i) => closed(`live-${i}`, NOW)),
		);
		pd.readDelegations(dir);
		expect(ledgerSize()).toBeLessThan(
			pd.DELEGATION_COMPACTION_HIGH_WATER_BYTES,
		);

		setNow(NOW + 1_000);
		await mutate(dir, 'mut-1');
		expect(fs.existsSync(manifestPath(dir))).toBe(true);
		expect(signal() ?? null).toBeNull();
		expect(memo()).toEqual([]);
		// The next mutation is an ordinary one below the mark.
		const published = fs.readFileSync(checkpointPath(dir), 'utf-8');
		setNow(NOW + HOUR);
		await mutate(dir, 'mut-2');
		expect(fs.readFileSync(checkpointPath(dir), 'utf-8')).toBe(published);
	}, 60_000);

	it('more than 2,048 small live records do not cause a pass on every mutation', async () => {
		const { dir } = store;
		await seedStore(dir, {
			rows: Array.from({ length: pd.MAX_CHECKPOINT_RECORDS }, (_, i) =>
				running(`live-${i}`, 1),
			),
			arm: false,
		});
		pd.readDelegations(dir);
		expect(ledgerSize()).toBeLessThan(
			pd.DELEGATION_COMPACTION_HIGH_WATER_BYTES,
		);
		await pd.compactBackgroundDelegations(dir, { force: true });
		expect(has(dir, SENTINEL)).toBe(false);
		expect(signal()?.reason).toContain('live records, at most 2048 fit');
		expect(await passesAt(seconds(6))).toEqual([]);
	}, 60_000);

	it('remembers at most 32 stores, oldest out first', async () => {
		const seen: string[] = [];
		for (let i = 0; i < 33; i++) {
			store.reset();
			await mutate(store.dir, 'mut-0');
			putRows(
				store.dir,
				Array.from({ length: 3 }, (_, n) => running(`big-${n}`, 750_000)),
			);
			await pd.compactBackgroundDelegations(store.dir, { force: true });
			seen.push(...pd._internals.overBudgetPassMemoSnapshot().keys());
			if (i === 0) expect(seen).toHaveLength(1);
		}
		const keys = [...pd._internals.overBudgetPassMemoSnapshot().keys()];
		expect(keys).toHaveLength(32);
		expect(keys).not.toContain(seen[0]);
	}, 120_000);
});

describe('#4204 a pass that fails', () => {
	const eperm = () =>
		Object.assign(new Error('EPERM: operation not permitted, unlink'), {
			code: 'EPERM',
		});

	/** Published checkpoint, then an over-budget store with much to remove. */
	async function seedWithCheckpoint(): Promise<string[]> {
		const { dir } = store;
		// The first ordinary read archives a checkpoint, so publish twice.
		await seedStore(dir, { rows: [running('first', 100)], arm: false });
		pd.readDelegations(dir);
		await pd.compactBackgroundDelegations(dir, { force: true });
		await mutate(dir, 'second');
		pd.readDelegations(dir);
		await pd.compactBackgroundDelegations(dir, { force: true });
		const old = Array.from({ length: 80 }, (_, i) =>
			closed(`old-${i}`, NOW - 5 * DAY),
		);
		putRows(dir, [...overBudgetLive(), ...old]);
		pd.readDelegations(dir);
		expect(fs.existsSync(manifestPath(dir))).toBe(true);
		expect(fs.existsSync(checkpointPath(dir))).toBe(true);
		return ids(old);
	}

	for (const held of ['checkpoint', 'manifest'] as const) {
		for (const read of [true, false]) {
			it(`${held} held, ${read ? 'with' : 'without'} reads: few passes, no lost row, a signal, and a later pass completes`, async () => {
				const { dir } = store;
				const warn = spyOn(logger, 'warn').mockImplementation(() => {});
				const old = await seedWithCheckpoint();
				const before = [...rows(dir).keys()];
				const target = { checkpoint: checkpointPath, manifest: manifestPath }[
					held
				](dir);
				let attempts = 0;
				files.removeOnce = (file) => {
					if (path.basename(file) !== path.basename(target)) {
						real.removeOnce(file);
						return;
					}
					attempts++;
					throw eperm();
				};
				try {
					expect(await passesAt(seconds(12), read)).toEqual([NOW + 1_000]);
					expect(
						warn.mock.calls.some(([text]) => String(text).includes('EPERM')),
					).toBe(true);
				} finally {
					warn.mockRestore();
				}
				// One pass, five tries. A read tries once more to remove a manifest that
				// has no checkpoint.
				expect(attempts).toBe(held === 'manifest' && read ? 5 + 12 : 5);
				expect(missing(dir, before)).toEqual([]);
				expect(signal()?.source).toBe('compaction');
				expect(signal()?.reason).toStartWith(PREFIX);
				expect(signal()?.reason).toContain('EPERM');
				expect(readDelegationHealthArtifact(dir)?.checkpoint === null).toBe(
					held === 'manifest',
				);

				files.removeOnce = real.removeOnce;
				expect(await passesAt([NOW + HOUR])).toEqual([NOW + HOUR]);
				expect(missing(dir, old)).toEqual(old);
				expect(fs.existsSync(manifestPath(dir))).toBe(false);
				expect(signal()?.reason).toStartWith(PREFIX);
				expect(signal()?.reason).not.toContain('EPERM');
			}, 60_000);
		}
	}

	it('a normal checkpoint directly after the failure clears its signal', async () => {
		const { dir } = store;
		await seedWithCheckpoint();
		files.removeOnce = () => {
			throw eperm();
		};
		await mutate(dir, 'mut-0');
		expect(signal()?.reason).toContain('EPERM');
		files.removeOnce = real.removeOnce;
		putRows(
			dir,
			Array.from({ length: 6 }, (_, i) => closed(`live-${i}`, NOW)),
		);
		pd.readDelegations(dir);
		setNow(NOW + HOUR);
		await mutate(dir, 'mut-1');
		expect(checkpointIsComplete(dir)).toBe(true);
		expect(signal() ?? null).toBeNull();
	}, 60_000);

	it('a normal checkpoint keeps a signal with another source or another text', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: [running('small', 100)], arm: false });
		for (const other of [
			{ reason: 'the row sync failed', at: NOW, source: 'compaction' },
			{ reason: `${PREFIX}: copied`, at: NOW, source: 'recovery' },
		]) {
			writeDelegationHealthArtifact(dir, { uncertainty: other });
			await pd.compactBackgroundDelegations(dir, { force: true });
			expect(fs.existsSync(manifestPath(dir))).toBe(true);
			expect(signal()).toEqual(other);
		}
	}, 60_000);

	for (const code of ['EPERM', 'EBUSY']) {
		it(`a removal that works on the last try is no failure (${code})`, async () => {
			const { dir } = store;
			const old = await seedWithCheckpoint();
			let attempts = 0;
			files.removeOnce = (file) => {
				if (++attempts < 5) {
					throw Object.assign(new Error(`${code}: unlink`), { code });
				}
				real.removeOnce(file);
			};
			await mutate(dir, 'mut-0');
			expect(missing(dir, old)).toEqual(old);
			expect(signal()?.reason).not.toContain(code);
		}, 60_000);
	}

	it('an error other than EBUSY or EPERM is not tried again', async () => {
		const { dir } = store;
		const old = await seedWithCheckpoint();
		let attempts = 0;
		files.removeOnce = () => {
			attempts++;
			throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
		};
		const result = await pd.compactBackgroundDelegations(dir, { force: true });
		expect(result.status).toBe('uncertain');
		expect(attempts).toBe(1);
		expect(missing(dir, old)).toEqual([]);
	}, 60_000);

	it('a long error text does not hide the signal', async () => {
		const { dir } = store;
		await seedWithCheckpoint();
		files.removeOnce = () => {
			throw new Error('x'.repeat(5_000));
		};
		await pd.compactBackgroundDelegations(dir, { force: true });
		expect(signal()?.reason).toStartWith(PREFIX);
	}, 60_000);

	it('a normal pass that fails after an over-budget pass is not tried on every mutation', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: overBudgetLive() });
		await mutate(dir, 'mut-0');
		putRows(dir, [closed('live-0', NOW), closed('live-1', NOW)]);
		pd.readDelegations(dir);
		let publications = 0;
		files.renameOnce = (from, to) => {
			if (path.basename(to) === path.basename(checkpointPath(dir))) {
				publications++;
				throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
			}
			real.renameOnce(from, to);
		};
		const warn = spyOn(logger, 'warn').mockImplementation(() => {});
		try {
			expect(await passesAt(seconds(6))).toEqual([NOW + 1_000]);
		} finally {
			warn.mockRestore();
		}
		expect(publications).toBe(1);
	}, 60_000);
});
