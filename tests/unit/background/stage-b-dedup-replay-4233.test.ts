/**
 * Issue #4233 AC3 (R4-1 / R5-2 / R5-5): replay precedence of a background
 * coder completion in ingestBackgroundStageBCompletion.
 *
 *   step 1  the `alreadyApplied` tail predicate holds: today's branch runs
 *           (session update, ready-mark retry).
 *   step 2  else a settledTransitionKeys hit (an id-less or later event hid
 *           the tail): ack only, `{ok:true, consumed:true}`, with no
 *           transition, no session-state update and no ready mark.
 *   step 3  else the normal path.
 *
 * The ready-mark legs need receipts enabled (a real reviewer-scope
 * generation). markReviewerScopeGenerationReady has no `_internals` seam, so
 * the failure is driven offline through the stage-b
 * `beforeCoderSettlementTransition` seam: it empties the generation's
 * fingerprints after the attribution repair path wrote them and before the
 * transition, so the post-transition ready mark fails its completeness check
 * exactly as a lost fingerprint write would.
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
import { _internals } from '../../../src/background/stage-b-gates';
import {
	recordAgentDispatch,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { getReviewerScopeGenerationForCoderCall } from '../../../src/state';
import {
	baseline,
	coderRecord,
	fingerprint,
	fixtureDir,
	ingest,
	route,
	seedWedgeWorkflow,
	setSessionState,
	setupFixture4170,
	startCoder,
	teardownFixture4170,
	writeFile,
} from './_stage-b-current-round-4170-helpers';
import { parentSession, rawWorkflow } from './_stage-b-dedup-4233-helpers';

beforeEach(setupFixture4170);
afterEach(() => {
	mock.restore();
	teardownFixture4170();
});

function record(callID: string, snapshot: ReturnType<typeof baseline>) {
	return coderRecord({
		callID,
		baseline: snapshot,
		declaredFiles: ['src/a.ts'],
	});
}

function generationStatus(callID: string): string | undefined {
	return getReviewerScopeGenerationForCoderCall({
		parentSessionID: 'parent',
		taskId: '1.1',
		coderCallID: callID,
	})?.status;
}

function writeRoundWork(callID: string, content: string): void {
	startCoder(callID, ['src/a.ts']);
	route(callID, 'src/a.ts');
	writeFile('src/a.ts', content);
	fingerprint(callID, 'src/a.ts');
}

async function stageAPassed(expectedGeneration: number): Promise<void> {
	await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
		type: 'stage_a_passed',
		expectedGeneration,
		transitionId: 'pre-check-tool:r2',
	});
}

describe('R5-5 (PC-29): an old accepted replay after stage_a_passed is ack-only', () => {
	test('acked with no charge; session state, stage B marks and council approval are untouched', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		writeFile('src/a.ts', 'export const a = 2;\n');
		const first = await ingest(record('call-r2', snapshot), false);
		expect(first).toEqual({ ok: true, consumed: true });
		expect(rawWorkflow()).toMatchObject({
			generation: 2,
			lastOutcome: 'accepted_mutation',
		});

		// Stage A passes: the tail now names pre-check-tool:r2, so the tail
		// predicate (step 1) cannot see the settlement any more.
		await stageAPassed(2);
		const session = parentSession();
		session.taskWorkflowStates.set('1.1', 'pre_check_passed');
		session.stageBCompletion?.set('1.1', new Set(['reviewer']));
		session.taskCouncilApproved?.set('1.1', {
			verdict: 'APPROVE',
			roundNumber: 1,
			quorumSize: 3,
		});
		session.taskCouncilWorkflowGeneration?.set('1.1', 2);
		const workflowBefore = rawWorkflow();
		const modifiedBefore = [...session.modifiedFilesThisCoderTask];
		expect(workflowBefore.lastTransitionId).toBe('pre-check-tool:r2');

		const replay = await ingest(record('call-r2', snapshot), false);

		expect(replay).toEqual({ ok: true, consumed: true });
		expect(rawWorkflow()).toEqual(workflowBefore);
		expect(rawWorkflow().retryCount).toBe(0);
		expect(rawWorkflow().generation).toBe(2);
		expect(session.taskWorkflowStates.get('1.1')).toBe('pre_check_passed');
		expect([...(session.stageBCompletion?.get('1.1') ?? [])]).toEqual([
			'reviewer',
		]);
		expect(session.taskCouncilApproved?.get('1.1')).toEqual({
			verdict: 'APPROVE',
			roundNumber: 1,
			quorumSize: 3,
		});
		expect(session.taskCouncilWorkflowGeneration?.get('1.1')).toBe(2);
		expect(session.modifiedFilesThisCoderTask).toEqual(modifiedBefore);
	});

	test('a replay after an id-less verifier dispatch is also ack-only (tail rewritten, key survives)', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		writeFile('src/a.ts', 'export const a = 2;\n');
		expect(await ingest(record('call-r2', snapshot), false)).toEqual({
			ok: true,
			consumed: true,
		});
		await recordAgentDispatch(fixtureDir(), '1.1', 'critic_drift_verifier');
		const workflowBefore = rawWorkflow();
		expect(workflowBefore.lastOutcome).toBe('dispatch_attempted');

		const replay = await ingest(record('call-r2', snapshot), false);

		expect(replay).toEqual({ ok: true, consumed: true });
		expect(rawWorkflow()).toEqual(workflowBefore);
	});
});

describe('PC-25: an old no-mutation record replayed after an in-scope tree change', () => {
	test('receipts disabled: acked, not applied as accepted', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		const first = await ingest(record('call-r2', snapshot), false);
		expect(first).toEqual({ ok: true, consumed: true });
		const settled = rawWorkflow();
		expect(settled).toMatchObject({
			generation: 1,
			retryCount: 1,
			lastOutcome: 'dispatch_no_mutation',
		});

		// The tree changes in scope AFTER the no-mutation settlement: a replay
		// now computes `accepted` and, without step 2, would rotate the
		// generation on a record that already settled as no-mutation.
		writeFile('src/a.ts', 'export const a = 2;\n');
		const session = parentSession();
		session.taskWorkflowStates.set('1.1', 'rework_required');
		const modifiedBefore = [...session.modifiedFilesThisCoderTask];

		const replay = await ingest(record('call-r2', snapshot), false);

		expect(replay).toEqual({ ok: true, consumed: true });
		expect(rawWorkflow()).toEqual(settled);
		expect(rawWorkflow().generation).toBe(1);
		expect(session.taskWorkflowStates.get('1.1')).toBe('rework_required');
		expect(session.modifiedFilesThisCoderTask).toEqual(modifiedBefore);
	});

	test('receipts enabled: the attribution guard refuses (consumed false) before step 2', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		startCoder('call-r2', ['src/a.ts']);
		expect(await ingest(record('call-r2', snapshot), false)).toEqual({
			ok: true,
			consumed: true,
		});
		const settled = rawWorkflow();
		// An in-scope change the generation never routed: the guard cannot
		// reconstruct the scope handoff.
		writeFile('src/a.ts', 'export const a = 2;\n');

		const replay = await ingest(record('call-r2', snapshot), true);

		expect(replay.ok).toBe(false);
		expect(replay.consumed).toBe(false);
		expect(replay.reason).toContain('could not be reconstructed exactly');
		expect(rawWorkflow()).toEqual(settled);
	});
});

describe('R4-1 ready-mark retry and the R5-2 documented residual', () => {
	/** Settle round 2 with receipts on while the ready mark fails. */
	async function settleWithFailedReadyMark() {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		writeRoundWork('call-r2', 'export const a = 2;\n');
		const seam = spyOn(
			_internals,
			'beforeCoderSettlementTransition',
		).mockImplementation(async () => {
			for (const generation of parentSession().reviewerScopeGenerations?.values() ??
				[]) {
				generation.modifiedFileFingerprints = [];
			}
		});
		const failed = await ingest(record('call-r2', snapshot), true);
		seam.mockRestore();
		return { snapshot, failed };
	}

	test('a ready-mark failure leaves the settlement applied and the generation collecting', async () => {
		const { failed } = await settleWithFailedReadyMark();

		expect(failed.ok).toBe(false);
		expect(failed.consumed).toBe(false);
		expect(failed.reason).toContain('could not be marked ready');
		expect(rawWorkflow()).toMatchObject({
			generation: 2,
			lastTransitionId: 'background-coder:child-call-r2',
			lastOutcome: 'accepted_mutation',
		});
		expect(generationStatus('call-r2')).toBe('collecting');
	});

	test('step 1 retry: a re-drive with the tail still matching reaches ready without a second apply', async () => {
		const { snapshot } = await settleWithFailedReadyMark();
		const settled = rawWorkflow();
		// The attribution guard runs BEFORE steps 1 and 2 and needs the routed
		// fingerprint: the transient capture loss that failed the mark heals.
		fingerprint('call-r2', 'src/a.ts');

		const redrive = await ingest(record('call-r2', snapshot), true);

		expect(redrive).toEqual({ ok: true, consumed: true });
		expect(generationStatus('call-r2')).toBe('ready');
		expect(rawWorkflow()).toEqual(settled);
		expect(rawWorkflow().retryCount).toBe(0);
	});

	test('R5-2 DOCUMENTED RESIDUAL: after stage_a_passed hides the tail, a re-drive is acked and the generation is NOT ready', async () => {
		const { snapshot } = await settleWithFailedReadyMark();
		await stageAPassed(2);
		const afterStageA = rawWorkflow();
		expect(afterStageA.lastTransitionId).toBe('pre-check-tool:r2');
		fingerprint('call-r2', 'src/a.ts');

		const redrive = await ingest(record('call-r2', snapshot), true);

		// Step 2 acks the record: the lost ready-mark retry is the residual the
		// plan accepts (base lost the same retry, so this is not a regression).
		expect(redrive).toEqual({ ok: true, consumed: true });
		expect(generationStatus('call-r2')).toBe('collecting');
		expect(generationStatus('call-r2')).not.toBe('ready');
		expect(rawWorkflow()).toEqual(afterStageA);
	});
});
