/**
 * Issue #4229 (plan C.2, PC-2 / PC-13): refusal advisories on the settlement
 * loop's failure arms.
 *
 *  - ADVANCE_FAILED on each of the three advance-error catch arms, forced with
 *    `spyOn(_internals, 'advanceTaskState')` (restored by `mock.restore()`).
 *    Each leg's preconditions make exactly one arm reachable: the barrier arm
 *    (a test_engineer settlement at pre_check_passed: neither fall-through
 *    arm applies), the reviewer fall-through (barrier refuses, reviewer at
 *    pre_check_passed) and the test-engineer fall-through (barrier refuses,
 *    live reviewer_run, complete route).
 *  - ROUTE_EVIDENCE_CAPACITY on the prepared and the direct capacity arms,
 *    with the live route evidence filled through the bounded
 *    `recordStageBRouteEvidence` API.
 *  - ROUTE_INVALIDATED (a recorded route fault for the call) and
 *    ROUTE_SUPERSEDED (a later parent session bound the route).
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	_test_exports,
} from '../../../src/background/stage-b-gates';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	recordGateEvidence,
} from '../../../src/gate-evidence';
import { recordRouteFault } from '../../../src/review/route-invalidation-registry';
import {
	buildReviewRouteReceipt,
	persistReviewRouteReceipt,
} from '../../../src/review/routing-enforcement';
import { recordStageBRouteEvidence, swarmState } from '../../../src/state';
import { applySessionWorkflowView } from '../../../src/workflow/session-view';
import { ensureSessionDrained } from '../hooks/_session-rehydration-drain';
import {
	completeRouteDecision4229,
	type Fixture4229,
	HEAD,
	liveState4229,
	persistReceipt4229,
	settle4229,
	setupFixture4229,
	TASK,
} from './_stage-b-te-first-4229-helpers';

const FORCED = 'forced advance failure';
let fixture: Fixture4229 | undefined;

beforeEach(async () => {
	fixture = await setupFixture4229('stage-b-advisory-arms-4229-');
});

afterEach(() => {
	mock.restore();
	fixture?.cleanup();
	fixture = undefined;
});

function refusalAdvisories(): string[] {
	return (
		swarmState.agentSessions.get(HEAD)?.pendingAdvisoryMessages ?? []
	).filter((message) => message.startsWith('[stageb-settlement-refused:'));
}

function forceAdvanceFailure() {
	return spyOn(_internals, 'advanceTaskState').mockImplementation(() => {
		throw new Error(FORCED);
	});
}

function advanceFailedText(agent: string, target: string): string {
	return (
		`[stageb-settlement-refused:ADVANCE_FAILED:${TASK}] Stage-B ${agent} settlement for task ${TASK} ` +
		`could not advance the task (ADVANCE_FAILED): advance to ${target} failed: ${FORCED}. ` +
		"Next action: check the task's workflow state with update_task_status; re-dispatch Stage B for this task if it stays parked."
	);
}

function apply(
	agent: 'reviewer' | 'test_engineer',
	callId: string,
	prepared?: unknown,
) {
	_test_exports.applyStageBStateCompletion(
		TASK,
		agent,
		HEAD,
		false,
		fixture!.directory,
		callId,
		`child-${callId}`,
		1,
		prepared as never,
	);
}

describe('#4229 ADVANCE_FAILED advisories (one per advance-error arm)', () => {
	test('barrier arm: the durable fallback admits, the first advance throws', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory);
		await ensureSessionDrained(HEAD, directory);
		const beforeReviewer = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, TASK),
		);
		await settle4229(directory, 'reviewer', 'af1-rv');
		const session = swarmState.agentSessions.get(HEAD)!;
		applySessionWorkflowView(session, TASK, beforeReviewer);
		session.stageBCompletion?.delete(TASK);
		expect(liveState4229()).toBe('pre_check_passed');

		const spy = forceAdvanceFailure();
		await settle4229(directory, 'test_engineer', 'af1-te');

		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0]?.[2]).toBe('reviewer_run');
		expect(refusalAdvisories()).toEqual([
			advanceFailedText('test_engineer', 'reviewer_run'),
		]);
		expect(liveState4229()).toBe('pre_check_passed');
	});

	test('reviewer fall-through arm: the barrier refuses, the reviewer_run advance throws', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory);
		await ensureSessionDrained(HEAD, directory);
		expect(liveState4229()).toBe('pre_check_passed');

		const spy = forceAdvanceFailure();
		await settle4229(directory, 'reviewer', 'af2-rv');

		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0]?.[2]).toBe('reviewer_run');
		expect(refusalAdvisories()).toEqual([
			advanceFailedText('reviewer', 'reviewer_run'),
		]);
	});

	test('test-engineer fall-through arm: complete route at reviewer_run, the tests_run advance throws', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory);
		await ensureSessionDrained(HEAD, directory);
		await settle4229(directory, 'reviewer', 'af3-rv');
		expect(liveState4229()).toBe('reviewer_run');
		// Projection lost; the TE verdict is not durable, so no fallback either.
		swarmState.agentSessions.get(HEAD)!.stageBCompletion?.delete(TASK);

		const spy = forceAdvanceFailure();
		apply('test_engineer', 'af3-te');

		expect(completeRouteDecision4229(directory).canAdvance).toBe(true);
		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0]?.[2]).toBe('tests_run');
		expect(refusalAdvisories()).toEqual([
			advanceFailedText('test_engineer', 'tests_run'),
		]);
		expect(liveState4229()).toBe('reviewer_run');
	});
});

describe('#4229 ROUTE_EVIDENCE_CAPACITY advisories', () => {
	function disableEnforcement(directory: string): void {
		fs.writeFileSync(
			path.join(directory, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({ review_routing: { enforce_receipts: false } }),
		);
	}

	function fillCapacity(): void {
		const session = swarmState.agentSessions.get(HEAD)!;
		let accepted = 0;
		for (let index = 0; index < 64; index += 1) {
			const recorded = recordStageBRouteEvidence(session, TASK, {
				role: 'reviewer',
				identity: `stale-reviewer-${index + 1}`,
				sessionId: HEAD,
				taskId: TASK,
				slotId: `${TASK}:stale:${index + 1}`,
				callId: `stale-call-${index}`,
				childSessionId: `stale-child-${index}`,
				generation: 1,
			});
			if (!recorded) break;
			accepted += 1;
		}
		// The bounded API refused before the loop ran out: capacity is full.
		expect(accepted).toBeGreaterThan(0);
		expect(accepted).toBeLessThan(64);
	}

	const capacityText =
		`[stageb-settlement-refused:ROUTE_EVIDENCE_CAPACITY:${TASK}] Stage-B reviewer settlement for task ${TASK} ` +
		'was refused (ROUTE_EVIDENCE_CAPACITY): bounded route evidence capacity exceeded, so the verdict was not ' +
		'bound to its route slot. Next action: re-dispatch Stage B for this task.';

	test('direct arm: a binding that no longer fits is refused with an advisory', async () => {
		const directory = fixture!.directory;
		disableEnforcement(directory);
		await persistReceipt4229(directory);
		await ensureSessionDrained(HEAD, directory);
		fillCapacity();

		apply('reviewer', 'cap-direct-rv');

		expect(refusalAdvisories()).toEqual([capacityText]);
		expect(
			swarmState.agentSessions
				.get(HEAD)!
				.stageBCompletion?.get(TASK)
				?.has('reviewer') ?? false,
		).toBe(false);
	});

	test('prepared arm: a route prepared before the fill is refused with an advisory', async () => {
		const directory = fixture!.directory;
		disableEnforcement(directory);
		await persistReceipt4229(directory);
		await ensureSessionDrained(HEAD, directory);
		const session = swarmState.agentSessions.get(HEAD)!;
		const prepared = _test_exports.resolveBackgroundStageBRoute({
			directory,
			taskId: TASK,
			parentSessionId: HEAD,
			role: 'reviewer',
			callId: 'cap-prepared-rv',
			childSessionId: 'child-cap-prepared-rv',
			generation: 1,
			session,
		});
		expect(prepared.binding).toBeDefined();
		fillCapacity();

		apply('reviewer', 'cap-prepared-rv', prepared);

		expect(refusalAdvisories()).toEqual([capacityText]);
	});
});

describe('#4229 ROUTE_INVALIDATED / ROUTE_SUPERSEDED advisories', () => {
	test('an invalidated call is refused with a ROUTE_INVALIDATED advisory', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory);
		await ensureSessionDrained(HEAD, directory);
		expect(recordRouteFault(directory, HEAD, 'inv-te')).toBe(true);

		apply('test_engineer', 'inv-te');

		expect(refusalAdvisories()).toEqual([
			`[stageb-settlement-refused:ROUTE_INVALIDATED:${TASK}] Stage-B test_engineer settlement for task ${TASK} ` +
				'was refused (ROUTE_INVALIDATED): the route receipt was invalidated before completion recording ' +
				'(call inv-te). Next action: re-dispatch Stage B for this task.',
		]);
	});

	test('a route a later parent session claimed and bound is refused with a ROUTE_SUPERSEDED advisory', async () => {
		const directory = fixture!.directory;
		const newHead = 'parent-new-head-4229';
		await persistReceipt4229(directory);
		await persistReviewRouteReceipt({
			projectRoot: directory,
			receipt: buildReviewRouteReceipt({
				sessionId: newHead,
				taskId: TASK,
				complexity: 'single',
				semanticRisk: 'supersession leg 4229',
				requiredReviewers: [`${TASK}:reviewer:1`],
				requiredTestEngineers: [`${TASK}:test_engineer:1`],
				createdAt: '2026-06-01T00:00:00.000Z',
			}),
		});
		await recordGateEvidence(
			directory,
			TASK,
			'reviewer',
			'child-new-rv',
			false,
			{
				expectedGeneration: 1,
				transitionId: 'sup-new-rv',
				routeBinding: {
					role: 'reviewer',
					identity: `${TASK}:reviewer:1`,
					sessionId: newHead,
					taskId: TASK,
					slotId: `${TASK}:reviewer:1`,
					callId: 'sup-new-rv',
					childSessionId: 'child-new-rv',
					generation: 1,
				},
				routeComplete: false,
			},
		);
		await ensureSessionDrained(HEAD, directory);

		apply('test_engineer', 'sup-old-te');

		const advisories = refusalAdvisories();
		expect(advisories).toHaveLength(1);
		expect(
			advisories[0]!.startsWith(
				`[stageb-settlement-refused:ROUTE_SUPERSEDED:${TASK}] Stage-B test_engineer settlement for task ${TASK} was refused (ROUTE_SUPERSEDED): `,
			),
		).toBe(true);
		expect(
			advisories[0]!.endsWith(
				'Next action: continue this task from the parent session that now owns its route; this session cannot advance it.',
			),
		).toBe(true);
	});
});
