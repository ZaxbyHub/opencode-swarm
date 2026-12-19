/**
 * Issue #4229 AC3 (frozen acceptance check C3, fail-closed preserved).
 *
 * In the projection-lost shapes that AC1 makes advance, the reviewer
 * settlement must still NOT advance the task to `tests_run` when:
 *  (a) no TE verdict is durably recorded (the TE route slot is bound in the
 *      live session, so the route itself reads complete);
 *  (b) the route receipt is incomplete (two TE slots, one settled) or blocked
 *      (the session requires the versioned route contract for the task and no
 *      receipt is persisted, so the completion decision is
 *      ROUTE_RECEIPT_MISSING rather than the legacy-unrouted path);
 *  (c) the only TE route binding belongs to an EARLIER gate cycle: a cycle
 *      closed by a reviewer rejection (same generation, supervised Stage A
 *      re-entry) or by a coder re-mutation (new generation).
 *
 * GREEN at base and must stay GREEN after the fix. Each leg asserts the
 * preconditions that make it non-vacuous (route decision, durable gate set).
 * In legs (a) and (c) the complete-route decision is `canAdvance === true`
 * while a TE route binding is present, so a fix that rebuilds the lost
 * completion projection from route evidence (live bindings or durable
 * task-gate-requirement rows, with or without generation scoping) or that
 * advances on route completeness alone fails here. Leg (b) has both verdicts
 * durable, so a fix that advances on durable verdicts while ignoring the
 * route decision fails here.
 *
 * Leg (d) guards the AC5 completion path: with both verdicts durable at
 * `reviewer_run` but an INCOMPLETE route, `update_task_status(completed)` must
 * still refuse, so a fix that relaxes the completion guard to "all required
 * gates durable" without the route decision fails here.
 *
 * Note on (c): the durable reducer already clears `gates.test_engineer` on
 * `stage_b_failed` and `accepted_mutation` (clearWorkflowGateProof), so the
 * durable gate map is itself cycle-scoped; the only durable residue of the
 * earlier cycle is its generation-bound route row, which these legs keep.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	recordGateEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import {
	markStageBRouteRequired,
	recordStageBRouteEvidence,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import { executeUpdateTaskStatus } from '../../../src/tools/update-task-status';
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
	routeBinding4229,
	settle4229,
	setupFixture4229,
	TASK,
} from './_stage-b-te-first-4229-helpers';

const ADVANCED_STATES = ['tests_run', 'complete'];

let fixture: Fixture4229 | undefined;

beforeEach(async () => {
	fixture = await setupFixture4229('stage-b-te-first-4229-ac3-');
});

afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
});

async function expectNotAdvanced(directory: string): Promise<void> {
	expect(ADVANCED_STATES).not.toContain(await durableState4229(directory));
	expect(ADVANCED_STATES).not.toContain(liveState4229());
}

describe('#4229 AC3: projection-lost reviewer settlement stays fail-closed', () => {
	test('(a) no durable TE verdict: a bound TE route slot alone does not advance', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory);
		await ensureSessionDrained(HEAD, directory);
		const session = swarmState.agentSessions.get(HEAD)!;
		// Projection loss (recovery view), then a TE route binding whose gate
		// write never landed durably (e.g. the TE settlement was rejected after
		// its route slot was reserved).
		const durable = await readTaskEvidence(directory, TASK);
		applySessionWorkflowView(session, TASK, getTaskWorkflowSnapshot(durable!));
		expect(
			recordStageBRouteEvidence(
				session,
				TASK,
				routeBinding4229('test_engineer', 'ac3a-ghost-te'),
			),
		).toBe(true);

		await settle4229(directory, 'reviewer', 'ac3a-rv');

		const gates = await durableGates4229(directory);
		expect(gates).toContain('reviewer');
		expect(gates).not.toContain('test_engineer');
		const route = completeRouteDecision4229(directory);
		expect(route.canAdvance).toBe(true);
		expect(route.boundRoles).toEqual(['reviewer', 'test_engineer']);
		await expectNotAdvanced(directory);
	});

	test('(b) incomplete route receipt (2 TE slots, 1 settled): both verdicts durable, no advance', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory, 2);
		await ensureSessionDrained(HEAD, directory);
		await settle4229(directory, 'test_engineer', 'ac3b-te');
		resetSwarmState();
		await ensureSessionDrained(HEAD, directory);

		await settle4229(directory, 'reviewer', 'ac3b-rv');

		expect(await durableGates4229(directory)).toEqual(
			expect.arrayContaining(['reviewer', 'test_engineer']),
		);
		const route = completeRouteDecision4229(directory);
		expect(route.canAdvance).toBe(false);
		expect(route.reason ?? '').toContain('ROUTE_RECEIPT_INCOMPLETE');
		await expectNotAdvanced(directory);
	});

	test('(b) blocked route (route contract required, no receipt): the live view does not advance', async () => {
		const directory = fixture!.directory;
		await ensureSessionDrained(HEAD, directory);
		markStageBRouteRequired(swarmState.agentSessions.get(HEAD)!, TASK);
		await settle4229(directory, 'test_engineer', 'ac3b2-te');
		resetSwarmState();
		await ensureSessionDrained(HEAD, directory);
		markStageBRouteRequired(swarmState.agentSessions.get(HEAD)!, TASK);

		await settle4229(directory, 'reviewer', 'ac3b2-rv');

		const route = completeRouteDecision4229(directory);
		expect(route.canAdvance).toBe(false);
		expect(route.reason ?? '').toContain('ROUTE_RECEIPT_MISSING');
		// Live only: whether the durable reducer records tests_run in this shape
		// does not depend on the live route barrier and is outside this check.
		// The live barrier must not advance past a blocked route.
		expect(ADVANCED_STATES).not.toContain(liveState4229());
	});

	test('(c) TE verdict from a cycle closed by reviewer rejection (same generation) does not count', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory);
		await ensureSessionDrained(HEAD, directory);
		await settle4229(directory, 'test_engineer', 'ac3c-cycle1-te');
		// Cycle 1 closes with a reviewer rejection; supervised Stage A re-entry
		// opens cycle 2 in the same generation.
		await transitionTaskWorkflowEvidence(directory, TASK, {
			type: 'stage_b_failed',
			gate: 'reviewer',
			expectedGeneration: 1,
			transitionId: 'ac3c-reject',
		} as never);
		await transitionTaskWorkflowEvidence(directory, TASK, {
			type: 'stage_a_passed',
			expectedGeneration: 1,
			transitionId: 'ac3c-stage-a-again',
			supervisedRecovery: true,
		} as never);
		expect(await durableState4229(directory)).toBe('pre_check_passed');
		resetSwarmState();
		await ensureSessionDrained(HEAD, directory);

		await settle4229(directory, 'reviewer', 'ac3c-cycle2-rv');

		const gates = await durableGates4229(directory);
		expect(gates).toContain('reviewer');
		expect(gates).not.toContain('test_engineer');
		const route = completeRouteDecision4229(directory);
		expect(route.canAdvance).toBe(true);
		expect(route.boundRoles).toEqual(['reviewer', 'test_engineer']);
		expect(
			(await readTaskEvidence(directory, TASK))?.workflow?.generation,
		).toBe(1);
		await expectNotAdvanced(directory);
	});

	test('(c) TE verdict from an earlier generation (coder re-mutation) does not count', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory);
		await ensureSessionDrained(HEAD, directory);
		await settle4229(directory, 'test_engineer', 'ac3c2-gen1-te');
		await transitionTaskWorkflowEvidence(directory, TASK, {
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'ac3c2-coder-gen2',
		});
		await transitionTaskWorkflowEvidence(directory, TASK, {
			type: 'stage_a_passed',
			expectedGeneration: 2,
			transitionId: 'ac3c2-stage-a-gen2',
		});
		resetSwarmState();
		await ensureSessionDrained(HEAD, directory);

		await settle4229(directory, 'reviewer', 'ac3c2-gen2-rv', 2);

		const evidence = await readTaskEvidence(directory, TASK);
		expect(evidence?.workflow?.generation).toBe(2);
		const gates = Object.keys(evidence?.gates ?? {});
		expect(gates).toContain('reviewer');
		expect(gates).not.toContain('test_engineer');
		const route = completeRouteDecision4229(directory);
		expect(route.canAdvance).toBe(true);
		expect(route.boundRoles).toEqual(['reviewer', 'test_engineer']);
		await expectNotAdvanced(directory);
	});

	test('(d) update_task_status(completed) still refuses at reviewer_run when the route is incomplete', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory, 2);
		await recordGateEvidence(
			directory,
			TASK,
			'test_engineer',
			HEAD,
			undefined,
			{
				expectedGeneration: 1,
				routeBinding: routeBinding4229('test_engineer', 'ac3d-te'),
				routeComplete: false,
			},
		);
		await recordGateEvidence(directory, TASK, 'reviewer', HEAD, undefined, {
			expectedGeneration: 1,
			routeBinding: routeBinding4229('reviewer', 'ac3d-rv'),
			routeComplete: false,
		});
		expect(await durableState4229(directory)).toBe('reviewer_run');
		expect(await durableGates4229(directory)).toEqual(
			expect.arrayContaining(['reviewer', 'test_engineer']),
		);
		await ensureSessionDrained(HEAD, directory);
		const route = completeRouteDecision4229(directory);
		expect(route.canAdvance).toBe(false);
		expect(route.reason ?? '').toContain('ROUTE_RECEIPT_INCOMPLETE');

		const result = (await executeUpdateTaskStatus(
			{ task_id: TASK, status: 'completed', working_directory: directory },
			undefined,
			{ sessionID: HEAD } as never,
		)) as { success?: boolean };

		expect(result.success).not.toBe(true);
		expect(ADVANCED_STATES).not.toContain(await durableState4229(directory));
	});
});
