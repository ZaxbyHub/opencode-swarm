import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import {
	executeSavePlan,
	type SavePlanArgs,
} from '../../../src/tools/save-plan';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * #4190: the identity predicate that disables inheritance compares both
 * swarm_id and title, and one cycle closed by several new edges is reported
 * once.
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

describe('save_plan #4190 identity predicate and cycle dedupe', () => {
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
});
