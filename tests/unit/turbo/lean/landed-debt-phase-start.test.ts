/**
 * PR 4254 FB-004: landed-cleanup debt is settled before a phase provisions
 * lanes, and a preserved lane is never reprovisioned. Real git, real runPhase.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { findInFlightCoderWork } from '../../../../src/epic/start';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { listRecoveryRecords } from '../../../../src/turbo/lean/recovery';
import { LeanTurboRunner } from '../../../../src/turbo/lean/runner';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';

const SESSION_A = 'ses_debtA';
const SESSION_B = 'ses_debtB';

const git = (cwd: string, ...args: string[]) =>
	execFileSync('git', args, { cwd, encoding: 'utf8' });

const write = (root: string, rel: string) => {
	const file = path.join(root, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, 'x\n');
};

describe('Lean Turbo landed-cleanup debt at phase start', () => {
	let root = '';
	let dir = '';

	beforeEach(() => {
		resetSwarmState();
		root = canonicalMkdtemp('lean-debt-');
		dir = path.join(root, 'proj');
		write(dir, 'src/a.ts');
		fs.writeFileSync(path.join(dir, '.gitignore'), '.swarm/\n.env\n');
		git(dir, 'init', '-q', '-b', 'main');
		git(dir, 'config', 'user.email', 't@example.com');
		git(dir, 'config', 'user.name', 't');
		git(dir, 'add', '-A');
		git(dir, 'commit', '-qm', 'init');
		const phase = (id: number, file: string) => ({
			id,
			name: `P${id}`,
			status: id === 1 ? 'in_progress' : 'pending',
			tasks: [
				{
					id: `${id}.1`,
					phase: id,
					status: 'pending',
					size: 'small',
					description: `task ${id}`,
					depends: [],
					files_touched: [file],
				},
			],
		});
		fs.mkdirSync(path.join(dir, '.swarm/scopes'), { recursive: true });
		fs.writeFileSync(
			path.join(dir, '.swarm/plan.json'),
			JSON.stringify({
				schema_version: '1.0.0',
				title: 'p',
				swarm: 's',
				current_phase: 1,
				phases: [phase(1, 'src/a.ts'), phase(2, 'src/b.ts')],
			}),
		);
		for (const [id, file] of [
			['1.1', 'src/a.ts'],
			['2.1', 'src/b.ts'],
		]) {
			fs.writeFileSync(
				path.join(dir, `.swarm/scopes/scope-${id}.json`),
				JSON.stringify({ files: [file] }),
			);
		}
	});

	afterEach(() => {
		resetSwarmState();
		fs.rmSync(root, { recursive: true, force: true });
	});

	async function runPhase(
		sessionID: string,
		phase: number,
		coder: (lane: string) => void,
		promptError?: string,
	) {
		startAgentSession(sessionID, 'architect');
		const runner = new LeanTurboRunner({
			directory: dir,
			sessionID,
			generatedAgentNames: ['mega_coder'],
			leanConfig: {
				max_parallel_coders: 1,
				require_declared_scope: false,
				conflict_policy: 'serialize',
				degrade_on_risk: false,
				phase_reviewer: false,
				phase_critic: false,
				integrated_diff_required: false,
				allow_docs_only_without_reviewer: false,
				worktree_isolation: true,
				worktree_dir: path.join(root, 'wts'),
			} as never,
		});
		let lane = '';
		let prompts = 0;
		(runner as unknown as { _sessionOps: unknown })._sessionOps = {
			create: async (o: { query: { directory: string } }) => {
				lane = o.query.directory;
				return { data: { id: 'child' }, error: null };
			},
			prompt: async () => {
				prompts += 1;
				coder(lane);
				if (promptError) return { data: null, error: promptError };
				return {
					data: { parts: [{ type: 'text', text: 'done' }] },
					error: null,
				};
			},
			delete: async () => {},
		};
		const result = await runner.runPhase(phase);
		return { result, lane, prompts };
	}

	/** Phase 1 merges, but an ignored .env keeps the landed lane from removal. */
	async function createDebt() {
		const first = await runPhase(SESSION_A, 1, (lane) => write(lane, '.env'));
		expect(listRecoveryRecords(dir)).toEqual([
			expect.objectContaining({
				sessionId: SESSION_A,
				branchName: `swarm-lane/${SESSION_A}/lane-1`,
				reason: expect.stringContaining('LANDED_CLEANUP_PENDING:'),
			}),
		]);
		return first.lane;
	}

	test('same session: refuses the lane before dispatch and keeps the ignored file', async () => {
		const oldLane = await createDebt();
		// An unrelated commit makes the old checkout look stale to provisioning.
		write(dir, 'other.txt');
		git(dir, 'add', 'other.txt');
		git(dir, 'commit', '-qm', 'between phases');

		const second = await runPhase(SESSION_A, 2, (lane) =>
			write(lane, 'src/b.ts'),
		);

		expect(second.prompts).toBe(0);
		expect(second.result.lanes[0]?.status).toBe('failed');
		expect(second.result.lanes[0]?.error).toContain(
			'a recovery record still preserves this lane',
		);
		expect(fs.existsSync(path.join(oldLane, '.env'))).toBe(true);
		expect(listRecoveryRecords(dir)).toHaveLength(1);
		const blockers = (await findInFlightCoderWork(dir)).join('\n');
		expect(blockers).toContain(
			'1 already-merged Lean lane(s) awaiting cleanup',
		);
		expect(blockers).not.toContain('preserved Lean recovery lane');
	}, 60_000);

	test('same session: settles first, then dispatches and merges the new work', async () => {
		const oldLane = await createDebt();
		fs.rmSync(path.join(oldLane, '.env'));

		const second = await runPhase(SESSION_A, 2, (lane) =>
			write(lane, 'src/b.ts'),
		);

		expect(second.prompts).toBe(1);
		expect(second.result.ok).toBe(true);
		expect(git(dir, 'ls-files', 'src/b.ts').trim()).toBe('src/b.ts');
		expect(listRecoveryRecords(dir)).toEqual([]);
	}, 60_000);

	test("another session settles the record using its own session's branch", async () => {
		const oldLane = await createDebt();
		fs.rmSync(path.join(oldLane, '.env'));

		const second = await runPhase(SESSION_B, 2, (lane) =>
			write(lane, 'src/b.ts'),
		);

		expect(second.result.ok).toBe(true);
		expect(fs.existsSync(oldLane)).toBe(false);
		expect(git(dir, 'branch', '--list', `swarm-lane/${SESSION_A}/*`)).toBe('');
		expect(git(dir, 'ls-files', 'src/b.ts').trim()).toBe('src/b.ts');
		expect(listRecoveryRecords(dir)).toEqual([]);
	}, 60_000);

	test('another session: a refused retry keeps the record and does not block its own lane', async () => {
		const oldLane = await createDebt();

		const second = await runPhase(SESSION_B, 2, (lane) =>
			write(lane, 'src/b.ts'),
		);

		expect(second.result.ok).toBe(true);
		expect(git(dir, 'ls-files', 'src/b.ts').trim()).toBe('src/b.ts');
		expect(fs.existsSync(path.join(oldLane, '.env'))).toBe(true);
		expect(listRecoveryRecords(dir)).toEqual([
			expect.objectContaining({ sessionId: SESSION_A }),
		]);
	}, 60_000);

	test('a preserved failed-dispatch lane is not force-removed by the next phase', async () => {
		const first = await runPhase(
			SESSION_A,
			1,
			(lane) => write(lane, '.env'),
			'boom',
		);
		expect(first.result.lanes[0]?.status).toBe('failed');

		const second = await runPhase(SESSION_A, 2, (lane) =>
			write(lane, 'src/b.ts'),
		);

		expect(second.prompts).toBe(0);
		expect(second.result.lanes[0]?.status).toBe('failed');
		expect(fs.existsSync(path.join(first.lane, '.env'))).toBe(true);
	}, 60_000);

	test('an unreadable recovery record refuses every lane before dispatch', async () => {
		write(dir, '.swarm/recovery/broken.json');

		const run = await runPhase(SESSION_A, 1, (lane) => write(lane, 'src/a.ts'));

		expect(run.prompts).toBe(0);
		expect(run.result.lanes[0]?.status).toBe('failed');
		expect(run.result.lanes[0]?.error).toContain('is unreadable');
	}, 60_000);
});
