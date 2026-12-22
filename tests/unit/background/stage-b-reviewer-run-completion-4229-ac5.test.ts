/**
 * Issue #4229 AC5 (frozen acceptance check C5, completion path).
 *
 * WHEN a task sits at `reviewer_run` (durable and live) with BOTH Stage-B
 * verdicts durably recorded and a complete route, the real
 * `update_task_status(completed)` tool (executeUpdateTaskStatus) must succeed,
 * or the system must advance the task so that a second call succeeds — it
 * must not refuse indefinitely.
 *
 * The precondition is constructed directly (not through the buggy settlement
 * order, which a fix to AC1 changes): both gates are recorded with
 * `recordGateEvidence` carrying their route bindings and `routeComplete:
 * false`, which is the exact durable residue of a wedged settlement — both
 * verdicts and both bound route rows durable, workflow parked at
 * `reviewer_run`.
 *
 * RED at base, GREEN after the fix: at base the completion guard refuses with
 * "has not passed exact-task QA. State: reviewer_run. Missing gates: [].
 * Contradictions: [all required proof exists but workflow state is
 * reviewer_run]".
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { recordGateEvidence } from '../../../src/gate-evidence';
import { executeUpdateTaskStatus } from '../../../src/tools/update-task-status';
import { ensureSessionDrained } from '../hooks/_session-rehydration-drain';
import {
	completeRouteDecision4229,
	durableGates4229,
	durableState4229,
	type Fixture4229,
	HEAD,
	persistReceipt4229,
	routeBinding4229,
	setupFixture4229,
	TASK,
} from './_stage-b-te-first-4229-helpers';

let fixture: Fixture4229 | undefined;

beforeEach(async () => {
	fixture = await setupFixture4229('stage-b-reviewer-run-4229-ac5-');
});

afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
});

interface StatusResult {
	success?: boolean;
	message?: string;
	errors?: string[];
}

async function completeTask(directory: string): Promise<StatusResult> {
	return (await executeUpdateTaskStatus(
		{ task_id: TASK, status: 'completed', working_directory: directory },
		undefined,
		{ sessionID: HEAD } as never,
	)) as StatusResult;
}

describe('#4229 AC5: update_task_status(completed) at a wedged reviewer_run', () => {
	test('both verdicts durable + complete route at reviewer_run: completion succeeds (directly or after the system advances the task)', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory);
		await recordGateEvidence(
			directory,
			TASK,
			'test_engineer',
			HEAD,
			undefined,
			{
				expectedGeneration: 1,
				routeBinding: routeBinding4229('test_engineer', 'ac5-te'),
				routeComplete: false,
			},
		);
		await recordGateEvidence(directory, TASK, 'reviewer', HEAD, undefined, {
			expectedGeneration: 1,
			routeBinding: routeBinding4229('reviewer', 'ac5-rv'),
			routeComplete: false,
		});
		// Durable precondition, asserted before any session exists.
		expect(await durableState4229(directory)).toBe('reviewer_run');
		expect(await durableGates4229(directory)).toEqual(
			expect.arrayContaining(['reviewer', 'test_engineer']),
		);

		await ensureSessionDrained(HEAD, directory);
		const route = completeRouteDecision4229(directory);
		expect(route.canAdvance).toBe(true);
		expect(route.boundRoles).toEqual(['reviewer', 'test_engineer']);

		const first = await completeTask(directory);
		let final = first;
		if (first.success !== true) {
			// Fix-agnostic: the system may advance the task instead of accepting
			// the first call; then a retry must succeed.
			const advanced = await durableState4229(directory);
			if (advanced === 'tests_run') final = await completeTask(directory);
		}

		expect({
			success: final.success,
			firstMessage: first.message,
			firstErrors: first.errors,
		}).toMatchObject({ success: true });
		expect(await durableState4229(directory)).toBe('complete');
	});
});
