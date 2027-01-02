/**
 * #4391 AC1: the refusal at the retry threshold writes the consultation slot
 * before a sounding board has run. Before the fix the slot alone was enough for
 * `approve_retry_sounding_board`, so the command wrote the gate without a
 * consultation, or directly after a REJECTED one.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	BOARD,
	openRetryFixture,
	type RetryFixture,
	refuseAtThreshold,
} from './_approve-retry-4391-helpers';

let fixture: RetryFixture;

beforeEach(async () => {
	fixture = await openRetryFixture('approve-retry-slot-');
	await refuseAtThreshold(fixture);
	expect(fixture.retryEvents('sounding_board_consultation')).toHaveLength(1);
});

afterEach(() => fixture.cleanup());

async function expectRefused(): Promise<void> {
	const result = await fixture.approve();
	expect(result.success).toBe(false);
	expect(result.message).toContain('APPROVE_RETRY_CONSULTATION_REQUIRED');
	// The refusal names the remedy that works in the foreground too.
	expect(result.message).toContain('"TASK: 1.1"');
	expect(await fixture.boardGate()).toBeUndefined();
	expect(fixture.retryEvents('sounding_board_manual_approval')).toEqual([]);
}

describe('#4391 AC1: the slot of the threshold refusal is no consultation', () => {
	test('no sounding board ran', async () => {
		await expectRefused();
	});

	test('a background sounding board answered REJECTED', async () => {
		await fixture.backgroundBoard('VERDICT: REJECTED');
		await expectRefused();
	});

	test('a foreground sounding board answered REJECTED', async () => {
		await fixture.foreground(
			'board',
			BOARD,
			'TASK: 1.1\nIs the smaller approach sound?',
			'VERDICT: REJECTED',
		);
		await expectRefused();
	});
});
