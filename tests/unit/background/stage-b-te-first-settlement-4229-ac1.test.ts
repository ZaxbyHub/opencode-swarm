/**
 * Issue #4229 AC1 (frozen acceptance check C1, background arm).
 *
 * WHEN the test_engineer (TE) settlement lands before the reviewer settlement
 * and the in-memory Stage-B completion projection (`stageBCompletion`) is lost
 * in between, with both verdicts durably recorded and the route receipt
 * complete, the reviewer settlement must advance the task to `tests_run` in
 * BOTH the durable evidence and the live session view.
 *
 * Two projection-loss shapes, each a separate leg:
 *  - restart: in-memory reset + session rehydration between the settlements;
 *  - recovery view: the production clear-set `applySessionWorkflowView`
 *    (the Stage-A recovery writers' view refresh) between the settlements.
 *
 * RED at base, GREEN after the fix: at base the durable evidence already
 * reaches `tests_run`, but the live view parks at `reviewer_run` because the
 * advance predicate reads the volatile `stageBCompletion` map, which only
 * holds the reviewer after the loss (failure output: Received: "reviewer_run").
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
} from '../../../src/gate-evidence';
import { resetSwarmState, swarmState } from '../../../src/state';
import { applySessionWorkflowView } from '../../../src/workflow/session-view';
import { ensureSessionDrained } from '../hooks/_session-rehydration-drain';
import {
	completeRouteDecision4229,
	durableGates4229,
	durableState4229,
	type Fixture4229,
	HEAD,
	liveState4229,
	persistReceipt4229,
	settle4229,
	setupFixture4229,
	TASK,
} from './_stage-b-te-first-4229-helpers';

let fixture: Fixture4229 | undefined;

beforeEach(async () => {
	fixture = await setupFixture4229('stage-b-te-first-4229-ac1-');
});

afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
});

describe('#4229 AC1: background TE-first settlement survives projection loss', () => {
	test('restart (in-memory reset + rehydrate) between TE and reviewer settlements reaches tests_run', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory);
		await ensureSessionDrained(HEAD, directory);
		await settle4229(directory, 'test_engineer', 'ac1-restart-te');

		// Projection loss: process restart + rehydration from disk.
		resetSwarmState();
		await ensureSessionDrained(HEAD, directory);

		await settle4229(directory, 'reviewer', 'ac1-restart-rv');

		// Preconditions that make the shape non-vacuous (hold before and after
		// the fix): both verdicts are durable and the route receipt is complete.
		expect(await durableGates4229(directory)).toEqual(
			expect.arrayContaining(['reviewer', 'test_engineer']),
		);
		const route = completeRouteDecision4229(directory);
		expect(route.canAdvance).toBe(true);
		expect(route.boundRoles).toEqual(['reviewer', 'test_engineer']);

		expect(await durableState4229(directory)).toBe('tests_run');
		expect(liveState4229()).toBe('tests_run');
	});

	test('recovery-view refresh (applySessionWorkflowView) between TE and reviewer settlements reaches tests_run', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory);
		await ensureSessionDrained(HEAD, directory);
		await settle4229(directory, 'test_engineer', 'ac1-view-te');

		// Projection loss: the production Stage-A recovery view refresh.
		const session = swarmState.agentSessions.get(HEAD);
		expect(session).toBeDefined();
		const durable = await readTaskEvidence(directory, TASK);
		expect(durable).not.toBeNull();
		applySessionWorkflowView(session!, TASK, getTaskWorkflowSnapshot(durable!));

		await settle4229(directory, 'reviewer', 'ac1-view-rv');

		expect(await durableGates4229(directory)).toEqual(
			expect.arrayContaining(['reviewer', 'test_engineer']),
		);
		const route = completeRouteDecision4229(directory);
		expect(route.canAdvance).toBe(true);
		expect(route.boundRoles).toEqual(['reviewer', 'test_engineer']);

		expect(await durableState4229(directory)).toBe('tests_run');
		expect(liveState4229()).toBe('tests_run');
	});
});
