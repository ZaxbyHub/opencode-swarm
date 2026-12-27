/**
 * #4204 — `clearPlanLedgerForReset` with an archived copy of swarm.db. The plan
 * ledger goes only if the copy has everything that it has.
 */

import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeEach, expect, it } from 'bun:test';
import type { Plan } from '../../../src/config/plan-schema';
import {
	appendLedgerEvent,
	clearPlanLedgerForReset,
	readLedgerEvents,
	takeSnapshotEvent,
} from '../../../src/plan/ledger';
import { savePlan } from '../../../src/plan/manager';
import {
	closeAllProjectDbs,
	fs,
	makeStore,
	NOW,
	restoreNow,
	setNow,
	swarmPath,
} from './_compaction-over-budget-4204-helpers';

const store = makeStore('swarm-bg-4204-compare-');
const archive = () => swarmPath(store.dir, 'archived.db');

const plan = (over: Partial<Plan> = {}): Plan =>
	({
		schema_version: '1.0.0',
		title: 'Closed plan',
		swarm: 'mega',
		current_phase: 1,
		phases: [
			{
				id: 1,
				name: 'One',
				status: 'in_progress',
				tasks: [
					{
						id: '1.1',
						phase: 1,
						status: 'in_progress',
						size: 'small',
						description: 'a task',
						depends: [],
						files_touched: [],
					},
				],
			},
		],
		...over,
	}) as Plan;
const jsonl = () => swarmPath(store.dir, 'plan-ledger.jsonl');
const eventCount = async () => (await readLedgerEvents(store.dir)).length;

beforeEach(async () => {
	setNow(NOW);
	store.reset();
	await savePlan(store.dir, plan());
	await takeSnapshotEvent(store.dir, plan());
	closeAllProjectDbs();
	// As close archives it: VACUUM INTO gives one complete file. A byte copy of
	// a WAL-mode database without its side files cannot be opened read-only on
	// macOS.
	fs.rmSync(archive(), { force: true });
	const source = new Database(swarmPath(store.dir, 'swarm.db'));
	try {
		source.query('VACUUM INTO ?').run(archive());
	} finally {
		source.close();
	}
});
afterEach(() => {
	closeAllProjectDbs();
	restoreNow();
});
afterAll(store.dispose);

const phases = (status: string, description = 'a task') =>
	plan().phases.map((phase) => ({
		...phase,
		status,
		tasks: phase.tasks.map((task) => ({ ...task, description })),
	})) as Plan['phases'];

const cleared: Record<string, () => Promise<unknown>> = {
	'nothing new': async () => {},
	'a snapshot of the same plan': () => takeSnapshotEvent(store.dir, plan()),
	// Each save derives this status from the tasks.
	'a snapshot with another phase status': () =>
		takeSnapshotEvent(store.dir, plan({ phases: phases('pending') })),
};
for (const [name, write] of Object.entries(cleared)) {
	it(`${name}: the ledger goes`, async () => {
		await write();
		expect(await clearPlanLedgerForReset(store.dir, archive())).toBe(true);
		expect(fs.existsSync(jsonl())).toBe(false);
		expect(await eventCount()).toBe(0);
	});
}

const kept: Record<string, () => Promise<unknown> | unknown> = {
	'a snapshot of a changed task': () =>
		takeSnapshotEvent(
			store.dir,
			plan({ phases: phases('in_progress', 'a changed task') }),
		),
	'a snapshot with an approval': () =>
		takeSnapshotEvent(store.dir, plan(), {
			source: 'critic_approved',
			approvalMetadata: { verdict: 'APPROVED' },
		}),
	'another event': () =>
		appendLedgerEvent(store.dir, {
			plan_id: 'mega-Closed_plan',
			event_type: 'phase_completed',
			phase_id: 1,
			source: 'test',
		}),
	'the same number of other events': async () => {
		await clearPlanLedgerForReset(store.dir);
		await savePlan(store.dir, plan({ title: 'Closed plan' }));
		await takeSnapshotEvent(store.dir, plan());
	},
};
for (const [name, write] of Object.entries(kept)) {
	it(`${name}: the ledger stays`, async () => {
		await write();
		const before = await eventCount();
		expect(before).toBeGreaterThan(1);
		expect(await clearPlanLedgerForReset(store.dir, archive())).toBe(false);
		fs.unlinkSync(jsonl());
		expect(await eventCount()).toBe(before);
		expect(fs.existsSync(swarmPath(store.dir, 'plan-ledger.resetting'))).toBe(
			false,
		);
	});
}

// A copy that cannot show the events must never pass as one that has them all.
const unusable: Record<string, () => void> = {
	'is absent': () => fs.unlinkSync(archive()),
	'is not a database': () => fs.writeFileSync(archive(), 'damaged'),
	'is an empty file': () => fs.writeFileSync(archive(), ''),
};
for (const [name, spoil] of Object.entries(unusable)) {
	it(`a copy that ${name}: the clear fails, and the ledger stays`, async () => {
		const before = await eventCount();
		expect(before).toBeGreaterThan(0);
		closeAllProjectDbs();
		spoil();
		const existed = fs.existsSync(archive());
		await expect(
			clearPlanLedgerForReset(store.dir, archive()),
		).rejects.toThrow();
		expect(fs.existsSync(archive())).toBe(existed);
		expect(fs.existsSync(swarmPath(store.dir, 'plan-ledger.resetting'))).toBe(
			false,
		);
		fs.unlinkSync(jsonl());
		expect(await eventCount()).toBe(before);
	});
}

it('a copy with the tables but no events: the ledger stays', async () => {
	const copy = new Database(archive());
	copy.run('DELETE FROM plan_ledger_event');
	copy.close();
	const before = await eventCount();
	expect(before).toBeGreaterThan(0);
	expect(await clearPlanLedgerForReset(store.dir, archive())).toBe(false);
	fs.unlinkSync(jsonl());
	expect(await eventCount()).toBe(before);
});

it('a line that this version cannot read: the ledger stays', async () => {
	fs.appendFileSync(jsonl(), '{"event_type":"from_a_newer_version"\n');
	expect(await clearPlanLedgerForReset(store.dir, archive())).toBe(false);
	expect(fs.existsSync(jsonl())).toBe(true);
});

it('without a copy, as `/swarm reset` does, the ledger always goes', async () => {
	await savePlan(store.dir, plan({ title: 'Another plan' }));
	expect(await clearPlanLedgerForReset(store.dir)).toBe(true);
	expect(await eventCount()).toBe(0);
});
