import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import type { Plan } from '../../../src/config/plan-schema';
import { loadPlanJsonOnly } from '../../../src/plan/manager';
import {
	executeSavePlan,
	type SavePlanArgs,
} from '../../../src/tools/save-plan';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * #4190: the save_plan schema contract promises that an omitted task field on
 * a revision preserves the existing task's value ("When omitted on a
 * revision, the existing task keeps its size"). The builder's existingTask
 * lookup was gated on the reconcile-ledger-projection mode, so ordinary
 * revisions silently reset size/depends/acceptance/fr_refs to their defaults
 * (field incident 2026-12-13: a 56→58 revision reset all 36 non-small tasks
 * to small). status and files_touched already had unconditional lookups —
 * that asymmetry is the observed shape.
 */

type SeedOptions = {
	size?: 'small' | 'medium' | 'large';
	depends?: string[];
	acceptance?: string;
	frRefs?: string[];
};

function revisionArgs(
	directory: string,
	title: string,
	tasks: Array<{
		id: string;
		description: string;
		size?: 'small' | 'medium' | 'large';
		depends?: string[];
		acceptance?: string;
		fr_refs?: string[];
	}>,
): SavePlanArgs {
	return {
		title,
		swarm_id: 'test-swarm',
		working_directory: directory,
		phases: [
			{
				id: 1,
				name: 'Implementation',
				tasks: tasks.map((task) => ({
					id: task.id,
					description: task.description,
					...(task.size !== undefined ? { size: task.size } : {}),
					...(task.depends !== undefined ? { depends: task.depends } : {}),
					...(task.acceptance !== undefined
						? { acceptance: task.acceptance }
						: {}),
					...(task.fr_refs !== undefined ? { fr_refs: task.fr_refs } : {}),
				})),
			},
		],
	};
}

function seedArgs(
	directory: string,
	seed: SeedOptions,
): SavePlanArgs {
	return revisionArgs(directory, 'Inheritance probe', [
		{
			id: '1.1',
			description: 'Existing task',
			...(seed.size !== undefined ? { size: seed.size } : {}),
			...(seed.depends !== undefined ? { depends: seed.depends } : {}),
			...(seed.acceptance !== undefined
				? { acceptance: seed.acceptance }
				: {}),
			...(seed.frRefs !== undefined ? { fr_refs: seed.frRefs } : {}),
		},
	]);
}

async function taskOf(
	directory: string,
	id: string,
): Promise<Plan['phases'][number]['tasks'][number] | undefined> {
	const plan = await loadPlanJsonOnly(directory);
	return plan?.phases[0]?.tasks.find((task) => task.id === id);
}

describe('save_plan ordinary-revision field inheritance (#4190)', () => {
	let directory: string;

	beforeEach(() => {
		directory = canonicalMkdtemp('save-plan-inheritance-4190-');
		process.env.SWARM_SKIP_SPEC_GATE = '1';
		process.env.SWARM_SKIP_GATE_SELECTION = '1';
	});

	afterEach(async () => {
		delete process.env.SWARM_SKIP_SPEC_GATE;
		delete process.env.SWARM_SKIP_GATE_SELECTION;
		await rm(directory, { recursive: true, force: true });
	});

	test('an omitted size on a revision keeps the existing task size (the field case)', async () => {
		expect((await executeSavePlan(seedArgs(directory, { size: 'large' }))).success).toBe(true);
		const revised = await executeSavePlan(
			revisionArgs(directory, 'Inheritance probe', [
				{ id: '1.1', description: 'Existing task' },
				{ id: '1.2', description: 'Newly added task' },
			]),
		);
		expect(revised.success).toBe(true);
		expect((await taskOf(directory, '1.1'))?.size).toBe('large');
		expect((await taskOf(directory, '1.2'))?.size).toBe('small');
	});

	test('omitted depends, acceptance and fr_refs keep the prior values', async () => {
		expect(
			(
				await executeSavePlan(
					seedArgs(directory, {
						depends: ['1.0'],
						acceptance: 'all gates pass',
						frRefs: ['FR-002'],
					}),
				)
			).success,
		).toBe(true);
		const revised = await executeSavePlan(
			revisionArgs(directory, 'Inheritance probe', [
				{ id: '1.1', description: 'Existing task' },
			]),
		);
		expect(revised.success).toBe(true);
		const task = await taskOf(directory, '1.1');
		expect(task?.depends).toEqual(['1.0']);
		expect(task?.acceptance).toBe('all gates pass');
		expect(task?.fr_refs).toEqual(['FR-002']);
	});

	test('an explicit size on a revision overrides the prior value', async () => {
		expect((await executeSavePlan(seedArgs(directory, { size: 'large' }))).success).toBe(true);
		const revised = await executeSavePlan(
			revisionArgs(directory, 'Inheritance probe', [
				{ id: '1.1', description: 'Existing task', size: 'medium' },
			]),
		);
		expect(revised.success).toBe(true);
		expect((await taskOf(directory, '1.1'))?.size).toBe('medium');
	});

	test('a brand-new plan still defaults omitted size to small', async () => {
		const created = await executeSavePlan(
			revisionArgs(directory, 'Fresh plan', [
				{ id: '1.1', description: 'First task' },
			]),
		);
		expect(created.success).toBe(true);
		expect((await taskOf(directory, '1.1'))?.size).toBe('small');
	});

	test('an explicitly emptied depends ([]) clears instead of inheriting', async () => {
		expect(
			(await executeSavePlan(seedArgs(directory, { depends: ['1.0'] }))).success,
		).toBe(true);
		const revised = await executeSavePlan(
			revisionArgs(directory, 'Inheritance probe', [
				{ id: '1.1', description: 'Existing task', depends: [] },
			]),
		);
		expect(revised.success).toBe(true);
		expect((await taskOf(directory, '1.1'))?.depends).toEqual([]);
	});
});
