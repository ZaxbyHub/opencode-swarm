/**
 * #4391: the task envelope keeps the head of an answer above 20,000 characters.
 * Before the fix a cut reviewer or test engineer answer was read like a whole
 * one: PASS in its head passed the gate although FAIL followed, and a verdict at
 * its end was lost, which charged a retry and cleared the reviewer proof.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { recordDelegationIngestionResult } from '../../../src/background/pending-delegations';
import {
	type CriticFixture,
	deliver,
	gateState,
	openCriticFixture,
	seedCriticRecord,
	seedTaskWithReviewerProof,
	storedOutcome,
} from './_critic-verdict-4379-helpers';

const FILLER = 'x'.repeat(21_000);
const ROLES = [
	{
		role: 'reviewer',
		pass: '[REVIEWED] | 1.1 | APPROVED | ok',
		negative: ['REJECTED', 'CONCERNS'].map(
			(verdict) => `[REVIEWED] | 1.1 | ${verdict} | bad`,
		),
	},
	{
		role: 'test_engineer',
		pass: '[TESTED] | 1.1 | PASS | ok',
		negative: ['[TESTED] | 1.1 | FAIL | bad'],
	},
] as const;

let fixture: CriticFixture;
let directory: string;

beforeEach(() => {
	fixture = openCriticFixture('bg-cut-answer-');
	directory = fixture.directory;
});

afterEach(() => fixture.cleanup());

/** One background run of the role with this answer. */
async function run(
	role: string,
	child: string,
	answer: string,
	generation: number,
): Promise<void> {
	await seedCriticRecord(directory, role, child, generation);
	await deliver(directory, child, answer);
}

describe('#4391: a cut answer without a visible negative verdict is no verdict', () => {
	for (const { role, pass, negative } of ROLES) {
		for (const [name, answer] of [
			['a pass before the cut', `${pass}\n${FILLER}\n${negative[0]}`],
			['no verdict before the cut', `${FILLER}\n${pass}`],
			[
				'a quoted whole task envelope',
				`<task id="a" state="completed">\n<task_result>${pass}</task_result>\n</task>\nMy answer: see above.`,
			],
		] as const) {
			test(`${role}: ${name} is skipped, and a short pass is accepted after it`, async () => {
				const generation = await seedTaskWithReviewerProof(directory);
				const before = await gateState(directory);

				await run(role, 'ses_cut', answer, generation);

				expect(await gateState(directory)).toEqual(before);
				const cut = storedOutcome(directory, 'ses_cut');
				expect(cut.outcome).toBe('skipped');
				expect(cut.notice).toContain(`${role} answer for task 1.1`);
				expect(cut.notice).toContain('below 20,000 characters');
				expect(cut.notice).toContain('quotes no task envelope');
				expect(cut.notice).not.toContain('tests not run');
				expect(cut.notice).not.toContain('…');

				await run(role, 'ses_short', pass, generation);

				expect(storedOutcome(directory, 'ses_short').outcome).toBe('accepted');
				const after = await gateState(directory);
				expect(after.gates?.[role]).toBeDefined();
				expect(after.gates?.reviewer).toBeDefined();
				expect(after.retryCount).toBe(0);
			});
		}

		for (const visible of [...negative, `${pass}\n${negative[0]}`]) {
			test(`${role}: the visible ${JSON.stringify(visible)} still means rework`, async () => {
				const generation = await seedTaskWithReviewerProof(directory);

				await run(role, 'ses_cut', `${visible}\n${FILLER}`, generation);

				expect(storedOutcome(directory, 'ses_cut').outcome).toBe('rejected');
				const after = await gateState(directory);
				expect(after.state).toBe('rework_required');
				expect(after.retryCount).toBe(1);
			});
		}

		test(`${role}: the replayed notice has the cause and the remedy`, async () => {
			const generation = await seedTaskWithReviewerProof(directory);
			const answer = `${pass}\n${FILLER}`;
			await seedCriticRecord(directory, role, 'ses_cut', generation);
			await deliver(directory, 'ses_cut', answer, {
				recordIngestionResult: async (...args) => {
					await recordDelegationIngestionResult(...args);
					throw new Error('injected stop after the ingestion commit');
				},
			});
			expect(storedOutcome(directory, 'ses_cut').notice).toBe('');

			await deliver(directory, 'ses_cut', answer);

			const { notice } = storedOutcome(directory, 'ses_cut');
			expect(notice).toContain('preserved across replay');
			expect(notice).toContain('below 20,000 characters');
		});
	}
});

describe('#4391: PASS and SKIPPED together mean that tests were not run', () => {
	const lines = ['[TESTED] | 1.1 | PASS | 3', '[TESTED] | 1.1 | SKIPPED | 1'];
	for (const order of [lines, [...lines].reverse()]) {
		test(order.join(' then '), async () => {
			const generation = await seedTaskWithReviewerProof(directory);
			const before = await gateState(directory);

			await run('test_engineer', 'ses_tests', order.join('\n'), generation);

			expect(await gateState(directory)).toEqual(before);
			const { outcome, notice } = storedOutcome(directory, 'ses_tests');
			expect(outcome).toBe('skipped');
			expect(notice).toContain('tests not run');
		});
	}
});
