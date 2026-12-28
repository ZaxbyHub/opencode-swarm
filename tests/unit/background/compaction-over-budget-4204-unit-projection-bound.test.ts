/**
 * #4204 — how much of a ledger strict recovery reads without a database: 64 MiB
 * for a marked projection of the rows, 4 MiB for every other ledger. What the
 * refusal says, where it is shown, and that its repair works.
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
	MAX_RECOVERY_PROJECTION_BYTES,
	PROJECTION_MARKER_SUFFIX,
	readDelegationHealthArtifact,
	recoveryLedgerLimitBytes,
} from '../../../src/background/delegation-health';
import {
	formatStatusMarkdown,
	getStatusData,
} from '../../../src/services/status-service';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import {
	closeAllProjectDbs,
	deleteDb,
	fs,
	getProjectDb,
	ids,
	ledgerPath,
	makeStore,
	manifestPath,
	NOW,
	path,
	pd,
	pendingInput,
	type Rec,
	restoreNow,
	running,
	seedStore,
	setNow,
	swarmPath,
	writeLedger,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-bound-');
const { maxProjectionBytes } = pd._internals;
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(() => {
	pd._internals.maxProjectionBytes = maxProjectionBytes;
	restoreNow();
});
afterAll(store.dispose);

const HINT = 'keep .swarm/background-delegations.jsonl';
const marker = () => `${ledgerPath(store.dir)}${PROJECTION_MARKER_SUFFIX}`;
/** 11 records of 400 KB: a ledger of 4.4 MB. */
const large = (): Rec[] =>
	Array.from({ length: 11 }, (_, i) => running(`live-${i}`, 400_000));
const status = async () =>
	formatStatusMarkdown((await getStatusData(store.dir, {})) as never);
const lastUncertainty = () =>
	readDelegationHealthArtifact(store.dir)?.lastUncertainty;

describe('#4204 a ledger over 4 MiB that is no projection', () => {
	it('is refused without a database; the refusal carries a repair hint', async () => {
		const { dir } = store;
		writeLedger(dir, large());

		const scan = pd.scanDelegationsForRecovery(dir);
		expect(scan).toMatchObject({
			status: 'uncertain',
			reason:
				'background delegation ledger exceeds the 4194304-byte recovery bound',
			repairHint: expect.stringContaining(HINT),
		});
		expect(await pd.recordPendingDelegation(dir, pendingInput('new'))).toBe(
			null,
		);
		expect(lastUncertainty()?.repairHint).toContain(HINT);
	}, 60_000);

	it('keeps the hint when an empty database was created meanwhile', async () => {
		const { dir } = store;
		writeLedger(dir, large());
		getProjectDb(dir);

		// The reader records its own, more general reason after the import refusal.
		const read = pd.readDelegationsDetailed(dir);
		expect(read.status === 'uncertain' ? read.repairHint : '').toContain(HINT);
		expect(lastUncertainty()?.source).toBe('advisory-coordination-import');
		expect(lastUncertainty()?.repairHint).toContain(HINT);
		const scan = pd.scanDelegationsForRecovery(dir);
		expect(scan.status === 'uncertain' ? scan.repairHint : '').toContain(HINT);
	}, 60_000);

	it('is not called "full-history recovery" by /swarm status', async () => {
		const { dir } = store;
		writeLedger(dir, large());
		const over = await status();
		expect(over).toContain('Checkpoint: none (the ledger is over');
		expect(over).not.toContain('full-history recovery');
		expect(over).toContain('fail-closed');

		writeLedger(dir, large().slice(0, 2));
		expect(await status()).toContain(
			'Checkpoint: none (full-history recovery)',
		);
	}, 60_000);

	it('the repair of the hint works: with the database back, nothing is missing', async () => {
		const { dir } = store;
		const kept = large();
		await seedStore(dir, { rows: kept, arm: false });
		closeAllProjectDbs();
		const archived = path.join(dir, 'archived.db');
		fs.copyFileSync(swarmPath(dir, 'swarm.db'), archived);
		deleteDb(dir);
		writeLedger(dir, kept);
		safeRmRecursive(marker());
		expect(pd.scanDelegationsForRecovery(dir).status).toBe('uncertain');

		fs.copyFileSync(archived, swarmPath(dir, 'swarm.db'));
		const scan = pd.scanDelegationsForRecovery(dir);
		const owners = scan.status === 'ok' ? ids(scan.owners) : [];
		expect(ids(kept).filter((id) => !owners.includes(id))).toEqual([]);
		expect(
			(await pd.recordPendingDelegation(dir, pendingInput('new')))
				?.correlationId,
		).toBe('new');
	}, 60_000);
});

describe('#4204 a marked projection', () => {
	it('recovers over 4 MiB: every record, new delegations and updates', async () => {
		const { dir } = store;
		const kept = large();
		writeLedger(dir, kept);
		fs.writeFileSync(marker(), '');

		const scan = pd.scanDelegationsForRecovery(dir);
		expect(scan.status === 'ok' ? ids(scan.owners) : []).toEqual(ids(kept));
		expect(await status()).toContain('/ 64 MiB recovery bound');
		expect(
			(await pd.recordPendingDelegation(dir, pendingInput('new')))
				?.correlationId,
		).toBe('new');
		expect(
			(await pd.appendDelegationTransition(dir, 'live-0', { status: 'stale' }))
				?.status,
		).toBe('stale');
		expect(pd.readDelegations(dir).length).toBe(kept.length + 1);
	}, 60_000);

	it('has a finite bound: one byte over 64 MiB is refused with the hint', () => {
		const { dir } = store;
		writeLedger(dir, []);
		fs.writeFileSync(marker(), '');
		// Sparse: the size check comes before any read.
		fs.truncateSync(ledgerPath(dir), MAX_RECOVERY_PROJECTION_BYTES + 1);

		expect(pd.scanDelegationsForRecovery(dir)).toMatchObject({
			status: 'uncertain',
			reason:
				'background delegation ledger exceeds the 67108864-byte recovery bound',
			repairHint: expect.stringContaining(HINT),
		});
		safeRmRecursive(ledgerPath(dir));
	});

	it('a ledger of exactly 64 MiB is read in full', () => {
		const { dir } = store;
		const line = (r: Rec) => `${JSON.stringify(r)}\n`;
		const kept: Rec[] = [];
		let size = 0;
		const add = (record: Rec) => {
			kept.push(record);
			size += line(record).length;
		};
		const full = line(running('full-000', 400_000)).length;
		while (size + 2 * full <= MAX_RECOVERY_PROJECTION_BYTES) {
			add(running(`full-${String(kept.length).padStart(3, '0')}`, 400_000));
		}
		add(running('part', 200_000));
		const overhead = line(running('last', 100_000)).length - 100_000;
		add(running('last', MAX_RECOVERY_PROJECTION_BYTES - size - overhead));
		writeLedger(dir, kept);
		fs.writeFileSync(marker(), '');
		expect(fs.statSync(ledgerPath(dir)).size).toBe(
			MAX_RECOVERY_PROJECTION_BYTES,
		);

		const scan = pd.scanDelegationsForRecovery(dir);
		expect(scan.status === 'ok' ? ids(scan.owners) : []).toEqual(ids(kept));
		safeRmRecursive(ledgerPath(dir));
	}, 60_000);

	it('close writes up to the bound that recovery reads, and not one byte more', async () => {
		const { dir } = store;
		// The writer and the reader have one and the same limit.
		expect(maxProjectionBytes).toBe(MAX_RECOVERY_PROJECTION_BYTES);
		await seedStore(dir, { rows: large(), arm: false });
		let removals = 0;
		const refreshAndRemove = () =>
			pd.removeDatabaseAfterDelegationRefresh(dir, async () => {
				removals += 1;
			});
		await refreshAndRemove();
		const { size } = fs.statSync(ledgerPath(dir));
		expect(size).toBeGreaterThan(pd.MAX_RECOVERY_LEDGER_BYTES);

		pd._internals.maxProjectionBytes = size;
		await refreshAndRemove();
		expect(removals).toBe(2);
		pd._internals.maxProjectionBytes = size - 1;
		await expect(refreshAndRemove()).rejects.toThrow(
			`need ${size} bytes, and recovery reads at most ${size - 1}`,
		);
		expect(removals).toBe(2);
	}, 60_000);

	it('the marker does not count beside a manifest, where the ledger can be a tail', () => {
		const { dir } = store;
		expect(recoveryLedgerLimitBytes(dir)).toBe(pd.MAX_RECOVERY_LEDGER_BYTES);
		fs.writeFileSync(marker(), '');
		expect(recoveryLedgerLimitBytes(dir)).toBe(MAX_RECOVERY_PROJECTION_BYTES);
		fs.writeFileSync(manifestPath(dir), '{}');
		expect(recoveryLedgerLimitBytes(dir)).toBe(pd.MAX_RECOVERY_LEDGER_BYTES);
	});
});
