/**
 * #4204 — what a pass leaves for the operator: one event with the counts of the
 * removed records, which a later pass does not overwrite, and the four counters
 * of the health artifact.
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
	_internals as coreEvents,
	readCoreEvents,
} from '../../../src/events/core-events';
import {
	base,
	closed,
	DAY,
	HOUR,
	makeStore,
	NOW,
	PARENT,
	pd,
	pinned,
	putRows,
	type Rec,
	restoreNow,
	rows,
	running,
	seedStore,
	setNow,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-record-');
beforeEach(() => {
	store.reset();
	setNow(NOW);
});
afterEach(restoreNow);
afterAll(store.dispose);

const overBudget = (): Rec[] =>
	Array.from({ length: 6 }, (_, i) => running(`live-${i}`, 400_000));
const force = () => pd.compactBackgroundDelegations(store.dir, { force: true });
/** Without the ledger size, which each case checks against the health artifact. */
const removals = () =>
	readCoreEvents(store.dir)
		.text.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.filter((event) => event.type === 'background_delegations_removed')
		.map(({ timestamp, ledgerBytes, ...counts }) => {
			expect(String(timestamp)).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
			expect(ledgerBytes).toBeNumber();
			return counts;
		});

describe('#4204 the event for removed records', () => {
	it('an over-budget pass that removes 2, then one that removes 0', async () => {
		const { dir } = store;
		await seedStore(dir, {
			rows: [
				...overBudget(),
				closed('old-0', NOW - 5 * DAY),
				closed('young-0', NOW - HOUR),
			],
			arm: false,
		});
		await force();
		const expected = [
			{
				type: 'background_delegations_removed',
				removedRecords: 2,
				keptLive: 7,
				keptClosed: 1,
				checkpointPublished: false,
			},
		];
		expect(removals()).toEqual(expected);

		expect((await force()).reason).toContain(', 0 removed');
		// The health artifact now says 0; the event with 2 is still there.
		expect(
			readDelegationHealthArtifact(dir)?.lastUncertainty?.reason,
		).toContain(', 0 removed');
		expect(removals()).toEqual(expected);
	}, 60_000);

	it('a pass that publishes a checkpoint records what did not fit', async () => {
		const { dir } = store;
		// 1.9 MB live: the space that is left holds a part of the old summaries.
		const old: Rec[] = Array.from({ length: 200 }, (_, i) => ({
			...closed(`old-${i}`, NOW - 5 * DAY - i),
			callID: 'c'.repeat(1_000),
		}));
		await seedStore(dir, {
			rows: [
				...Array.from({ length: 4 }, (_, i) => running(`live-${i}`, 480_000)),
				...old,
			],
			arm: false,
		});
		const before = rows(dir).size;
		expect((await force()).checkpointBytes).toBeGreaterThan(0);
		const after = rows(dir).size;
		expect(after).toBeLessThan(before);
		expect(removals()).toEqual([
			{
				type: 'background_delegations_removed',
				removedRecords: before - after,
				keptLive: 5,
				keptClosed: after - 5,
				checkpointPublished: true,
			},
		]);
	}, 60_000);

	it('a pass still completes when the event cannot be written', async () => {
		const { dir } = store;
		await seedStore(dir, { rows: overBudget(), arm: false });
		const { mkdirSync } = coreEvents;
		let refused = 0;
		coreEvents.mkdirSync = (() => {
			refused += 1;
			throw new Error('EACCES: events');
		}) as never;
		try {
			expect((await force()).status).toBe('compacted');
		} finally {
			coreEvents.mkdirSync = mkdirSync;
		}
		expect(refused).toBe(1);
		expect(removals()).toEqual([]);
	}, 60_000);
});

describe('#4204 the health counters after an over-budget pass', () => {
	it('counts all records of the store and keeps the late terminals', async () => {
		const { dir } = store;
		const worktree = {
			callID: 'call_worktree-0',
			parentSessionId: PARENT,
			taskId: '1.1',
			planTaskId: '1.1',
			worktreePath: `${dir}/lane`,
			branchName: 'lane',
			worktreeId: 'lane-0',
			worktreeSessionId: 'lane-session',
			mergeStrategy: 'merge' as const,
			laneIndex: 0,
			worktreeDir: null,
		};
		await seedStore(dir, {
			rows: [
				...overBudget(),
				pinned('message-0'),
				pinned('message-1'),
				pinned('message-2'),
				{
					...base('coder-0', NOW - HOUR),
					normalizedAgent: 'coder',
					status: 'running',
				},
				{
					...base('coder-1', NOW - HOUR),
					normalizedAgent: 'coder',
					status: 'running',
				},
				{
					...running('worktree-0', 10),
					schemaVersion: 3,
					worktree,
				},
			],
			arm: false,
		});
		writeDelegationHealthArtifact(dir, {
			counts: {
				activeOwners: 0,
				pendingAdvisories: 0,
				lateTerminals: 4,
				orphanWorktreeOwners: 0,
			},
		});
		expect((await force()).reason).toContain('exceed the checkpoint budget');
		expect(readDelegationHealthArtifact(dir)?.counts).toEqual({
			activeOwners: 2,
			pendingAdvisories: 3,
			lateTerminals: 4,
			orphanWorktreeOwners: 1,
		});
		// The next normal pass starts from the same late terminals.
		putRows(
			dir,
			overBudget().map((r) => closed(r.correlationId, NOW)),
		);
		await force();
		expect(readDelegationHealthArtifact(dir)?.counts.lateTerminals).toBe(4);
	}, 60_000);
});
