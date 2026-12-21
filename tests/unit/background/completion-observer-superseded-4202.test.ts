/**
 * Issue #4202 / #4233 (R3-1, R13-4, R14-4): the completion observer's handling
 * of a coder completion that answers a superseded coder round.
 *
 * Normalization (R3-1): ingestBackgroundStageBCompletion refuses such a
 * completion with `{ok:false, consumed:false, code:'superseded'}`; the
 * observer turns that into a terminal-negative `stale` outcome at ONE point,
 * so the durable record ends `consumed` with outcome `stale`, the step is
 * acked, nothing is charged, and a replay takes the non-success closeout.
 *
 * Failed-terminal booking (R13-4): a round A that ends `error` or `cancelled`
 * after round B superseded it books its terminal with an explicit
 * `settlesCoderDispatchId`; the reducer fences the booking (logged as
 * "fenced") and charges nothing, and B stays settleable.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	type DurableIngestionOutcome,
	findByCorrelationId,
	readDurableIngestionOutcome,
	recordDelegationIngestionResult,
	recordPendingDelegation,
} from '../../../src/background/pending-delegations';
import {
	type BackgroundWorkspaceSnapshot,
	captureWorkspaceSnapshot,
} from '../../../src/background/workspace-snapshot';
import { loadContextMap } from '../../../src/context-map/persistence';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { transitionTaskWorkflowEvidence } from '../../../src/gate-evidence';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import * as logger from '../../../src/utils/logger';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

let directory = '';
let cleanup = (): void => {};
let snapshot: BackgroundWorkspaceSnapshot;

function git(...args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		stdio: 'ignore',
		timeout: 20_000,
		windowsHide: true,
	});
	if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed`);
}

function rawWorkflow(): Record<string, unknown> & {
	retryCount: number;
	generation: number;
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

/** Round 1 settled + Stage A passed (Gen 1); round A dispatched, then round B. */
async function seedSupersededRound(): Promise<void> {
	const step = (event: Parameters<typeof transitionTaskWorkflowEvidence>[2]) =>
		transitionTaskWorkflowEvidence(directory, '1.1', event);
	await step({
		type: 'dispatch_attempted',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: 'coder:call-r1',
	});
	await step({
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: 'coder:call-r1',
	});
	await step({
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: 'pre-check-tool:r1',
	});
	for (const call of ['call-a', 'call-b']) {
		await step({
			type: 'dispatch_attempted',
			agentType: 'coder',
			expectedGeneration: 1,
			transitionId: `coder:${call}`,
		});
	}
}

/** A background coder record launched at workflow generation 1 (R14-4). */
async function recordCoder(name: 'a' | 'b'): Promise<string> {
	const correlationId = `child-${name}`;
	await recordPendingDelegation(directory, {
		correlationId,
		jobId: `job-${name}`,
		subagentSessionId: correlationId,
		parentSessionId: 'parent',
		callID: `call-${name}`,
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		planTaskId: '1.1',
		evidenceTaskId: '1.1',
		workspace: snapshot,
		taskChangeContext: {
			declaredFiles: ['src/feature.ts'],
			baseline: snapshot,
			workflowGeneration: 1,
		},
	});
	return correlationId;
}

function terminalEvent(
	correlationId: string,
	state: 'completed' | 'error' | 'cancelled',
) {
	const body =
		state === 'completed'
			? '<task_result>coder finished</task_result>'
			: `<task_error>${state === 'error' ? 'coder crashed' : 'cancelled by user'}</task_error>`;
	return {
		event: {
			type: 'message.part.updated',
			properties: {
				part: {
					type: 'text',
					synthetic: true,
					sessionID: 'parent',
					text: `<task id="${correlationId}" state="${state}">\n${body}\n</task>`,
				},
			},
		},
	};
}

/** Real durable commit, then a one-shot crash before any closeout effect. */
function crashingCommitSeam() {
	let crashed = false;
	const seam = async (
		dir: string,
		correlationId: string,
		claimToken: string,
		success: boolean,
		options?: { now?: number; outcome?: DurableIngestionOutcome },
	) => {
		const committed = await recordDelegationIngestionResult(
			dir,
			correlationId,
			claimToken,
			success,
			options,
		);
		if (committed && !crashed) {
			crashed = true;
			throw new Error('injected crash after durable ingestion commit');
		}
		return committed;
	};
	return seam as typeof recordDelegationIngestionResult;
}

beforeEach(() => {
	resetSwarmState();
	resetStartupLedgerCheck();
	const safe = createSafeTestDir('bg-superseded-4202-');
	directory = safe.dir;
	cleanup = safe.cleanup;
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	git('init');
	git('config', 'user.email', 'tests@example.com');
	git('config', 'user.name', 'Tests');
	git('config', 'commit.gpgsign', 'false');
	git('config', 'core.autocrlf', 'false');
	fs.writeFileSync(path.join(directory, 'base.txt'), 'base\n');
	git('add', 'base.txt');
	git('commit', '-m', 'seed');
	fs.appendFileSync(
		path.join(directory, '.git', 'info', 'exclude'),
		'\n.swarm/\n',
	);
	const session = ensureAgentSession('parent', 'architect', directory);
	session.currentTaskId = '1.1';
	session.lastCoderDelegationTaskId = '1.1';
	snapshot = captureWorkspaceSnapshot(directory);
});

afterEach(() => {
	mock.restore();
	resetSwarmState();
	resetStartupLedgerCheck();
	closeAllProjectDbs();
	cleanup();
});

describe('a superseded coder completion through the observer (R3-1)', () => {
	test('the record ends consumed/stale, the steps are acked, and nothing is charged', async () => {
		await seedSupersededRound();
		const correlationId = await recordCoder('a');
		const before = rawWorkflow();
		expect(before.supersededCoderDispatchIds).toEqual(['coder:call-a']);
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: true },
		});

		await observer.event(terminalEvent(correlationId, 'completed'));

		const record = findByCorrelationId(directory, correlationId);
		expect(record?.status).toBe('consumed');
		expect(record?.ingestion?.state).toBe('consumed');
		expect(record?.ingestion?.outcome).toBe('stale');
		expect(readDurableIngestionOutcome(record!).kind).toBe('stale');
		expect(record?.ingestion?.lastReason).toContain(
			'replaced coder dispatch coder:call-a',
		);
		expect(record?.closeout?.steps.ingestion_commit?.state).toBe('completed');
		expect(record?.closeout?.steps.parent_advisory?.state).toBe('completed');
		expect(record?.closeout?.steps.context_map?.state).toBe('completed');
		expect(record?.advisoryInbox?.message).toContain('stale');
		// No success summary, and the durable workflow is byte-identical.
		expect(loadContextMap(directory)?.task_history['1.1']).toBeUndefined();
		expect(rawWorkflow()).toEqual(before);
		expect(rawWorkflow().retryCount).toBe(0);
	});

	test('a forced replay of the stale record routes to the non-success closeout and charges nothing', async () => {
		await seedSupersededRound();
		const correlationId = await recordCoder('a');
		const before = rawWorkflow();
		// Crash right after the durable commit: no closeout effect has run.
		const crashing = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: true },
			recordIngestionResult: crashingCommitSeam(),
		});
		await crashing.event(terminalEvent(correlationId, 'completed'));
		const committed = findByCorrelationId(directory, correlationId);
		expect(committed?.status).toBe('consumed');
		expect(committed?.ingestion?.outcome).toBe('stale');
		expect(committed?.advisoryInbox).toBeUndefined();

		// Restart: a fresh observer replays the same terminal.
		const replay = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: true },
		});
		await replay.event(terminalEvent(correlationId, 'completed'));

		const record = findByCorrelationId(directory, correlationId);
		expect(record?.status).toBe('consumed');
		expect(record?.ingestion?.outcome).toBe('stale');
		expect(record?.advisoryInbox?.message).toContain(
			'stale (durable semantic outcome preserved across replay)',
		);
		expect(record?.closeout?.steps.context_map?.state).toBe('completed');
		expect(loadContextMap(directory)?.task_history['1.1']).toBeUndefined();
		expect(rawWorkflow()).toEqual(before);
	});

	test('control: the open round B completes normally with outcome accepted and clears the open round', async () => {
		await seedSupersededRound();
		const correlationId = await recordCoder('b');
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});

		await observer.event(terminalEvent(correlationId, 'completed'));

		const record = findByCorrelationId(directory, correlationId);
		expect(record?.status).toBe('consumed');
		expect(record?.ingestion?.outcome).toBe('accepted');
		expect(rawWorkflow().retryCount).toBe(1);
		expect(rawWorkflow().openCoderDispatchId).toBeUndefined();
	});
});

describe('R13-4: a superseded round A ending in a failed terminal is fenced', () => {
	for (const state of ['error', 'cancelled'] as const) {
		test(`${state} terminal: no retry charge, no provenance, no key, logged as fenced, B stays settleable`, async () => {
			await seedSupersededRound();
			const correlationA = await recordCoder('a');
			const correlationB = await recordCoder('b');
			const before = rawWorkflow();
			expect(before.openCoderDispatchId).toBe('coder:call-b');
			const warn = spyOn(logger, 'warn').mockImplementation(() => {});
			const observer = createBackgroundCompletionObserver({
				config: { enabled: true },
				directory,
			});

			await observer.event(terminalEvent(correlationA, state));

			const after = rawWorkflow();
			expect(after.retryCount).toBe(before.retryCount);
			expect(after.retryProvenance).toEqual(before.retryProvenance);
			expect(after.settledTransitionKeys).toEqual(before.settledTransitionKeys);
			expect(after.lastTransitionId).not.toMatch(/^background-coder-terminal:/);
			expect(after).toEqual(before);
			const messages = warn.mock.calls.map((call) => String(call[0]));
			expect(
				messages.some(
					(m) =>
						m.includes('fenced') &&
						m.includes('TASK_WORKFLOW_ROUND_SUPERSEDED'),
				),
			).toBe(true);
			expect(messages.some((m) => m.includes('has no launch generation'))).toBe(
				false,
			);
			expect(findByCorrelationId(directory, correlationA)?.status).toBe(state);

			// Round B is still the open round and still settles.
			const settled = createBackgroundCompletionObserver({
				config: { enabled: true },
				directory,
			});
			await settled.event(terminalEvent(correlationB, 'completed'));
			expect(
				findByCorrelationId(directory, correlationB)?.ingestion?.outcome,
			).toBe('accepted');
			expect(rawWorkflow().retryCount).toBe(1);
			expect(rawWorkflow().openCoderDispatchId).toBeUndefined();
		});
	}

	test('control: a failed terminal of the OPEN round B is booked and charged (the fence is specific to superseded rounds)', async () => {
		await seedSupersededRound();
		await recordCoder('a');
		const correlationB = await recordCoder('b');
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
		});

		await observer.event(terminalEvent(correlationB, 'error'));

		const after = rawWorkflow();
		expect(after.retryCount).toBe(1);
		expect(after.lastTransitionId).toMatch(/^background-coder-terminal:/);
		expect(after.retryProvenance).toHaveLength(1);
		expect(after.openCoderDispatchId).toBeUndefined();
	});
});
