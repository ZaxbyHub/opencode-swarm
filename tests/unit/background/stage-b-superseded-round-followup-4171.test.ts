/**
 * Issue #4202 AC1 (R1, follow-up to #4171): a native round-N completion that
 * arrives after round N+1's coder dispatch opened `coder:<N+1>` is refused as
 * superseded and leaves round N+1 settleable.
 *
 * Defect: with receipts off, ingestBackgroundStageBCompletion admits the stale
 * round-N completion through the session-state rule (rework_required). It
 * settles over round N+1: accepted_mutation rotates the generation and clears
 * openCoderDispatchId, so round N+1's own completion then fails with
 * TASK_WORKFLOW_GENERATION_MISMATCH and its work is left unsettled.
 *
 * "Native record" here is the record shape every #4170/#4171 suite uses for
 * the native 2.3 background coder (helpers: coderRecord). The legacy control
 * is the workflow a legacy coder leaves: NO open coder round recorded, where
 * the current state-only rule must stay.
 *
 * Expected at base: the stale completion returns { ok: true, consumed: true }
 * and settles; round N+1's completion then fails. Post-fix: the stale
 * completion returns ok:false/consumed:false and round N+1 settles.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	baseline,
	coderRecord,
	fingerprint,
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

function writeRoundWork(callID: string, content: string): void {
	startCoder(callID, ['src/a.ts']);
	route(callID, 'src/a.ts');
	writeFile('src/a.ts', content);
	fingerprint(callID, 'src/a.ts');
}

describe('a superseded native round-N completion is refused (#4202 AC1)', () => {
	test('a no-mutation completion of round 2 is refused while round 3 is open', async () => {
		const snapshot = baseline(['src/a.ts']);
		// Round 1 settled + Stage A passed; rounds 2 and 3 dispatched: the open
		// round is coder:call-r3. The session state admits round 2's completion
		// by the state-only rule.
		await seedWedgeWorkflow('newer-round-3-dispatch');
		setSessionState('rework_required');
		expect(readWorkflow().openCoderDispatchId).toBe('coder:call-r3');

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
		const workflow = readWorkflow();
		// Nothing was settled or charged by the stale call.
		expect(workflow.retryCount).toBe(0);
		expect(workflow.generation).toBe(1);
		expect(workflow.openCoderDispatchId).toBe('coder:call-r3');
	});

	test('round 3 stays settleable after round 2 arrives stale with written files', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('newer-round-3-dispatch');
		setSessionState('rework_required');

		writeRoundWork('call-r2', 'export const a = 2;\n');
		const stale = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);
		expect(stale.ok).toBe(false);
		expect(stale.consumed).toBe(false);
		// The stale settlement must not have rotated the generation.
		expect(readWorkflow().generation).toBe(1);

		writeRoundWork('call-r3', 'export const a = 3;\n');
		const current = await ingest(
			coderRecord({
				callID: 'call-r3',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);
		expect(current).toEqual({ ok: true, consumed: true });
		const workflow = readWorkflow();
		expect(workflow.generation).toBe(2);
		expect(workflow.state).toBe('coder_delegated');
		expect(workflow.openCoderDispatchId).toBeUndefined();
	});

	test('control: the open round itself is still admitted', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('newer-round-3-dispatch');
		setSessionState('rework_required');
		writeRoundWork('call-r3', 'export const a = 3;\n');

		const result = await ingest(
			coderRecord({
				callID: 'call-r3',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		expect(result).toEqual({ ok: true, consumed: true });
		expect(readWorkflow().generation).toBe(2);
	});

	test('control: with no open coder round recorded (legacy shape) the state rule still admits', async () => {
		const snapshot = baseline(['src/a.ts']);
		// Round 1 settled and Stage A passed: no round is open, which is the
		// durable shape a legacy coder that never recorded its dispatch leaves.
		await seedWedgeWorkflow('round-1-passed');
		setSessionState('rework_required');
		expect(readWorkflow().openCoderDispatchId).toBeUndefined();

		const result = await ingest(
			coderRecord({
				callID: 'call-legacy',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
			false,
		);

		expect(result).toEqual({ ok: true, consumed: true });
		expect(readWorkflow().retryCount).toBe(1);
	});
});
