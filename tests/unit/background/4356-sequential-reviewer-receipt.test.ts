/**
 * Issue #4356: a durable first background reviewer result must not erase the
 * unchanged coder generation before a distinct second reviewer call can claim
 * and record its own receipt.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	findByCorrelationId,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import {
	captureWorkspaceSnapshot,
	changedFilesSinceSnapshot,
	_internals as workspaceSnapshotInternals,
} from '../../../src/background/workspace-snapshot';
import { resolveAutoReviewConfig } from '../../../src/config/schema';
import {
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { readAllReceipts } from '../../../src/hooks/review-receipt';
import {
	captureReviewerScopeFileFingerprint,
	reviewerScopeCaptureToFingerprint,
} from '../../../src/hooks/reviewer-scope-file-fingerprint';
import { beginApprovedReviewerScopeLifecycle } from '../../../src/hooks/reviewer-scope-lifecycle';
import { canonicalWorkspaceIdentity } from '../../../src/scope/scope-binding';
import {
	getAgentSession,
	getReviewerScopeGenerationForCoderCall,
	recordReviewerScopeGenerationFile,
	recordReviewerScopeGenerationFileFingerprint,
	resetSwarmState,
	startAgentSession,
	startReviewerScopeGeneration,
} from '../../../src/state';
import { installActiveScopeBinding } from '../../helpers/active-scope-binding';

function makeTempProject(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-4356-reviewer-'));
	const real = fs.realpathSync(dir);
	fs.mkdirSync(path.join(real, '.swarm'), { recursive: true });
	return real;
}

function runGit(directory: string, ...args: string[]): void {
	const result = spawnSync('git', args, {
		cwd: directory,
		stdio: 'ignore',
		timeout: 5_000,
		windowsHide: true,
	});
	if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed`);
}

function syntheticPartEvent(text: string) {
	return {
		event: {
			type: 'message.part.updated',
			properties: {
				part: {
					type: 'text',
					text,
					synthetic: true,
					sessionID: 'parent_session',
				},
			},
		},
	};
}

function reviewerArgs(prompt: string) {
	return {
		subagent_type: 'reviewer',
		background: true,
		prompt,
	};
}

let testDirectory = '';

async function beginReviewer(
	callID: string,
	args: ReturnType<typeof reviewerArgs>,
) {
	return beginApprovedReviewerScopeLifecycle({
		directory: testDirectory,
		tool: 'Task',
		args,
		parentSessionID: 'parent_session',
		callID,
	});
}

async function recordAndCompleteReviewer(
	observer: ReturnType<typeof createBackgroundCompletionObserver>,
	input: {
		callID: string;
		sessionID: string;
		args: ReturnType<typeof reviewerArgs>;
	},
) {
	await recordPendingDelegation(testDirectory, {
		correlationId: input.sessionID,
		jobId: `job_${input.sessionID}`,
		subagentSessionId: input.sessionID,
		parentSessionId: 'parent_session',
		callID: input.callID,
		normalizedAgent: 'reviewer',
		swarmPrefixedAgent: 'reviewer',
		planTaskId: '1.1',
		evidenceTaskId: '1.1',
		workflowGeneration: 1,
		prompt: {
			text: input.args.prompt,
			chars: input.args.prompt.length,
			truncated: false,
			digest: `${input.callID}-prompt`,
		},
		workspace: captureWorkspaceSnapshot(testDirectory),
	});
	const event = syntheticPartEvent(
		`<task id="${input.sessionID}" state="completed">\n` +
			'<task_result>[REVIEWED] | 1.1 | APPROVED | no issues\n' +
			'VERDICT: APPROVED\nRISK: LOW\nISSUES: none\nFIXES: none</task_result>\n' +
			'</task>',
	);
	await observer.event(event);
	return event;
}

const realSpawnSync = workspaceSnapshotInternals.spawnSync;

beforeEach(() => {
	resetSwarmState();
	workspaceSnapshotInternals.spawnSync = realSpawnSync;
	testDirectory = makeTempProject();
});

afterEach(() => {
	workspaceSnapshotInternals.spawnSync = realSpawnSync;
	resetSwarmState();
	fs.rmSync(testDirectory, { recursive: true, force: true });
});

async function prepareReadyBackgroundCoder() {
	fs.mkdirSync(path.join(testDirectory, 'src'), { recursive: true });
	fs.writeFileSync(
		path.join(testDirectory, 'src/a.ts'),
		'export const value = 1;\n',
	);
	runGit(testDirectory, 'init');
	runGit(testDirectory, 'config', 'user.email', 'test@example.com');
	runGit(testDirectory, 'config', 'user.name', 'Test');
	runGit(testDirectory, 'add', 'src/a.ts');
	runGit(testDirectory, 'commit', '-m', 'fixture');
	startAgentSession('parent_session', 'architect', testDirectory);
	getAgentSession('parent_session')!.currentTaskId = '1.1';
	startAgentSession('coder_child', 'coder', testDirectory);
	installActiveScopeBinding({
		directory: testDirectory,
		childSessionId: 'coder_child',
		parentSessionId: 'parent_session',
		dispatchCallId: 'coder-bg-call',
		taskId: '1.1',
		files: ['src/a.ts'],
	});
	const coderArgs = {
		subagent_type: 'coder',
		background: true,
		prompt: 'TASK: 1.1\nImplement the task.',
	};
	expect(
		await beginApprovedReviewerScopeLifecycle({
			directory: testDirectory,
			tool: 'Task',
			args: coderArgs,
			parentSessionID: 'parent_session',
			callID: 'coder-bg-call',
		}),
	).toBe('coder_started');
	fs.appendFileSync(
		path.join(testDirectory, '.git/info/exclude'),
		'\n.swarm/\n',
	);
	const baseline = captureWorkspaceSnapshot(testDirectory);
	await recordPendingDelegation(testDirectory, {
		correlationId: 'ses_coder_bg',
		jobId: 'job_coder_bg',
		subagentSessionId: 'ses_coder_bg',
		parentSessionId: 'parent_session',
		callID: 'coder-bg-call',
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		planTaskId: '1.1',
		evidenceTaskId: '1.1',
		taskChangeContext: { baseline, declaredFiles: ['src/a.ts'] },
	});
	expect(
		recordReviewerScopeGenerationFile({
			parentSessionID: 'parent_session',
			taskId: '1.1',
			coderCallID: 'coder-bg-call',
			file: 'src/a.ts',
		}),
	).toBe(true);
	fs.writeFileSync(
		path.join(testDirectory, 'src/a.ts'),
		'export const value = 2;\n',
	);
	const fingerprint = captureReviewerScopeFileFingerprint(
		testDirectory,
		'src/a.ts',
	);
	expect(fingerprint?.kind).toBe('captured_file');
	expect(
		recordReviewerScopeGenerationFileFingerprint({
			parentSessionID: 'parent_session',
			taskId: '1.1',
			coderCallID: 'coder-bg-call',
			fingerprint: reviewerScopeCaptureToFingerprint(fingerprint)!,
		}),
	).toBe(true);
	expect(changedFilesSinceSnapshot(testDirectory, baseline)).toEqual([
		'src/a.ts',
	]);
	const observer = createBackgroundCompletionObserver({
		config: { enabled: true },
		directory: testDirectory,
		reviewerReceiptOptions: {
			config: resolveAutoReviewConfig({ enabled: true }),
		},
	});
	await observer.event(
		syntheticPartEvent(
			'<task id="ses_coder_bg" state="completed">\n<task_result>done</task_result>\n</task>',
		),
	);
	expect(findByCorrelationId(testDirectory, 'ses_coder_bg')?.status).toBe(
		'consumed',
	);
	const generation = getReviewerScopeGenerationForCoderCall({
		parentSessionID: 'parent_session',
		coderCallID: 'coder-bg-call',
	});
	expect(generation?.status).toBe('ready');
	await transitionTaskWorkflowEvidence(testDirectory, '1.1', {
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: 'reviewer-second-pass-stage-a',
	});
	return { observer, generation: generation! };
}

async function settleFirstReviewer(
	observer: ReturnType<typeof createBackgroundCompletionObserver>,
	callID: string,
	sessionID: string,
) {
	const args = reviewerArgs('TASK: 1.1\nGeneral background review.');
	expect(await beginReviewer(callID, args)).toBe('reviewer_claimed');
	const event = await recordAndCompleteReviewer(observer, {
		callID,
		sessionID,
		args,
	});
	return { args, event };
}

describe('issue #4356 sequential background reviewer receipts', () => {
	it('allows a distinct second reviewer claim for the same unchanged coder generation', async () => {
		const { observer, generation } = await prepareReadyBackgroundCoder();
		const firstCallID = 'reviewer-bg-call-1';
		const firstArgs = reviewerArgs('TASK: 1.1\nGeneral background review.');
		expect(await beginReviewer(firstCallID, firstArgs)).toBe(
			'reviewer_claimed',
		);
		await recordAndCompleteReviewer(observer, {
			callID: firstCallID,
			sessionID: 'ses_reviewer_bg_1',
			args: firstArgs,
		});
		expect(
			findByCorrelationId(testDirectory, 'ses_reviewer_bg_1')?.status,
		).toBe('consumed');
		const firstReceipts = await readAllReceipts(testDirectory);
		expect(firstReceipts).toHaveLength(1);
		expect(firstReceipts[0]?.verdict).toBe('approved');
		expect(
			(await readTaskEvidence(testDirectory, '1.1'))?.gates.reviewer?.agent,
		).toBe('reviewer');

		const secondCallID = 'reviewer-bg-call-2';
		const secondArgs = reviewerArgs('TASK: 1.1\nSecond independent review.');
		await expect(beginReviewer(secondCallID, secondArgs)).resolves.toBe(
			'reviewer_claimed',
		);

		const claimedGeneration = getReviewerScopeGenerationForCoderCall({
			parentSessionID: 'parent_session',
			coderCallID: 'coder-bg-call',
		});
		expect(claimedGeneration).toMatchObject({
			generation: generation.generation,
			status: 'claimed',
			reviewerCallID: secondCallID,
		});
		await recordAndCompleteReviewer(observer, {
			callID: secondCallID,
			sessionID: 'ses_reviewer_bg_2',
			args: secondArgs,
		});
		expect(
			findByCorrelationId(testDirectory, 'ses_reviewer_bg_2')?.status,
		).toBe('consumed');

		const receipts = await readAllReceipts(testDirectory);
		expect(receipts).toHaveLength(2);
		expect(receipts.every((receipt) => receipt.verdict === 'approved')).toBe(
			true,
		);
		expect(new Set(receipts.map((receipt) => receipt.id)).size).toBe(2);
		expect(
			new Set(receipts.map((receipt) => receipt.scope_fingerprint.hash)).size,
		).toBe(1);
	});

	it('preserves denial: active and replayed reviewer calls cannot add another receipt', async () => {
		const { observer } = await prepareReadyBackgroundCoder();
		const firstCallID = 'reviewer-replay-call-1';
		const firstArgs = reviewerArgs('TASK: 1.1\nGeneral background review.');
		expect(await beginReviewer(firstCallID, firstArgs)).toBe(
			'reviewer_claimed',
		);
		await expect(
			beginReviewer(
				'reviewer-overlap-call',
				reviewerArgs('TASK: 1.1\nOverlapping review.'),
			),
		).rejects.toThrow(/REVIEWER_SCOPE_STALE/);
		const firstEvent = await recordAndCompleteReviewer(observer, {
			callID: firstCallID,
			sessionID: 'ses_reviewer_replay_1',
			args: firstArgs,
		});
		expect(await readAllReceipts(testDirectory)).toHaveLength(1);
		await observer.event(firstEvent);
		expect(
			findByCorrelationId(testDirectory, 'ses_reviewer_replay_1')?.status,
		).toBe('consumed');
		expect(await readAllReceipts(testDirectory)).toHaveLength(1);
		await expect(beginReviewer(firstCallID, firstArgs)).rejects.toThrow();
	});

	it('preserves denial: a fresh reviewer stays blocked after scoped byte drift', async () => {
		const { observer } = await prepareReadyBackgroundCoder();
		await settleFirstReviewer(
			observer,
			'reviewer-drift-call-1',
			'ses_reviewer_drift_1',
		);
		fs.writeFileSync(
			path.join(testDirectory, 'src/a.ts'),
			'changed after receipt;\n',
		);
		await expect(
			beginReviewer(
				'reviewer-drift-call-2',
				reviewerArgs('TASK: 1.1\nSecond independent review.'),
			),
		).rejects.toThrow(/REVIEWER_SCOPE_STALE/);
		expect(await readAllReceipts(testDirectory)).toHaveLength(1);
	});

	it('preserves denial: a replacement coder call supersedes the first generation', async () => {
		const { observer, generation } = await prepareReadyBackgroundCoder();
		await settleFirstReviewer(
			observer,
			'reviewer-supersede-call-1',
			'ses_reviewer_supersede_1',
		);
		const replacement = startReviewerScopeGeneration({
			parentSessionID: 'parent_session',
			taskId: '1.1',
			coderCallID: 'coder-replacement-call',
			background: true,
			declaredFiles: ['src/a.ts'],
			captureDirectory: testDirectory,
			workspaceIdentity: canonicalWorkspaceIdentity(testDirectory) ?? 'ws:test',
		});
		expect(replacement?.generation).toBe(generation.generation + 1);
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID: 'parent_session',
				coderCallID: 'coder-bg-call',
			}),
		).toBeNull();
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID: 'parent_session',
				coderCallID: 'coder-replacement-call',
			})?.status,
		).toBe('collecting');
		await expect(
			beginReviewer(
				'reviewer-supersede-call-2',
				reviewerArgs('TASK: 1.1\nSecond independent review.'),
			),
		).rejects.toThrow(/REVIEWER_ATTRIBUTION_EMPTY/);
		expect(await readAllReceipts(testDirectory)).toHaveLength(1);
	});
});
