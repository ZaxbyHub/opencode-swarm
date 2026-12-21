/**
 * #4170: the background coder completion of the CURRENT round must not be
 * refused as "late" when the task already passed Stage A in a prior round.
 *
 * Live shape (2026-12-13, task 3.24 round 2): round 1 dispatched, settled,
 * and passed Stage A (state pre_check_passed, Gen 1). Round 2 was dispatched
 * (dispatch_attempted leaves the state at pre_check_passed), the coder
 * finished with a CLEAN completed terminal and real in-scope work — and the
 * completion was refused as "late" because pre_check_passed is not in the
 * admissible state set. The settlement deferred for twelve minutes while
 * pre_check_batch failed against the unsettled mutation (stage_a_failed →
 * rework_required + retry exhaustion → escalation ladder → user escalation);
 * the deferred settlement only landed because the wedge's own damage had
 * collapsed the state to rework_required in the meantime.
 *
 * Pins: the admission itself (the completion's call is the workflow's OPEN
 * coder dispatch, `openCoderDispatchId`), and three boundaries — a genuinely
 * late completion (a NEWER round's dispatch is open) keeps the refusal, a
 * workflow with no open round keeps the refusal, and the pre-existing
 * rework_required admission is unchanged for a call that no newer round
 * replaced. Since #4202 a completion of a REPLACED round is refused as
 * superseded in every state (code 'superseded'), rework_required included;
 * stage-b-superseded-round-followup-4171.test.ts pins that. A settlement of this same call
 * closes its round and keeps the refusal; a retry of this record's own
 * settlement is answered as already applied. The open-dispatch rule (vs the
 * tail) is pinned in stage-b-open-coder-dispatch-4170.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { transitionTaskWorkflowEvidence } from '../../../src/gate-evidence';
import { getReviewerScopeGenerationForCoderCall } from '../../../src/state';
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

describe('background coder completion of the current round (#4170)', () => {
	test('settles a clean round-2 completion on a Stage-A-passed task instead of refusing it as late', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		startCoder('call-r2', ['src/a.ts']);
		route('call-r2', 'src/a.ts');
		writeFile('src/a.ts', 'export const a = 2;\n');
		fingerprint('call-r2', 'src/a.ts');

		const result = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		// The completion answers the workflow's open coder round (round 2's
		// dispatch) — it must settle, not defer.
		expect(result).toEqual({ ok: true, consumed: true });
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID: 'parent',
				coderCallID: 'call-r2',
			})?.status,
		).toBe('ready');
		const evidence = JSON.parse(
			fs.readFileSync(
				path.join(fixtureDir(), '.swarm', 'evidence', '1.1.json'),
				'utf8',
			),
		);
		expect(evidence.workflow.generation).toBe(2);
		expect(evidence.workflow.state).toBe('coder_delegated');
		expect(evidence.workflow.lastOutcome).toBe('accepted_mutation');
	});

	test('refuses the completion as superseded (not merely late) when a NEWER round already replaced this record', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('newer-round-3-dispatch');
		setSessionState('pre_check_passed');
		startCoder('call-r2', ['src/a.ts']);
		route('call-r2', 'src/a.ts');
		writeFile('src/a.ts', 'export const a = 2;\n');
		fingerprint('call-r2', 'src/a.ts');

		const result = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		// Round 3's dispatch replaced round 2, so round 2's completion is
		// refused (#4202: as superseded, not merely late).
		expect(result.ok).toBe(false);
		expect(result.consumed).toBe(false);
		expect(result.code).toBe('superseded');
		expect(result.reason ?? '').toContain(
			'replaced coder dispatch coder:call-r2',
		);
	});

	test('keeps the late refusal when no coder round is open', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-1-passed');
		setSessionState('pre_check_passed');
		startCoder('call-r2', ['src/a.ts']);
		route('call-r2', 'src/a.ts');
		writeFile('src/a.ts', 'export const a = 2;\n');
		fingerprint('call-r2', 'src/a.ts');

		const result = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		// Round 1 settled and passed Stage A; round 2 was never dispatched, so
		// no round is open — this completion answers none and stays late.
		expect(result.ok).toBe(false);
		expect(result.consumed).toBe(false);
		expect(result.reason ?? '').toContain('late');
	});

	test('rework_required admission is unchanged (pre-existing allowance)', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('newer-round-3-dispatch');
		setSessionState('rework_required');
		// call-r4 never opened a round and no newer round replaced it, so
		// only the state rule decides (#4202 refuses the replaced call-r2).
		startCoder('call-r4', ['src/a.ts']);
		route('call-r4', 'src/a.ts');
		writeFile('src/a.ts', 'export const a = 2;\n');
		fingerprint('call-r4', 'src/a.ts');

		const result = await ingest(
			coderRecord({
				callID: 'call-r4',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		// rework_required was always admissible — even without the
		// current-round predicate.
		expect(result).toEqual({ ok: true, consumed: true });
	});

	test('keeps the late refusal when the same call already settled in the foreground', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:call-r2',
		});
		setSessionState('pre_check_passed');
		startCoder('call-r2', ['src/a.ts']);
		route('call-r2', 'src/a.ts');
		writeFile('src/a.ts', 'export const a = 2;\n');
		fingerprint('call-r2', 'src/a.ts');

		const result = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		// The foreground settlement of this call closed its round: admitting
		// it would settle the call a second time and discard the Stage A pass.
		expect(result.ok).toBe(false);
		expect(result.consumed).toBe(false);
		expect(result.reason ?? '').toContain('late');
		const workflow = readWorkflow();
		expect(workflow.generation).toBe(1);
		expect(workflow.lastOutcome).toBe('dispatch_no_mutation');
	});

	test('a retry of an admitted no-mutation settlement is consumed as already applied', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		const record = coderRecord({
			callID: 'call-r2',
			baseline: snapshot,
			declaredFiles: ['src/a.ts'],
		});

		const first = await ingest(record, false);
		expect(first).toEqual({ ok: true, consumed: true });
		const settled = readWorkflow();
		expect(settled.lastOutcome).toBe('dispatch_no_mutation');
		expect(settled.lastTransitionId).toBe('background-coder:child-call-r2');

		// The settlement closed the open round, so without the
		// already-applied answer the retry would be refused as late and the
		// applied settlement would stay unconsumed.
		const retry = await ingest(record, false);
		expect(retry).toEqual({ ok: true, consumed: true });
		expect(readWorkflow()).toEqual(settled);
	});
});
