/**
 * #4170: the background coder completion of the CURRENT round must not be
 * refused as "late" when the task already passed Stage A in a prior round.
 *
 * Live shape (2026-12-13, task 3.24 round 2): round 1 dispatched, settled,
 * and passed Stage A (state pre_check_passed, Gen 1). Round 2 was dispatched
 * (dispatch_attempted leaves the state at pre_check_passed), the coder
 * finished with a CLEAN completed terminal and real in-scope work — and the
 * completion was refused as "late" because pre_check_passed is not in the
 * admissible state set. The settlement deferred for twelve minutes while
 * pre_check_batch failed against the unsettled mutation (stage_a_failed →
 * rework_required + retry exhaustion → escalation ladder → user escalation);
 * the deferred settlement only landed because the wedge's own damage had
 * collapsed the state to rework_required in the meantime.
 *
 * Pins: the admission itself (the completion answers the workflow's own last
 * transition — this record's dispatch), and three boundaries — a genuinely
 * late completion (the workflow tail is a NEWER round's dispatch) keeps the
 * refusal, a non-dispatch tail keeps the refusal, and the pre-existing
 * rework_required admission is unchanged. A tail that already settled this
 * call (same transition id, a settlement outcome) is not the live dispatch
 * and keeps the refusal; a retry of this record's own settlement is answered
 * as already applied.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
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

function writeFile(file: string, content: string): void {
	const absolute = path.join(directory, file);
	fs.mkdirSync(path.dirname(absolute), { recursive: true });
	fs.writeFileSync(absolute, content);
}

function baseline(files: string[]): BackgroundWorkspaceSnapshot {
	for (const file of files)
		writeFile(file, `export const ${path.basename(file, '.ts')} = 1;\n`);
	git('add', ...files);
	git('commit', '-m', 'fixture');
	return captureWorkspaceSnapshot(directory);
}

function coderRecord(input: {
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

function startCoder(callID: string, files: string[]): void {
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

function route(callID: string, file: string): void {
	expect(
		recordReviewerScopeGenerationFile({
			parentSessionID: 'parent',
			taskId: '1.1',
			coderCallID: callID,
			file,
		}),
	).toBe(true);
}

function fingerprint(callID: string, file: string): void {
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

async function ingest(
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

function readWorkflow(): {
	generation: number;
	state: string;
	lastOutcome: string;
	lastTransitionId: string;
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
async function seedWedgeWorkflow(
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

function setSessionState(state: string): void {
	const session = swarmState.agentSessions.get('parent');
	expect(session).toBeDefined();
	session!.taskWorkflowStates.set('1.1', state as never);
}

beforeEach(() => {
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
});

afterEach(() => {
	restoreClock?.();
	restoreClock = null;
	resetSwarmState();
	fs.rmSync(directory, { recursive: true, force: true });
});

describe('background coder completion of the current round (#4170)', () => {
	test('settles a clean round-2 completion on a Stage-A-passed task instead of refusing it as late', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		startCoder('call-r2', ['src/a.ts']);
		route('call-r2', 'src/a.ts');
		writeFile('src/a.ts', 'export const a = 2;\n');
		fingerprint('call-r2', 'src/a.ts');

		const result = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		// The completion answers the workflow's own last transition (round 2's
		// dispatch) — it must settle, not defer.
		expect(result).toEqual({ ok: true, consumed: true });
		expect(
			getReviewerScopeGenerationForCoderCall({
				parentSessionID: 'parent',
				coderCallID: 'call-r2',
			})?.status,
		).toBe('ready');
		const evidence = JSON.parse(
			fs.readFileSync(
				path.join(directory, '.swarm', 'evidence', '1.1.json'),
				'utf8',
			),
		);
		expect(evidence.workflow.generation).toBe(2);
		expect(evidence.workflow.state).toBe('coder_delegated');
		expect(evidence.workflow.lastOutcome).toBe('accepted_mutation');
	});

	test('keeps the late refusal when a NEWER round already superseded this record', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('newer-round-3-dispatch');
		setSessionState('pre_check_passed');
		startCoder('call-r2', ['src/a.ts']);
		route('call-r2', 'src/a.ts');
		writeFile('src/a.ts', 'export const a = 2;\n');
		fingerprint('call-r2', 'src/a.ts');

		const result = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		// The workflow's tail is round 3's dispatch — round 2's completion is
		// genuinely late and the refusal stands.
		expect(result.ok).toBe(false);
		expect(result.consumed).toBe(false);
		expect(result.reason ?? '').toContain('late');
	});

	test('keeps the late refusal when the workflow tail is not a dispatch at all', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-1-passed');
		setSessionState('pre_check_passed');
		startCoder('call-r2', ['src/a.ts']);
		route('call-r2', 'src/a.ts');
		writeFile('src/a.ts', 'export const a = 2;\n');
		fingerprint('call-r2', 'src/a.ts');

		const result = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		// The tail is round 1's stage_a_passed — this completion answers no
		// live dispatch and stays late.
		expect(result.ok).toBe(false);
		expect(result.consumed).toBe(false);
		expect(result.reason ?? '').toContain('late');
	});

	test('rework_required admission is unchanged (pre-existing allowance)', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('newer-round-3-dispatch');
		setSessionState('rework_required');
		startCoder('call-r2', ['src/a.ts']);
		route('call-r2', 'src/a.ts');
		writeFile('src/a.ts', 'export const a = 2;\n');
		fingerprint('call-r2', 'src/a.ts');

		const result = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		// rework_required was always admissible — even without the
		// current-round predicate.
		expect(result).toEqual({ ok: true, consumed: true });
	});

	test('keeps the late refusal when the same call already settled in the foreground', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		await transitionTaskWorkflowEvidence(directory, '1.1', {
			type: 'dispatch_no_mutation',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: 'coder:call-r2',
		});
		setSessionState('pre_check_passed');
		startCoder('call-r2', ['src/a.ts']);
		route('call-r2', 'src/a.ts');
		writeFile('src/a.ts', 'export const a = 2;\n');
		fingerprint('call-r2', 'src/a.ts');

		const result = await ingest(
			coderRecord({
				callID: 'call-r2',
				baseline: snapshot,
				declaredFiles: ['src/a.ts'],
			}),
		);

		// The tail carries this call's id but is already a settlement, not the
		// live dispatch: admitting it would settle the call a second time and
		// discard the Stage A pass.
		expect(result.ok).toBe(false);
		expect(result.consumed).toBe(false);
		expect(result.reason ?? '').toContain('late');
		const workflow = readWorkflow();
		expect(workflow.generation).toBe(1);
		expect(workflow.lastOutcome).toBe('dispatch_no_mutation');
	});

	test('a retry of an admitted no-mutation settlement is consumed as already applied', async () => {
		const snapshot = baseline(['src/a.ts']);
		await seedWedgeWorkflow('round-2-dispatch');
		setSessionState('pre_check_passed');
		const record = coderRecord({
			callID: 'call-r2',
			baseline: snapshot,
			declaredFiles: ['src/a.ts'],
		});

		const first = await ingest(record, false);
		expect(first).toEqual({ ok: true, consumed: true });
		const settled = readWorkflow();
		expect(settled.lastOutcome).toBe('dispatch_no_mutation');
		expect(settled.lastTransitionId).toBe('background-coder:child-call-r2');

		// The workflow tail moved off the dispatch, so without the
		// already-applied answer the retry would be refused as late and the
		// applied settlement would stay unconsumed.
		const retry = await ingest(record, false);
		expect(retry).toEqual({ ok: true, consumed: true });
		expect(readWorkflow()).toEqual(settled);
	});
});
