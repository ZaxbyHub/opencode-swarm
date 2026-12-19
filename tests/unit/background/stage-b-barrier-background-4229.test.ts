/**
 * Issue #4229 (plan A.2 / A.6, edge case "earlier generation"): the background
 * settlement loop's generation-bound durable fallback.
 *
 *  - Generation bind: a settlement launched for generation 1 must NOT ride a
 *    durable tests_run that belongs to generation 2 (the bind fails closed),
 *    while the same settlement bound to generation 2 does advance. The pair
 *    pins the generation comparison as the discriminator.
 *  - Reviewer-first with a lost projection (PC-6): the reviewer settles, the
 *    live view is re-applied from a durable snapshot taken before the reviewer
 *    advanced it (projection lost, live state back at pre_check_passed), then
 *    the test engineer settles. Only the durable fallback can advance the live
 *    view; at base it stays at pre_check_passed.
 *  - Fail closed: a direct caller with no launch generation (-1) gets no
 *    durable fallback, and a same-generation durable tests_run without the
 *    workflow schema marker is unreadable and is not proof.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { _test_exports } from '../../../src/background/stage-b-gates';
import { taskEvidencePath } from '../../../src/evidence/task-file';
import {
	getTaskWorkflowSnapshot,
	readTaskEvidence,
	recordGateEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { hasBothStageBCompletions, swarmState } from '../../../src/state';
import { applySessionWorkflowView } from '../../../src/workflow/session-view';
import { ensureSessionDrained } from '../hooks/_session-rehydration-drain';
import {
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
	fixture = await setupFixture4229('stage-b-barrier-bg-4229-');
});

afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
});

/** Durable generation 2 at tests_run (legacy unrouted: no route receipt). */
async function seedDurableGeneration2TestsRun(
	directory: string,
): Promise<void> {
	await transitionTaskWorkflowEvidence(directory, TASK, {
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 1,
		transitionId: 'bg4229-coder-gen2',
	});
	await transitionTaskWorkflowEvidence(directory, TASK, {
		type: 'stage_a_passed',
		expectedGeneration: 2,
		transitionId: 'bg4229-stage-a-gen2',
	});
	await recordGateEvidence(directory, TASK, 'reviewer', 'child-bg-rv', false, {
		expectedGeneration: 2,
		transitionId: 'bg4229-rv-gen2',
	});
	await recordGateEvidence(
		directory,
		TASK,
		'test_engineer',
		'child-bg-te',
		false,
		{ expectedGeneration: 2, transitionId: 'bg4229-te-gen2' },
	);
}

function applyTestEngineer(
	directory: string,
	callId: string,
	generation: number,
) {
	_test_exports.applyStageBStateCompletion(
		TASK,
		'test_engineer',
		HEAD,
		false,
		directory,
		callId,
		`child-${callId}`,
		generation,
	);
}

describe('#4229 background barrier: generation-bound durable fallback', () => {
	test('a durable tests_run from another generation does not advance; the same generation does', async () => {
		const directory = fixture!.directory;
		await ensureSessionDrained(HEAD, directory);
		expect(liveState4229()).toBe('pre_check_passed');
		await seedDurableGeneration2TestsRun(directory);
		const durable = await readTaskEvidence(directory, TASK);
		expect(durable?.workflow?.state).toBe('tests_run');
		expect(durable?.workflow?.generation).toBe(2);
		// The live view never saw generation 2 and its projection is empty.
		expect(liveState4229()).toBe('pre_check_passed');

		// A stale settlement launched for generation 1.
		applyTestEngineer(directory, 'bg4229-stale-te', 1);
		const session = swarmState.agentSessions.get(HEAD)!;
		expect(hasBothStageBCompletions(session, TASK)).toBe(false);
		expect(liveState4229()).toBe('pre_check_passed');

		// Control: the same settlement bound to the durable generation advances.
		applyTestEngineer(directory, 'bg4229-current-te', 2);
		expect(liveState4229()).toBe('tests_run');
	});

	test('a direct caller with no launch generation (-1) gets no durable fallback', async () => {
		const directory = fixture!.directory;
		await ensureSessionDrained(HEAD, directory);
		await seedDurableGeneration2TestsRun(directory);
		expect(liveState4229()).toBe('pre_check_passed');

		applyTestEngineer(directory, 'bg4229-unbound-te', -1);

		expect(liveState4229()).toBe('pre_check_passed');
	});

	// The schema marker is enforced when the evidence is parsed
	// (TaskWorkflowMetadataSchema), so an unmarked record is unreadable and the
	// durable fallback sees no workflow at all.
	test('a same-generation durable tests_run without the schema marker is not proof', async () => {
		const directory = fixture!.directory;
		await ensureSessionDrained(HEAD, directory);
		await seedDurableGeneration2TestsRun(directory);
		const path = taskEvidencePath(directory, TASK);
		const raw = JSON.parse(readFileSync(path, 'utf-8'));
		delete raw.workflow.schema;
		writeFileSync(path, JSON.stringify(raw));
		expect(
			getTaskWorkflowSnapshot(await readTaskEvidence(directory, TASK))
				.authoritative,
		).toBe(false);

		applyTestEngineer(directory, 'bg4229-unmarked-te', 2);

		expect(liveState4229()).toBe('pre_check_passed');
	});
});

describe('#4229 background barrier: reviewer-first with a lost projection (PC-6)', () => {
	test('the test-engineer settlement advances a live view reset to pre_check_passed', async () => {
		const directory = fixture!.directory;
		await persistReceipt4229(directory);
		await ensureSessionDrained(HEAD, directory);
		const beforeReviewer = getTaskWorkflowSnapshot(
			await readTaskEvidence(directory, TASK),
		);
		expect(beforeReviewer.state).toBe('pre_check_passed');

		await settle4229(directory, 'reviewer', 'bg4229-rf-rv');
		expect(liveState4229()).toBe('reviewer_run');

		// Projection lost and the live view re-applied from the earlier snapshot.
		const session = swarmState.agentSessions.get(HEAD)!;
		applySessionWorkflowView(session, TASK, beforeReviewer);
		session.stageBCompletion?.delete(TASK);
		expect(liveState4229()).toBe('pre_check_passed');
		expect(session.stageBCompletion?.get(TASK)?.has('reviewer') ?? false).toBe(
			false,
		);

		await settle4229(directory, 'test_engineer', 'bg4229-rf-te');

		expect(await durableState4229(directory)).toBe('tests_run');
		expect(hasBothStageBCompletions(session, TASK)).toBe(false);
		expect(liveState4229()).toBe('tests_run');
	});
});
