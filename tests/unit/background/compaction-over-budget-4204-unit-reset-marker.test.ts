/**
 * #4204 — a close that keeps swarm.db clears the plan ledger as `/swarm reset`
 * does. A process that dies in it leaves the marker `plan-ledger.resetting`,
 * and with it each ledger read is empty. The next save, load or close removes
 * the marker, but never that of a reset that is still running.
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
import type { Plan } from '../../../src/config/plan-schema';
import {
	getOwnerLockPath,
	_internals as lockInternals,
	tryAcquireLock,
} from '../../../src/parallel/file-locks';
import { readLedgerEvents, takeSnapshotEvent } from '../../../src/plan/ledger';
import {
	loadPlan,
	savePlan,
	updateTaskStatus,
} from '../../../src/plan/manager';
import {
	LEDGER_LOCK_PATH,
	removeStaleResetMarker,
	resetMarkerPath,
} from '../../../src/plan/reset-marker';
import { initProject } from '../../helpers/git-init-project';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import {
	closeAllProjectDbs,
	fs,
	makeStore,
	NOW,
	path,
	restoreNow,
	setNow,
	swarmPath,
} from './_compaction-over-budget-4204-helpers';

const TIMEOUT = 60_000;
const DEAD_PID = 4_194_303;
const store = makeStore('swarm-bg-4204-marker-');
const { kill } = lockInternals;
let environment: ReturnType<typeof createIsolatedTestEnv> | undefined;

const plan = (title: string): Plan =>
	({
		schema_version: '1.0.0',
		title,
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
						status: 'pending',
						size: 'small',
						description: 'a task',
						depends: [],
						files_touched: [],
					},
				],
			},
		],
	}) as Plan;
const marker = () => resetMarkerPath(store.dir);
const lockFile = () => getOwnerLockPath(store.dir, LEDGER_LOCK_PATH);

/** What a process leaves that dies in the clear: the marker and its lock. */
function crashInReset(): void {
	fs.writeFileSync(marker(), 'resetting\n');
	fs.mkdirSync(path.dirname(lockFile()), { recursive: true });
	fs.writeFileSync(
		lockFile(),
		JSON.stringify({
			v: 1,
			nonce: 'dead',
			ownerPid: DEAD_PID,
			startBoundMs: NOW,
			agent: 'plan-ledger',
			taskId: 'reset-plan-ledger',
			acquiredAtMs: NOW,
		}),
	);
	closeAllProjectDbs();
}

beforeEach(async () => {
	environment = createIsolatedTestEnv();
	setNow(NOW);
	store.reset();
	safeRmRecursive(path.join(store.dir, '.git'));
	initProject(store.dir);
	lockInternals.kill = (pid, signal) => {
		if (pid === DEAD_PID) {
			throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
		}
		kill(pid, signal);
	};
	await savePlan(store.dir, plan('First plan'));
});
afterEach(() => {
	lockInternals.kill = kill;
	closeAllProjectDbs();
	restoreNow();
	environment?.cleanup();
});
afterAll(store.dispose);

describe('#4204 the marker of a plan reset that died', () => {
	it(
		'the next save removes it, and the saved plan is in the ledger',
		async () => {
			crashInReset();
			// The premise: the ledger looks at this same file.
			expect(await readLedgerEvents(store.dir)).toEqual([]);
			await savePlan(store.dir, plan('Second plan'));
			expect(fs.existsSync(marker())).toBe(false);
			expect(fs.existsSync(lockFile())).toBe(false);
			const [root] = await readLedgerEvents(store.dir);
			expect([root?.event_type, root?.plan_id]).toEqual([
				'plan_created',
				'mega-Second_plan',
			]);
			fs.unlinkSync(swarmPath(store.dir, 'plan.json'));
			expect((await loadPlan(store.dir))?.title).toBe('Second plan');
		},
		TIMEOUT,
	);

	it(
		'the next load removes it, and reads the plan from the ledger',
		async () => {
			crashInReset();
			for (const name of ['plan.json', 'plan.md']) {
				fs.unlinkSync(swarmPath(store.dir, name));
			}
			expect((await loadPlan(store.dir))?.title).toBe('First plan');
			expect(fs.existsSync(marker())).toBe(false);
		},
		TIMEOUT,
	);

	it(
		'a direct append removes it, and continues the ledger',
		async () => {
			const before = await readLedgerEvents(store.dir);
			crashInReset();
			const event = await takeSnapshotEvent(store.dir, plan('First plan'));
			expect(event.seq).toBe(before.length + 1);
			expect(fs.existsSync(marker())).toBe(false);
			await updateTaskStatus(store.dir, '1.1', 'in_progress');
			const seqs = (await readLedgerEvents(store.dir)).map((e) => e.seq);
			expect(seqs.length).toBeGreaterThan(before.length + 1);
			expect(seqs).toEqual(seqs.map((_, index) => index + 1));
		},
		TIMEOUT,
	);

	it(
		'the next close removes it, and closes the plan',
		async () => {
			crashInReset();
			const output = await handleCloseCommand(store.dir, []);
			expect(output).toContain('Swarm finalized. 1 phase(s) closed');
			expect(fs.existsSync(marker())).toBe(false);
			closeAllProjectDbs();
			expect(await loadPlan(store.dir)).toBeNull();
		},
		TIMEOUT,
	);

	it('the marker of a reset that is still running stays', async () => {
		fs.writeFileSync(marker(), 'resetting\n');
		const reset = await tryAcquireLock(
			store.dir,
			LEDGER_LOCK_PATH,
			'plan-ledger',
			'reset-plan-ledger',
		);
		if (!reset.acquired) throw new Error('the reset did not get its lock');
		await expect(removeStaleResetMarker(store.dir, 0)).rejects.toThrow();
		await loadPlan(store.dir);
		expect(fs.existsSync(marker())).toBe(true);
		await reset.lock._release?.();
		await loadPlan(store.dir);
		expect(fs.existsSync(marker())).toBe(false);
	});

	const waiting: Record<string, () => Promise<unknown>> = {
		save: () => savePlan(store.dir, plan('Second plan')),
		close: () => handleCloseCommand(store.dir, []),
	};
	for (const [name, run] of Object.entries(waiting)) {
		it(
			`a ${name} waits for another writer of the ledger, and then removes it`,
			async () => {
				fs.writeFileSync(marker(), 'resetting\n');
				const writer = await tryAcquireLock(
					store.dir,
					LEDGER_LOCK_PATH,
					'plan-ledger',
					'append',
				);
				if (!writer.acquired) throw new Error('the writer got no lock');
				let removedWhileBusy = false;
				let released = false;
				const timer = setTimeout(async () => {
					removedWhileBusy = !fs.existsSync(marker());
					released = true;
					await writer.lock._release?.();
				}, 1_000);
				await run();
				clearTimeout(timer);
				// A run that ends before the writer lets go did not wait for it.
				expect(released).toBe(true);
				expect(removedWhileBusy).toBe(false);
				expect(fs.existsSync(marker())).toBe(false);
				const titles = (await readLedgerEvents(store.dir)).map(
					(event) => event.plan_id,
				);
				if (name === 'save') expect(titles[0]).toBe('mega-Second_plan');
				else expect(await loadPlan(store.dir)).toBeNull();
			},
			TIMEOUT,
		);
	}

	it('a marker that cannot be removed stops a save, but not a load', async () => {
		fs.mkdirSync(marker());
		expect((await loadPlan(store.dir))?.title).toBe('First plan');
		await expect(savePlan(store.dir, plan('Second plan'))).rejects.toThrow();
		fs.rmdirSync(marker());
		expect((await loadPlan(store.dir))?.title).toBe('First plan');
	});
});
