/**
 * Issue #4229 (plan B.1 / B.2): the `stage_b_route_reconciled` workflow event.
 *
 * Reducer arm: admits only reviewer_run -> tests_run with every required gate
 * present and a Stage-B gate in the required set, never changes gates, and
 * refuses every other shape with TASK_WORKFLOW_STAGE_B_RECONCILE_REFUSED. The
 * generic generation check applies like every other event.
 *
 * Compatibility (PC-1): the event type is never persisted. The persisted
 * outcome is the EXISTING 'stage_b_completed' (TASK_WORKFLOW_OUTCOMES is
 * unchanged), so the evidence file parses with the unmodified schema
 * (parseTaskEvidence) and pre-fix readers stay compatible.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	getTaskWorkflowSnapshot,
	parseTaskEvidence,
	readTaskEvidence,
	recordGateEvidence,
	reduceTaskWorkflowSnapshot,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import {
	type Fixture4229,
	HEAD,
	routeBinding4229,
	setupFixture4229,
	TASK,
} from '../background/_stage-b-te-first-4229-helpers';

const REFUSED = 'TASK_WORKFLOW_STAGE_B_RECONCILE_REFUSED';
let fixture: Fixture4229 | undefined;

beforeEach(async () => {
	fixture = await setupFixture4229('stage-b-route-reconciled-4229-');
});

afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
});

/** Record Stage-B gates with an incomplete route: durable reviewer_run residue. */
async function recordResidue(
	directory: string,
	roles: Array<'reviewer' | 'test_engineer'>,
): Promise<void> {
	for (const role of roles) {
		await recordGateEvidence(directory, TASK, role, HEAD, undefined, {
			expectedGeneration: 1,
			routeBinding: routeBinding4229(role, `rec-${role}`),
			routeComplete: false,
		});
	}
}

function reconcile(
	directory: string,
	transitionId: string,
	expectedGeneration = 1,
) {
	return transitionTaskWorkflowEvidence(directory, TASK, {
		type: 'stage_b_route_reconciled',
		expectedGeneration,
		transitionId,
	});
}

describe('#4229 stage_b_route_reconciled reducer arm', () => {
	test('admits reviewer_run -> tests_run with every required gate and leaves the gates unchanged', async () => {
		const directory = fixture!.directory;
		await recordResidue(directory, ['test_engineer', 'reviewer']);
		const before = await readTaskEvidence(directory, TASK);
		expect(before?.workflow?.state).toBe('reviewer_run');

		await reconcile(directory, 'stage-b-route-reconcile:1.1:1:1');

		const after = await readTaskEvidence(directory, TASK);
		expect(after?.workflow?.state).toBe('tests_run');
		expect(after?.workflow?.generation).toBe(1);
		expect(after?.gates).toEqual(before!.gates);
		expect(after?.required_gates).toEqual(before!.required_gates);
	});

	test('refuses from pre_check_passed', async () => {
		const directory = fixture!.directory;
		await expect(
			reconcile(directory, 'reconcile-from-pre-check'),
		).rejects.toThrow(
			`${REFUSED}: workflow state is pre_check_passed, not reviewer_run`,
		);
		expect((await readTaskEvidence(directory, TASK))?.workflow?.state).toBe(
			'pre_check_passed',
		);
	});

	test('refuses from tests_run (a concurrent settlement already advanced)', async () => {
		const directory = fixture!.directory;
		await recordResidue(directory, ['test_engineer', 'reviewer']);
		await reconcile(directory, 'reconcile-first');
		await expect(reconcile(directory, 'reconcile-second')).rejects.toThrow(
			`${REFUSED}: workflow state is tests_run, not reviewer_run`,
		);
	});

	test('refuses at reviewer_run with a required gate missing', async () => {
		const directory = fixture!.directory;
		await recordResidue(directory, ['reviewer']);
		const evidence = await readTaskEvidence(directory, TASK);
		expect(evidence?.workflow?.state).toBe('reviewer_run');
		expect(evidence?.required_gates).toContain('test_engineer');
		expect(evidence?.gates.test_engineer).toBeUndefined();

		await expect(
			reconcile(directory, 'reconcile-missing-gate'),
		).rejects.toThrow(`${REFUSED}: a required gate has no recorded evidence`);
		expect((await readTaskEvidence(directory, TASK))?.workflow?.state).toBe(
			'reviewer_run',
		);
	});

	test('refuses when the required gate set holds no Stage-B gate (pure reducer)', async () => {
		const directory = fixture!.directory;
		await recordResidue(directory, ['test_engineer', 'reviewer']);
		const evidence = await readTaskEvidence(directory, TASK);
		const current = getTaskWorkflowSnapshot(evidence);
		expect(current.state).toBe('reviewer_run');
		const event = {
			type: 'stage_b_route_reconciled' as const,
			expectedGeneration: 1,
			transitionId: 'reconcile-no-stage-b',
		};
		const nowIso = '2026-01-01T00:00:00.000Z';

		expect(() =>
			reduceTaskWorkflowSnapshot(current, event, {
				requiredGates: ['pre_check'],
				gates: { pre_check: evidence!.gates.pre_check! },
				nowIso,
			}),
		).toThrow(`${REFUSED}: the required gate set contains no Stage-B gate`);
		// Control: the same snapshot with the real required set is admitted.
		expect(
			reduceTaskWorkflowSnapshot(current, event, {
				requiredGates: evidence!.required_gates,
				gates: evidence!.gates,
				nowIso,
			}).state,
		).toBe('tests_run');
	});

	test('a stale generation is refused by the generic generation check', async () => {
		const directory = fixture!.directory;
		await recordResidue(directory, ['test_engineer', 'reviewer']);
		await expect(
			reconcile(directory, 'reconcile-stale-gen', 0),
		).rejects.toThrow();
		expect((await readTaskEvidence(directory, TASK))?.workflow?.state).toBe(
			'reviewer_run',
		);
	});
});

describe('#4229 stage_b_route_reconciled persistence compatibility (PC-1)', () => {
	test('persists the existing outcome stage_b_completed and parses with the unmodified schema', async () => {
		const directory = fixture!.directory;
		await recordResidue(directory, ['test_engineer', 'reviewer']);
		const transitionId = 'stage-b-route-reconcile:1.1:1:42';

		await reconcile(directory, transitionId);

		const raw = fs.readFileSync(
			path.join(directory, '.swarm', 'evidence', `${TASK}.json`),
			'utf8',
		);
		expect(raw).not.toContain('stage_b_route_reconciled');
		// parseTaskEvidence validates lastOutcome and retryHistory against the
		// closed, unchanged outcome enum: a new persisted value would throw here.
		const parsed = parseTaskEvidence(raw, TASK);
		expect(parsed.workflow?.state).toBe('tests_run');
		expect(parsed.workflow?.lastOutcome).toBe('stage_b_completed');
		expect(parsed.workflow?.lastTransitionId).toBe(transitionId);
	});
});
