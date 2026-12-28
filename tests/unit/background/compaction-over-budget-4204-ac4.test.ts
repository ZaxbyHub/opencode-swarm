/**
 * #4204 AC4 — a crash at any file or database write of an over-budget pass
 * loses no live, young or held record without a message.
 *
 * Method, independent of the order of writes: record every file mutation and
 * database commit of one complete pass; then, for each N, restore the same
 * store INTO THE SAME DIRECTORY (checkpoint and manifest are bound to it) and
 * make the Nth mutation and every later one throw EIO (a dead process writes
 * nothing more). Each crash state is judged with the database kept, deleted,
 * and deleted after one ordinary read.
 *
 * The completion gate is driven by an ordinary mutation. The crash sweep drives
 * the same pass with `force`, so that a gate on when passes start cannot make
 * injection points unreachable.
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
	judge,
	largeLiveStore,
	olderCheckpointStore,
	restoreSnapshot,
	snaps,
	snapshot,
	store,
	swarm,
	sweep,
} from './_compaction-over-budget-4204-crash';
import {
	checkpointPath,
	closed,
	fs,
	has,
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
} from './_compaction-over-budget-4204-helpers';

beforeEach(() => {
	store.reset();
	snaps.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(() => {
	store.dispose();
	snaps.dispose();
});

async function assertCrashSafe(expected: Expected): Promise<void> {
	snapshot('pre');
	restoreSnapshot('pre');
	await mutate(store.dir, 'gate-mutation');
	expect(
		has(store.dir, SENTINEL),
		'AC4-DEFECT: no pass completes on this over-budget store, so there is nothing to crash',
	).toBe(false);

	const result = await sweep(expected);
	expect(result.events.length).toBeGreaterThan(0);
	expect(result.events).toContain('db commit');
	expect(result.gaps).toEqual([]);
	expect(result.unreached).toEqual([]);
	expect(
		result.failures,
		`AC4-DEFECT: a crash lost or revived records (pass writes: ${result.events.join(', ')})`,
	).toEqual([]);
}

describe('#4204 AC4 — crash safety of an over-budget pass', () => {
	it('target: the pass completes and a crash in it loses nothing', async () => {
		const expected = await olderCheckpointStore(8_000);
		snapshot('pre');
		restoreSnapshot('pre');
		await mutate(store.dir, 'gate-mutation');
		const completed = !has(store.dir, SENTINEL);
		let problems = ['not swept: no pass completed'];
		if (completed) {
			const found = await sweep(expected);
			problems = [
				...found.failures,
				...found.gaps,
				...found.unreached.map((n) => `write ${n} not reached`),
				...(found.events.includes('db commit') ? [] : ['no db commit seen']),
			];
		}

		expect(
			{ completed, problems },
			'AC4-TARGET: the over-budget pass is absent or not crash safe',
		).toEqual({ completed: true, problems: [] });
	}, 110_000);

	it('(a) older published checkpoint beside the ledger: a closed record never comes back as live', async () => {
		await assertCrashSafe(await olderCheckpointStore(8_000));
	}, 110_000);

	it('(b) live set of more than 4 MiB', async () => {
		const expected = await largeLiveStore(8, 600_000);
		expect(
			fs.statSync(path.join(swarm(), pd.BACKGROUND_DELEGATIONS_FILE)).size,
		).toBeGreaterThan(4 * 1024 * 1024);
		await assertCrashSafe(expected);
	}, 110_000);

	it('(c) no older checkpoint', async () => {
		const expected = await largeLiveStore(6, 400_000);
		expect(fs.existsSync(checkpointPath(store.dir))).toBe(false);
		await assertCrashSafe(expected);
	}, 110_000);

	// Green on the present code on purpose: they show that the recorder sees the
	// writes of a real pass and that the judge reports a real loss.
	it('harness: records and reaches every write of a pass that completes today', async () => {
		const live = [running('live-0', 600_000), running('live-1', 600_000)];
		await seedStore(store.dir, { rows: live });
		snapshot('pre');
		const result = await sweep({
			live,
			young: [],
			held: [],
			closedIds: [SENTINEL],
		});
		console.log(`pass writes: ${result.events.join(' -> ')}`);
		console.log(`present-code findings: ${JSON.stringify(result.failures)}`);
		for (const file of ['checkpoint.json', 'manifest.json']) {
			expect(
				result.events.some((e) => e.startsWith('rename ') && e.endsWith(file)),
			).toBe(true);
		}
		expect(result.events.some((e) => e.endsWith('.jsonl'))).toBe(true);
		expect(result.events).toContain('db commit');
		expect(result.gaps).toEqual([]);
		expect(result.unreached).toEqual([]);
	}, 90_000);

	it('harness: the judge reports the known silent loss (ledger over 4 MiB, older checkpoint, no database)', async () => {
		const expected = await olderCheckpointStore(25_000);
		snapshot('pre');
		expect(judge('pre', 'db-kept', expected)).toEqual([]);
		const lost = judge('pre', 'db-deleted', expected);
		console.log(`known-loss findings: ${lost.length}: ${lost.slice(0, 3)}`);
		expect(lost.some((p) => p.startsWith('strict: '))).toBe(true);
	}, 90_000);
});
