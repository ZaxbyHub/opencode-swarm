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
 * #4190: the identity predicate that disables inheritance compares both
 * swarm_id and title, and one cycle closed by several new edges is reported
 * once. Inherited depends that would point at a phase that runs later are rejected
 * unless explicit or already stored as forward; identity-change inheritance
 * of blocked_reason / evidence_path is pinned non-vacuously.
 */

type TaskIn = NonNullable<SavePlanArgs['phases']>[number]['tasks'][number];

function plan(
	directory: string,
	tasks: TaskIn[],
	extra: Partial<SavePlanArgs> = {},
): SavePlanArgs {
	return {
		title: 'Cycle identity probe',
		swarm_id: 'test-swarm',
		working_directory: directory,
		phases: [{ id: 1, name: 'Phase 1', tasks }],
		...extra,
	};
}

function phased(
	directory: string,
	phases: Array<{ id: number; tasks: TaskIn[] }>,
	extra: Partial<SavePlanArgs> = {},
): SavePlanArgs {
	return {
		title: 'Cycle identity probe',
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

describe('save_plan #4190 identity predicate, cycle dedupe, forward phases', () => {
	let directory: string;

	beforeEach(() => {
		directory = canonicalMkdtemp('save-plan-4190-cycle-identity-');
		process.env.SWARM_SKIP_SPEC_GATE = '1';
		process.env.SWARM_SKIP_GATE_SELECTION = '1';
	});

	afterEach(async () => {
		delete process.env.SWARM_SKIP_SPEC_GATE;
		delete process.env.SWARM_SKIP_GATE_SELECTION;
		await rm(directory, { recursive: true, force: true });
	});

	test('a changed swarm_id alone is an identity change', async () => {
		const first = await executeSavePlan(
			plan(directory, [{ id: '1.1', description: 'First' }]),
		);
		expect(first.success).toBe(true);
		const second = await executeSavePlan(
			plan(directory, [{ id: '1.1', description: 'First' }], {
				swarm_id: 'other-swarm',
			}),
		);
		expect(second.success).toBe(false);
		expect(second.message).toContain('PLAN_IDENTITY_MISMATCH');
	});

	test('one cycle closed by two new edges is reported once', async () => {
		const first = await executeSavePlan(
			plan(directory, [
				{ id: '1.1', description: 'First' },
				{ id: '1.2', description: 'Second' },
				{ id: '1.3', description: 'Third', depends: ['1.1'] },
			]),
		);
		expect(first.success).toBe(true);
		const result = await executeSavePlan(
			plan(directory, [
				{ id: '1.1', description: 'First', depends: ['1.2'] },
				{ id: '1.2', description: 'Second', depends: ['1.3'] },
				{ id: '1.3', description: 'Third' },
			]),
		);
		expect(result.success).toBe(false);
		expect(result.errors).toHaveLength(1);
	});

	async function storedDepends(id: string): Promise<string[] | undefined> {
		const loaded = await loadPlanJsonOnly(directory);
		return loaded?.phases.flatMap((p) => p.tasks).find((t) => t.id === id)
			?.depends;
	}

	const FORWARD_ERROR =
		'Inherited depends 1.2 -> 1.1 points at an uncompleted task in a phase that runs later (phase 1 -> phase 2)';

	test('an inherited depends moved to a later phase is rejected', async () => {
		const first = await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.1', description: 'First' },
						{ id: '1.2', description: 'Second', depends: ['1.1'] },
					],
				},
			]),
		);
		expect(first.success).toBe(true);
		const result = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.2', description: 'Second' }] },
				{ id: 2, tasks: [{ id: '1.1', description: 'First' }] },
			]),
		);
		expect(result.success).toBe(false);
		expect(result.message).toBe(
			'Plan rejected: an inherited depends would point at an uncompleted task in a phase that runs later',
		);
		expect(result.errors).toEqual([FORWARD_ERROR]);
		expect(result.recovery_guidance).toBe(
			'Pass depends explicitly on the dependent task (use [] to clear the old edge) or keep both tasks in compatible phases, then retry save_plan.',
		);
		expect(await storedDepends('1.2')).toEqual(['1.1']);
	});

	test('the same move with depends [] passed explicitly is accepted', async () => {
		await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.1', description: 'First' },
						{ id: '1.2', description: 'Second', depends: ['1.1'] },
					],
				},
			]),
		);
		const result = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.2', description: 'Second', depends: [] }] },
				{ id: 2, tasks: [{ id: '1.1', description: 'First' }] },
			]),
		);
		expect(result.success).toBe(true);
		expect(await storedDepends('1.2')).toEqual([]);
	});

	test('an edge already stored as forward is accepted when omitted', async () => {
		const seed = await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [{ id: '1.2', description: 'Second', depends: ['1.1'] }],
				},
				{ id: 2, tasks: [{ id: '1.1', description: 'First' }] },
			]),
		);
		expect(seed.success).toBe(true);
		expect(await storedDepends('1.2')).toEqual(['1.1']);
		const result = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.2', description: 'Second' }] },
				{ id: 2, tasks: [{ id: '1.1', description: 'First' }] },
			]),
		);
		expect(result.success).toBe(true);
		expect(await storedDepends('1.2')).toEqual(['1.1']);
	});

	test('moving the target to an earlier phase is accepted', async () => {
		await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.0', description: 'Zero' }] },
				{
					id: 2,
					tasks: [
						{ id: '1.1', description: 'First' },
						{ id: '1.2', description: 'Second', depends: ['1.1'] },
					],
				},
			]),
		);
		const result = await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.0', description: 'Zero' },
						{ id: '1.1', description: 'First' },
					],
				},
				{ id: 2, tasks: [{ id: '1.2', description: 'Second' }] },
			]),
		);
		expect(result.success).toBe(true);
		expect(await storedDepends('1.2')).toEqual(['1.1']);
	});

	test('an inherited depends on a completed task moved later is accepted', async () => {
		await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [
						{ id: '1.1', description: 'First' },
						{ id: '1.2', description: 'Second', depends: ['1.1'] },
					],
				},
			]),
		);
		const file = path.join(directory, '.swarm', 'plan.json');
		const parsed = JSON.parse(await readFile(file, 'utf8')) as Plan;
		parsed.phases[0].tasks[0].status = 'completed';
		await writeFile(file, JSON.stringify(parsed, null, 2));
		const result = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.2', description: 'Second' }] },
				{ id: 2, tasks: [{ id: '1.1', description: 'First' }] },
			]),
		);
		expect(result.success).toBe(true);
		expect(await storedDepends('1.2')).toEqual(['1.1']);
	});

	test('an inherited dangling depends whose target is added in a later phase is rejected', async () => {
		await executeSavePlan(
			phased(directory, [
				{
					id: 1,
					tasks: [{ id: '1.2', description: 'Second', depends: ['9.9'] }],
				},
			]),
		);
		expect(await storedDepends('1.2')).toEqual(['9.9']);
		const result = await executeSavePlan(
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.2', description: 'Second' }] },
				{ id: 9, tasks: [{ id: '9.9', description: 'Late' }] },
			]),
		);
		expect(result.success).toBe(false);
		expect(result.errors).toEqual([
			'Inherited depends 1.2 -> 9.9 points at an uncompleted task in a phase that runs later (phase 1 -> phase 9)',
		]);
	});

	test('an identity change does not inherit blocked_reason or evidence_path', async () => {
		const seed = (): SavePlanArgs =>
			phased(directory, [
				{ id: 1, tasks: [{ id: '1.1', description: 'First' }] },
			]);
		await executeSavePlan(seed());
		const file = path.join(directory, '.swarm', 'plan.json');
		const parsed = JSON.parse(await readFile(file, 'utf8')) as Plan;
		parsed.phases[0].tasks[0].status = 'blocked';
		parsed.phases[0].tasks[0].blocked_reason = 'waiting on infra';
		parsed.phases[0].tasks[0].evidence_path = '.swarm/evidence/1.1';
		await writeFile(file, JSON.stringify(parsed, null, 2));
		const result = await executeSavePlan({
			...seed(),
			title: 'Different title',
			confirm_identity_change: true,
		});
		expect(result.success).toBe(true);
		const loaded = await loadPlanJsonOnly(directory);
		const t = loaded?.phases[0].tasks[0];
		expect(t?.status).toBe('blocked');
		expect(t?.blocked_reason).toBeUndefined();
		expect(t?.evidence_path).toBeUndefined();
	});
});
