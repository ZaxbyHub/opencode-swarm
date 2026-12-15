/**
 * Shared fixtures for the #4170 current-round completion suites
 * (underscore-prefixed so bun does not treat this as a test file): a git
 * fixture repository, the real reducer seeding the wedge's durable workflow
 * shape, and a background coder record answering round 2.
 */
import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
	BackgroundDelegationRecord,
	BackgroundDelegationResult,
	BackgroundWorkspaceSnapshot,
} from '../../../src/background/pending-delegations';
import { ingestBackgroundStageBCompletion } from '../../../src/background/stage-b-gates';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { resolveAutoReviewConfig } from '../../../src/config/schema';
import { transitionTaskWorkflowEvidence } from '../../../src/gate-evidence';
import {
	captureReviewerScopeFileFingerprint,
	reviewerScopeCaptureToFingerprint,
} from '../../../src/hooks/reviewer-scope-file-fingerprint';
import { canonicalWorkspaceIdentity } from '../../../src/scope/scope-binding';
import {
	getReviewerScopeGenerationForCoderCall,
	recordReviewerScopeGenerationFile,
	recordReviewerScopeGenerationFileFingerprint,
	resetSwarmState,
	startAgentSession,
	startReviewerScopeGeneration,
	swarmState,
} from '../../../src/state';
import { freezeClock } from '../../helpers/test-clock';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const terminalResult: BackgroundDelegationResult = {
	text: 'done',
	chars: 4,
	truncated: false,
	digest: 'result-digest',
};

let directory = '';

/** The fixture repository of the running test (set by setupFixture4170). */
export function fixtureDir(): string {
	return directory;
}

/**
 * Frozen reference (issue #1782 / #4171 CI quality round): the coderRecord
 * helper derives seed record ages from Date.now(); freezing at a fixed
 * instant keeps those ages deterministic and satisfies check:test-clock
 * (same pattern as the #4128 suites, commit 75365fd91).
 */
const FROZEN_NOW = 1_755_000_000_000;
let restoreClock: (() => void) | null = null;

function git(...args: string[]): void {
	const result = spawnSync('git', args, {
		cwd: directory,
		stdio: 'ignore',
		timeout: 5_000,
		windowsHide: true,
	});
	if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed`);
}

export function writeFile(file: string, content: string): void {
	const absolute = path.join(directory, file);
	fs.mkdirSync(path.dirname(absolute), { recursive: true });
	fs.writeFileSync(absolute, content);
}

export function baseline(files: string[]): BackgroundWorkspaceSnapshot {
	for (const file of files)
		writeFile(file, `export const ${path.basename(file, '.ts')} = 1;\n`);
	git('add', ...files);
	git('commit', '-m', 'fixture');
	return captureWorkspaceSnapshot(directory);
}

export function coderRecord(input: {
	callID: string;
	baseline: BackgroundWorkspaceSnapshot;
	declaredFiles: string[];
}): BackgroundDelegationRecord {
	const completedAt = Date.now();
	return {
		schemaVersion: 2,
		correlationId: `child-${input.callID}`,
		jobId: `job-${input.callID}`,
		subagentSessionId: `child-${input.callID}`,
		parentSessionId: 'parent',
		callID: input.callID,
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		planTaskId: '1.1',
		evidenceTaskId: '1.1',
		status: 'completed',
		createdAt: completedAt - 60_000,
		updatedAt: completedAt,
		completedAt,
		taskChangeContext: {
			baseline: input.baseline,
			declaredFiles: input.declaredFiles,
			workflowGeneration: 1,
		},
	};
}

export function startCoder(callID: string, files: string[]): void {
	expect(
		startReviewerScopeGeneration({
			parentSessionID: 'parent',
			taskId: '1.1',
			coderCallID: callID,
			background: true,
			declaredFiles: files,
			captureDirectory: directory,
			workspaceIdentity: canonicalWorkspaceIdentity(directory) ?? 'ws:test',
		}),
	).not.toBeNull();
}

export function route(callID: string, file: string): void {
	expect(
		recordReviewerScopeGenerationFile({
			parentSessionID: 'parent',
			taskId: '1.1',
			coderCallID: callID,
			file,
		}),
	).toBe(true);
}

export function fingerprint(callID: string, file: string): void {
	const captured = captureReviewerScopeFileFingerprint(directory, file);
	expect(captured?.kind).toBe('captured_file');
	const converted = reviewerScopeCaptureToFingerprint(captured);
	expect(converted).not.toBeNull();
	expect(
		recordReviewerScopeGenerationFileFingerprint({
			parentSessionID: 'parent',
			taskId: '1.1',
			coderCallID: callID,
			fingerprint: converted!,
		}),
	).toBe(true);
}

export async function ingest(
	record: BackgroundDelegationRecord,
	receipts: boolean = true,
) {
	return ingestBackgroundStageBCompletion({
		directory,
		record,
		result: terminalResult,
		reviewerReceiptOptions: {
			config: resolveAutoReviewConfig({ enabled: receipts }),
		},
	});
}

export function readWorkflow(): {
	generation: number;
	state: string;
	retryCount: number;
	retryHistory: string[];
	lastOutcome: string;
	lastTransitionId: string;
	openCoderDispatchId?: string;
} {
	return JSON.parse(
		fs.readFileSync(
			path.join(directory, '.swarm', 'evidence', '1.1.json'),
			'utf8',
		),
	).workflow;
}

/** Seed the wedge's exact durable workflow shape through the real reducer:
 * round 1 dispatched → settled (accepted_mutation Gen 0→1) → Stage A passed,
 * then round 2 dispatched (state stays pre_check_passed, tail = round 2's
 * dispatch_attempted). Optionally stops after round 1 or adds a newer
 * round-3 dispatch for the genuinely-late boundary. */
export async function seedWedgeWorkflow(
	tail: 'round-2-dispatch' | 'round-1-passed' | 'newer-round-3-dispatch',
): Promise<void> {
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'dispatch_attempted',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: 'coder:call-r1',
	});
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: 'coder:call-r1',
	});
	await transitionTaskWorkflowEvidence(directory, '1.1', {
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: 'pre-check-tool:r1',
	});
	if (tail === 'round-2-dispatch') {
		await transitionTaskWorkflowEvidence(directory, '1.1', {
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:call-r2',
		});
	}
	if (tail === 'newer-round-3-dispatch') {
		await transitionTaskWorkflowEvidence(directory, '1.1', {
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:call-r2',
		});
		await transitionTaskWorkflowEvidence(directory, '1.1', {
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:call-r3',
		});
	}
}

export function setSessionState(state: string): void {
	const session = swarmState.agentSessions.get('parent');
	expect(session).toBeDefined();
	session!.taskWorkflowStates.set('1.1', state as never);
}

/** Body of every #4170 suite's beforeEach. */
export function setupFixture4170(): void {
	resetSwarmState();
	restoreClock = freezeClock({ fixedNow: FROZEN_NOW });
	directory = canonicalMkdtemp('stage-b-current-round-4170-');
	git('init');
	git('config', 'user.email', 'test@example.com');
	git('config', 'user.name', 'Test');
	fs.appendFileSync(
		path.join(directory, '.git', 'info', 'exclude'),
		'\n.swarm/\n',
	);
	startAgentSession('parent', 'architect', directory);
}

/** Body of every #4170 suite's afterEach. */
export function teardownFixture4170(): void {
	restoreClock?.();
	restoreClock = null;
	resetSwarmState();
	fs.rmSync(directory, { recursive: true, force: true });
}
