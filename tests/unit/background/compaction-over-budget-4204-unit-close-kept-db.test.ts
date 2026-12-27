/**
 * #4204 — a `/swarm close` that keeps swarm.db for the background delegations.
 * They stay in it, and nothing of the closed plan and session comes back, as
 * after a normal close. What another session writes after the archive stays.
 */

import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
} from 'bun:test';
import { _internals as archiveInternals } from '../../../src/commands/archive-sqlite';
import { handleCloseCommand } from '../../../src/commands/close';
import { _internals as closeInternals } from '../../../src/commands/close/internals';
import type { Plan } from '../../../src/config/plan-schema';
import { upsertPhaseReportDb } from '../../../src/db/phase-report-store';
import {
	getOrCreateProfileForIdentity,
	getProfileForIdentity,
	setGatesForIdentity,
} from '../../../src/db/qa-gate-profile';
import { setOverrideForSession } from '../../../src/db/qa-gate-session-override';
import { ensureTaskCheckpointReceipt } from '../../../src/db/task-checkpoint-receipt';
import { tryAcquireLock } from '../../../src/parallel/file-locks';
import { loadPlan, savePlan } from '../../../src/plan/manager';
import {
	_snapshotCoordinationInternals,
	startSnapshotCoordinationInitialization,
} from '../../../src/session/snapshot-coordination-init';
import { writeSnapshot } from '../../../src/session/snapshot-writer';
import {
	resetSwarmState,
	startAgentSession,
	swarmState,
} from '../../../src/state';
import {
	emptyRunState,
	isLeanTurboRunActive,
	saveLeanTurboRunState,
} from '../../../src/turbo/lean/state';
import { initProject } from '../../helpers/git-init-project';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import {
	closeAllProjectDbs,
	fs,
	getProjectDb,
	MIN,
	makeStore,
	mutate,
	NOW,
	path,
	pd,
	restoreNow,
	rows,
	setNow,
	swarmPath,
} from './_compaction-over-budget-4204-helpers';

const TIMEOUT = 120_000;
const PLAN_FILES = ['plan.json', 'plan.md', 'plan-ledger.jsonl'];
const OTHER = 'ses_of_another_process';
const store = makeStore('swarm-bg-4204-kept-');
const closeSeams = { ...closeInternals };
const { maxProjectionBytes } = pd._internals;
let environment: ReturnType<typeof createIsolatedTestEnv> | undefined;

function planOf(title: string): Plan {
	const task = {
		id: '1.1',
		phase: 1,
		status: 'pending',
		size: 'small',
		description: 'a task',
		depends: [],
		files_touched: [],
	};
	return {
		schema_version: '1.0.0',
		title,
		swarm: 'mega',
		current_phase: 1,
		phases: [{ id: 1, name: 'One', status: 'in_progress', tasks: [task] }],
	} as Plan;
}

function restart(): void {
	closeAllProjectDbs();
	_snapshotCoordinationInternals.entries.clear();
	resetSwarmState();
}
beforeEach(async () => {
	environment = createIsolatedTestEnv();
	setNow(NOW);
	store.reset();
	restart();
	safeRmRecursive(path.join(store.dir, '.git'));
	initProject(store.dir);
	await savePlan(store.dir, planOf('Closed plan'));
	await mutate(store.dir, 'delegation');
});
afterEach(() => {
	Object.assign(closeInternals, closeSeams);
	archiveInternals.DatabaseCtor = null;
	pd._internals.maxProjectionBytes = maxProjectionBytes;
	restart();
	restoreNow();
	environment?.cleanup();
});
afterAll(store.dispose);

const databaseExists = () => fs.existsSync(swarmPath(store.dir, 'swarm.db'));
const planFiles = () =>
	PLAN_FILES.filter((name) => fs.existsSync(swarmPath(store.dir, name)));
const close = () => handleCloseCommand(store.dir, []);

/** What the next start of the plugin does, then what `/swarm status` reads. */
async function expectNoPlanAfterRestart(): Promise<void> {
	restart();
	await startSnapshotCoordinationInitialization(store.dir);
	expect(await loadPlan(store.dir)).toBeNull();
	expect(planFiles()).toEqual([]);
}

/** An agent session of another process, and state of the plan and its sessions. */
async function seedSessionState(): Promise<void> {
	const { dir } = store;
	startAgentSession(OTHER, 'architect');
	await writeSnapshot(dir, swarmState);
	resetSwarmState();
	saveLeanTurboRunState(dir, { ...emptyRunState(OTHER, 2), status: 'running' });
	getProjectDb(dir).run(
		`INSERT INTO coordination_state
		 (namespace, entity_key, revision, generation, status, payload, updated_at)
		 VALUES ('scope-binding', 'old', 1, 1, 'active', '{}', '2026-12-01T00:00:00.000Z')`,
	);
	getOrCreateProfileForIdentity(dir, { swarm: 'mega', title: 'Closed plan' });
	setOverrideForSession(dir, OTHER, { council_mode: true });
	ensureTaskCheckpointReceipt(dir, 'closed-plan', '1.1', 1);
	await upsertPhaseReportDb(dir, 'curator_drift', 1, '{"phase":1}');
}

/** Tables with rows, without those that hold no state of a plan or a session. */
function tablesWithState(): string[] {
	const db = getProjectDb(store.dir);
	const stateless =
		/^(sqlite_|schema_migrations|observability_|coordination_(event|import))/;
	return db
		.query<{ name: string }, []>(
			"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
		)
		.all()
		.map(({ name }) => name)
		.filter((name) => !stateless.test(name))
		.filter((name) => db.query(`SELECT 1 FROM ${name} LIMIT 1`).get() !== null);
}
const namespaces = () =>
	getProjectDb(store.dir)
		.query<{ namespace: string }, []>(
			'SELECT DISTINCT namespace FROM coordination_state',
		)
		.all()
		.map(({ namespace }) => namespace);

describe('#4204 swarm.db kept for the delegations', () => {
	const failures: Record<string, () => void> = {
		'a ledger that would be too large': () => {
			pd._internals.maxProjectionBytes = 10;
		},
		'a store that stays locked': () => {
			closeInternals.removeDatabaseAfterDelegationRefresh = async () => {
				throw new Error('Lock timeout');
			};
		},
	};
	for (const [name, fail] of Object.entries(failures)) {
		it(
			`${name}: only the delegations are left, and the next close removes it`,
			async () => {
				const { dir } = store;
				await seedSessionState();
				// The premise: each kind of state is there.
				expect(tablesWithState()).toEqual([
					'coordination_state',
					'phase_report',
					'plan_ledger_event',
					'plan_ledger_import',
					'plan_ledger_state',
					'qa_gate_profile',
					'qa_gate_profile_identity',
					'qa_gate_session_override',
					'task_checkpoint_receipt',
				]);
				expect(namespaces().length).toBeGreaterThan(3);
				fail();

				const output = await close();

				expect(output).toContain(
					'Preserved swarm.db because the background delegations could not be written to their ledger',
				);
				expect(output).toContain('the next /swarm close tries again');
				expect(output).not.toContain('The kept swarm.db');
				expect(databaseExists()).toBe(true);
				expect(tablesWithState()).toEqual(['coordination_state']);
				expect(namespaces()).toEqual(['background.pending-delegation']);
				await expectNoPlanAfterRestart();
				expect([...swarmState.agentSessions.keys()]).toEqual([]);
				expect(isLeanTurboRunActive(dir, OTHER)).toBe(false);
				expect([...rows(dir).keys()]).toEqual(['delegation']);

				Object.assign(closeInternals, closeSeams);
				pd._internals.maxProjectionBytes = maxProjectionBytes;
				setNow(NOW + MIN);
				await close();
				expect(databaseExists()).toBe(false);
				expect(pd.readDelegations(dir).map((r) => r.correlationId)).toEqual([
					'delegation',
				]);
			},
			TIMEOUT,
		);
	}
});

describe('#4204 another session works while close keeps swarm.db', () => {
	/** Another session writes after the archive; then the refresh fails. */
	const afterArchive = (write: () => Promise<unknown> | unknown) => {
		closeInternals.removeDatabaseAfterDelegationRefresh = async () => {
			await write();
			throw new Error('Lock timeout');
		};
	};
	const PLAN_CHANGED =
		'The kept swarm.db has plan changes that are newer than the archive, so close left the plan and the session state in it, and the next session continues with them. Run /swarm close again to close that plan.';
	const savePeerPlan = () => savePlan(store.dir, planOf('Plan of a peer'));

	async function expectPeerPlanStays(output: string): Promise<void> {
		expect(output).toContain(PLAN_CHANGED);
		restart();
		expect((await loadPlan(store.dir))?.title).toBe('Plan of a peer');
		// The advice in the warning is true.
		Object.assign(closeInternals, closeSeams);
		setNow(NOW + MIN);
		expect(await close()).not.toContain('swarm.db');
		await expectNoPlanAfterRestart();
	}

	it(
		'a plan that it saves after the archive stays, with the session state',
		async () => {
			await seedSessionState();
			afterArchive(savePeerPlan);
			const output = await close();
			expect(tablesWithState()).toContain('qa_gate_session_override');
			expect(tablesWithState()).toContain('qa_gate_profile');
			await expectPeerPlanStays(output);
		},
		TIMEOUT,
	);

	it(
		'a plan that is only in the JSONL file yet stays',
		async () => {
			const file = swarmPath(store.dir, 'swarm.db');
			afterArchive(async () => {
				closeAllProjectDbs();
				const before = fs.readFileSync(file);
				await savePeerPlan();
				closeAllProjectDbs();
				fs.writeFileSync(file, before);
				// The premise: the rows do not have the plan of the peer. A WAL that
				// outlived the close would put it back.
				expect(
					getProjectDb(store.dir)
						.query(
							"SELECT 1 FROM plan_ledger_event WHERE payload_json LIKE '%Plan of a peer%'",
						)
						.get(),
				).toBe(null);
				closeAllProjectDbs();
			});
			await expectPeerPlanStays(await close());
		},
		TIMEOUT,
	);

	it(
		'a session that only reads the closed plan does not bring it back',
		async () => {
			let written: string[] = [];
			afterArchive(async () => {
				expect(planFiles()).toEqual([]);
				expect((await loadPlan(store.dir))?.title).toBe('Closed plan');
				written = planFiles();
			});
			const output = await close();
			expect(written).toEqual(PLAN_FILES);
			expect(output).not.toContain('The kept swarm.db');
			await expectNoPlanAfterRestart();
		},
		TIMEOUT,
	);

	it(
		'a save that is running is not disturbed, and close names what is left',
		async () => {
			let release: (() => Promise<void>) | undefined;
			afterArchive(async () => {
				const held = await tryAcquireLock(store.dir, 'plan.json', 'peer', 't');
				if (!held.acquired) throw new Error('the peer did not get the lock');
				release = held.lock._release;
			});
			const left = (what: string) =>
				`The kept swarm.db still has the ${what}, and the next session can bring it back: Plan lifecycle blocked: plan.json is locked by `;
			const output = await close();
			await release?.();
			expect(output).toContain(left('closed plan and session state'));
			expect(output).toContain('Run /swarm close again.');
			expect(planFiles()).toEqual([]);
			expect(
				fs.readFileSync(swarmPath(store.dir, 'context.md'), 'utf-8'),
			).toContain('No active plan');

			// The plan is still there, and the next close removes it.
			restart();
			expect((await loadPlan(store.dir))?.title).toBe('Closed plan');
			afterArchive(() => {});
			setNow(NOW + MIN);
			expect(await close()).not.toContain('The kept swarm.db');
			await expectNoPlanAfterRestart();
		},
		TIMEOUT,
	);

	it(
		'without a plan in it, a failed clear names only the session state',
		async () => {
			afterArchive(() => {});
			expect(await close()).not.toContain('The kept swarm.db');
			afterArchive(() => {
				const archive = swarmPath(store.dir, 'archive');
				for (const bundle of fs.readdirSync(archive)) {
					const copy = path.join(archive, bundle, 'swarm.db');
					if (fs.existsSync(copy)) fs.writeFileSync(copy, 'damaged');
				}
			});
			setOverrideForSession(store.dir, OTHER, { council_mode: true });
			setNow(NOW + MIN);
			expect(await close()).toContain(
				'The kept swarm.db still has the closed session state, and the next session can bring it back: ',
			);
			expect(tablesWithState()).toContain('qa_gate_session_override');
		},
		TIMEOUT,
	);

	it(
		'session state that it writes after the archive stays, in each table',
		async () => {
			const { dir } = store;
			await seedSessionState();
			setOverrideForSession(dir, 'unchanged', { council_mode: true });
			afterArchive(async () => {
				const db = getProjectDb(dir);
				setOverrideForSession(dir, OTHER, { hallucination_guard: true });
				setOverrideForSession(dir, 'new', { council_mode: true });
				db.run("UPDATE qa_gate_profile_identity SET raw_title = 'x'");
				ensureTaskCheckpointReceipt(dir, 'plan-of-a-peer', '1.1', 1);
				db.run(`UPDATE phase_report SET payload = '{"phase":2}'`);
				db.run(
					"UPDATE coordination_state SET revision = 2 WHERE namespace = 'session.snapshot.active-agent'",
				);
			});
			const output = await close();
			expect(output).toContain(
				'The kept swarm.db still has 6 session-state record(s) that changed after the archive was made.',
			);
			const column = (sql: string) =>
				getProjectDb(dir)
					.query<Record<string, string>, []>(sql)
					.all()
					.flatMap((row) => Object.values(row));
			expect(
				column('SELECT session_id FROM qa_gate_session_override ORDER BY 1'),
			).toEqual(['new', OTHER]);
			// The profile goes only with the identity row that points to it.
			expect(column('SELECT raw_title FROM qa_gate_profile_identity')).toEqual([
				'x',
			]);
			expect(column('SELECT id FROM qa_gate_profile').length).toBe(1);
			expect(
				column('SELECT plan_identity_hash FROM task_checkpoint_receipt'),
			).toEqual(['plan-of-a-peer']);
			expect(column('SELECT payload FROM phase_report')).toEqual([
				'{"phase":2}',
			]);
			expect(namespaces().sort()).toEqual([
				'background.pending-delegation',
				'session.snapshot.active-agent',
			]);
			await expectNoPlanAfterRestart();
		},
		TIMEOUT,
	);

	it(
		'QA gates that it changes after the archive stay, and are found',
		async () => {
			const identity = { swarm: 'mega', title: 'Closed plan' };
			await seedSessionState();
			afterArchive(() =>
				setGatesForIdentity(store.dir, identity, { hallucination_guard: true }),
			);
			expect(await close()).toContain(
				'The kept swarm.db still has 1 session-state record(s) that changed',
			);
			expect(
				getProfileForIdentity(store.dir, identity)?.gates.hallucination_guard,
			).toBe(true);
		},
		TIMEOUT,
	);
});

describe('#4204 swarm.db left in place for another reason', () => {
	it(
		'the file is in use: a plan that another session saves is not cleared',
		async () => {
			closeInternals.unlinkActiveStateFileWithRetry = async (file) => {
				if (path.basename(file) === 'swarm.db') {
					await savePlan(store.dir, planOf('Plan of a peer'));
					throw Object.assign(new Error('in use'), { code: 'EBUSY' });
				}
				await closeSeams.unlinkActiveStateFileWithRetry(file);
			};
			// The peer's rows can be in the WAL only. Close must leave the
			// sidecars of a database that it could not remove.
			const sidecars: string[] = [];
			closeInternals.unlinkSidecarSync = (file) => {
				sidecars.push(path.basename(file));
			};
			const output = await close();
			Object.assign(closeInternals, closeSeams);
			expect(sidecars).toEqual([]);
			expect(output).not.toContain('The kept swarm.db');
			restart();
			expect((await loadPlan(store.dir))?.title).toBe('Plan of a peer');
		},
		TIMEOUT,
	);

	it(
		'not archived: close does not name a plan or a session state',
		async () => {
			pd._internals.maxProjectionBytes = 10;
			await close();
			expect(await loadPlan(store.dir)).toBeNull();
			archiveInternals.DatabaseCtor = class {
				constructor() {
					throw new Error('disk full');
				}
			} as never;
			setNow(NOW + MIN);
			const output = await close();
			expect(output).toContain(
				'Preserved swarm.db because it was not successfully archived',
			);
			expect(output).not.toContain('The kept swarm.db');
			expect(output).not.toContain('can bring');
		},
		TIMEOUT,
	);
});
