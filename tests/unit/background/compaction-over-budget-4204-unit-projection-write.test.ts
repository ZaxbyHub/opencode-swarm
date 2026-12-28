/**
 * #4204 — how the ledger is written as a projection of the rows: complete also
 * when nothing is removed, before anything else is deleted, once and not on each
 * read, all bytes, and never in place.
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
import { PROJECTION_MARKER_SUFFIX } from '../../../src/background/delegation-health';
import * as logger from '../../../src/utils/logger';
import {
	checkpointPath,
	closed,
	DAY,
	deleteDb,
	fs,
	getProjectDb,
	ids,
	ledgerPath,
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
	seedStore,
	setNow,
	storeFiles,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-write-');
const files = pd._checkpointInternals;
const real = { ...files };
const spies: Array<{ mockRestore: () => void }> = [];
beforeEach(() => {
	store.reset();
	setNow(NOW);
	pd._internals.resetOverBudgetPassMemo();
	files.syncSleep = () => {};
});
afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
	Object.assign(files, real);
	pd._internals.resetOverBudgetPassMemo();
	restoreNow();
});
afterAll(store.dispose);

const live = (): Rec[] =>
	Array.from({ length: 6 }, (_, i) => running(`live-${i}`, 400_000));
const force = () => pd.compactBackgroundDelegations(store.dir, { force: true });
const owners = (): string[] => {
	const scan = pd.scanDelegationsForRecovery(store.dir);
	expect(scan.status).toBe('ok');
	return scan.status === 'ok' ? ids(scan.owners) : [];
};
const temporary = () =>
	fs
		.readdirSync(path.join(store.dir, '.swarm'))
		.filter((name) => name.includes('.tmp-'));

/** Published checkpoint, then an over-budget store with something to remove. */
async function publishedThenOverBudget(): Promise<string[]> {
	const { dir } = store;
	// The first ordinary read archives a checkpoint, so publish twice.
	await seedStore(dir, { rows: [running('first', 100)], arm: false });
	pd.readDelegations(dir);
	await force();
	await mutate(dir, 'second');
	pd.readDelegations(dir);
	await force();
	const old = [closed('old-0', NOW - 5 * DAY), closed('old-1', NOW - 5 * DAY)];
	putRows(dir, [...live(), ...old]);
	pd.readDelegations(dir);
	expect(fs.existsSync(checkpointPath(dir))).toBe(true);
	expect(fs.existsSync(manifestPath(dir))).toBe(true);
	return ids(old);
}

describe('#4204 a pass with nothing to remove', () => {
	it('writes the ledger when a write since the last read is only in the rows', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: live(), arm: false });
		await force();
		// The first write runs an automatic pass; the next one is throttled. Both
		// add a live record: there is nothing to remove and no body to drop.
		await mutate(dir, 'early');
		await mutate(dir, 'late');
		expect(fs.readFileSync(ledgerPath(dir), 'utf-8').includes('late')).toBe(
			false,
		);

		expect((await force()).reason).toContain(', 0 removed');

		deleteDb(dir);
		expect(owners()).toContain('late');
	}, 60_000);

	it('marks a complete ledger that has no marker', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: live(), arm: false });
		await force();
		const marker = `${ledgerPath(dir)}${PROJECTION_MARKER_SUFFIX}`;
		fs.rmSync(marker);
		await force();
		expect(fs.existsSync(marker)).toBe(true);
	}, 60_000);
});

describe('#4204 a disk that cannot take the new ledger', () => {
	it('nothing is removed: checkpoint, manifest, ledger and rows stay', async () => {
		const { dir } = store;
		const old = await publishedThenOverBudget();
		const before = storeFiles(dir);
		spies.push(
			spyOn(fs, 'writeSync').mockImplementation(() => {
				throw Object.assign(new Error('ENOSPC: no space left on device'), {
					code: 'ENOSPC',
				});
			}),
		);
		const result = await force();
		expect(result.status).toBe('uncertain');
		expect(result.reason).toContain('ENOSPC');
		expect(storeFiles(dir)).toEqual(before);
		expect(missing(dir, old)).toEqual([]);
		expect(temporary()).toEqual([]);

		for (const spy of spies.splice(0)) spy.mockRestore();
		expect((await force()).status).toBe('compacted');
		expect(missing(dir, old)).toEqual(old);
	}, 60_000);
});

describe('#4204 a manifest that is left without a checkpoint', () => {
	it('one read repairs it, also when the archive name is taken; the next writes nothing', async () => {
		const { dir } = store;
		await publishedThenOverBudget();
		expect(fs.existsSync(`${manifestPath(dir)}.imported`)).toBe(true);
		files.removeOnce = (target) => {
			if (target === manifestPath(dir)) {
				throw Object.assign(new Error('EPERM: unlink'), { code: 'EPERM' });
			}
			real.removeOnce(target);
		};
		expect((await force()).status).toBe('uncertain');
		files.removeOnce = real.removeOnce;
		expect(fs.existsSync(manifestPath(dir))).toBe(true);
		expect(fs.existsSync(checkpointPath(dir))).toBe(false);

		expect(ids(pd.readDelegations(dir)).sort()).toEqual(
			[...rows(dir).keys()].sort(),
		);
		expect(fs.existsSync(manifestPath(dir))).toBe(false);
		const after = storeFiles(dir);
		pd.readDelegations(dir);
		expect(storeFiles(dir)).toEqual(after);

		const all = [...rows(dir).keys()].sort();
		deleteDb(dir);
		expect(owners().sort()).toEqual(all);
	}, 60_000);
});

// Two processes: this one reads without the lock, `/swarm close` is the other.
describe('#4204 a database that close removes during an ordinary read', () => {
	const shapes: Record<string, (dir: string) => void> = {
		'the read repairs an old ledger': () => {},
		'the read repairs it, and the archive name is free': (dir) =>
			fs.rmSync(`${ledgerPath(dir)}.imported`),
		'the read imports the ledger into an empty database': (dir) => {
			getProjectDb(dir).run('DELETE FROM coordination_state');
			getProjectDb(dir).run('DELETE FROM coordination_import');
			fs.rmSync(`${ledgerPath(dir)}.imported`);
		},
	};
	for (const [name, prepare] of Object.entries(shapes)) {
		it(`${name}: the ledger that close wrote stays`, async () => {
			const { dir } = store;
			await seedStore(dir, { rows: [running('known', 100)], arm: false });
			pd.readDelegations(dir);
			await mutate(dir, 'before');
			await mutate(dir, 'last-write');
			const line = (id: string) =>
				`${JSON.stringify(rows(dir).get(id)?.record)}\n`;
			const known = [...rows(dir).keys()].filter((id) => id !== 'last-write');
			const refreshed = [...known, 'last-write'].map(line).join('');
			// What the read finds: rows without the last write, and an older ledger.
			fs.writeFileSync(ledgerPath(dir), line('known'));
			getProjectDb(dir).run(
				"DELETE FROM coordination_state WHERE entity_key = 'last-write'",
			);
			prepare(dir);

			let closes = 0;
			const fsyncSync = fs.fsyncSync.bind(fs);
			// The first sync is the staged ledger: the rows were read, and no file
			// was replaced yet.
			spies.push(
				spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
					fsyncSync(fd);
					if (closes > 0) return;
					closes += 1;
					deleteDb(dir);
					fs.writeFileSync(ledgerPath(dir), refreshed);
				}),
			);
			const warnings: string[] = [];
			spies.push(
				spyOn(logger, 'warn').mockImplementation((message: string) => {
					warnings.push(message);
				}),
			);
			pd.readDelegations(dir);

			expect(closes).toBe(1);
			expect(fs.readFileSync(ledgerPath(dir), 'utf-8')).toBe(refreshed);
			expect(owners().sort()).toEqual([...known, 'last-write'].sort());
			expect(temporary()).toEqual([]);
			expect(warnings).toEqual([]);
		}, 60_000);
	}
});

describe('#4204 the durable write', () => {
	it('a write call that takes only a part of the bytes is continued', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: live(), arm: false });
		const writeSync = fs.writeSync.bind(fs) as (...args: unknown[]) => number;
		let calls = 0;
		spies.push(
			spyOn(fs, 'writeSync').mockImplementation(((
				fd: number,
				data: Uint8Array | string,
				offset?: number,
				length?: number,
			) => {
				if (typeof data === 'string') return writeSync(fd, data);
				calls += 1;
				return writeSync(
					fd,
					data,
					offset,
					Math.min(length ?? data.length, 1_000_000),
				);
			}) as never),
		);
		expect((await force()).status).toBe('compacted');
		expect(calls).toBeGreaterThan(2);
		for (const spy of spies.splice(0)) spy.mockRestore();
		const all = [...rows(dir).keys()];
		deleteDb(dir);
		expect(owners().sort()).toEqual(all.sort());
	}, 60_000);

	it('a write call that makes no progress fails and does not loop', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: live(), arm: false });
		const before = storeFiles(dir);
		spies.push(spyOn(fs, 'writeSync').mockImplementation(() => 0));
		const result = await force();
		expect(result.status).toBe('uncertain');
		expect(result.reason).toMatch(/only 0 of \d+ bytes/);
		expect(storeFiles(dir)).toEqual(before);
	}, 60_000);

	it('an ordinary read replaces the ledger by a rename and survives its failure', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: [running('a', 100)], arm: false });
		pd.readDelegations(dir);
		await mutate(dir, 'late');
		const warn = spyOn(logger, 'warn').mockImplementation(() => {});
		spies.push(warn);
		files.renameOnce = (from, to) => {
			if (to === ledgerPath(dir)) {
				throw Object.assign(new Error('EPERM: rename'), { code: 'EPERM' });
			}
			real.renameOnce(from, to);
		};
		// The rows are the authority: the answer is complete.
		expect(ids(pd.readDelegations(dir))).toContain('late');
		expect(warn.mock.calls.flat().join('\n')).toContain('EPERM: rename');
		expect(temporary()).toEqual([]);
		// Replaced as a whole or not at all: no half-written ledger.
		expect(fs.readFileSync(ledgerPath(dir), 'utf-8')).not.toContain('late');

		files.renameOnce = real.renameOnce;
		pd.readDelegations(dir);
		expect(fs.readFileSync(ledgerPath(dir), 'utf-8')).toContain('late');
	}, 60_000);
});
