/**
 * Issue #4193 regression tests — an EMPTY captured Stage B result body is a
 * capture loss, never a content verdict.
 *
 * `ingestBackgroundStageBCompletion` must NOT book `stage_b_failed` when a
 * gate delegation's terminal result carries empty text (field: a 12h34m
 * reviewer corroboration session delivered VERDICT APPROVED in its output,
 * but the delegation terminal's captured text was empty — the completion was
 * still booked as a failure, which deleted the sibling TE PASS receipt and
 * collapsed the workflow to rework_required). The empty capture returns the
 * #2756 skip shape: consumed, `skipped: true`, no transition, no proof
 * cleared, task Stage B eligible. Non-empty text without a parseable
 * structured verdict KEEPS the strict rejection (the protocol obligation
 * stands for captured content).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
	BackgroundDelegationRecord,
	BackgroundWorkspaceSnapshot,
} from '../../../src/background/pending-delegations.js';
import { ingestBackgroundStageBCompletion } from '../../../src/background/stage-b-gates.js';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot.js';
import {
	readTaskEvidence,
	recordGateEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence.js';
import {
	resetSwarmState,
	startAgentSession,
	swarmState,
} from '../../../src/state.js';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const TASK_ID = '1.1';

let directory = '';
let isolatedEnv: ReturnType<typeof createIsolatedTestEnv> | undefined;

function git(...args: string[]): void {
	const result = spawnSync('git', args, {
		cwd: directory,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 5_000,
		maxBuffer: 64 * 1024,
		windowsHide: true,
	});
	if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

function stageBRecord(
	agent: 'reviewer' | 'test_engineer',
	correlation: string,
	workspace: BackgroundWorkspaceSnapshot,
): BackgroundDelegationRecord {
	return {
		schemaVersion: 2,
		correlationId: `${correlation}:correlation`,
		jobId: `${correlation}:job`,
		subagentSessionId: `child-${correlation}`,
		parentSessionId: 'parent-4193',
		callID: correlation,
		normalizedAgent: agent,
		swarmPrefixedAgent: agent,
		planTaskId: TASK_ID,
		evidenceTaskId: TASK_ID,
		status: 'completed',
		createdAt: 1,
		updatedAt: 2,
		completedAt: 2,
		workflowGeneration: 1,
		workspace,
	};
}

async function ingest(
	agent: 'reviewer' | 'test_engineer' | 'docs',
	text: string | undefined,
) {
	return ingestBackgroundStageBCompletion({
		directory,
		record: stageBRecord(
			agent,
			`call-4193-${agent}`,
			captureWorkspaceSnapshot(directory),
		),
		result: {
			text,
			chars: text?.length ?? 0,
			truncated: false,
			digest: `call-4193-${agent}:digest`,
		},
	});
}

/** accepted_mutation (gen 0→1) → stage_a_passed → reviewer_run; proofs are
 * booked per-test so each case can pin its own sibling-preservation shape. */
async function prepareTask(bookReviewerProof: boolean): Promise<void> {
	await transitionTaskWorkflowEvidence(directory, TASK_ID, {
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: `coder:${TASK_ID}`,
	});
	await transitionTaskWorkflowEvidence(directory, TASK_ID, {
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: `stage-a:${TASK_ID}`,
	});
	if (bookReviewerProof) {
		await recordGateEvidence(
			directory,
			TASK_ID,
			'reviewer',
			'seed-4193',
			undefined,
			{
				expectedGeneration: 1,
				transitionId: `seed-reviewer:${TASK_ID}`,
			},
		);
	}
	const session = swarmState.agentSessions.get('parent-4193')!;
	session.taskWorkflowStates.set(TASK_ID, 'reviewer_run');
}

beforeEach(() => {
	isolatedEnv = createIsolatedTestEnv();
	resetSwarmState();
	directory = canonicalMkdtemp('bg-stage-b-empty-4193-');
	fs.mkdirSync(path.join(directory, '.opencode'), { recursive: true });
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	git('init');
	git('config', 'user.email', 'tests@example.com');
	git('config', 'user.name', 'Tests');
	fs.writeFileSync(path.join(directory, 'base.txt'), 'base\n');
	git('add', 'base.txt');
	git('commit', '-m', 'test: issue 4193 fixture');
	startAgentSession('parent-4193', 'architect', directory);
});

afterEach(() => {
	resetSwarmState();
	try {
		fs.rmSync(directory, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 100,
		});
	} catch {
		// best-effort cleanup
	}
	isolatedEnv?.cleanup();
	isolatedEnv = undefined;
});

describe('empty captured Stage B result is a capture loss, not a failure (#4193)', () => {
	test('reviewer empty capture (the field shape): no stage_b_failed, sibling TE proof preserved, skipped flag', async () => {
		await prepareTask(false);
		// Mirror the field: the sibling TE gate already booked its PASS receipt
		// when the reviewer's empty-capture terminal arrives.
		await recordGateEvidence(
			directory,
			TASK_ID,
			'test_engineer',
			'seed-4193-te',
			undefined,
			{
				expectedGeneration: 1,
				transitionId: `seed-te:${TASK_ID}`,
			},
		);

		const outcome = await ingest('reviewer', '');

		expect(outcome.skipped).toBe(true);
		expect(outcome.consumed).toBe(true);
		expect(outcome.ok).toBe(false);
		expect(outcome.skipKind).toBe('capture_loss');
		expect(outcome.reason ?? '').toMatch(/empty captured result/);
		expect(outcome.reason ?? '').toMatch(/chars=0/);
		expect(outcome.reason ?? '').toContain('background reviewer');
		expect(outcome.reason ?? '').toContain(`task ${TASK_ID}`);
		expect(outcome.reason ?? '').toContain('no verdict booked');
		expect((outcome.reason ?? '').length).toBeLessThan(160);
		expect(outcome.reason ?? '').not.toMatch(/no valid structured verdict/);

		const session = swarmState.agentSessions.get('parent-4193')!;
		expect(session.taskWorkflowStates.get(TASK_ID)).toBe('reviewer_run');

		const evidence = await readTaskEvidence(directory, TASK_ID);
		expect(evidence?.workflow?.state).toBe('reviewer_run');
		expect(evidence?.workflow?.lastOutcome).not.toBe('stage_b_failed');
		// The destructive facet: the sibling receipt must survive.
		expect(evidence?.gates?.test_engineer).toBeDefined();
	});

	test('test_engineer empty capture: no stage_b_failed, reviewer proof preserved', async () => {
		await prepareTask(true);

		const outcome = await ingest('test_engineer', '');

		expect(outcome.skipped).toBe(true);
		expect(outcome.consumed).toBe(true);
		expect(outcome.ok).toBe(false);

		const session = swarmState.agentSessions.get('parent-4193')!;
		expect(session.taskWorkflowStates.get(TASK_ID)).toBe('reviewer_run');

		const evidence = await readTaskEvidence(directory, TASK_ID);
		expect(evidence?.workflow?.lastOutcome).not.toBe('stage_b_failed');
		expect(evidence?.gates?.reviewer).toBeDefined();
	});

	test('non-empty text without a structured verdict KEEPS the strict rejection', async () => {
		await prepareTask(true);

		const outcome = await ingest(
			'reviewer',
			'I looked at the code and it seems fine to me.',
		);

		expect(outcome.skipped).toBeUndefined();
		expect(outcome.consumed).toBe(true);
		expect(outcome.ok).toBe(false);
		expect(outcome.reason ?? '').toMatch(/no valid structured verdict/);

		const session = swarmState.agentSessions.get('parent-4193')!;
		expect(session.taskWorkflowStates.get(TASK_ID)).toBe('rework_required');

		const evidence = await readTaskEvidence(directory, TASK_ID);
		expect(evidence?.workflow?.lastOutcome).toBe('stage_b_failed');
		expect(evidence?.gates?.reviewer).toBeUndefined();
	});

	test.each([
		['whitespace-only text', '  \n\t'],
		['undefined text', undefined],
	])('%s takes the capture-loss skip', async (_label, text) => {
		await prepareTask(true);

		const outcome = await ingest('reviewer', text);

		expect(outcome.skipped).toBe(true);
		expect(outcome.skipKind).toBe('capture_loss');
		expect(outcome.consumed).toBe(true);
		expect(outcome.ok).toBe(false);
		expect(outcome.reason ?? '').toContain(`chars=${text?.length ?? 0}`);

		const evidence = await readTaskEvidence(directory, TASK_ID);
		expect(evidence?.workflow?.lastOutcome).not.toBe('stage_b_failed');
		expect(evidence?.gates?.reviewer).toBeDefined();
	});

	test('a non-Stage-B gate-bearing role (docs) with empty text does NOT take the capture-loss skip', async () => {
		await prepareTask(true);

		const outcome = await ingest('docs', '');

		expect(outcome.skipped).toBeUndefined();
		expect(outcome.skipKind).toBeUndefined();
		expect(outcome.reason ?? '').not.toMatch(/capture loss/);
	});
});
