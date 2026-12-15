/**
 * #4170: the "already applied" answer runs BEFORE the late check, so each of
 * its conjuncts (this record's transition id, the settlement outcome, the
 * expected generation) decides whether a late refusal is bypassed. Pins the
 * accepted-path retry and that a tail differing in exactly one conjunct is
 * not answered as already applied and keeps the late refusal.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { transitionTaskWorkflowEvidence } from '../../../src/gate-evidence';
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

describe('already-applied answer gates the late check (#4170 mutation gaps)', () => {
	test('a retry of an admitted ACCEPTED settlement is consumed as already applied', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		startCoder('call-r2', ['src/a.ts']);
		route('call-r2', 'src/a.ts');
		writeFile('src/a.ts', 'export const a = 2;\n');
		fingerprint('call-r2', 'src/a.ts');
		const record = coderRecord({
			callID: 'call-r2',
			baseline: snapshot,
			declaredFiles: ['src/a.ts'],
		});

		expect(await ingest(record)).toEqual({ ok: true, consumed: true });
		const settled = readWorkflow();
		expect(settled.generation).toBe(2);
		expect(settled.lastOutcome).toBe('accepted_mutation');
		expect(settled.lastTransitionId).toBe('background-coder:child-call-r2');

		// The settlement closed the open round; the retry must be answered
		// from the durable workflow, not refused as late and not re-applied.
		expect(await ingest(record)).toEqual({ ok: true, consumed: true });
		expect(readWorkflow()).toEqual(settled);
	});

	test('a settlement tail with this record transition id but a DIFFERENT outcome is not "already applied"', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		// Durable tail: an ACCEPTED settlement of this very record ...
		await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'background-coder:child-call-r2',
		});
		setSessionState('pre_check_passed');
		// ... but this retry observes NO mutation (expects dispatch_no_mutation).
		// workflowGeneration 2 makes the expected generation (2) equal the
		// durable one, so ONLY the outcome differs.
		const record = coderRecord({
			callID: 'call-r2',
			baseline: snapshot,
			declaredFiles: ['src/a.ts'],
		});
		record.taskChangeContext!.workflowGeneration = 2;
		const result = await ingest(record, false);

		expect(result.ok).toBe(false);
		expect(result.consumed).toBe(false);
		expect(result.reason ?? '').toContain('late');
		expect(readWorkflow().lastOutcome).toBe('accepted_mutation');
	});

	test('a settlement tail with the right outcome but a DIFFERENT generation is not "already applied"', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'background-coder:child-call-r2',
		});
		setSessionState('pre_check_passed');
		// Durable gen is 1; the record was dispatched at gen 0, so it would
		// expect gen 0 after a no-mutation settlement. Not the same settlement.
		const record = coderRecord({
			callID: 'call-r2',
			baseline: snapshot,
			declaredFiles: ['src/a.ts'],
		});
		record.taskChangeContext!.workflowGeneration = 0;

		const result = await ingest(record, false);

		expect(result.ok).toBe(false);
		expect(result.consumed).toBe(false);
		expect(result.reason ?? '').toContain('late');
		expect(readWorkflow().generation).toBe(1);
	});

	test('a settlement tail owned by ANOTHER record transition id is not "already applied"', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'background-coder:child-someone-else',
		});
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
		expect(readWorkflow().lastTransitionId).toBe(
			'background-coder:child-someone-else',
		);
	});
});
