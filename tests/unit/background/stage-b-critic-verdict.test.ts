/**
 * #4379 AC1: a background `critic_sounding_board` or `critic` answer for a task
 * is gate proof only when its verdict is APPROVED. Before the fix the ingestion
 * computed a verdict only for reviewer and test_engineer, so every critic answer
 * wrote the gate proof and was stored as `accepted`.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { recordDelegationIngestionResult } from '../../../src/background/pending-delegations';
import { transitionTaskWorkflowEvidence } from '../../../src/gate-evidence';
import { seedStageAPassed } from '../../helpers/task-workflow-evidence';
import {
	CRITIC_ROLES,
	type CriticFixture,
	type CriticRole,
	deliver,
	gateState,
	openCriticFixture,
	seedCriticRecord,
	seedTaskWithReviewerProof,
	storedOutcome,
	TASK,
} from './_critic-verdict-4379-helpers';

/** The envelope keeps the first 20,000 characters, so only APPROVED survives. */
const TRUNCATED_APPROVED = `VERDICT: APPROVED\n${'x'.repeat(21_000)}\nVERDICT: REJECTED`;

const REFUSED_ANSWERS = [
	['REJECTED', 'VERDICT: REJECTED\nThe plan is wrong.', 'REJECTED'],
	['NEEDS_REVISION', 'VERDICT: NEEDS_REVISION', 'NEEDS_REVISION'],
	['no verdict', 'Analysis: 3 gaps were found.', 'no parseable verdict'],
	['a truncated APPROVED', TRUNCATED_APPROVED, 'truncated'],
	[
		'UNNECESSARY',
		'Category: architecture\nVerdict: UNNECESSARY\nReasoning: known.',
		'no parseable verdict',
	],
] as const;

const CASES = CRITIC_ROLES.flatMap((role) =>
	REFUSED_ANSWERS.map(([name, answer, named]) => ({
		role,
		name,
		answer,
		named,
	})),
);

let fixture: CriticFixture;
let directory: string;

beforeEach(() => {
	fixture = openCriticFixture('bg-critic-verdict-');
	directory = fixture.directory;
});

afterEach(() => fixture.cleanup());

function expectRemedy(notice: string, role: CriticRole): void {
	expect(notice).toContain(
		`If the task waits for this gate: a new ${role} run that returns VERDICT: APPROVED`,
	);
	expect(notice).not.toContain('Remedy:');
	expect(notice).toContain('not proof');
	expect(notice).not.toContain('Stage B');
	expect(notice).not.toContain('test gate');
	expect(notice).not.toContain('…');
	if (role === 'critic_sounding_board') {
		expect(notice).toContain('UNNECESSARY');
		expect(notice).toContain(
			'Never use approve_retry_sounding_board for an answer that is not APPROVED.',
		);
	} else {
		expect(notice).toContain('MODE: ANALYZE');
		expect(notice).not.toContain('approve_retry_sounding_board');
	}
}

describe('#4379 AC1: a critic answer that is not APPROVED is no gate proof', () => {
	for (const { role, name, answer, named } of CASES) {
		test(`${role} answering ${name} is stored as rejected and changes no gate state`, async () => {
			const generation = await seedTaskWithReviewerProof(directory);
			await seedCriticRecord(directory, role, 'ses_critic', generation);
			const before = await gateState(directory);
			expect(before.gates?.reviewer).toBeDefined();

			await deliver(directory, 'ses_critic', answer);

			const after = await gateState(directory);
			expect(after.gates?.[role]).toBeUndefined();
			expect(after).toEqual(before);
			const stored = storedOutcome(directory, 'ses_critic');
			expect(stored.status).toBe('consumed');
			expect(stored.outcome).toBe('rejected');
			for (const text of [stored.reason, stored.notice]) {
				expect(text).toContain(role);
				expect(text).toContain(TASK);
				expect(text).toContain(named);
			}
			expectRemedy(stored.notice, role);
		});
	}

	test('the longest reason of a long task id is shown without a cut', async () => {
		const role = 'critic_sounding_board';
		const longTask = `1${'.12'.repeat(20)}`;
		const generation = await seedStageAPassed(directory, longTask);
		await seedCriticRecord(directory, role, 'ses_long', generation, longTask);

		await deliver(directory, 'ses_long', TRUNCATED_APPROVED);

		const { outcome, reason, notice } = storedOutcome(directory, 'ses_long');
		expect(outcome).toBe('rejected');
		expect(reason.length).toBeLessThan(240);
		expect(reason).toContain(longTask.slice(0, 21));
		expectRemedy(notice, role);
	});

	for (const role of CRITIC_ROLES) {
		test(`an empty ${role} answer is a capture loss, stored as skipped`, async () => {
			const generation = await seedTaskWithReviewerProof(directory);
			await seedCriticRecord(directory, role, 'ses_empty', generation);
			const before = await gateState(directory);

			await deliver(directory, 'ses_empty', '');

			expect(await gateState(directory)).toEqual(before);
			const stored = storedOutcome(directory, 'ses_empty');
			expect(stored.outcome).toBe('skipped');
			expect(stored.notice).toContain('capture loss');
			expectRemedy(stored.notice, role);
		});

		test(`a ${role} gate that is required after rework stays required and unproven`, async () => {
			const first = await seedTaskWithReviewerProof(directory);
			await seedCriticRecord(directory, role, 'ses_first', first);
			await deliver(directory, 'ses_first', 'VERDICT: APPROVED');
			await transitionTaskWorkflowEvidence(directory, TASK, {
				type: 'stage_b_failed',
				gate: 'reviewer',
				expectedGeneration: first,
				transitionId: 'rework',
			});
			const second = await seedStageAPassed(directory, TASK);
			const before = await gateState(directory);
			expect(before.requiredGates).toContain(role);
			expect(before.gates?.[role]).toBeUndefined();
			expect(before.retryCount).toBe(1);

			await seedCriticRecord(directory, role, 'ses_second', second);
			await deliver(directory, 'ses_second', 'VERDICT: REJECTED');

			expect(await gateState(directory)).toEqual(before);
			expect(storedOutcome(directory, 'ses_second').outcome).toBe('rejected');
		});
	}
});

describe('#4379: the replayed notice of a critic names the critic', () => {
	for (const role of CRITIC_ROLES) {
		for (const [answer, outcome] of [
			['', 'skipped'],
			['VERDICT: REJECTED', 'rejected'],
		] as const) {
			test(`${role}: a ${outcome} outcome is replayed with the critic remedy`, async () => {
				const generation = await seedTaskWithReviewerProof(directory);
				await seedCriticRecord(directory, role, 'ses_replay', generation);
				// Stop after the durable commit and before the notice is written.
				await deliver(directory, 'ses_replay', answer, {
					recordIngestionResult: async (...args) => {
						await recordDelegationIngestionResult(...args);
						throw new Error('injected stop after the ingestion commit');
					},
				});
				const stopped = storedOutcome(directory, 'ses_replay');
				expect(stopped.outcome).toBe(outcome);
				expect(stopped.notice).toBe('');

				await deliver(directory, 'ses_replay', answer);

				const { notice } = storedOutcome(directory, 'ses_replay');
				expect(notice).toContain(
					`${outcome} (durable semantic outcome preserved across replay)`,
				);
				expectRemedy(notice, role);
			});
		}
	}
});
