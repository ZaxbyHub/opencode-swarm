/**
 * #4204 — `/swarm close` deletes the database. The delegations must survive it:
 * the last writes, a store over 4 MiB, a store with a published checkpoint, and
 * the coder reservations. If the ledger cannot be written, the database stays.
 */

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
} from 'bun:test';
import { handleCloseCommand } from '../../../src/commands/close';
import { _internals as closeInternals } from '../../../src/commands/close/internals';
import { initProject } from '../../helpers/git-init-project';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import {
	checkpointPath,
	closeAllProjectDbs,
	closed,
	fs,
	getProjectDb,
	HOUR,
	ledgerPath,
	makeStore,
	manifestPath,
	mutate,
	NOW,
	PARENT,
	path,
	pd,
	pendingInput,
	putRows,
	restoreNow,
	rows,
	running,
	setNow,
	swarmPath,
	writeLedger,
} from './_compaction-over-budget-4204-helpers';

const TIMEOUT = 120_000;
const store = makeStore('swarm-bg-4204-close-');
const { unlinkActiveStateFileWithRetry } = closeInternals;
const { maxProjectionBytes } = pd._internals;
let environment: ReturnType<typeof createIsolatedTestEnv> | undefined;
beforeEach(() => {
	environment = createIsolatedTestEnv();
	store.reset();
	safeRmRecursive(path.join(store.dir, '.git'));
	initProject(store.dir);
	setNow(NOW);
});
afterEach(() => {
	restoreNow();
	closeInternals.unlinkActiveStateFileWithRetry =
		unlinkActiveStateFileWithRetry;
	pd._internals.maxProjectionBytes = maxProjectionBytes;
	closeAllProjectDbs();
	environment?.cleanup();
});
afterAll(store.dispose);

const databaseExists = () => fs.existsSync(swarmPath(store.dir, 'swarm.db'));
const statuses = () =>
	new Map(
		pd.readDelegations(store.dir).map((r) => [r.correlationId, r.status]),
	);
async function close(): Promise<string> {
	const output = await handleCloseCommand(store.dir, []);
	closeAllProjectDbs();
	return output;
}

/** A new delegation and an update that no ordinary read follows. */
async function lastWrites(): Promise<string[]> {
	const { dir } = store;
	await mutate(dir, 'late-new');
	const update = await pd.appendDelegationTransition(dir, 'first', {
		status: 'stale',
	});
	expect(update?.status).toBe('stale');
	// The premise of these tests: the ledger is behind the rows.
	const ledger = fs.readFileSync(ledgerPath(dir), 'utf-8');
	expect(ledger.includes('late-new')).toBe(false);
	return [...rows(dir).keys()];
}

async function publish(): Promise<void> {
	const { dir } = store;
	// The first ordinary read archives a checkpoint, so publish twice.
	for (const id of ['between-0', 'between-1']) {
		await pd.compactBackgroundDelegations(dir, { force: true });
		await mutate(dir, id);
		pd.readDelegations(dir);
	}
	await pd.compactBackgroundDelegations(dir, { force: true });
	expect(fs.existsSync(manifestPath(dir))).toBe(true);
	expect(fs.existsSync(checkpointPath(dir))).toBe(true);
}

/** 11 live records of 400 KB: more than 4 MiB. The first pass runs here. */
async function growOver4MiB(): Promise<void> {
	putRows(
		store.dir,
		Array.from({ length: 11 }, (_, i) =>
			running(`live-${i}`, 400_000, NOW - HOUR + i),
		),
	);
	pd.readDelegations(store.dir);
	await mutate(store.dir, 'first-pass');
}

async function expectNothingLost(before: string[]): Promise<void> {
	const { dir } = store;
	const after = statuses();
	expect(before.filter((id) => !after.has(id))).toEqual([]);
	expect(after.get('first')).toBe('stale');
	expect(after.get('late-new')).toBe('pending');
	const created = await pd.recordPendingDelegation(dir, pendingInput('next'));
	expect(created?.correlationId).toBe('next');
	const updated = await pd.appendDelegationTransition(dir, 'late-new', {
		status: 'stale',
	});
	expect(updated?.status).toBe('stale');
	expect(statuses().size).toBe(before.length + 1);
}

describe('#4204 delegations after /swarm close', () => {
	const shapes: Array<[string, boolean, () => Promise<void>]> = [
		['a small store', false, async () => {}],
		['a small store with a published checkpoint', false, publish],
		['a store over 4 MiB', true, growOver4MiB],
		[
			'a store over 4 MiB that had published a checkpoint',
			true,
			async () => {
				await publish();
				await growOver4MiB();
			},
		],
	];
	for (const [name, large, prepare] of shapes) {
		for (const recreated of [false, true]) {
			it(
				`${name}${recreated ? ', then a new empty database' : ''}: the last writes are kept, and work goes on`,
				async () => {
					const { dir } = store;
					await mutate(dir, 'first');
					pd.readDelegations(dir);
					await prepare();
					const before = await lastWrites();

					await close();

					expect(databaseExists()).toBe(false);
					expect(fs.existsSync(checkpointPath(dir))).toBe(false);
					expect(fs.existsSync(manifestPath(dir))).toBe(false);
					expect(
						fs.statSync(ledgerPath(dir)).size > pd.MAX_RECOVERY_LEDGER_BYTES,
					).toBe(large);
					if (recreated) getProjectDb(dir);
					expect(pd.scanDelegationsForRecovery(dir).status).toBe('ok');
					await expectNothingLost(before);
				},
				TIMEOUT,
			);
		}
	}

	it(
		'a ledger that was never imported stays as it is',
		async () => {
			const { dir } = store;
			writeLedger(dir, [running('legacy', 100, NOW - HOUR)]);
			const ledger = fs.readFileSync(ledgerPath(dir), 'utf-8');
			getProjectDb(dir);
			await close();
			expect(databaseExists()).toBe(false);
			expect(fs.readFileSync(ledgerPath(dir), 'utf-8')).toBe(ledger);
			expect([...statuses().keys()]).toEqual(['legacy']);
		},
		TIMEOUT,
	);

	it(
		'a write that comes while the database is removed waits, and is not lost',
		async () => {
			const { dir } = store;
			await mutate(dir, 'first');
			let write: Promise<unknown> | undefined;
			let first = '';
			let removed = false;
			closeInternals.unlinkActiveStateFileWithRetry = async (file) => {
				if (path.basename(file) === 'swarm.db') {
					write = pd.recordPendingDelegation(dir, pendingInput('during'));
					// Long enough for a writer that finds the lock free. A write that
					// ends in this time goes to the database that is removed next.
					first = await Promise.race([
						write.then(() => 'the write ended before the removal'),
						Bun.sleep(1_500).then(() => 'the write waited'),
					]);
				}
				await unlinkActiveStateFileWithRetry(file);
				// An open handle of the writer would keep the file on Windows, and
				// lose the write on POSIX, where the removal still works.
				if (path.basename(file) === 'swarm.db') removed = !databaseExists();
			};
			await handleCloseCommand(dir, []);
			expect(first).toBe('the write waited');
			expect(removed).toBe(true);
			expect(await write).toMatchObject({ correlationId: 'during' });
			expect([...statuses().keys()].sort()).toEqual(['during', 'first']);
		},
		TIMEOUT,
	);
});

describe('#4204 a close that cannot write the ledger', () => {
	const failures: Record<string, () => void> = {
		'a ledger that would be too large to recover from': () => {
			pd._internals.maxProjectionBytes = 10;
		},
		'a row that this version cannot read': () => {
			getProjectDb(store.dir).run(
				"UPDATE coordination_state SET payload = '{}' WHERE entity_key = 'late-new'",
			);
		},
	};
	for (const [name, fail] of Object.entries(failures)) {
		it(
			`${name}: keeps swarm.db and says so`,
			async () => {
				const { dir } = store;
				await mutate(dir, 'first');
				pd.readDelegations(dir);
				await lastWrites();
				const ledger = fs.readFileSync(ledgerPath(dir), 'utf-8');
				fail();

				const output = await close();

				expect(output).toContain(
					'Preserved swarm.db because the background delegations could not be written to their ledger',
				);
				expect(databaseExists()).toBe(true);
				expect(fs.readFileSync(ledgerPath(dir), 'utf-8')).toBe(ledger);
				expect(rows(dir).has('late-new')).toBe(true);
			},
			TIMEOUT,
		);
	}
});

describe('#4204 coder reservations after /swarm close', () => {
	it(
		'are complete without a refresh: each write also writes their file',
		async () => {
			const { dir } = store;
			await mutate(dir, 'first');
			const reserved = await pd.reserveBackgroundCoderSlot(dir, {
				parentSessionId: PARENT,
				planTaskId: '1.1',
				callID: 'call-1',
				maxConcurrent: 2,
			});
			expect(reserved.ok).toBe(true);
			const before = pd.scanBackgroundCoderReservationsForAdmission(dir);
			await close();
			expect(databaseExists()).toBe(false);
			expect(pd.scanBackgroundCoderReservationsForAdmission(dir)).toEqual(
				before,
			);
			expect(before).toMatchObject({
				status: 'ok',
				reservations: [{ planTaskId: '1.1' }],
			});
		},
		TIMEOUT,
	);
});

// A closed record keeps its state also when it is not the last write.
it(
	'#4204 a record that was closed before the close does not come back as live',
	async () => {
		const { dir } = store;
		await mutate(dir, 'first');
		putRows(dir, [closed('done', NOW - HOUR)]);
		await close();
		expect(statuses().get('done')).toBe('consumed');
	},
	TIMEOUT,
);
