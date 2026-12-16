/**
 * #4170 closeout: the current-round admission keys on the durable OPEN coder
 * dispatch (`workflow.openCoderDispatchId`), never on the workflow tail.
 *
 * The tail is not "the last event": the reducer carries `lastTransitionId`
 * forward when an event has no id, and `recordAgentDispatch` writes an id-less
 * `dispatch_attempted` for non-gate agents (the critic_* verifiers). So after
 * the foreground settled `coder:call-r2`, one verifier dispatch rebuilt a tail
 * of `dispatch_attempted` + the inherited `coder:call-r2`, and a late
 * background completion of the already-settled call was admitted: one round
 * charged twice to the retry budget, or (files written) settled a second time
 * with a generation rotation. Pins:
 *  - that inherited-id sequence keeps the late refusal (both variants);
 *  - a verifier dispatched while the round is still open does not close it;
 *  - a Stage A pass recorded before the completion's (re-)drive does not
 *    close it either (the residual of the tail rule).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	recordAgentDispatch,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import {
	baseline,
	coderRecord,
	fingerprint,
	fixtureDir,
	ingest,
	readWorkflow,
	route,
	seedWedgeWorkflow,
	setSessionState,
	setupFixture4170,
	startCoder,
	teardownFixture4170,
	writeFile,
} from './_stage-b-current-round-4170-helpers';

beforeEach(setupFixture4170);
afterEach(teardownFixture4170);

/** The foreground settles round 2 as no-mutation, then a non-gate verifier is
 * dispatched through the real recordAgentDispatch (id-less dispatch_attempted). */
async function settleRound2InForegroundThenDispatchVerifier(): Promise<void> {
	await seedWedgeWorkflow('round-2-dispatch');
	await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
		type: 'dispatch_no_mutation',
		agentType: 'coder',
		expectedGeneration: 1,
		transitionId: 'coder:call-r2',
	});
	await recordAgentDispatch(fixtureDir(), '1.1', 'critic_drift_verifier');
	const workflow = readWorkflow();
	// The exact shape that fooled the tail predicate.
	expect(workflow.lastOutcome).toBe('dispatch_attempted');
	expect(workflow.lastTransitionId).toBe('coder:call-r2');
	expect(workflow.retryCount).toBe(1);
	expect(workflow.openCoderDispatchId).toBeUndefined();
}

function writeRound2Work(): void {
	startCoder('call-r2', ['src/a.ts']);
	route('call-r2', 'src/a.ts');
	writeFile('src/a.ts', 'export const a = 2;\n');
	fingerprint('call-r2', 'src/a.ts');
}

describe('current-round admission keys on the open coder dispatch (#4170)', () => {
	test('an inherited coder id on a verifier dispatch tail keeps the late refusal (no-mutation)', async () => {
		const snapshot = baseline(['src/a.ts']);
		await settleRound2InForegroundThenDispatchVerifier();
		setSessionState('pre_check_passed');

		const result = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
			false,
		);

		expect(result.ok).toBe(false);
		expect(result.consumed).toBe(false);
		expect(result.reason ?? '').toContain('late');
		const workflow = readWorkflow();
		// Not charged a second time for the same round.
		expect(workflow.retryCount).toBe(1);
		expect(workflow.retryHistory).toEqual(['dispatch_no_mutation']);
		expect(workflow.generation).toBe(1);
		expect(workflow.state).toBe('pre_check_passed');
	});

	test('an inherited coder id on a verifier dispatch tail keeps the late refusal (files written)', async () => {
		const snapshot = baseline(['src/a.ts']);
		await settleRound2InForegroundThenDispatchVerifier();
		setSessionState('pre_check_passed');
		writeRound2Work();

		const result = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		expect(result.ok).toBe(false);
		expect(result.consumed).toBe(false);
		expect(result.reason ?? '').toContain('late');
		const workflow = readWorkflow();
		// The already-settled call is not settled again: no generation rotation.
		expect(workflow.generation).toBe(1);
		expect(workflow.retryCount).toBe(1);
		expect(workflow.state).toBe('pre_check_passed');
	});

	test('a verifier dispatched while round 2 is still open does not close it', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		await recordAgentDispatch(fixtureDir(), '1.1', 'critic_drift_verifier');
		expect(readWorkflow().openCoderDispatchId).toBe('coder:call-r2');
		setSessionState('pre_check_passed');
		writeRound2Work();

		const result = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		expect(result).toEqual({ ok: true, consumed: true });
		const workflow = readWorkflow();
		expect(workflow.generation).toBe(2);
		expect(workflow.state).toBe('coder_delegated');
		expect(workflow.lastOutcome).toBe('accepted_mutation');
		// The settlement closed the round.
		expect(workflow.openCoderDispatchId).toBeUndefined();
	});

	test('a Stage A pass recorded before the completion is driven does not close round 2', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		// e.g. the first ingestion attempt failed transiently and the architect
		// ran pre_check_batch before the re-drive: the tail is stage_a_passed.
		await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
			type: 'stage_a_passed',
			expectedGeneration: 1,
			transitionId: 'pre-check-tool:r2',
		});
		expect(readWorkflow().lastOutcome).toBe('stage_a_passed');
		expect(readWorkflow().openCoderDispatchId).toBe('coder:call-r2');
		setSessionState('pre_check_passed');
		writeRound2Work();

		const result = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		expect(result).toEqual({ ok: true, consumed: true });
		const workflow = readWorkflow();
		expect(workflow.generation).toBe(2);
		expect(workflow.state).toBe('coder_delegated');
		expect(workflow.openCoderDispatchId).toBeUndefined();
	});
});
