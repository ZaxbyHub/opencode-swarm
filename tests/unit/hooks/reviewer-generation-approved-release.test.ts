import { beforeEach, describe, expect, test } from 'bun:test';
import {
	claimReviewerScopeGeneration,
	discardReviewerScopeGenerationClaim,
	getReviewerScopeGenerationForCoderCall,
	MAX_CONSUMED_REVIEWER_CALL_IDS,
	markReviewerScopeGenerationReady,
	recordReviewerScopeGenerationFile,
	recordReviewerScopeGenerationFileFingerprint,
	releaseApprovedReviewerScopeGenerationClaim,
	resetSwarmState,
	startAgentSession,
	startReviewerScopeGeneration,
} from '../../../src/state';

const parentSessionID = 'parent';
const taskId = '1.1';

function makeReadyGeneration(coderCallID: string) {
	const generation = startReviewerScopeGeneration({
		parentSessionID,
		taskId,
		coderCallID,
		declaredFiles: ['src/a.ts'],
		captureDirectory: '/workspace',
		workspaceIdentity: 'ws:/workspace',
	});
	expect(generation).not.toBeNull();
	expect(
		recordReviewerScopeGenerationFile({
			parentSessionID,
			taskId,
			coderCallID,
			file: 'src/a.ts',
		}),
	).toBe(true);
	expect(
		recordReviewerScopeGenerationFileFingerprint({
			parentSessionID,
			taskId,
			coderCallID,
			fingerprint: {
				file: 'src/a.ts',
				kind: 'file',
				size: 1,
				hash: 'a'.repeat(64),
			},
		}),
	).toBe(true);
	expect(
		markReviewerScopeGenerationReady({
			parentSessionID,
			taskId,
			coderCallID,
		}),
	).toBe(true);
	return generation!;
}

function release(
	generation: ReturnType<typeof makeReadyGeneration>,
	reviewerCallID: string,
) {
	return releaseApprovedReviewerScopeGenerationClaim({
		parentSessionID,
		taskId,
		coderCallID: generation.coderCallID,
		generation: generation.generation,
		sessionIncarnation: generation.sessionIncarnation,
		reviewerCallID,
	});
}

describe('approved reviewer generation release', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(parentSessionID, 'architect');
	});

	test('releases only after a distinct call and clones consumed IDs', () => {
		const generation = makeReadyGeneration('coder-1');
		expect(
			claimReviewerScopeGeneration({
				parentSessionID,
				taskId,
				reviewerCallID: 'reviewer-1',
			}),
		).not.toBeNull();

		expect(release(generation, 'reviewer-1')).toBe(true);
		const released = getReviewerScopeGenerationForCoderCall({
			parentSessionID,
			taskId,
			coderCallID: 'coder-1',
		});
		expect(released?.status).toBe('ready');
		expect(released?.reviewerCallID).toBeUndefined();
		expect(released?.reviewerDispatchScope).toBeUndefined();
		expect(released?.consumedReviewerCallIDs).toEqual(['reviewer-1']);

		released?.consumedReviewerCallIDs?.push('mutated-clone');
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID,
				taskId,
				coderCallID: 'coder-1',
			})?.consumedReviewerCallIDs,
		).toEqual(['reviewer-1']);
		expect(
			claimReviewerScopeGeneration({
				parentSessionID,
				taskId,
				reviewerCallID: 'reviewer-1',
			}),
		).toBeNull();
		expect(
			claimReviewerScopeGeneration({
				parentSessionID,
				taskId,
				reviewerCallID: 'reviewer-2',
			})?.reviewerCallID,
		).toBe('reviewer-2');
		expect(
			claimReviewerScopeGeneration({
				parentSessionID,
				taskId,
				reviewerCallID: 'reviewer-3',
			}),
		).toBeNull();
	});

	test('retires a generation at the consumed-call cap without evicting old IDs', () => {
		const generation = makeReadyGeneration('coder-cap');
		for (let index = 0; index < MAX_CONSUMED_REVIEWER_CALL_IDS; index += 1) {
			const reviewerCallID = `reviewer-${index}`;
			expect(
				claimReviewerScopeGeneration({
					parentSessionID,
					taskId,
					reviewerCallID,
				}),
			).not.toBeNull();
			expect(release(generation, reviewerCallID)).toBe(true);
		}
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID,
				taskId,
				coderCallID: 'coder-cap',
			})?.consumedReviewerCallIDs,
		).toHaveLength(MAX_CONSUMED_REVIEWER_CALL_IDS);
		expect(
			claimReviewerScopeGeneration({
				parentSessionID,
				taskId,
				reviewerCallID: 'reviewer-over-cap',
			}),
		).toBeNull();
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID,
				taskId,
				coderCallID: 'coder-cap',
			}),
		).toBeNull();
	});

	test('a superseded completion cannot revive or discard the newer generation', () => {
		const oldGeneration = makeReadyGeneration('coder-old');
		expect(
			claimReviewerScopeGeneration({
				parentSessionID,
				taskId,
				reviewerCallID: 'reviewer-old',
			}),
		).not.toBeNull();
		const newGeneration = makeReadyGeneration('coder-new');

		expect(release(oldGeneration, 'reviewer-old')).toBe(false);
		expect(
			discardReviewerScopeGenerationClaim({
				parentSessionID,
				taskId,
				reviewerCallID: 'reviewer-old',
				coderCallID: oldGeneration.coderCallID,
				generation: oldGeneration.generation,
				sessionIncarnation: oldGeneration.sessionIncarnation,
			}),
		).toBe(true);
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID,
				taskId,
				coderCallID: oldGeneration.coderCallID,
			}),
		).toBeNull();
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID,
				taskId,
				coderCallID: newGeneration.coderCallID,
			})?.status,
		).toBe('ready');
	});
});
