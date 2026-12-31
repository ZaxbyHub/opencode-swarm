import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveAutoReviewConfig } from '../../../src/config/schema';
import {
	_internals,
	collectReviewerReceiptFromTranscript,
} from '../../../src/hooks/review-receipt-collector';
import {
	claimReviewerScopeGeneration,
	getReviewerScopeGenerationForCoderCall,
	markReviewerScopeGenerationReady,
	recordReviewerScopeGenerationFile,
	recordReviewerScopeGenerationFileFingerprint,
	resetSwarmState,
	startAgentSession,
	startReviewerScopeGeneration,
} from '../../../src/state';

const realResolveReviewerTaskScope = _internals.resolveReviewerTaskScope;
const realBuildReviewerTaskScope = _internals.buildReviewerTaskScope;
const realPersistReviewReceipt = _internals.persistReviewReceipt;
let directory = '';

beforeEach(() => {
	resetSwarmState();
	directory = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), 'reviewer-claim-retry-')),
	);
	startAgentSession('parent', 'architect', directory);
});

afterEach(() => {
	_internals.resolveReviewerTaskScope = realResolveReviewerTaskScope;
	_internals.buildReviewerTaskScope = realBuildReviewerTaskScope;
	_internals.persistReviewReceipt = realPersistReviewReceipt;
	resetSwarmState();
	fs.rmSync(directory, { recursive: true, force: true });
});

function prepareClaimedReviewerScope(input: {
	coderCallID: string;
	reviewerCallID: string;
}) {
	const generation = startReviewerScopeGeneration({
		parentSessionID: 'parent',
		taskId: '1.1',
		coderCallID: input.coderCallID,
		declaredFiles: ['src/a.ts'],
		captureDirectory: directory,
		workspaceIdentity: 'ws:/claim-retry',
	});
	expect(generation).not.toBeNull();
	expect(
		recordReviewerScopeGenerationFile({
			parentSessionID: 'parent',
			taskId: '1.1',
			coderCallID: input.coderCallID,
			file: 'src/a.ts',
		}),
	).toBe(true);
	expect(
		recordReviewerScopeGenerationFileFingerprint({
			parentSessionID: 'parent',
			taskId: '1.1',
			coderCallID: input.coderCallID,
			fingerprint: {
				file: 'src/a.ts',
				kind: 'file',
				size: 16,
				hash: 'c'.repeat(64),
			},
		}),
	).toBe(true);
	expect(
		markReviewerScopeGenerationReady({
			parentSessionID: 'parent',
			taskId: '1.1',
			coderCallID: input.coderCallID,
		}),
	).toBe(true);
	expect(
		claimReviewerScopeGeneration({
			parentSessionID: 'parent',
			taskId: '1.1',
			reviewerCallID: input.reviewerCallID,
		}),
	).not.toBeNull();
	return {
		generation: generation!,
		scope: {
			content: 'immutable scope\n',
			description: 'reviewer-task-files-v2',
			files: ['src/a.ts'],
			headSha: 'a'.repeat(40),
			workspaceIdentity: 'ws:/claim-retry',
			delivery: [{ path: 'src/a.ts', mode: 'inline' as const }],
			taskId: '1.1',
			coderCallID: input.coderCallID,
			generation: generation!.generation,
			sessionIncarnation: generation!.sessionIncarnation,
		},
	};
}

function mockCurrentReviewerScope(
	scope: ReturnType<typeof prepareClaimedReviewerScope>['scope'],
) {
	_internals.resolveReviewerTaskScope = async () => scope;
	_internals.buildReviewerTaskScope = (async () => ({
		ok: true as const,
		scope,
	})) as typeof _internals.buildReviewerTaskScope;
}

describe('reviewer claim retry lifecycle', () => {
	test('retains the exact claim through scope-build and persistence failures', async () => {
		const generation = startReviewerScopeGeneration({
			parentSessionID: 'parent',
			taskId: '1.1',
			coderCallID: 'coder-retry',
			declaredFiles: ['src/a.ts'],
			captureDirectory: directory,
			workspaceIdentity: 'ws:/claim-retry',
		});
		expect(generation).not.toBeNull();
		expect(
			recordReviewerScopeGenerationFile({
				parentSessionID: 'parent',
				taskId: '1.1',
				coderCallID: 'coder-retry',
				file: 'src/a.ts',
			}),
		).toBe(true);
		expect(
			recordReviewerScopeGenerationFileFingerprint({
				parentSessionID: 'parent',
				taskId: '1.1',
				coderCallID: 'coder-retry',
				fingerprint: {
					file: 'src/a.ts',
					kind: 'file',
					size: 16,
					hash: 'c'.repeat(64),
				},
			}),
		).toBe(true);
		expect(
			markReviewerScopeGenerationReady({
				parentSessionID: 'parent',
				taskId: '1.1',
				coderCallID: 'coder-retry',
			}),
		).toBe(true);
		expect(
			claimReviewerScopeGeneration({
				parentSessionID: 'parent',
				taskId: '1.1',
				reviewerCallID: 'reviewer-retry',
			}),
		).not.toBeNull();
		const scope = {
			content: 'immutable scope\n',
			description: 'reviewer-task-files-v2',
			files: ['src/a.ts'],
			headSha: 'a'.repeat(40),
			workspaceIdentity: 'ws:/claim-retry',
			delivery: [{ path: 'src/a.ts', mode: 'inline' as const }],
			taskId: '1.1',
			coderCallID: 'coder-retry',
			generation: generation!.generation,
			sessionIncarnation: generation!.sessionIncarnation,
		};
		let resolveAttempts = 0;
		_internals.resolveReviewerTaskScope = async () => {
			resolveAttempts += 1;
			return resolveAttempts === 1 ? null : scope;
		};
		_internals.buildReviewerTaskScope = (async () => ({
			ok: true as const,
			scope,
		})) as typeof _internals.buildReviewerTaskScope;
		let persistAttempts = 0;
		_internals.persistReviewReceipt = async (...args) => {
			persistAttempts += 1;
			if (persistAttempts === 1)
				throw new Error('simulated persistence failure');
			return realPersistReviewReceipt(...args);
		};
		const input = {
			targetAgent: 'reviewer',
			transcript: 'VERDICT: APPROVED\nRISK: LOW\nISSUES: none\nFIXES: none',
			sessionID: 'parent',
			taskId: '1.1',
			reviewerCallID: 'reviewer-retry',
			consumeHandoff: true,
		};
		const options = {
			config: resolveAutoReviewConfig({ enabled: true }),
		};

		expect(
			await collectReviewerReceiptFromTranscript(directory, input, options),
		).toBeNull();
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID: 'parent',
				coderCallID: 'coder-retry',
			})?.status,
		).toBe('claimed');
		expect(
			await collectReviewerReceiptFromTranscript(directory, input, options),
		).toBeNull();
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID: 'parent',
				coderCallID: 'coder-retry',
			})?.status,
		).toBe('claimed');

		expect(
			await collectReviewerReceiptFromTranscript(directory, input, options),
		).not.toBeNull();
		const approvedGeneration = getReviewerScopeGenerationForCoderCall({
			parentSessionID: 'parent',
			coderCallID: 'coder-retry',
		});
		expect(approvedGeneration?.status).toBe('ready');
		expect(approvedGeneration?.consumedReviewerCallIDs).toEqual([
			'reviewer-retry',
		]);
		expect(
			claimReviewerScopeGeneration({
				parentSessionID: 'parent',
				taskId: '1.1',
				reviewerCallID: 'reviewer-retry',
			}),
		).toBeNull();
		expect(
			claimReviewerScopeGeneration({
				parentSessionID: 'parent',
				taskId: '1.1',
				reviewerCallID: 'reviewer-second',
			})?.reviewerCallID,
		).toBe('reviewer-second');
	});

	test('discards only the stale exact claim after an approved receipt persists', async () => {
		const { scope } = prepareClaimedReviewerScope({
			coderCallID: 'coder-stale',
			reviewerCallID: 'reviewer-stale',
		});
		mockCurrentReviewerScope(scope);
		_internals.persistReviewReceipt = async (...args) => {
			const receiptPath = await realPersistReviewReceipt(...args);
			startReviewerScopeGeneration({
				parentSessionID: 'parent',
				taskId: '1.1',
				coderCallID: 'coder-replacement',
				declaredFiles: ['src/a.ts'],
				captureDirectory: directory,
				workspaceIdentity: 'ws:/claim-retry',
			});
			recordReviewerScopeGenerationFile({
				parentSessionID: 'parent',
				taskId: '1.1',
				coderCallID: 'coder-replacement',
				file: 'src/a.ts',
			});
			recordReviewerScopeGenerationFileFingerprint({
				parentSessionID: 'parent',
				taskId: '1.1',
				coderCallID: 'coder-replacement',
				fingerprint: {
					file: 'src/a.ts',
					kind: 'file',
					size: 16,
					hash: 'd'.repeat(64),
				},
			});
			markReviewerScopeGenerationReady({
				parentSessionID: 'parent',
				taskId: '1.1',
				coderCallID: 'coder-replacement',
			});
			claimReviewerScopeGeneration({
				parentSessionID: 'parent',
				taskId: '1.1',
				reviewerCallID: 'reviewer-stale',
			});
			return receiptPath;
		};

		expect(
			await collectReviewerReceiptFromTranscript(
				directory,
				{
					targetAgent: 'reviewer',
					transcript: 'VERDICT: APPROVED\nRISK: LOW\nISSUES: none\nFIXES: none',
					sessionID: 'parent',
					taskId: '1.1',
					reviewerCallID: 'reviewer-stale',
					consumeHandoff: true,
				},
				{ config: resolveAutoReviewConfig({ enabled: true }) },
			),
		).not.toBeNull();
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID: 'parent',
				taskId: '1.1',
				coderCallID: 'coder-stale',
			}),
		).toBeNull();
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID: 'parent',
				taskId: '1.1',
				coderCallID: 'coder-replacement',
			})?.status,
		).toBe('claimed');
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID: 'parent',
				taskId: '1.1',
				coderCallID: 'coder-replacement',
			})?.reviewerCallID,
		).toBe('reviewer-stale');
	});

	test('does not release a generation for a persisted rejected receipt', async () => {
		const { generation, scope } = prepareClaimedReviewerScope({
			coderCallID: 'coder-rejected',
			reviewerCallID: 'reviewer-rejected',
		});
		mockCurrentReviewerScope(scope);

		expect(
			await collectReviewerReceiptFromTranscript(
				directory,
				{
					targetAgent: 'reviewer',
					transcript:
						'VERDICT: REJECTED\nRISK: HIGH\nISSUES:\n- [HIGH] src/a.ts:1 change is unsafe\nFIXES:\n- correct the behavior',
					sessionID: 'parent',
					taskId: '1.1',
					reviewerCallID: 'reviewer-rejected',
					consumeHandoff: true,
				},
				{ config: resolveAutoReviewConfig({ enabled: true }) },
			),
		).not.toBeNull();
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID: 'parent',
				taskId: '1.1',
				coderCallID: generation.coderCallID,
			}),
		).toBeNull();
	});
});
