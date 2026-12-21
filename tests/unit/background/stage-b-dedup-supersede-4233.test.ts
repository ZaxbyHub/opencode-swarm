/**
 * Issues #4233 / #4202: durable supersession and the locked re-check on the
 * background coder completion path (ingestBackgroundStageBCompletion).
 *
 * Legs (plan Test Plan 1a): AC6 durable supersession (a round-2 record
 * re-driven after round 3 settled), the legacy control (a call that never
 * opened a round keeps the state rule), R3-2 (supersession holds with no
 * parent session and at the reducer), AC8 locked re-check through the
 * `_internals.beforeCoderSettlementTransition` seam, and AC8 behavioral
 * (which settlements clear the open coder round).
 *
 * Fixtures: the #4170 helpers. "Refused as superseded" means
 * `{ok:false, consumed:false, code:'superseded'}` with the durable workflow
 * left byte-identical (nothing applied, nothing charged).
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
	isTaskWorkflowRoundSupersededError,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { swarmState } from '../../../src/state';
import {
	baseline,
	coderRecord,
	fixtureDir,
	ingest,
	seedWedgeWorkflow,
	setSessionState,
	setupFixture4170,
	teardownFixture4170,
	writeFile,
} from './_stage-b-current-round-4170-helpers';
import { rawWorkflow } from './_stage-b-dedup-4233-helpers';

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

describe('AC6: a superseded round-2 record stays refused after round 3 settles', () => {
	for (const state of [
		'pre_check_passed',
		'rework_required',
		'idle',
		'coder_delegated',
	]) {
		test(`re-driven in session state ${state}: code superseded, not consumed, not charged`, async () => {
			const snapshot = baseline(['src/a.ts']);
			// Round 1 settled + Stage A passed; round 2 dispatched; round 3
			// dispatched (round 2 enters the superseded ring, open = round 3).
			await seedWedgeWorkflow('newer-round-3-dispatch');
			setSessionState('pre_check_passed');
			expect(rawWorkflow().supersededCoderDispatchIds).toEqual([
				'coder:call-r2',
			]);

			// Round 3 settles no-mutation: the open round is cleared, one charge.
			const r3 = await ingest(record('call-r3', snapshot), false);
			expect(r3).toEqual({ ok: true, consumed: true });
			const afterR3 = rawWorkflow();
			expect(afterR3.openCoderDispatchId).toBeUndefined();
			expect(afterR3.retryCount).toBe(1);

			// Round 2's record arrives late. With no open round, the ring is the
			// only thing standing between it and a second charge: the state rule
			// alone would admit idle / coder_delegated / rework_required.
			setSessionState(state);
			const stale = await ingest(record('call-r2', snapshot), false);

			expect(stale.ok).toBe(false);
			expect(stale.consumed).toBe(false);
			expect(stale.code).toBe('superseded');
			expect(stale.reason).toContain('coder:call-r2');
			expect(rawWorkflow()).toEqual(afterR3);
		});
	}

	test('a second re-drive is refused identically (the refusal is not one-shot)', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('newer-round-3-dispatch');
		setSessionState('rework_required');
		const before = rawWorkflow();
		for (let attempt = 0; attempt < 3; attempt++) {
			const result = await ingest(record('call-r2', snapshot), false);
			expect(result).toMatchObject({
				ok: false,
				consumed: false,
				code: 'superseded',
			});
		}
		expect(rawWorkflow()).toEqual(before);
	});

	test('a superseded record with changed files is refused, not applied as accepted', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('newer-round-3-dispatch');
		setSessionState('rework_required');
		writeFile('src/a.ts', 'export const a = 2;\n');
		const before = rawWorkflow();

		const result = await ingest(record('call-r2', snapshot), false);

		expect(result).toMatchObject({
			ok: false,
			consumed: false,
			code: 'superseded',
		});
		expect(rawWorkflow()).toEqual(before);
		expect(rawWorkflow().generation).toBe(1);
	});
});

describe('legacy control: a call that never opened a round keeps the state rule', () => {
	for (const state of ['idle', 'coder_delegated', 'rework_required']) {
		test(`stale open id naming another call, session state ${state}: admitted and charged once`, async () => {
			const snapshot = baseline(['src/a.ts']);
			// Open round is coder:call-r2; the record's call (call-legacy) is
			// neither the open round nor in the superseded ring.
			await seedWedgeWorkflow('round-2-dispatch');
			setSessionState(state);
			const before = rawWorkflow();
			expect(before.openCoderDispatchId).toBe('coder:call-r2');
			expect(before.supersededCoderDispatchIds).toBeUndefined();

			const result = await ingest(record('call-legacy', snapshot), false);

			expect(result).toEqual({ ok: true, consumed: true });
			const after = rawWorkflow();
			expect(after.retryCount).toBe(before.retryCount + 1);
			expect(after.lastTransitionId).toBe('background-coder:child-call-legacy');
			expect(after.settledTransitionKeys).toContain(
				'background-coder:child-call-legacy#dispatch_no_mutation',
			);
		});
	}

	test('the same record is refused as late (no superseded code) at pre_check_passed', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		const before = rawWorkflow();

		const result = await ingest(record('call-legacy', snapshot), false);

		expect(result.ok).toBe(false);
		expect(result.consumed).toBe(false);
		expect(result.code).toBeUndefined();
		expect(result.reason).toContain('late');
		expect(rawWorkflow()).toEqual(before);
	});
});

describe('R3-2: supersession does not depend on an in-memory parent session', () => {
	test('a superseded record re-driven after a simulated restart is refused and not charged', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('newer-round-3-dispatch');
		const before = rawWorkflow();
		// Restart: the in-memory parent session is gone, only the durable
		// workflow remains.
		swarmState.agentSessions.delete('parent');
		expect(swarmState.agentSessions.has('parent')).toBe(false);

		const result = await ingest(record('call-r2', snapshot), false);

		expect(result).toMatchObject({
			ok: false,
			consumed: false,
			code: 'superseded',
		});
		expect(rawWorkflow()).toEqual(before);
		expect(rawWorkflow().retryCount).toBe(0);
	});

	test('control: the open round is still settled with no parent session', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('newer-round-3-dispatch');
		swarmState.agentSessions.delete('parent');

		const result = await ingest(record('call-r3', snapshot), false);

		expect(result).toEqual({ ok: true, consumed: true });
		expect(rawWorkflow().retryCount).toBe(1);
		expect(rawWorkflow().openCoderDispatchId).toBeUndefined();
	});

	test('the reducer is the authority: a superseded settlement throws ROUND_SUPERSEDED for every id form', async () => {
		await seedWedgeWorkflow('newer-round-3-dispatch');
		const before = rawWorkflow();
		const attempts = [
			{
				type: 'dispatch_no_mutation' as const,
				agentType: 'coder' as const,
				context: { settlesCoderDispatchId: 'coder:call-r2' },
				expectedGeneration: 1,
				transitionId: 'background-coder:child-call-r2',
			},
			{
				type: 'accepted_mutation' as const,
				agentType: 'coder' as const,
				context: { settlesCoderDispatchId: 'coder:call-r2' },
				expectedGeneration: 1,
				transitionId: 'background-coder:child-call-r2',
			},
			{
				// Foreground form: the transitionId itself names the dispatch.
				type: 'dispatch_no_mutation' as const,
				agentType: 'coder' as const,
				expectedGeneration: 1,
				transitionId: 'coder:call-r2',
			},
		];
		for (const event of attempts) {
			let thrown: unknown;
			try {
				await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', event);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeDefined();
			expect(isTaskWorkflowRoundSupersededError(thrown)).toBe(true);
		}
		expect(rawWorkflow()).toEqual(before);
	});
});

describe('AC8: the open round is re-checked under the evidence lock', () => {
	test('a newer coder dispatch landing in the window refuses the settlement as superseded', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		// Task state pre_check_passed: call A (round 2) is admitted ONLY because
		// it is the open round.
		setSessionState('pre_check_passed');
		const seam = spyOn(
			_internals,
			'beforeCoderSettlementTransition',
		).mockImplementation(async () => {
			await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
				type: 'dispatch_attempted',
				agentType: 'coder',
				expectedGeneration: 1,
				transitionId: 'coder:call-r3',
			});
		});

		const result = await ingest(record('call-r2', snapshot), false);

		expect(seam).toHaveBeenCalledTimes(1);
		expect(seam).toHaveBeenCalledWith('1.1');
		expect(result.ok).toBe(false);
		expect(result.consumed).toBe(false);
		expect(result.code).toBe('superseded');
		const after = rawWorkflow();
		expect(after.retryCount).toBe(0);
		expect(after.generation).toBe(1);
		expect(after.openCoderDispatchId).toBe('coder:call-r3');
		expect(after.supersededCoderDispatchIds).toEqual(['coder:call-r2']);
		expect(after.settledTransitionKeys ?? []).not.toContain(
			'background-coder:child-call-r2#dispatch_no_mutation',
		);
		expect(after.lastTransitionId).toBe('coder:call-r3');

		// The newer round stays settleable afterwards.
		seam.mockRestore();
		const r3 = await ingest(record('call-r3', snapshot), false);
		expect(r3).toEqual({ ok: true, consumed: true });
		expect(rawWorkflow().retryCount).toBe(1);
		expect(rawWorkflow().openCoderDispatchId).toBeUndefined();
	});

	test('requireOpenCoderDispatchId alone refuses when the window cleared the open round without a replacement', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		// The window settles round 2 through the foreground id: the open round
		// is cleared and nothing enters the superseded ring, so only the
		// admission-time `requireOpenCoderDispatchId` can catch the background
		// completion that was admitted on the open round.
		const seam = spyOn(
			_internals,
			'beforeCoderSettlementTransition',
		).mockImplementation(async () => {
			await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
				type: 'dispatch_no_mutation',
				agentType: 'coder',
				expectedGeneration: 1,
				transitionId: 'coder:call-r2',
			});
		});

		const result = await ingest(record('call-r2', snapshot), false);

		expect(seam).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({
			ok: false,
			consumed: false,
			code: 'superseded',
		});
		const after = rawWorkflow();
		expect(after.supersededCoderDispatchIds).toBeUndefined();
		expect(after.openCoderDispatchId).toBeUndefined();
		// Charged exactly once: by the window's own settlement, not by ours.
		expect(after.retryCount).toBe(1);
		expect(after.settledTransitionKeys).toContain(
			'coder:call-r2#dispatch_no_mutation',
		);
		expect(after.settledTransitionKeys).not.toContain(
			'background-coder:child-call-r2#dispatch_no_mutation',
		);
	});

	test('a state-rule admission carries no open-round requirement and is not refused by a newer dispatch', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('rework_required');
		const seam = spyOn(
			_internals,
			'beforeCoderSettlementTransition',
		).mockImplementation(async () => {
			await transitionTaskWorkflowEvidence(fixtureDir(), '1.1', {
				type: 'dispatch_attempted',
				agentType: 'coder',
				expectedGeneration: 1,
				transitionId: 'coder:call-r3',
			});
		});

		const result = await ingest(record('call-legacy', snapshot), false);

		expect(seam).toHaveBeenCalledTimes(1);
		expect(result).toEqual({ ok: true, consumed: true });
		const after = rawWorkflow();
		expect(after.retryCount).toBe(1);
		// The newer round was not touched by the unrelated settlement.
		expect(after.openCoderDispatchId).toBe('coder:call-r3');
	});

	test('the seam is a no-op by default and does not run for an already-applied retry', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		const seam = spyOn(_internals, 'beforeCoderSettlementTransition');

		const first = await ingest(record('call-r2', snapshot), false);
		expect(first).toEqual({ ok: true, consumed: true });
		expect(seam).toHaveBeenCalledTimes(1);

		const retry = await ingest(record('call-r2', snapshot), false);
		expect(retry).toEqual({ ok: true, consumed: true });
		expect(seam).toHaveBeenCalledTimes(1);
		expect(rawWorkflow().retryCount).toBe(1);
	});
});

describe('AC8 behavioral: which background settlements clear the open coder round', () => {
	test('a no-mutation settlement of the open round clears openCoderDispatchId', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		expect(rawWorkflow().openCoderDispatchId).toBe('coder:call-r2');

		const result = await ingest(record('call-r2', snapshot), false);

		expect(result).toEqual({ ok: true, consumed: true });
		const after = rawWorkflow();
		expect(after.openCoderDispatchId).toBeUndefined();
		expect(after.retryCount).toBe(1);
	});

	test('an accepted settlement of the open round clears openCoderDispatchId and rotates the generation', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		writeFile('src/a.ts', 'export const a = 2;\n');

		const result = await ingest(record('call-r2', snapshot), false);

		expect(result).toEqual({ ok: true, consumed: true });
		const after = rawWorkflow();
		expect(after.openCoderDispatchId).toBeUndefined();
		expect(after.generation).toBe(2);
		expect(after.lastOutcome).toBe('accepted_mutation');
	});

	test('a settlement of a call that is NOT the open round leaves the open id unchanged', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('rework_required');

		const result = await ingest(record('call-legacy', snapshot), false);

		expect(result).toEqual({ ok: true, consumed: true });
		const after = rawWorkflow();
		expect(after.openCoderDispatchId).toBe('coder:call-r2');
		expect(after.retryCount).toBe(1);
	});

	test('an accepted settlement of a call that is NOT the open round also leaves the open id unchanged', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('rework_required');
		writeFile('src/a.ts', 'export const a = 2;\n');

		const result = await ingest(record('call-legacy', snapshot), false);

		expect(result).toEqual({ ok: true, consumed: true });
		const after = rawWorkflow();
		expect(after.openCoderDispatchId).toBe('coder:call-r2');
		expect(after.generation).toBe(2);
	});
});
