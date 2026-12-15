import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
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
 *
 * Review hardening (same PR): the unconditional lookup is scoped so it cannot
 * over-inherit — phase type/required_agents stay reconcile-only (a reused
 * phase id must not re-gate silently), blocked_reason carries only on a
 * blocked status, reset_statuses drops status-coupled evidence_path, and an
 * inherited depends list is filtered against the task ids present in the new
 * plan (plan-wide, so cross-phase deps survive). The reconcile path stays
 * lossless (pinned by the reconcile snapshot equality suite).
 */

type TaskInput = {
	id: string;
	description: string;
	size?: 'small' | 'medium' | 'large';
	depends?: string[];
	acceptance?: string;
	fr_refs?: string[];
};

function revisionArgs(
	directory: string,
	title: string,
	tasks: TaskInput[],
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

function seedArgs(directory: string, seed: { size?: 'medium' | 'large' }) {
	return revisionArgs(directory, 'Inheritance probe', [
		{
			id: '1.1',
			description: 'Existing task',
			...(seed.size !== undefined ? { size: seed.size } : {}),
		},
	]);
}

/**
 * Seeds `.swarm/plan.json` directly for facets whose fields cannot be set
 * through save_plan args (phase type/required_agents, task status,
 * blocked_reason, evidence_path) — the same fixture pattern as the
 * reconcile-ledger-projection suite. Identity (swarm/title) matches
 * revisionArgs so the revision passes the identity gate.
 */
function seedPlanFixture(
	directory: string,
	phaseOverrides: {
		type?: Plan['phases'][number]['type'];
		required_agents?: string[];
	},
	tasks: Array<
		Partial<Plan['phases'][number]['tasks'][number]> & {
			id: string;
			description: string;
		}
	>,
): void {
	const plan: Plan = {
		schema_version: '1.0.0',
		title: 'Inheritance probe',
		swarm: 'test-swarm',
		current_phase: 1,
		migration_status: 'native',
		phases: [
			{
				id: 1,
				name: 'Implementation',
				status: 'pending',
				...(phaseOverrides.type !== undefined
					? { type: phaseOverrides.type }
					: {}),
				...(phaseOverrides.required_agents !== undefined
					? { required_agents: phaseOverrides.required_agents }
					: {}),
				tasks: tasks.map((task) => ({
					id: task.id,
					phase: 1,
					status: 'pending' as const,
					size: 'small' as const,
					description: task.description,
					depends: [],
					files_touched: [],
					...task,
				})),
			},
		],
	};
	fs.mkdirSync(join(directory, '.swarm'), { recursive: true });
	fs.writeFileSync(
		join(directory, '.swarm', 'plan.json'),
		JSON.stringify(plan, null, 2),
		'utf8',
	);
}

async function taskOf(directory: string, id: string) {
	const plan = await loadPlanJsonOnly(directory);
	return plan?.phases
		.flatMap((phase) => phase.tasks)
		.find((task) => task.id === id);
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
		expect(
			(await executeSavePlan(seedArgs(directory, { size: 'large' }))).success,
		).toBe(true);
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

	test('an omitted depends on a revision keeps the prior list (predecessor present)', async () => {
		expect(
			(
				await executeSavePlan(
					revisionArgs(directory, 'Inheritance probe', [
						{ id: '1.0', description: 'Predecessor' },
						{ id: '1.1', description: 'Existing task', depends: ['1.0'] },
					]),
				)
			).success,
		).toBe(true);
		const revised = await executeSavePlan(
			revisionArgs(directory, 'Inheritance probe', [
				{ id: '1.0', description: 'Predecessor' },
				{ id: '1.1', description: 'Existing task' },
			]),
		);
		expect(revised.success).toBe(true);
		expect((await taskOf(directory, '1.1'))?.depends).toEqual(['1.0']);
	});

	test('an omitted acceptance on a revision keeps the prior criteria', async () => {
		expect(
			(
				await executeSavePlan(
					revisionArgs(directory, 'Inheritance probe', [
						{
							id: '1.1',
							description: 'Existing task',
							acceptance: 'all gates pass',
						},
					]),
				)
			).success,
		).toBe(true);
		const revised = await executeSavePlan(
			revisionArgs(directory, 'Inheritance probe', [
				{ id: '1.1', description: 'Existing task' },
			]),
		);
		expect(revised.success).toBe(true);
		expect((await taskOf(directory, '1.1'))?.acceptance).toBe('all gates pass');
	});

	test('an omitted fr_refs on a revision keeps the prior refs', async () => {
		expect(
			(
				await executeSavePlan(
					revisionArgs(directory, 'Inheritance probe', [
						{
							id: '1.1',
							description: 'Existing task',
							fr_refs: ['FR-002'],
						},
					]),
				)
			).success,
		).toBe(true);
		const revised = await executeSavePlan(
			revisionArgs(directory, 'Inheritance probe', [
				{ id: '1.1', description: 'Existing task' },
			]),
		);
		expect(revised.success).toBe(true);
		expect((await taskOf(directory, '1.1'))?.fr_refs).toEqual(['FR-002']);
	});

	test('an explicit size on a revision overrides the prior value', async () => {
		expect(
			(await executeSavePlan(seedArgs(directory, { size: 'large' }))).success,
		).toBe(true);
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
			(
				await executeSavePlan(
					revisionArgs(directory, 'Inheritance probe', [
						{ id: '1.0', description: 'Predecessor' },
						{ id: '1.1', description: 'Existing task', depends: ['1.0'] },
					]),
				)
			).success,
		).toBe(true);
		const revised = await executeSavePlan(
			revisionArgs(directory, 'Inheritance probe', [
				{ id: '1.0', description: 'Predecessor' },
				{ id: '1.1', description: 'Existing task', depends: [] },
			]),
		);
		expect(revised.success).toBe(true);
		expect((await taskOf(directory, '1.1'))?.depends).toEqual([]);
	});
});

describe('save_plan inheritance does not over-inherit (#4190 review hardening)', () => {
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

	test('an ordinary revision drops inherited phase type/required_agents (fail-safe re-gate)', async () => {
		seedPlanFixture(
			directory,
			{ type: 'non-code', required_agents: ['coder'] },
			[{ id: '1.1', description: 'Existing task' }],
		);
		const revised = await executeSavePlan(
			revisionArgs(directory, 'Inheritance probe', [
				{ id: '1.1', description: 'Existing task' },
			]),
		);
		expect(revised.success).toBe(true);
		const phase = (await loadPlanJsonOnly(directory))?.phases[0];
		// A reused phase id must not inherit gating attributes no save_plan
		// arg can clear: a stale non-code type or a reviewer-less
		// required_agents list would silently skip the reviewer gate and
		// drift verification. The reconcile path still carries them (pinned
		// by the reconcile snapshot equality suite).
		expect(phase?.type).toBeUndefined();
		expect(phase?.required_agents).toBeUndefined();
	});

	test('blocked_reason carries only on a blocked status; a stale reason on a pending task is dropped', async () => {
		seedPlanFixture(directory, {}, [
			{
				id: '1.1',
				description: 'Blocked task',
				status: 'blocked',
				blocked_reason: 'execution failed',
				evidence_path: '.swarm/evidence/1.1.json',
			},
			{
				id: '1.2',
				description: 'Pending task with a stale reason',
				blocked_reason: 'stale reason from a failed round',
			},
		]);
		const revised = await executeSavePlan(
			revisionArgs(directory, 'Inheritance probe', [
				{ id: '1.1', description: 'Blocked task' },
				{ id: '1.2', description: 'Pending task with a stale reason' },
			]),
		);
		expect(revised.success).toBe(true);
		const blocked = await taskOf(directory, '1.1');
		expect(blocked?.status).toBe('blocked');
		expect(blocked?.blocked_reason).toBe('execution failed');
		// evidence_path is preserved on a non-destructive revision.
		expect(blocked?.evidence_path).toBe('.swarm/evidence/1.1.json');
		const pending = await taskOf(directory, '1.2');
		expect(pending?.status).toBe('pending');
		// A pending task keeping a stale blocked_reason is reported as a
		// high-severity blocker by the evidence summary — incoherent noise.
		expect(pending?.blocked_reason).toBeUndefined();
	});

	test('reset_statuses drops the status-coupled evidence_path and blocked_reason', async () => {
		seedPlanFixture(directory, {}, [
			{
				id: '1.1',
				description: 'Blocked task',
				status: 'blocked',
				blocked_reason: 'execution failed',
				evidence_path: '.swarm/evidence/1.1.json',
			},
		]);
		const revised = await executeSavePlan({
			...revisionArgs(directory, 'Inheritance probe', [
				{ id: '1.1', description: 'Blocked task' },
			]),
			reset_statuses: true,
		});
		expect(revised.success).toBe(true);
		const task = await taskOf(directory, '1.1');
		expect(task?.status).toBe('pending');
		expect(task?.blocked_reason).toBeUndefined();
		expect(task?.evidence_path).toBeUndefined();
	});

	test('an inherited depends entry for a removed task is filtered out', async () => {
		expect(
			(
				await executeSavePlan(
					revisionArgs(directory, 'Inheritance probe', [
						{ id: '1.0', description: 'Predecessor' },
						{ id: '1.1', description: 'Existing task', depends: ['1.0'] },
					]),
				)
			).success,
		).toBe(true);
		const revised = await executeSavePlan({
			...revisionArgs(directory, 'Inheritance probe', [
				{ id: '1.1', description: 'Existing task' },
			]),
			removed_task_ids: ['1.0'],
			removal_reason: 'superseded by 1.1',
		});
		expect(revised.success).toBe(true);
		// A dangling dependency would keep the task delegation-ineligible
		// forever (nothing re-resolves it); the base branch reset depends on
		// ordinary revisions, so [] is the fail-safe shape here too.
		expect((await taskOf(directory, '1.1'))?.depends).toEqual([]);
	});

	test('an inherited cross-phase depends entry survives while its predecessor is in the plan', async () => {
		expect(
			(
				await executeSavePlan({
					title: 'Inheritance probe',
					swarm_id: 'test-swarm',
					working_directory: directory,
					phases: [
						{
							id: 1,
							name: 'Implementation',
							tasks: [{ id: '1.0', description: 'Base' }],
						},
						{
							id: 2,
							name: 'Integration',
							tasks: [
								{
									id: '2.1',
									description: 'Follows base',
									depends: ['1.0'],
								},
							],
						},
					],
				})
			).success,
		).toBe(true);
		const revised = await executeSavePlan({
			title: 'Inheritance probe',
			swarm_id: 'test-swarm',
			working_directory: directory,
			phases: [
				{
					id: 1,
					name: 'Implementation',
					tasks: [{ id: '1.0', description: 'Base' }],
				},
				{
					id: 2,
					name: 'Integration',
					tasks: [{ id: '2.1', description: 'Follows base' }],
				},
			],
		});
		expect(revised.success).toBe(true);
		// The id filter is plan-wide: a phase-scoped filter would drop the
		// cross-phase dependency on 1.0 here.
		expect((await taskOf(directory, '2.1'))?.depends).toEqual(['1.0']);
	});
});
