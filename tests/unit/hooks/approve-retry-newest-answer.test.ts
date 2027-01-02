/**
 * #4391: the newest answered sounding board of the task decides whether
 * `approve_retry_sounding_board` may record the gate. Before the fix any older
 * approval of the epoch was enough, also after a newer REJECTED answer or after
 * `repair_idle`. Every older approval here is proof on its own.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	buildBackgroundCompletionEventId,
	claimTerminalResult,
	findByCorrelationId,
} from '../../../src/background/pending-delegations';
import { transitionTaskWorkflowEvidence } from '../../../src/gate-evidence';
import { withFrozenClockAsync } from '../../helpers/test-clock';
import {
	deliver,
	seedCriticRecord,
	storedOutcome,
	TASK,
} from '../background/_critic-verdict-4379-helpers';
import {
	APPROVED,
	acceptMutation,
	BOARD,
	openRetryFixture,
	type RetryFixture,
	startBoard,
	storeMissedApproval,
} from './_approve-retry-4391-helpers';

let fixture: RetryFixture;
let directory: string;

beforeEach(async () => {
	fixture = await openRetryFixture('approve-retry-newest-');
	directory = fixture.directory;
	// One charged round opens the retry epoch.
	await fixture.coder('one-round');
});

afterEach(() => fixture.cleanup());

/** An accepted approval whose gate a later code change cleared. */
async function storeClearedApproval(): Promise<void> {
	await fixture.backgroundBoard(APPROVED, 'ses_old');
	expect(await fixture.boardGate()).toBeDefined();
	await acceptMutation(directory);
	expect(await fixture.boardGate()).toBeUndefined();
}

async function expectRefused(): Promise<void> {
	const result = await fixture.approve();
	expect(result.message).toContain('APPROVE_RETRY_CONSULTATION_REQUIRED');
	expect(result.message).toContain('newest');
	expect(await fixture.boardGate()).toBeUndefined();
}

describe('#4391: a newer answer that is no approval blocks the older one', () => {
	test('control: an approval counts again after each code change of the epoch', async () => {
		await storeClearedApproval();
		expect((await fixture.approve()).success).toBe(true);
		await acceptMutation(directory);
		expect(await fixture.boardGate()).toBeUndefined();

		expect((await fixture.approve()).success).toBe(true);

		expect(await fixture.boardGate()).toBeDefined();
	});

	for (const [name, answer] of [
		['REJECTED', 'VERDICT: REJECTED'],
		['without a verdict', 'The approach has 3 gaps.'],
		['truncated', `${APPROVED}\n${'x'.repeat(21_000)}`],
	] as const) {
		test(`a newer answer that is ${name}`, async () => {
			await storeClearedApproval();
			await fixture.backgroundBoard(answer, 'ses_new');
			expect(storedOutcome(directory, 'ses_new').outcome).toBe('rejected');
			await expectRefused();
		});
	}

	test('a newer answer that is stale', async () => {
		await storeClearedApproval();
		await startBoard(directory, 'ses_new');
		fs.writeFileSync(
			path.join(directory, 'src', 'feature.ts'),
			'export const changed = true;\n',
		);
		await deliver(directory, 'ses_new', APPROVED);
		expect(storedOutcome(directory, 'ses_new').status).toBe('stale');
		await expectRefused();
	});

	test('a newer answer whose text was compacted', async () => {
		await storeClearedApproval();
		await startBoard(directory, 'ses_new');
		const digest = 'a'.repeat(64);
		// The stored shape after a compaction: the size without the text.
		const claim = await claimTerminalResult(directory, 'ses_new', {
			eventId: buildBackgroundCompletionEventId({
				correlationId: 'ses_new',
				jobId: 'job-ses_new',
				status: 'completed',
				resultDigest: digest,
			}),
			status: 'completed',
			recordedAt: 1_700_000_000_000,
			result: { chars: 20, truncated: false, digest },
		});
		expect(claim?.disposition).toBe('claimed');
		await expectRefused();
	});

	test('the newest dispatch decides, not the newest update', async () => {
		await startBoard(directory, 'ses_old');
		await startBoard(directory, 'ses_new');
		await deliver(directory, 'ses_new', 'VERDICT: REJECTED');
		await deliver(directory, 'ses_old', APPROVED);
		await acceptMutation(directory);
		await expectRefused();
	});

	test('two answers of boards with the same start time', async () => {
		await fixture.backgroundBoard('VERDICT: REJECTED', 'ses_old');
		const fixedNow = findByCorrelationId(directory, 'ses_old')!.createdAt;
		await withFrozenClockAsync(
			() => seedCriticRecord(directory, BOARD, 'ses_tie', 0),
			{ fixedNow },
		);
		await deliver(directory, 'ses_tie', APPROVED);
		expect(await fixture.boardGate()).toBeDefined();
		await acceptMutation(directory);
		await expectRefused();
	});
});

describe('#4391: a newer board that does not count does not block', () => {
	const newer = {
		running: () => startBoard(directory, 'ses_new'),
		failed: async () => {
			await startBoard(directory, 'ses_new');
			await deliver(directory, 'ses_new', 'provider error', {
				state: 'error',
			});
		},
		skipped: () => fixture.backgroundBoard('', 'ses_new'),
		dispatch_lanes: async () => {
			// A lane has no task id. Without the lane rule it would belong to the
			// newest background coder round of the same parent.
			await seedCriticRecord(directory, 'coder', 'ses_coder', 0);
			await seedCriticRecord(directory, BOARD, 'ses_lane', 0, null, 'lane-1');
			await deliver(directory, 'ses_lane', 'VERDICT: REJECTED');
			expect(
				findByCorrelationId(directory, 'ses_lane')?.terminalResult?.result
					?.text,
			).toContain('REJECTED');
		},
	};
	for (const [name, start] of Object.entries(newer)) {
		test(`a newer ${name} board`, async () => {
			await storeMissedApproval(directory, 'ses_old');
			await start();

			expect((await fixture.approve()).success).toBe(true);

			expect(await fixture.boardGate()).toBeDefined();
			expect(
				fixture
					.retryEvents('sounding_board_manual_approval')
					.map((event) => event.consultationProof),
			).toEqual(['direct:ses_old']);
		});
	}
});

test('#4391: after repair_idle the approval of the old epoch is refused', async () => {
	await fixture.backgroundBoard(APPROVED, 'ses_old');
	await transitionTaskWorkflowEvidence(directory, TASK, {
		type: 'repair_idle',
		expectedGeneration: 0,
		transitionId: 'repair',
	});
	await expectRefused();
});
