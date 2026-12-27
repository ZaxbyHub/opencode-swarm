/**
 * #4204 — guard: with a database, a pass whose records do not fit never ends
 * as `skipped`, because then the authoritative rows are never cleaned. One case
 * for each exit of `compactDelegationsLocked`. Also what `/swarm status` prints
 * after such a pass, and the snapshot check of the row deletion.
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
	PROJECTION_MARKER_SUFFIX,
	readDelegationHealthArtifact,
} from '../../../src/background/delegation-health';
import {
	formatStatusMarkdown,
	getStatusData,
	handleStatusCommand,
} from '../../../src/services/status-service';
import {
	body,
	checkpointIsComplete,
	checkpointPath,
	closed,
	closeoutRec,
	DAY,
	deleteDb,
	fs,
	getProjectDb,
	HOUR,
	has,
	ids,
	ledgerPath,
	lostBodies,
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
	SEED_MUTATION,
	SENTINEL,
	seedStore,
	sentinel,
	setNow,
	storeFiles,
	writeLedger,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-exits-');
const files = pd._checkpointInternals;
const real = { ...files };
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(() => {
	Object.assign(files, real);
	restoreNow();
});
afterAll(store.dispose);

const projectionMarker = (dir: string) =>
	`${ledgerPath(dir)}${PROJECTION_MARKER_SUFFIX}`;
const live = (count: number, chars: number): Rec[] =>
	Array.from({ length: count }, (_, i) => running(`live-${i}`, chars));

const EXITS: Array<{ name: string; cause: string; records: () => Rec[] }> = [
	{
		name: 'too many live records',
		cause: 'live records, at most 2048 fit',
		records: () => live(pd.MAX_CHECKPOINT_RECORDS + 1, 1),
	},
	{
		name: 'a young record that does not fit',
		cause: 'live, step-held and young closed records need more',
		records: () => [...live(6, 400_000), closed('young', NOW - HOUR)],
	},
	{
		name: 'a serialized checkpoint over the limit',
		cause: 'the serialized checkpoint needs more',
		records: () => live(6, 400_000),
	},
];

describe('#4204 no byte or count exit skips a store with a database', () => {
	for (const { name, cause, records } of EXITS) {
		it(`${name}: cleans the rows`, async () => {
			const { dir } = store;
			const kept = records();
			await seedStore(dir, { rows: kept, arm: false });
			const result = await pd.compactBackgroundDelegations(dir, {
				force: true,
			});
			expect(result.reason).toContain(cause);
			expect(result.status).not.toBe('skipped');
			expect(result.status).toBe('compacted');
			expect(has(dir, SENTINEL)).toBe(false);
			expect(missing(dir, ids(kept))).toEqual([]);
			expect(fs.existsSync(checkpointPath(dir))).toBe(false);
		}, 60_000);

		it(`${name}: a store without a database still skips and changes nothing`, async () => {
			const { dir } = store;
			writeLedger(dir, [sentinel(), ...records()]);
			const before = storeFiles(dir);
			const result = await pd.compactBackgroundDelegations(dir, {
				force: true,
			});
			expect(result.status).toBe('skipped');
			expect(storeFiles(dir)).toEqual(before);
			expect(
				readDelegationHealthArtifact(dir)?.lastUncertainty?.reason,
			).toMatch(/budget.*compaction skipped/);
		}, 60_000);
	}

	it('an old step-held record that does not fit: kept with its bodies', async () => {
		const { dir } = store;
		const held = Array.from({ length: 3 }, (_, i) => ({
			...closeoutRec(`step-${i}`, {
				updatedAt: NOW - 30 * DAY,
				recordedAt: NOW - DAY,
			}),
			prompt: body(100_000, 'p'),
		}));
		await seedStore(dir, { rows: [...live(4, 430_000), ...held], arm: false });
		const result = await pd.compactBackgroundDelegations(dir, { force: true });
		expect(result.status).toBe('compacted');
		expect(result.reason).toContain('live, step-held and young');
		expect(has(dir, SENTINEL)).toBe(false);
		expect(missing(dir, ids(held))).toEqual([]);
		expect(lostBodies(dir, held)).toEqual([]);
	}, 60_000);

	it('nothing to remove, but an old checkpoint: the checkpoint goes', async () => {
		const { dir } = store;
		await seedStore(dir, {
			ledger: [running('a', 100)],
			rows: [running('b', 100)],
			arm: false,
		});
		// The first ordinary read archives a checkpoint, so publish twice.
		pd.readDelegations(dir);
		await pd.compactBackgroundDelegations(dir, { force: true });
		await mutate(dir, 'mut-1');
		pd.readDelegations(dir);
		await pd.compactBackgroundDelegations(dir, { force: true });
		putRows(dir, live(6, 400_000));
		pd.readDelegations(dir);
		expect(fs.existsSync(manifestPath(dir))).toBe(true);
		expect(fs.existsSync(checkpointPath(dir))).toBe(true);

		const before = [...rows(dir)].map(([id, row]) => [id, row.payload]);
		const result = await pd.compactBackgroundDelegations(dir, { force: true });
		expect(result.reason).toContain(', 0 removed');
		expect(fs.existsSync(manifestPath(dir))).toBe(false);
		expect(fs.existsSync(checkpointPath(dir))).toBe(false);
		expect([...rows(dir)].map(([id, row]) => [id, row.payload])).toEqual(
			before,
		);
	}, 60_000);

	it('live records over 4 MiB: the pass completes and marks the ledger, so that recovery reads it', async () => {
		const { dir } = store;
		const kept = live(11, 400_000);
		await seedStore(dir, { rows: kept });
		// The pass itself must write the marker.
		fs.rmSync(projectionMarker(dir));
		await pd.compactBackgroundDelegations(dir, { force: true });
		expect(has(dir, SENTINEL)).toBe(false);
		const health = readDelegationHealthArtifact(dir);
		const { size } = fs.statSync(ledgerPath(dir));
		expect(size).toBeGreaterThan(pd.MAX_RECOVERY_LEDGER_BYTES);
		expect(health?.ledger).toMatchObject({
			bytes: size,
			limitBytes: pd.MAX_RECOVERY_PROJECTION_BYTES,
			band: 'compact-overdue',
		});
		expect(health?.lastUncertainty?.reason).toContain('12 live');
		expect(health?.lastUncertainty?.reason).not.toContain('recovery bound');

		deleteDb(dir);
		const scan = pd.scanDelegationsForRecovery(dir);
		expect(scan.status === 'ok' ? ids(scan.owners).sort() : []).toEqual(
			[...ids(kept), SEED_MUTATION].sort(),
		);
		// Without the marker the same ledger can be a history: 4 MiB, as before.
		fs.rmSync(projectionMarker(dir));
		expect(pd.scanDelegationsForRecovery(dir)).toMatchObject({
			status: 'uncertain',
			reason: `background delegation ledger exceeds the ${pd.MAX_RECOVERY_LEDGER_BYTES}-byte recovery bound`,
		});
	}, 60_000);
});

describe('#4204 /swarm status after an over-budget pass', () => {
	it('prints no checkpoint and the reason, then the new checkpoint', async () => {
		const { dir } = store;
		const markdown = async () =>
			formatStatusMarkdown((await getStatusData(dir, {})) as never);
		await seedStore(dir, { rows: [running('small', 100)], arm: false });
		await pd.compactBackgroundDelegations(dir, { force: true });
		expect(await markdown()).toContain('Checkpoint #');

		putRows(dir, live(6, 400_000));
		await pd.compactBackgroundDelegations(dir, { force: true });
		const over = await markdown();
		expect(over).toContain('Checkpoint: none');
		expect(over).not.toContain('Checkpoint #');
		expect(over).toContain('delegation records exceed the checkpoint budget');
		const command = await handleStatusCommand(dir, {});
		expect(command).not.toContain('Checkpoint #');
		expect(command).toContain(
			'delegation records exceed the checkpoint budget',
		);

		putRows(
			dir,
			ids(live(6, 1)).map((id) => closed(id, NOW)),
		);
		await pd.compactBackgroundDelegations(dir, { force: true });
		const after = await markdown();
		expect(after).toContain('Checkpoint #');
		expect(after).not.toContain('exceed the checkpoint budget');
	}, 60_000);
});

describe('#4204 rows that change between the read and the deletion', () => {
	const shapes = {
		'over-budget': () => live(6, 400_000),
		normal: () => live(2, 100_000),
	};
	const changes: Record<string, () => Rec> = {
		'a changed row': () => ({
			...sentinel(),
			updatedAt: NOW,
			status: 'running',
		}),
		'a new row': () => closed('newcomer', NOW - 30 * DAY),
	};
	for (const [shape, records] of Object.entries(shapes)) {
		for (const [name, change] of Object.entries(changes)) {
			it(`${shape} pass, ${name}: nothing is deleted, the next pass works`, async () => {
				const { dir } = store;
				await seedStore(dir, { rows: records(), arm: false });
				const before = [...rows(dir).keys()];
				const changed = change();
				let done = false;
				files.renameOnce = (from, to) => {
					real.renameOnce(from, to);
					if (!done && path.basename(to) === pd.BACKGROUND_DELEGATIONS_FILE) {
						done = true;
						putRows(dir, [changed]);
					}
				};
				const result = await pd.compactBackgroundDelegations(dir, {
					force: true,
				});
				expect(done).toBe(true);
				expect(result.status).toBe('uncertain');
				expect(result.reason).toContain(
					'changed after the compaction snapshot',
				);
				expect([...rows(dir).keys()].sort()).toEqual(
					[...new Set([...before, changed.correlationId])].sort(),
				);
				expect(rows(dir).get(changed.correlationId)?.record).toEqual(changed);
				expect(readDelegationHealthArtifact(dir)?.lastUncertainty?.source).toBe(
					'compaction',
				);

				files.renameOnce = real.renameOnce;
				// An ordinary read repairs the ledger from the rows.
				expect(
					pd
						.readDelegations(dir)
						.map((r) => r.correlationId)
						.sort(),
				).toEqual([...rows(dir).keys()].sort());
				expect(
					(await pd.compactBackgroundDelegations(dir, { force: true })).status,
				).toBe('compacted');
				if (name === 'a changed row') {
					expect(rows(dir).get(SENTINEL)?.record).toEqual(changed);
				}
				if (shape === 'normal') expect(checkpointIsComplete(dir)).toBe(true);
			}, 60_000);
		}
	}
});

describe('#4204 a database without rows beside store files', () => {
	const all = () => [
		running('live', 100),
		closed('young', NOW - HOUR),
		closed('old', NOW - 30 * DAY),
	];

	it('records that are only in the checkpoint survive a forced pass', async () => {
		const { dir } = store;
		writeLedger(dir, all());
		await pd.compactBackgroundDelegations(dir, { force: true });
		expect(fs.readFileSync(ledgerPath(dir), 'utf-8')).toBe('');
		getProjectDb(dir);
		const before = storeFiles(dir);
		const result = await pd.compactBackgroundDelegations(dir, { force: true });
		expect(result.status).toBe('skipped');
		expect(result.reason).toContain('no delegation rows yet');
		expect(storeFiles(dir)).toEqual(before);
		await mutate(dir, 'after');
		expect(
			pd
				.readDelegations(dir)
				.map((r) => r.correlationId)
				.sort(),
		).toEqual(['after', 'live', 'old', 'young']);
	}, 60_000);

	for (const only of ['checkpoint', 'manifest'] as const) {
		it(`a ${only} alone is enough to stop the pass`, async () => {
			const { dir } = store;
			writeLedger(dir, all());
			await pd.compactBackgroundDelegations(dir, { force: true });
			const keep = {
				checkpoint: pd.BACKGROUND_DELEGATIONS_CHECKPOINT_FILE,
				manifest: pd.BACKGROUND_DELEGATIONS_MANIFEST_FILE,
			}[only];
			for (const name of Object.keys(storeFiles(dir))) {
				if (name !== keep) fs.rmSync(path.join(dir, '.swarm', name));
			}
			getProjectDb(dir);
			const before = storeFiles(dir);
			expect(Object.keys(before)).toEqual([keep]);
			await pd.compactBackgroundDelegations(dir, { force: true });
			expect(storeFiles(dir)).toEqual(before);
		}, 60_000);
	}

	it('an empty store is compacted as before', async () => {
		const { dir } = store;
		getProjectDb(dir);
		writeLedger(dir, []);
		expect(
			(await pd.compactBackgroundDelegations(dir, { force: true })).status,
		).toBe('compacted');
	}, 60_000);
});

describe('#4204 a transfer refresh with nothing to change', () => {
	it('returns the stored record', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: [closed('kept', NOW - DAY)], arm: false });

		const result = await pd.clearLegacyCoderSettlementTransferPending(
			dir,
			'kept',
		);

		expect(result).toEqual(rows(dir).get('kept')!.record);
	}, 30_000);
});
