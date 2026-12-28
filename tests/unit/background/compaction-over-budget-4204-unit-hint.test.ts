/**
 * #4204 — a crash of an over-budget pass between the new ledger and the removal
 * of the manifest, then a lost database: every reader refuses, and each way in
 * the repair hint gives the result that the hint promises.
 */

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
} from 'bun:test';
import { readDelegationHealthArtifact } from '../../../src/background/delegation-health';
import {
	checkpointPath,
	closed,
	DAY,
	deleteDb,
	fs,
	ids,
	ledgerPath,
	makeStore,
	manifestPath,
	mutate,
	NOW,
	path,
	pd,
	putRows,
	type Rec,
	restoreNow,
	running,
	SENTINEL,
	seedStore,
	setNow,
	storeFiles,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-hint-');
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

const FILES = [
	pd.BACKGROUND_DELEGATIONS_FILE,
	pd.BACKGROUND_DELEGATIONS_CHECKPOINT_FILE,
	pd.BACKGROUND_DELEGATIONS_MANIFEST_FILE,
];

/**
 * `finished` is live in the published checkpoint (the backup) and closed for
 * more than 72 h in the database, so the pass evicts it.
 */
async function crashed(): Promise<{ backup: string; live: Rec[] }> {
	const { dir } = store;
	await seedStore(dir, {
		rows: [running('finished', 100, NOW - 9 * DAY)],
		arm: false,
	});
	pd.readDelegations(dir);
	await pd.compactBackgroundDelegations(dir, { force: true });
	await mutate(dir, 'between');
	// The first read archived the checkpoint; this one stays in place.
	pd.readDelegations(dir);
	await pd.compactBackgroundDelegations(dir, { force: true });
	const backup = path.join(dir, 'backup');
	fs.mkdirSync(backup);
	for (const name of FILES) {
		fs.copyFileSync(path.join(dir, '.swarm', name), path.join(backup, name));
	}

	const live = Array.from({ length: 6 }, (_, i) =>
		running(`live-${i}`, 400_000),
	);
	putRows(dir, [...live, closed('finished', NOW - 5 * DAY)]);
	pd.readDelegations(dir);
	files.syncSleep = () => {};
	files.removeOnce = (target) => {
		if (target === manifestPath(dir)) throw new Error('injected crash');
		real.removeOnce(target);
	};
	const result = await pd.compactBackgroundDelegations(dir, { force: true });
	expect(result.status).toBe('uncertain');
	Object.assign(files, real);
	expect(fs.existsSync(checkpointPath(dir))).toBe(false);
	expect(fs.existsSync(manifestPath(dir))).toBe(true);
	deleteDb(dir);
	return { backup, live };
}

function owners(): Map<string, Rec> {
	const scan = pd.scanDelegationsForRecovery(store.dir);
	expect(scan.status).toBe('ok');
	return new Map(
		(scan.status === 'ok' ? scan.owners : []).map((r) => [r.correlationId, r]),
	);
}

describe('#4204 the repair hint after a crash', () => {
	it('both readers refuse, show the hint, and keep the files', async () => {
		const { dir } = store;
		await crashed();
		const before = storeFiles(dir);
		const scan = pd.scanDelegationsForRecovery(dir);
		const read = pd.readDelegationsDetailed(dir);
		expect(scan.status).toBe('uncertain');
		expect(read.status).toBe('uncertain');
		const hint = scan.status === 'uncertain' ? scan.repairHint : undefined;
		expect(read.status === 'uncertain' ? read.repairHint : undefined).toBe(
			hint!,
		);
		expect(readDelegationHealthArtifact(dir)?.lastUncertainty?.repairHint).toBe(
			hint!,
		);
		for (const text of [
			'keep .swarm/background-delegations.jsonl',
			'Remove only .swarm/background-delegations.manifest.json',
			'records that were only in the lost checkpoint are missing',
			'First keep a copy of the present ledger',
			'loses all newer records',
			'Do not put an old checkpoint beside the present ledger',
		]) {
			expect(hint).toContain(text);
		}
		expect(storeFiles(dir)).toEqual(before);
	}, 60_000);

	it('"remove only the manifest": all live records, no evicted one', async () => {
		const { live } = await crashed();
		fs.rmSync(manifestPath(store.dir));
		const found = owners();
		expect(live.filter((r) => !found.has(r.correlationId))).toEqual([]);
		expect(found.get('live-0')).toEqual(live[0]!);
		expect(found.has('between')).toBe(true);
		expect(found.has('finished')).toBe(false);
		expect(found.has(SENTINEL)).toBe(false);
		expect(pd.readDelegationsDetailed(store.dir).status).toBe('ok');
	}, 60_000);

	it('"restore all three": the store equals the backup and has lost the newer records', async () => {
		const { dir } = store;
		const { backup, live } = await crashed();
		const present = path.join(dir, 'present.jsonl');
		fs.copyFileSync(ledgerPath(dir), present);
		for (const name of FILES) {
			fs.copyFileSync(path.join(backup, name), path.join(dir, '.swarm', name));
		}
		const found = owners();
		// What the hint warns about: back to the time of the backup.
		expect(found.get('finished')?.status).toBe('running');
		expect(ids(live).filter((id) => found.has(id))).toEqual([]);
		// The copy that the hint asks for still has them.
		const copy = fs.readFileSync(present, 'utf-8');
		expect(live.filter((r) => !copy.includes(`"${r.correlationId}"`))).toEqual(
			[],
		);
	}, 60_000);

	it('an invalid checkpoint keeps the reset hint', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: [running('a', 100)], arm: false });
		await pd.compactBackgroundDelegations(dir, { force: true });
		deleteDb(dir);
		fs.writeFileSync(checkpointPath(dir), '{');
		const scan = pd.scanDelegationsForRecovery(dir);
		expect(scan.status === 'uncertain' ? scan.repairHint : '').toContain(
			'to reset the store',
		);
	}, 60_000);
});
