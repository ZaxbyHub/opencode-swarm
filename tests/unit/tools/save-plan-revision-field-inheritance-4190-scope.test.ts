import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Plan } from '../../../src/config/plan-schema';
import { loadPlanJsonOnly } from '../../../src/plan/manager';
import {
	executeSavePlan,
	type SavePlanArgs,
} from '../../../src/tools/save-plan';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * #4190 scope boundaries: inheriting omitted task
 * size/depends/acceptance/fr_refs must NOT widen into phase type /
 * required_agents, stale blocked_reason / evidence_path, dangling depends, and
 * must follow a task that moves between phases.
 */

type TaskIn = NonNullable<SavePlanArgs['phases']>[number]['tasks'][number];

function plan(
	directory: string,
	phases: Array<{ id: number; tasks: TaskIn[] }>,
	extra: Partial<SavePlanArgs> = {},
): SavePlanArgs {
	return {
		title: 'Scope probe',
		swarm_id: 'test-swarm',
		working_directory: directory,
		phases: phases.map((p) => ({
			id: p.id,
			name: `Phase ${p.id}`,
			tasks: p.tasks,
		})),
		...extra,
	};
}

describe('save_plan revision inheritance scope (#4190)', () => {
	let directory: string;

	beforeEach(() => {
		directory = canonicalMkdtemp('save-plan-inheritance-4190-scope-');
		process.env.SWARM_SKIP_SPEC_GATE = '1';
		process.env.SWARM_SKIP_GATE_SELECTION = '1';
	});

	afterEach(async () => {
		delete process.env.SWARM_SKIP_SPEC_GATE;
		delete process.env.SWARM_SKIP_GATE_SELECTION;
		await rm(directory, { recursive: true, force: true });
	});

	async function save(args: SavePlanArgs): Promise<void> {
		const result = await executeSavePlan(args);
		expect(result.success).toBe(true);
	}

	/** Hand-edit the projection, as a prior run / external writer would. */
	async function patchPlanJson(fn: (p: Plan) => void): Promise<void> {
		const file = path.join(directory, '.swarm', 'plan.json');
		const parsed = JSON.parse(await readFile(file, 'utf8')) as Plan;
		fn(parsed);
		await writeFile(file, JSON.stringify(parsed, null, 2));
	}

	async function task(
		id: string,
	): Promise<Plan['phases'][number]['tasks'][number]> {
		const loaded = await loadPlanJsonOnly(directory);
		const found = loaded?.phases
			.flatMap((p) => p.tasks)
			.find((t) => t.id === id);
		expect(found).toBeDefined();
		return found as Plan['phases'][number]['tasks'][number];
	}

	const basic = (): SavePlanArgs =>
		plan(directory, [
			{
				id: 1,
				tasks: [
					{ id: '1.1', description: 'First' },
					{ id: '1.2', description: 'Second' },
				],
			},
		]);

	test('phase type and required_agents do NOT survive an ordinary revision', async () => {
		await save(basic());
		await patchPlanJson((p) => {
			p.phases[0].type = 'non-code';
			p.phases[0].required_agents = ['coder'];
		});
		await save(basic());
		const loaded = await loadPlanJsonOnly(directory);
		expect(loaded?.phases[0].type).toBeUndefined();
		expect(loaded?.phases[0].required_agents).toBeUndefined();
	});

	test('blocked_reason is kept while the task stays blocked', async () => {
		await save(basic());
		await patchPlanJson((p) => {
			p.phases[0].tasks[0].status = 'blocked';
			p.phases[0].tasks[0].blocked_reason = 'waiting on infra';
		});
		await save(basic());
		const t = await task('1.1');
		expect(t.status).toBe('blocked');
		expect(t.blocked_reason).toBe('waiting on infra');
	});

	test('blocked_reason is dropped when reset_statuses returns the task to pending', async () => {
		await save(basic());
		await patchPlanJson((p) => {
			p.phases[0].tasks[0].status = 'blocked';
			p.phases[0].tasks[0].blocked_reason = 'waiting on infra';
		});
		await save({ ...basic(), reset_statuses: true });
		const t = await task('1.1');
		expect(t.status).toBe('pending');
		expect(t.blocked_reason).toBeUndefined();
	});

	test('evidence_path is kept on an ordinary revision and dropped under reset_statuses', async () => {
		await save(basic());
		await patchPlanJson((p) => {
			p.phases[0].tasks[0].evidence_path = '.swarm/evidence/1.1';
		});
		await save(basic());
		expect((await task('1.1')).evidence_path).toBe('.swarm/evidence/1.1');
		await save({ ...basic(), reset_statuses: true });
		expect((await task('1.1')).evidence_path).toBeUndefined();
	});

	test('inherited depends drops ids removed via removed_task_ids', async () => {
		await save(
			plan(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.0', description: 'Predecessor' },
						{ id: '1.1', description: 'Dependent', depends: ['1.0'] },
					],
				},
			]),
		);
		await save(
			plan(
				directory,
				[{ id: 1, tasks: [{ id: '1.1', description: 'Dependent' }] }],
				{ removed_task_ids: ['1.0'], removal_reason: 'predecessor dropped' },
			),
		);
		expect((await task('1.1')).depends).toEqual([]);
	});

	test('explicit depends is kept verbatim even when it names an absent id', async () => {
		await save(basic());
		await save(
			plan(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.1', description: 'First', depends: ['9.9'] },
						{ id: '1.2', description: 'Second' },
					],
				},
			]),
		);
		expect((await task('1.1')).depends).toEqual(['9.9']);
	});

	test('a task moved to another phase keeps size, depends, acceptance and fr_refs', async () => {
		await save(
			plan(directory, [
				{
					id: 1,
					tasks: [
						{
							id: '1.1',
							description: 'Mover',
							depends: ['1.2'],
							size: 'large',
							acceptance: 'ships',
							fr_refs: ['FR-007'],
						},
						{ id: '1.2', description: 'Stayer' },
					],
				},
				{ id: 2, tasks: [{ id: '2.1', description: 'Other' }] },
			]),
		);
		await save(
			plan(directory, [
				{ id: 1, tasks: [{ id: '1.2', description: 'Stayer' }] },
				{
					id: 2,
					tasks: [
						{ id: '2.1', description: 'Other' },
						{ id: '1.1', description: 'Mover' },
					],
				},
			]),
		);
		const t = await task('1.1');
		expect(t.phase).toBe(2);
		expect(t.size).toBe('large');
		expect(t.depends).toEqual(['1.2']);
		expect(t.acceptance).toBe('ships');
		expect(t.fr_refs).toEqual(['FR-007']);
	});

	test('same-phase prior task wins over the plan-wide one for a duplicate id', async () => {
		const dup = (a: TaskIn['size'], b: TaskIn['size']): SavePlanArgs =>
			plan(directory, [
				{ id: 1, tasks: [{ id: '1.1', description: 'In P1', size: a }] },
				{ id: 2, tasks: [{ id: '1.1', description: 'In P2', size: b }] },
			]);
		await save(dup('large', 'medium'));
		await save(dup(undefined, undefined));
		const loaded = await loadPlanJsonOnly(directory);
		expect(loaded?.phases[0].tasks[0].size).toBe('large');
		expect(loaded?.phases[1].tasks[0].size).toBe('medium');
	});

	describe('confirmed identity change starts fresh', () => {
		const seed = (): SavePlanArgs =>
			plan(
				directory,
				[
					{
						id: 1,
						tasks: [
							{
								id: '1.1',
								description: 'First',
								size: 'large',
								acceptance: 'OLD',
								fr_refs: ['FR-009'],
							},
							{ id: '1.2', description: 'Second', depends: ['1.1'] },
						],
					},
				],
				{ title: 'Probe' },
			);
		const replace = (tasks: TaskIn[]): SavePlanArgs =>
			plan(directory, [{ id: 1, tasks }], {
				title: 'Different title',
				confirm_identity_change: true,
				reset_statuses: true,
			});

		test('omitted fields default instead of inheriting from the old plan', async () => {
			await save(seed());
			await save(
				replace([
					{ id: '1.1', description: 'First' },
					{ id: '1.2', description: 'Second' },
				]),
			);
			const t1 = await task('1.1');
			expect(t1.size).toBe('small');
			expect(t1.acceptance).toBeUndefined();
			expect(t1.fr_refs).toBeUndefined();
			const t2 = await task('1.2');
			expect(t2.depends).toEqual([]);
			expect(t2.blocked_reason).toBeUndefined();
			expect(t2.evidence_path).toBeUndefined();
		});

		test('explicit values are still honored under an identity change', async () => {
			await save(seed());
			await save(
				replace([
					{
						id: '1.1',
						description: 'First',
						size: 'medium',
						acceptance: 'NEW',
						fr_refs: ['FR-001'],
					},
					{ id: '1.2', description: 'Second', depends: ['1.1'] },
				]),
			);
			const t1 = await task('1.1');
			expect(t1.size).toBe('medium');
			expect(t1.acceptance).toBe('NEW');
			expect(t1.fr_refs).toEqual(['FR-001']);
			expect((await task('1.2')).depends).toEqual(['1.1']);
		});
	});

	describe('inherited depends cycle guard', () => {
		const seed = (): SavePlanArgs =>
			plan(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.1', description: 'First' },
						{ id: '1.2', description: 'Second', depends: ['1.1'] },
					],
				},
			]);

		test('rejects a revision whose inherited depends closes a cycle', async () => {
			await save(seed());
			const result = await executeSavePlan(
				plan(directory, [
					{
						id: 1,
						tasks: [
							{ id: '1.1', description: 'First', depends: ['1.2'] },
							{ id: '1.2', description: 'Second' },
						],
					},
				]),
			);
			expect(result.success).toBe(false);
			expect(result.message).toContain('inherited depends');
			const text = JSON.stringify(result);
			expect(text).toContain('1.1');
			expect(text).toContain('1.2');
			expect(text).toContain('depends explicitly');
			// Rejected before any mutation: the prior edge is untouched.
			expect((await task('1.2')).depends).toEqual(['1.1']);
			expect((await task('1.1')).depends).toEqual([]);
		});

		test('explicit depends: [] on the inheriting task reverses the edge', async () => {
			await save(seed());
			await save(
				plan(directory, [
					{
						id: 1,
						tasks: [
							{ id: '1.1', description: 'First', depends: ['1.2'] },
							{ id: '1.2', description: 'Second', depends: [] },
						],
					},
				]),
			);
			expect((await task('1.1')).depends).toEqual(['1.2']);
			expect((await task('1.2')).depends).toEqual([]);
		});

		const storedCycle = (): SavePlanArgs =>
			plan(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.1', description: 'First', depends: ['1.2'] },
						{ id: '1.2', description: 'Second', depends: ['1.1'] },
						{ id: '1.3', description: 'Third' },
					],
				},
			]);
		const unrelatedEdit = (extra: Partial<SavePlanArgs> = {}): SavePlanArgs =>
			plan(
				directory,
				[
					{
						id: 1,
						tasks: [
							{ id: '1.1', description: 'First' },
							{ id: '1.2', description: 'Second' },
							{ id: '1.3', description: 'Third edited' },
						],
					},
				],
				extra,
			);

		test('a stored explicit cycle survives an unrelated edit that omits depends', async () => {
			await save(storedCycle());
			await save(unrelatedEdit());
			expect((await task('1.1')).depends).toEqual(['1.2']);
			expect((await task('1.2')).depends).toEqual(['1.1']);
			expect((await task('1.3')).description).toBe('Third edited');
		});

		test('a stored explicit cycle survives reset_statuses with omitted depends', async () => {
			await save(storedCycle());
			await save(unrelatedEdit({ reset_statuses: true }));
			expect((await task('1.1')).depends).toEqual(['1.2']);
			expect((await task('1.2')).depends).toEqual(['1.1']);
		});

		test('a stored self-dependency survives a revision that omits depends', async () => {
			await save(
				plan(directory, [
					{
						id: 1,
						tasks: [{ id: '1.1', description: 'First', depends: ['1.1'] }],
					},
				]),
			);
			await save(
				plan(directory, [
					{ id: 1, tasks: [{ id: '1.1', description: 'First edited' }] },
				]),
			);
			expect((await task('1.1')).depends).toEqual(['1.1']);
		});

		test('rejects a 3-node cycle closed by one new edge through two inherited edges', async () => {
			await save(
				plan(directory, [
					{
						id: 1,
						tasks: [
							{ id: '1.1', description: 'First' },
							{ id: '1.2', description: 'Second', depends: ['1.3'] },
							{ id: '1.3', description: 'Third', depends: ['1.1'] },
						],
					},
				]),
			);
			const result = await executeSavePlan(
				plan(directory, [
					{
						id: 1,
						tasks: [
							{ id: '1.1', description: 'First', depends: ['1.2'] },
							{ id: '1.2', description: 'Second' },
							{ id: '1.3', description: 'Third' },
						],
					},
				]),
			);
			expect(result.success).toBe(false);
			expect(result.errors).toEqual([
				'Dependency cycle created by an inherited depends: 1.2 -> 1.3 -> 1.1 -> 1.2',
			]);
			expect((await task('1.1')).depends).toEqual([]);
		});

		test('an inherited edge in the middle of the walk is still detected', async () => {
			await save(
				plan(directory, [
					{
						id: 1,
						tasks: [
							{ id: '1.1', description: 'First' },
							{ id: '1.2', description: 'Second', depends: ['1.3'] },
							{ id: '1.3', description: 'Third', depends: ['1.1'] },
						],
					},
				]),
			);
			const result = await executeSavePlan(
				plan(directory, [
					{
						id: 1,
						tasks: [
							{ id: '1.1', description: 'First', depends: ['1.2'] },
							{ id: '1.2', description: 'Second' },
							{ id: '1.3', description: 'Third', depends: ['1.1'] },
						],
					},
				]),
			);
			expect(result.success).toBe(false);
			expect(result.errors).toEqual([
				'Dependency cycle created by an inherited depends: 1.2 -> 1.3 -> 1.1 -> 1.2',
			]);
		});

		test('an explicit-only cycle is still accepted (scope pin)', async () => {
			await save(
				plan(directory, [
					{
						id: 1,
						tasks: [
							{ id: '1.1', description: 'First', depends: ['1.2'] },
							{ id: '1.2', description: 'Second', depends: ['1.1'] },
						],
					},
				]),
			);
			expect((await task('1.1')).depends).toEqual(['1.2']);
			expect((await task('1.2')).depends).toEqual(['1.1']);
		});
	});
});
