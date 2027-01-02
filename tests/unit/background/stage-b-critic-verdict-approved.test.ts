/**
 * #4379 AC3 (regression floor): an APPROVED background critic answer for a task
 * still writes its gate proof and is stored as `accepted`.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	type CriticFixture,
	deliver,
	gateState,
	openCriticFixture,
	seedCriticRecord,
	seedTaskWithReviewerProof,
	storedOutcome,
} from './_critic-verdict-4379-helpers';

let fixture: CriticFixture;

beforeEach(() => {
	fixture = openCriticFixture('bg-critic-approved-');
});

afterEach(() => fixture.cleanup());

describe('#4379 AC3: an APPROVED critic answer is gate proof', () => {
	for (const [role, answer] of [
		['critic', 'VERDICT: APPROVED'],
		['critic_sounding_board', 'VERDICT: APPROVED'],
		// The response format of the sounding-board prompt.
		[
			'critic_sounding_board',
			'Category: architecture\nVerdict: APPROVED\nReasoning: sound.',
		],
	] as const) {
		test(`${role} answering ${JSON.stringify(answer)} writes its proof`, async () => {
			const { directory } = fixture;
			const generation = await seedTaskWithReviewerProof(directory);
			await seedCriticRecord(directory, role, 'ses_approved', generation);
			const before = await gateState(directory);

			await deliver(directory, 'ses_approved', answer);

			const after = await gateState(directory);
			expect(after.gates?.[role]?.sessionId).toBe('ses_approved');
			expect(after.gates?.reviewer).toBeDefined();
			expect(after.gates?.reviewer).toEqual(before.gates?.reviewer);
			expect(after.state).toBe(before.state);
			expect(after.retryCount).toBe(before.retryCount);
			const stored = storedOutcome(directory, 'ses_approved');
			expect(stored.status).toBe('consumed');
			expect(stored.outcome).toBe('accepted');
		});
	}
});
