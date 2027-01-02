/**
 * #4391 AC3: a stored APPROVED sounding-board answer of the current retry epoch
 * can still be recorded with `approve_retry_sounding_board`, with and without
 * the consultation slot. A foreground answer is not stored: its way out is a new
 * run that names the task, which records the gate itself.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { transitionTaskWorkflowEvidence } from '../../../src/gate-evidence';
import {
	APPROVED,
	BOARD,
	failStageA,
	openRetryFixture,
	type RetryFixture,
	refuseAtThreshold,
	storeMissedApproval,
} from './_approve-retry-4391-helpers';

let fixture: RetryFixture;

beforeEach(async () => {
	fixture = await openRetryFixture('approve-retry-approved-');
});

afterEach(() => fixture.cleanup());

describe('#4391 AC3: an APPROVED consultation can be recorded', () => {
	for (const withSlot of [true, false]) {
		test(`an approval whose gate write failed is recorded ${withSlot ? 'with' : 'without'} the slot`, async () => {
			if (withSlot) await refuseAtThreshold(fixture);
			else await fixture.coder('one-round');
			await storeMissedApproval(fixture.directory);
			expect(await fixture.boardGate()).toBeUndefined();
			expect(fixture.retryEvents('sounding_board_consultation')).toHaveLength(
				withSlot ? 1 : 0,
			);

			expect((await fixture.approve()).success).toBe(true);

			expect(await fixture.boardGate()).toBeDefined();
			expect(fixture.retryEvents('sounding_board_consultation')).toHaveLength(
				1,
			);
			// The audit event names the answer that was the proof.
			expect(
				fixture
					.retryEvents('sounding_board_manual_approval')
					.map((event) => event.consultationProof),
			).toEqual(['direct:ses_board']);
		});
	}

	test('with the slot, a new coder round is admitted after the approval', async () => {
		await refuseAtThreshold(fixture);
		await storeMissedApproval(fixture.directory);
		await failStageA(fixture.directory);
		await fixture.approve();

		await fixture.coder('after-approval');

		expect(fixture.retryEvents('simplification')).toHaveLength(1);
	});

	test('with the slot, an approval of an earlier retry epoch is refused', async () => {
		await fixture.coder('one-round');
		await storeMissedApproval(fixture.directory);
		for (const generation of [1, 2]) {
			await transitionTaskWorkflowEvidence(fixture.directory, '1.1', {
				type: 'repair_idle',
				expectedGeneration: generation,
				transitionId: `new-epoch-${generation}`,
			});
		}
		await refuseAtThreshold(fixture);

		const result = await fixture.approve();

		expect(result.message).toContain('APPROVE_RETRY_CONSULTATION_REQUIRED');
		expect(await fixture.boardGate()).toBeUndefined();
	});
});

describe('#4391 AC3: the way out of an unrecorded foreground approval', () => {
	test('a new run with the task line records the gate and admits the coder', async () => {
		await refuseAtThreshold(fixture);
		await fixture.foreground(
			'board-without-task',
			BOARD,
			'TASK: Is the smaller approach for the feature sound?',
			APPROVED,
		);
		expect(await fixture.boardGate()).toBeUndefined();
		const refused = await fixture.approve();
		expect(refused.success).toBe(false);
		expect(refused.message).toContain('"TASK: 1.1"');

		await fixture.foreground(
			'board-with-task',
			BOARD,
			'TASK: 1.1\nIs the smaller approach sound?',
			APPROVED,
		);

		expect(await fixture.boardGate()).toBeDefined();
		await fixture.coder('after-rerun');
		expect(fixture.retryEvents('simplification')).toHaveLength(1);
	});
});
