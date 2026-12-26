/**
 * #4204 AC11 — when a manifest is present and its checkpoint file is missing,
 * the repair hint does not tell the operator to delete the ledger: it can be
 * the only complete copy. A hint that says NOT to delete it is allowed.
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
	fs,
	getProjectDb,
	ledgerPath,
	makeStore,
	manifestPath,
	NOW,
	pd,
	pendingInput,
	restoreNow,
	rows,
	running,
	setNow,
	writeLedger,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-ac11-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

const VERB = '\\b(remove|delete|discard|erase|truncate|wipe|reset)\\b';
/** The ledger as the object of the verb, alone or at the end of a file list. */
const REMOVES_LEDGER = new RegExp(
	`${VERB}(?:[\\s,]|\\b(?:and|or|the|also|both)\\b|\\.swarm/background-delegations\\.(?:manifest|checkpoint)\\.json)*(?:(?:\\.swarm/)?background-delegations\\.jsonl|(?:(?:delegation|background) )?ledger\\b)`,
	'gi',
);

/** Instructions to get rid of the ledger that are not negated. */
function deletesLedger(hint: string | undefined): string[] {
	const text = hint ?? '';
	return [...text.matchAll(REMOVES_LEDGER)]
		.filter(
			(m) => !/(\bnot|\bnever|n't)\s+$/i.test(text.slice(0, m.index ?? 0)),
		)
		.map((m) => m[0]);
}

const NAMES_STORE_FILE =
	/background-delegations\.manifest\.json|background-delegations\.jsonl|\bmanifest\b|\bledger\b/i;

/** The operator still gets an instruction that names a file of the store. */
function assertUsableHint(hint: string | undefined, where: string): void {
	expect(
		hint ?? '',
		`AC11-DEFECT: ${where} has no repair hint naming the manifest or the ledger`,
	).toMatch(NAMES_STORE_FILE);
}

function judgeHint(hint: string | undefined) {
	return {
		usable: NAMES_STORE_FILE.test(hint ?? ''),
		deletes: deletesLedger(hint),
	};
}

/** Publish without a database, then lose the checkpoint file. */
async function manifestWithoutCheckpoint(): Promise<void> {
	const { dir } = store;
	writeLedger(dir, [running('a', 100), running('b', 100)]);
	const result = await pd.compactBackgroundDelegations(dir, { force: true });
	expect(result.status).toBe('compacted');
	expect(fs.existsSync(manifestPath(dir))).toBe(true);
	fs.rmSync(checkpointPath(dir));
	writeLedger(dir, [running('a', 100), running('b', 100)]);
}

describe('#4204 AC11 — repair hint for a missing checkpoint', () => {
	it('target: every surface gives a safe and usable hint', async () => {
		const { dir } = store;
		await manifestWithoutCheckpoint();
		const scan = pd.scanDelegationsForRecovery(dir);
		const read = pd.readDelegationsDetailed(dir);
		const artifact = readDelegationHealthArtifact(dir)?.lastUncertainty;
		const strict = scan.status === 'uncertain' ? scan.repairHint : undefined;
		const lenient = read.status === 'uncertain' ? read.repairHint : undefined;
		const safe = { usable: true, deletes: [] };

		expect(
			{
				strict: judgeHint(strict),
				lenient: judgeHint(lenient),
				artifact: judgeHint(artifact?.repairHint),
			},
			'AC11-TARGET: a repair hint is unsafe or unusable',
		).toEqual({ strict: safe, lenient: safe, artifact: safe });
	}, 60_000);

	it('self-check of the matcher', () => {
		const reset =
			'and remove .swarm/background-delegations.manifest.json, .swarm/background-delegations.checkpoint.json, and .swarm/background-delegations.jsonl to reset the store';
		expect(deletesLedger(reset).length).toBe(1);
		expect(deletesLedger('delete the ledger').length).toBe(1);
		for (const safe of [
			'remove .swarm/background-delegations.manifest.json (manifest only); recovery then falls back to the full-ledger read. For a rolled ledger they exist ONLY in the checkpoint — remove the checkpoint too or use the full reset below',
			'remove the manifest so that recovery reads the full ledger',
			'do not remove the ledger',
			'never delete .swarm/background-delegations.jsonl',
		]) {
			expect(deletesLedger(safe)).toEqual([]);
		}
	});

	it('strict and lenient readers without a database', async () => {
		const { dir } = store;
		await manifestWithoutCheckpoint();
		const scan = pd.scanDelegationsForRecovery(dir);
		expect(scan.status).toBe('uncertain');
		assertUsableHint(
			scan.status === 'uncertain' ? scan.repairHint : undefined,
			'the strict reader',
		);
		expect(
			deletesLedger(scan.status === 'uncertain' ? scan.repairHint : ''),
			'AC11-DEFECT: the strict reader tells the operator to delete the ledger',
		).toEqual([]);

		const read = pd.readDelegationsDetailed(dir);
		expect(read.status).toBe('uncertain');
		assertUsableHint(
			read.status === 'uncertain' ? read.repairHint : undefined,
			'the lenient reader',
		);
		expect(
			deletesLedger(read.status === 'uncertain' ? read.repairHint : ''),
			'AC11-DEFECT: the lenient reader tells the operator to delete the ledger',
		).toEqual([]);
		expect(
			deletesLedger(
				readDelegationHealthArtifact(dir)?.lastUncertainty?.repairHint,
			),
			'AC11-DEFECT: the health artifact tells the operator to delete the ledger',
		).toEqual([]);
		assertUsableHint(
			readDelegationHealthArtifact(dir)?.lastUncertainty?.repairHint,
			'the health artifact',
		);
		expect(fs.existsSync(ledgerPath(dir))).toBe(true);
	}, 60_000);

	it('a mutation on a store whose database has no rows yet', async () => {
		const { dir } = store;
		await manifestWithoutCheckpoint();
		getProjectDb(dir);
		expect(rows(dir).size).toBe(0);
		await pd.recordPendingDelegation(dir, pendingInput('c'));
		const signal = readDelegationHealthArtifact(dir)?.lastUncertainty;
		expect(signal?.reason).toMatch(/checkpoint/i);
		assertUsableHint(signal?.repairHint, 'the health artifact');
		expect(
			deletesLedger(signal?.repairHint),
			'AC11-DEFECT: the health artifact tells the operator to delete the ledger',
		).toEqual([]);
	}, 60_000);
});
