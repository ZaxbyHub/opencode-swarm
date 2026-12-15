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
 * #4190: the forward-phase guard flags an inherited edge whose target runs
 * later in either order the plan is executed in: cursor order (the delegation
 * gate: the active `current_phase` first, then the rest in array order) or
 * array order (epic wave selection). Finished targets and dependents are
 * skipped; a stored forward edge stays exempt only while neither task changes
 * phase; `reset_statuses` restarts the cursor at the first phase.
 */

type TaskIn = NonNullable<SavePlanArgs['phases']>[number]['tasks'][number];

function phased(
	directory: string,
	phases: Array<{ id: number; tasks: TaskIn[] }>,
	extra: Partial<SavePlanArgs> = {},
): SavePlanArgs {
	return {
		title: 'Cursor order probe',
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

describe('save_plan #4190 forward-phase guard follows execution order', () => {
	let directory: string;

	beforeEach(() => {
		directory = canonicalMkdtemp('save-plan-4190-cursor-order-');
		process.env.SWARM_SKIP_SPEC_GATE = '1';
		process.env.SWARM_SKIP_GATE_SELECTION = '1';
	});

	afterEach(async () => {
		delete process.env.SWARM_SKIP_SPEC_GATE;
		delete process.env.SWARM_SKIP_GATE_SELECTION;
		await rm(directory, { recursive: true, force: true });
	});

	async function editStored(mutate: (plan: Plan) => void): Promise<void> {
		const file = path.join(directory, '.swarm', 'plan.json');
		const parsed = JSON.parse(await readFile(file, 'utf8')) as Plan;
		mutate(parsed);
		await writeFile(file, JSON.stringify(parsed, null, 2));
	}

	async function storedDepends(id: string): Promise<string[] | undefined> {
		const loaded = await loadPlanJsonOnly(directory);
		return loaded?.phases.flatMap((p) => p.tasks).find((t) => t.id === id)
			?.depends;
	}

	test('moving the target into an earlier phase behind the cursor is rejected', async () => {
		const first = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.1', description: 'One' }] },
				{
					id: 2,
					tasks: [
						{ id: '2.1', description: 'Target' },
						{ id: '2.2', description: 'Dependent', depends: ['2.1'] },
					],
				},
				{ id: 3, tasks: [{ id: '3.1', description: 'Three' }] },
			]),
		);
		expect(first.success).toBe(true);
		await editStored((p) => {
			p.phases[0].tasks[0].status = 'completed';
			p.current_phase = 2;
		});
		const result = await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.1', description: 'One' },
						{ id: '2.1', description: 'Target' },
					],
				},
				{ id: 2, tasks: [{ id: '2.2', description: 'Dependent' }] },
				{ id: 3, tasks: [{ id: '3.1', description: 'Three' }] },
			]),
		);
		expect(result.success).toBe(false);
		expect(result.errors).toEqual([
			'Inherited depends 2.2 -> 2.1 points at an uncompleted task in a phase that runs later (phase 2 -> phase 1)',
		]);
		expect(await storedDepends('2.2')).toEqual(['2.1']);
	});

	test('moving the target into a phase placed before the cursor phase is rejected', async () => {
		const first = await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.1', description: 'Target' },
						{ id: '1.2', description: 'Dependent', depends: ['1.1'] },
					],
				},
			]),
		);
		expect(first.success).toBe(true);
		const result = await executeSavePlan(
			phased(directory, [
				{ id: 2, tasks: [{ id: '1.1', description: 'Target' }] },
				{ id: 1, tasks: [{ id: '1.2', description: 'Dependent' }] },
			]),
		);
		expect(result.success).toBe(false);
		expect(result.errors).toEqual([
			'Inherited depends 1.2 -> 1.1 points at an uncompleted task in a phase that runs later (phase 1 -> phase 2)',
		]);
	});

	test('swapping whole phases is rejected because epic runs phases in array order', async () => {
		const first = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.1', description: 'Target' }] },
				{
					id: 2,
					tasks: [{ id: '2.1', description: 'Dependent', depends: ['1.1'] }],
				},
			]),
		);
		expect(first.success).toBe(true);
		const result = await executeSavePlan(
			phased(directory, [
				{ id: 2, tasks: [{ id: '2.1', description: 'Dependent' }] },
				{ id: 1, tasks: [{ id: '1.1', description: 'Target' }] },
			]),
		);
		// The cursor keeps phase 1 first, but epic wave selection takes the
		// first unfinished phase in array order (phase 2), where 2.1 would wait
		// on 1.1 in a later phase.
		expect(result.success).toBe(false);
		expect(result.errors).toEqual([
			'Inherited depends 2.1 -> 1.1 points at an uncompleted task in a phase that runs later (phase 2 -> phase 1)',
		]);
		expect(await storedDepends('2.1')).toEqual(['1.1']);
	});

	for (const status of ['completed', 'closed'] as const) {
		test(`a ${status} dependent keeps its inherited edge when the target moves later`, async () => {
			const first = await executeSavePlan(
				phased(directory, [
					{
						id: 1,
						tasks: [
							{ id: '1.1', description: 'Target' },
							{ id: '1.2', description: 'Dependent', depends: ['1.1'] },
							{ id: '1.3', description: 'Keeps phase 1 active' },
						],
					},
				]),
			);
			expect(first.success).toBe(true);
			await editStored((p) => {
				p.phases[0].tasks[1].status = status;
			});
			const result = await executeSavePlan(
				phased(directory, [
					{
						id: 1,
						tasks: [
							{ id: '1.2', description: 'Dependent' },
							{ id: '1.3', description: 'Keeps phase 1 active' },
						],
					},
					{ id: 2, tasks: [{ id: '1.1', description: 'Target' }] },
				]),
			);
			expect(result.success).toBe(true);
			expect(await storedDepends('1.2')).toEqual(['1.1']);
		});
	}

	test('a closed target moved later keeps the inherited edge', async () => {
		const first = await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.1', description: 'Target' },
						{ id: '1.2', description: 'Dependent', depends: ['1.1'] },
						{ id: '1.3', description: 'Keeps phase 1 active' },
					],
				},
			]),
		);
		expect(first.success).toBe(true);
		await editStored((p) => {
			p.phases[0].tasks[0].status = 'closed';
		});
		const result = await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.2', description: 'Dependent' },
						{ id: '1.3', description: 'Keeps phase 1 active' },
					],
				},
				{ id: 2, tasks: [{ id: '1.1', description: 'Target' }] },
			]),
		);
		expect(result.success).toBe(true);
		expect(await storedDepends('1.2')).toEqual(['1.1']);
	});

	for (const status of ['completed', 'closed'] as const) {
		test(`reset_statuses reopening a ${status} forward target is rejected`, async () => {
			const first = await executeSavePlan(
				phased(directory, [
					{
						id: 1,
						tasks: [{ id: '1.1', description: 'Dependent', depends: ['2.1'] }],
					},
					{ id: 2, tasks: [{ id: '2.1', description: 'Target' }] },
				]),
			);
			expect(first.success).toBe(true);
			await editStored((p) => {
				p.phases[1].tasks[0].status = status;
			});
			const result = await executeSavePlan(
				phased(
					directory,
					[
						{ id: 1, tasks: [{ id: '1.1', description: 'Dependent' }] },
						{ id: 2, tasks: [{ id: '2.1', description: 'Target' }] },
					],
					{ reset_statuses: true },
				),
			);
			expect(result.success).toBe(false);
			expect(result.errors).toEqual([
				'Inherited depends 1.1 -> 2.1 points at an uncompleted task in a phase that runs later (phase 1 -> phase 2)',
			]);
		});
	}

	test('the same forward edge without a reset is still accepted', async () => {
		await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [{ id: '1.1', description: 'Dependent', depends: ['2.1'] }],
				},
				{ id: 2, tasks: [{ id: '2.1', description: 'Target' }] },
			]),
		);
		const result = await executeSavePlan(
			phased(
				directory,
				[
					{ id: 1, tasks: [{ id: '1.1', description: 'Dependent' }] },
					{ id: 2, tasks: [{ id: '2.1', description: 'Target' }] },
				],
				{ reset_statuses: true },
			),
		);
		expect(result.success).toBe(true);
		expect(await storedDepends('1.1')).toEqual(['2.1']);
	});

	test('an edge stored forward in the prior execution order is accepted unchanged', async () => {
		const first = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.1', description: 'Target' }] },
				{
					id: 2,
					tasks: [{ id: '2.1', description: 'Dependent', depends: ['1.1'] }],
				},
			]),
		);
		expect(first.success).toBe(true);
		await editStored((p) => {
			p.current_phase = 2;
		});
		const result = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.1', description: 'Target' }] },
				{ id: 2, tasks: [{ id: '2.1', description: 'Dependent' }] },
			]),
		);
		expect(result.success).toBe(true);
		expect(await storedDepends('2.1')).toEqual(['1.1']);
	});

	test('every offending inherited edge of one dependent is reported', async () => {
		const first = await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.1', description: 'First target' },
						{ id: '1.2', description: 'Second target' },
						{
							id: '1.3',
							description: 'Dependent',
							depends: ['1.1', '1.2'],
						},
					],
				},
			]),
		);
		expect(first.success).toBe(true);
		const result = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.3', description: 'Dependent' }] },
				{
					id: 2,
					tasks: [
						{ id: '1.1', description: 'First target' },
						{ id: '1.2', description: 'Second target' },
					],
				},
			]),
		);
		expect(result.success).toBe(false);
		expect(result.errors).toEqual([
			'Inherited depends 1.3 -> 1.1 points at an uncompleted task in a phase that runs later (phase 1 -> phase 2)',
			'Inherited depends 1.3 -> 1.2 points at an uncompleted task in a phase that runs later (phase 1 -> phase 2)',
		]);
	});

	test('reset_statuses on a plan past phase 1 restarts the cursor and keeps backward depends', async () => {
		const first = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.1', description: 'Base' }] },
				{
					id: 2,
					tasks: [{ id: '2.1', description: 'Second', depends: ['1.1'] }],
				},
				{
					id: 3,
					tasks: [{ id: '3.1', description: 'Third', depends: ['1.1'] }],
				},
			]),
		);
		expect(first.success).toBe(true);
		await editStored((p) => {
			p.phases[0].tasks[0].status = 'completed';
			p.phases[1].tasks[0].status = 'completed';
			p.current_phase = 3;
		});
		const result = await executeSavePlan(
			phased(
				directory,
				[
					{ id: 1, tasks: [{ id: '1.1', description: 'Base' }] },
					{ id: 2, tasks: [{ id: '2.1', description: 'Second' }] },
					{ id: 3, tasks: [{ id: '3.1', description: 'Third' }] },
				],
				{ reset_statuses: true },
			),
		);
		expect(result.success).toBe(true);
		expect(await storedDepends('3.1')).toEqual(['1.1']);
		const loaded = await loadPlanJsonOnly(directory);
		expect(loaded?.current_phase).toBe(1);
	});

	test('a stored forward edge loses its exemption when the dependent changes phase', async () => {
		const first = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.1', description: 'Active' }] },
				{
					id: 2,
					tasks: [{ id: '2.1', description: 'Dependent', depends: ['3.1'] }],
				},
				{ id: 3, tasks: [{ id: '3.1', description: 'Target' }] },
			]),
		);
		expect(first.success).toBe(true);
		const result = await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.1', description: 'Active' },
						{ id: '2.1', description: 'Dependent' },
					],
				},
				{ id: 2, tasks: [{ id: '2.9', description: 'Filler' }] },
				{ id: 3, tasks: [{ id: '3.1', description: 'Target' }] },
			]),
		);
		expect(result.success).toBe(false);
		expect(result.errors).toEqual([
			'Inherited depends 2.1 -> 3.1 points at an uncompleted task in a phase that runs later (phase 1 -> phase 3)',
		]);
	});

	test('a stored forward edge loses its exemption when the target changes phase', async () => {
		const first = await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [{ id: '1.1', description: 'Dependent', depends: ['2.1'] }],
				},
				{ id: 2, tasks: [{ id: '2.1', description: 'Target' }] },
				{ id: 3, tasks: [{ id: '3.1', description: 'Three' }] },
			]),
		);
		expect(first.success).toBe(true);
		const result = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.1', description: 'Dependent' }] },
				{ id: 2, tasks: [{ id: '2.9', description: 'Filler' }] },
				{
					id: 3,
					tasks: [
						{ id: '3.1', description: 'Three' },
						{ id: '2.1', description: 'Target' },
					],
				},
			]),
		);
		expect(result.success).toBe(false);
		expect(result.errors).toEqual([
			'Inherited depends 1.1 -> 2.1 points at an uncompleted task in a phase that runs later (phase 1 -> phase 3)',
		]);
	});

	test('an edge stored forward only in array order is accepted unchanged', async () => {
		const first = await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [{ id: '1.1', description: 'Dependent', depends: ['2.1'] }],
				},
				{ id: 2, tasks: [{ id: '2.1', description: 'Target' }] },
			]),
		);
		expect(first.success).toBe(true);
		await editStored((p) => {
			p.current_phase = 2;
		});
		const result = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.1', description: 'Dependent' }] },
				{ id: 2, tasks: [{ id: '2.1', description: 'Target' }] },
			]),
		);
		expect(result.success).toBe(true);
		expect(await storedDepends('1.1')).toEqual(['2.1']);
	});

	test('a reset that moves the cursor under an array-only forward edge is rejected', async () => {
		const first = await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.1', description: 'Done' },
						{ id: '1.2', description: 'Dependent', depends: ['2.1'] },
					],
				},
				{ id: 2, tasks: [{ id: '2.1', description: 'Target' }] },
			]),
		);
		expect(first.success).toBe(true);
		await editStored((p) => {
			p.phases[0].tasks[0].status = 'completed';
			p.current_phase = 2;
		});
		const result = await executeSavePlan(
			phased(
				directory,
				[
					{
						id: 1,
						tasks: [
							{ id: '1.1', description: 'Done' },
							{ id: '1.2', description: 'Dependent' },
						],
					},
					{ id: 2, tasks: [{ id: '2.1', description: 'Target' }] },
				],
				{ reset_statuses: true },
			),
		);
		expect(result.success).toBe(false);
		expect(result.errors).toEqual([
			'Inherited depends 1.2 -> 2.1 points at an uncompleted task in a phase that runs later (phase 1 -> phase 2)',
		]);
	});
});
