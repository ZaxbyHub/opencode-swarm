/**
 * PR 4254: the tool's failure-path cleanup must not delete lane checkouts that
 * were just reported as preserved. Real git, real runner, real tool entry.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	resetSwarmState,
	startAgentSession,
	swarmState,
} from '../../../../src/state';
import {
	_internals,
	executeLeanTurboRunPhase,
} from '../../../../src/tools/lean-turbo-run-phase';
import { listRecoveryRecords } from '../../../../src/turbo/lean/recovery';
import { LeanTurboRunner } from '../../../../src/turbo/lean/runner';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';

const SESSION = 'ses_failclean';

const git = (cwd: string, ...args: string[]) =>
	execFileSync('git', args, { cwd, encoding: 'utf8' });

const write = (root: string, rel: string) => {
	const file = path.join(root, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, 'x\n');
};

describe('Lean Turbo failure cleanup keeps lane checkouts', () => {
	let root = '';
	let dir = '';
	const originalRunner = _internals.LeanTurboRunner;
	const originalConfig = _internals.loadPluginConfigWithMeta;

	beforeEach(() => {
		resetSwarmState();
		root = canonicalMkdtemp('lean-failclean-');
		dir = path.join(root, 'proj');
		write(dir, 'src/a.ts');
		fs.writeFileSync(path.join(dir, '.gitignore'), '.swarm/\n.env\n');
		git(dir, 'init', '-q', '-b', 'main');
		git(dir, 'config', 'user.email', 't@example.com');
		git(dir, 'config', 'user.name', 't');
		git(dir, 'add', '-A');
		git(dir, 'commit', '-qm', 'init');
		fs.mkdirSync(path.join(dir, '.swarm/scopes'), { recursive: true });
		fs.writeFileSync(
			path.join(dir, '.swarm/plan.json'),
			JSON.stringify({
				schema_version: '1.0.0',
				title: 'p',
				swarm: 's',
				current_phase: 1,
				phases: [
					{
						id: 1,
						name: 'P1',
						status: 'in_progress',
						tasks: [
							{
								id: '1.1',
								phase: 1,
								status: 'pending',
								size: 'small',
								description: 'task',
								depends: [],
								files_touched: ['src/a.ts'],
							},
						],
					},
				],
			}),
		);
		fs.writeFileSync(
			path.join(dir, '.swarm/scopes/scope-1.1.json'),
			JSON.stringify({ files: ['src/a.ts'] }),
		);
	});

	afterEach(() => {
		_internals.LeanTurboRunner = originalRunner;
		_internals.loadPluginConfigWithMeta = originalConfig;
		resetSwarmState();
		fs.rmSync(root, { recursive: true, force: true });
	});

	async function runTool(coder: (lane: string) => void, promptError?: string) {
		let lane = '';
		_internals.loadPluginConfigWithMeta = (() => ({
			config: {
				turbo: {
					strategy: 'lean',
					lean: {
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
					},
				},
			},
		})) as unknown as typeof originalConfig;
		_internals.LeanTurboRunner = class extends LeanTurboRunner {
			constructor(...args: ConstructorParameters<typeof LeanTurboRunner>) {
				super(...args);
				(this as unknown as { _sessionOps: unknown })._sessionOps = {
					create: async (o: { query: { directory: string } }) => {
						lane = o.query.directory;
						return { data: { id: 'child' }, error: null };
					},
					prompt: async () => {
						coder(lane);
						if (promptError) return { data: null, error: promptError };
						return {
							data: { parts: [{ type: 'text', text: 'done' }] },
							error: null,
						};
					},
					delete: async () => {},
				};
			}
		};
		startAgentSession(SESSION, 'architect');
		swarmState.opencodeClient = {} as never;
		const result = await executeLeanTurboRunPhase(
			{ directory: dir, sessionID: SESSION, phase: 1 },
			['mega_coder'],
		);
		return { result, lane };
	}

	test('a refused landed cleanup keeps the ignored file', async () => {
		const { result, lane } = await runTool((l) => write(l, '.env'));

		expect(result.success).toBe(false);
		expect(listRecoveryRecords(dir)).toHaveLength(1);
		expect(fs.existsSync(path.join(lane, '.env'))).toBe(true);
	}, 60_000);

	test('a failed dispatch keeps uncommitted work', async () => {
		const { result, lane } = await runTool(
			(l) => write(l, 'src/work.ts'),
			'boom',
		);

		expect(result.success).toBe(false);
		expect(listRecoveryRecords(dir)).toHaveLength(1);
		expect(fs.existsSync(path.join(lane, 'src/work.ts'))).toBe(true);
	}, 60_000);
});
