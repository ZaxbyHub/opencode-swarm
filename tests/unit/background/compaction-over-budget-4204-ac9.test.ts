/**
 * #4204 AC9 — an over-budget store shows this in the health artifact as
 * `lastUncertainty` with source `compaction` and a reason that names the
 * budget, also when there was nothing to remove; a later normal checkpoint
 * clears that signal and only that signal; the artifact keeps its present
 * schema.
 *
 * The key sets below are a frozen copy of the present schema, so that a schema
 * widened together with its reader is still caught.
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
	readDelegationHealthArtifact,
	writeDelegationHealthArtifact,
} from '../../../src/background/delegation-health';
import {
	checkpointIsComplete,
	checkpointPath,
	fs,
	has,
	makeStore,
	mutate,
	NOW,
	pd,
	type Rec,
	restoreNow,
	running,
	SENTINEL,
	seedStore,
	setNow,
	swarmPath,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-ac9-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

const overBudget = (): Rec[] =>
	Array.from({ length: 6 }, (_, i) => running(`live-${i}`, 400_000));

function extraKeys(value: unknown, allowed: string): string[] {
	if (!value) return [];
	const known = new Set(allowed.split(' '));
	return Object.keys(value as object).filter((k) => !known.has(k));
}

function assertPresentSchema(): void {
	const raw = JSON.parse(
		fs.readFileSync(
			swarmPath(store.dir, 'background-delegations-health.json'),
			'utf-8',
		),
	);
	expect(
		readDelegationHealthArtifact(store.dir),
		'AC9-DEFECT: the present reader rejects the artifact',
	).not.toBeNull();
	expect(raw.schemaVersion).toBe(1);
	expect(
		[
			...extraKeys(
				raw,
				'schemaVersion updatedAt ledger checkpoint recovery lastUncertainty lastCoordinationSkip counts maintenance',
			),
			...extraKeys(raw.ledger, 'bytes limitBytes pressurePct band'),
			...extraKeys(raw.lastUncertainty, 'reason at source repairHint'),
			...extraKeys(
				raw.checkpoint,
				'sequence createdAt liveRecords closedSummaries bytes audit',
			),
			...extraKeys(
				raw.checkpoint?.audit,
				'dispatchCount terminalsByStatus settledCount preservedCount lateTerminalCount compactedTransitionCount compactedRecordCount firstDispatchAt lastTerminalAt lastCompactionAt',
			),
			...extraKeys(
				raw.counts,
				'activeOwners pendingAdvisories lateTerminals orphanWorktreeOwners',
			),
		],
		'AC9-DEFECT: the artifact has fields an older version rejects',
	).toEqual([]);
}

function assertSignal(): void {
	const signal = readDelegationHealthArtifact(store.dir)?.lastUncertainty;
	expect(
		signal?.source,
		'AC9-DEFECT: no compaction signal on an over-budget store',
	).toBe('compaction');
	expect(
		signal?.reason,
		'AC9-DEFECT: the reason does not name the budget',
	).toMatch(/budget/i);
}

/** Finish the large delegations until a checkpoint is published. */
async function recover(): Promise<void> {
	let clock = NOW;
	for (let i = 0; i < 40; i++) {
		clock += 60_000;
		setNow(clock);
		if (i < 5) {
			await pd.appendDelegationTransition(store.dir, `live-${i}`, {
				status: 'cancelled',
			});
		} else {
			await mutate(store.dir, `mut-${i}`);
		}
		if (i >= 4 && checkpointIsComplete(store.dir)) break;
		pd.readDelegations(store.dir);
	}
	expect(
		checkpointIsComplete(store.dir),
		'AC9-DEFECT: no normal checkpoint after the records fit again',
	).toBe(true);
}

describe('#4204 AC9 — the over-budget signal', () => {
	it('target: a completed over-budget pass shows the signal', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: overBudget() });
		await mutate(dir, 'mut-1');
		const signal = readDelegationHealthArtifact(dir)?.lastUncertainty;

		expect(
			{
				completed: !has(dir, SENTINEL),
				source: signal?.source,
				namesBudget: /budget/i.test(signal?.reason ?? ''),
			},
			'AC9-TARGET: no completed pass with a budget signal',
		).toEqual({ completed: true, source: 'compaction', namesBudget: true });
	}, 60_000);

	it('is shown when there was nothing to remove', async () => {
		const { dir } = store;
		await seedStore(dir, {
			ledger: [running('seed-live', 100)],
			rows: overBudget(),
		});
		await mutate(dir, 'mut-1');
		assertSignal();
		assertPresentSchema();
	}, 60_000);

	it('is shown by a pass that completed', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: overBudget() });
		await mutate(dir, 'mut-1');
		expect(
			has(dir, SENTINEL),
			'AC9-DEFECT: no pass completes on the over-budget store',
		).toBe(false);
		assertSignal();
		assertPresentSchema();
	}, 60_000);

	it('is cleared by a later normal checkpoint', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: overBudget() });
		await mutate(dir, 'mut-1');
		assertSignal();
		await recover();
		expect(
			readDelegationHealthArtifact(dir)?.lastUncertainty?.source,
			'AC9-DEFECT: the compaction signal stayed after a normal checkpoint',
		).not.toBe('compaction');
		assertPresentSchema();
	}, 60_000);

	// Green today and must stay green: only the compaction signal is cleared.
	it('a normal checkpoint does not clear an unrelated signal', async () => {
		const { dir } = store;
		await seedStore(dir, {
			rows: [running('live-0', 600_000), running('live-1', 600_000)],
		});
		const unrelated = {
			reason: 'recovery saw something else',
			at: NOW,
			source: 'recovery',
		};
		writeDelegationHealthArtifact(dir, { uncertainty: unrelated });
		await mutate(dir, 'mut-1');
		expect(fs.existsSync(checkpointPath(dir))).toBe(true);
		expect(readDelegationHealthArtifact(dir)?.lastUncertainty).toEqual(
			unrelated,
		);
	}, 60_000);
});
