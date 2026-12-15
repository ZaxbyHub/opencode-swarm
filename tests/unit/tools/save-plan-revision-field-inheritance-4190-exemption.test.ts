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
 * #4190: an inherited edge the stored plan already ran forward is accepted
 * unchanged only while neither task changes phase and, for each execution
 * order (cursor order or array order) in which it runs later now, it already
 * ran later in that order before. A reset restarts the cursor, so an edge that
 * was forward only in array order can become newly forward in cursor order.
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

describe('save_plan #4190 stored-forward exemption', () => {
	let directory: string;

	beforeEach(() => {
		directory = canonicalMkdtemp('save-plan-4190-exemption-');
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
