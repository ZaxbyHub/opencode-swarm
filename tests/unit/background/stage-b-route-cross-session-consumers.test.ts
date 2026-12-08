/**
 * Session-bound consumers of the task-scoped Stage-B route chain (PR #4086
 * review F-1 / F-2).
 *
 * The requirements chain is task-scoped and accumulates route bindings from
 * every parent session that dispatched the task (session-continuation heads).
 * Every consumer that feeds those rows into the session-bound route predicate
 * must scope them to its own parent session, otherwise an OLD head's rows
 * fail the CURRENT head with ROUTE_RECEIPT_SESSION_MISMATCH (or an OLD-only
 * identity fails it as unlisted):
 *
 * - foreground settlement (delegation-gate tool.execute.after): the verdict
 *   was dropped as route_blocked when the old head left a sibling-role row;
 * - the background advancement barrier (resolveStageBBarrierRouteEvidence)
 *   and the completion guard (checkReviewerGate's route check) withheld
 *   tests_run / completion while an old-head identity was not re-settled.
 *
 * Session scoping also hides a LATER head's rows from an older head, so each
 * of those consumers carries the supersession fence: a head whose route a
 * later head has claimed and settled may not settle or complete on its own
 * session-scoped evidence.
 *
 * Env isolation: createIsolatedTestEnv redirects the hive/app-data roots the
 * route-receipt MAC secret lives under.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackgroundDelegationRecord } from '../../../src/background/pending-delegations';
import { ingestBackgroundStageBCompletion } from '../../../src/background/stage-b-gates';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import type { PluginConfig } from '../../../src/config';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { readTaskGateRequirementsReceiptsSync } from '../../../src/evidence/task-gate-requirements';
import {
	readTaskEvidence,
	recordGateEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import {
	buildReviewRouteReceipt,
	persistReviewRouteReceipt,
	type ReviewRouteEvidence,
} from '../../../src/review/routing-enforcement';
import {
	getTaskState,
	recordModifiedFilesForTask,
	resetSwarmState,
	swarmState,
} from '../../../src/state';
import {
	checkReviewerGate,
	recoverTaskStateFromDelegations,
} from '../../../src/tools/update-task-status';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';
import { ensureSessionDrained } from '../hooks/_session-rehydration-drain';

const TASK = '1.1';
const OLD_HEAD = 'parent-old-head';
const CURRENT_HEAD = 'parent-current-head';
// The old head claimed the route long before the current head: an explicit
// old createdAt keeps the claim order deterministic against the current
// head's dispatch-time receipt (createdAt = now).
const OLD_CLAIM = '2026-01-01T00:00:00.000Z';
const CURRENT_CLAIM = '2026-06-01T00:00:00.000Z';
const LATER_CLAIM = '2100-01-01T00:00:00.000Z';

let directory = '';
let isolatedEnv: ReturnType<typeof createIsolatedTestEnv> | undefined;

beforeEach(async () => {
	isolatedEnv = createIsolatedTestEnv();
	resetSwarmState();
	directory = canonicalMkdtemp('stage-b-cross-session-consumers-');
	fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
	fs.mkdirSync(path.join(directory, '.opencode'), { recursive: true });
	// A plan entry so session rehydration restores the task's live state.
	fs.writeFileSync(
		path.join(directory, '.swarm', 'plan.json'),
		JSON.stringify({
			schema_version: '1.0.0',
			title: 'cross-session consumers',
			swarm: 'test',
			current_phase: 1,
			phases: [
				{
					id: 1,
					name: 'Implementation',
					status: 'in_progress',
					tasks: [
						{
							id: TASK,
							phase: 1,
							status: 'pending',
							size: 'small',
							description: 'Exercise the gate',
							depends: [],
							files_touched: ['src/1-1.ts'],
						},
					],
				},
			],
		}),
	);
	await transitionTaskWorkflowEvidence(directory, TASK, {
		type: 'accepted_mutation',
		agentType: 'coder',
		expectedGeneration: 0,
		transitionId: 'consumers-coder',
	});
	await transitionTaskWorkflowEvidence(directory, TASK, {
		type: 'stage_a_passed',
		expectedGeneration: 1,
		transitionId: 'consumers-stage-a',
	});
});

afterEach(() => {
	resetSwarmState();
	closeAllProjectDbs();
	removeTreeWithRetry(directory);
	isolatedEnv?.cleanup();
	isolatedEnv = undefined;
});

function binding(
	role: 'reviewer' | 'test_engineer',
	index: number,
	sessionId: string,
	callId: string,
): ReviewRouteEvidence {
	const identity = `${TASK}:${role}:${index}`;
	return {
		role,
		identity,
		sessionId,
		taskId: TASK,
		slotId: identity,
		callId,
		childSessionId: `child-${callId}`,
		generation: 1,
	};
}

async function persistReceipt(
	sessionId: string,
	reviewers: number,
	createdAt: string,
): Promise<void> {
	await persistReviewRouteReceipt({
		projectRoot: directory,
		receipt: buildReviewRouteReceipt({
			sessionId,
			taskId: TASK,
			complexity: reviewers > 1 ? 'double' : 'single',
			semanticRisk: 'cross-session consumers fixture',
			requiredReviewers: Array.from(
				{ length: reviewers },
				(_, index) => `${TASK}:reviewer:${index + 1}`,
			),
			requiredTestEngineers: [`${TASK}:test_engineer:1`],
			createdAt,
		}),
	});
}

/** Append one durable stage_b_completed row bound to `row.sessionId`. */
async function settleDurable(row: ReviewRouteEvidence): Promise<void> {
	await recordGateEvidence(
		directory,
		TASK,
		row.role,
		row.childSessionId!,
		false,
		{
			expectedGeneration: 1,
			transitionId: `settle-${row.callId}`,
			routeBinding: row,
			routeComplete: false,
		},
	);
}

function record(
	role: 'reviewer' | 'test_engineer',
	callID: string,
	parentSessionId: string,
): BackgroundDelegationRecord {
	return {
		schemaVersion: 1,
		correlationId: `${role}-${TASK}-${callID}`,
		jobId: null,
		subagentSessionId: `child-${callID}`,
		parentSessionId,
		callID,
		normalizedAgent: role,
		swarmPrefixedAgent: role,
		planTaskId: TASK,
		evidenceTaskId: TASK,
		status: 'completed',
		createdAt: 1,
		updatedAt: 2,
		workspace: captureWorkspaceSnapshot(directory),
		workflowGeneration: 1,
	};
}

const verdict = (role: 'reviewer' | 'test_engineer') => ({
	text:
		role === 'reviewer'
			? `[REVIEWED] | task-${TASK} | APPROVED | change is correct`
			: `[TESTED] | task-${TASK} | PASS | evidence logs verified`,
	chars: 45,
	truncated: false,
	digest: role,
});

/**
 * The old head's route listed TWO reviewers and it settled reviewer:1,
 * reviewer:2 and test_engineer:1. The current head's route lists ONE
 * reviewer; it settles reviewer:1 and test_engineer:1 in the background, so
 * the old head's reviewer:2 row is never re-settled.
 */
async function settleCurrentHeadOverOldTwoReviewerRoute(): Promise<void> {
	await persistReceipt(OLD_HEAD, 2, OLD_CLAIM);
	await settleDurable(binding('reviewer', 1, OLD_HEAD, 'call-old-r1'));
	await settleDurable(binding('reviewer', 2, OLD_HEAD, 'call-old-r2'));
	await settleDurable(binding('test_engineer', 1, OLD_HEAD, 'call-old-te1'));
	await persistReceipt(CURRENT_HEAD, 1, CURRENT_CLAIM);
	resetSwarmState();
	await ensureSessionDrained(CURRENT_HEAD, directory);
	await ensureSessionDrained(OLD_HEAD, directory);
	for (const [role, callID] of [
		['reviewer', 'call-fresh-r1'],
		['test_engineer', 'call-fresh-te1'],
	] as const) {
		const result = await ingestBackgroundStageBCompletion({
			directory,
			record: record(role, callID, CURRENT_HEAD),
			result: verdict(role),
		});
		expect(result).toEqual({ ok: true, consumed: true });
	}
}

/**
 * Dispatch a reviewer through the foreground delegation gate for `sessionID`
 * (toolBefore persists that session's route receipt), then return the
 * settlement step that delivers the reviewer's verdict (toolAfter).
 */
async function dispatchForegroundReviewer(
	sessionID: string,
	callID: string,
): Promise<() => Promise<void>> {
	const hook = createDelegationGateHook(
		{ hooks: { delegation_gate: true } } as unknown as PluginConfig,
		directory,
	);
	const args = {
		subagent_type: 'reviewer',
		task_id: TASK,
		prompt: `TASK: ${TASK} review the changes
ACCEPTANCE: FR-001 the diff satisfies the requirement`,
	};
	await hook.toolBefore({ tool: 'Task', sessionID, callID }, { args });
	await hook.taskMetadata({
		callID,
		parentSessionID: sessionID,
		childSessionID: `child-${callID}`,
	});
	return () =>
		hook.toolAfter(
			{ tool: 'tool.execute.Task', sessionID, callID, args },
			{ text: `[REVIEWED] | task-${TASK} | APPROVED | foreground verdict` },
		);
}

async function foregroundReviewer(
	sessionID: string,
	callID: string,
): Promise<void> {
	const settle = await dispatchForegroundReviewer(sessionID, callID);
	await settle();
}

describe('session-bound consumers of the task-scoped route chain', () => {
	test('foreground settlement: an old-head sibling-role row does not drop the current head verdict', async () => {
		// The old head settled reviewer:1 and test_engineer:1 under its own
		// session; the current head now re-dispatches the reviewer.
		await persistReceipt(OLD_HEAD, 1, OLD_CLAIM);
		await settleDurable(binding('reviewer', 1, OLD_HEAD, 'call-old-r1'));
		await settleDurable(binding('test_engineer', 1, OLD_HEAD, 'call-old-te1'));
		await ensureSessionDrained(CURRENT_HEAD, directory);
		const session = swarmState.agentSessions.get(CURRENT_HEAD)!;
		recordModifiedFilesForTask(session, TASK, ['src/1-1.ts'], directory);
		// Rehydrated from the durable workflow the old head left behind.
		expect(getTaskState(session, TASK)).toBe('reviewer_run');
		await foregroundReviewer(CURRENT_HEAD, 'call-fg-r1');
		// Previous code: the supersede filter kept the old head's
		// test_engineer:1 row in the admission view, the session-bound
		// admission failed with ROUTE_RECEIPT_SESSION_MISMATCH, and the
		// verdict was dropped as route_blocked (no completion recorded).
		const advisories = session.pendingAdvisoryMessages ?? [];
		expect(
			advisories.some((message) => message.includes('route receipt blocked')),
		).toBe(false);
		expect(session.stageBCompletion?.get(TASK)?.has('reviewer')).toBe(true);
		expect(getTaskState(session, TASK)).toBe('reviewer_run');
		// The verdict is durably bound under the current head's session.
		const fresh = readTaskGateRequirementsReceiptsSync(directory, TASK).filter(
			(receipt) => receipt.routeBinding?.callId === 'call-fg-r1',
		);
		expect(fresh.map((receipt) => receipt.routeBinding?.sessionId)).toEqual([
			CURRENT_HEAD,
		]);
	});

	test('advancement barrier and completion guard: an old-head identity the current head never re-settles does not withhold tests_run', async () => {
		await settleCurrentHeadOverOldTwoReviewerRoute();
		const evidence = await readTaskEvidence(directory, TASK);
		expect(evidence?.workflow.state).toBe('tests_run');
		// Advancement barrier (applyStageBStateCompletion): previous code merged
		// the unfiltered chain, kept the old head's reviewer:2 row, and left the
		// live state at reviewer_run while durable state was tests_run.
		const session = swarmState.agentSessions.get(CURRENT_HEAD)!;
		expect(getTaskState(session, TASK)).toBe('tests_run');
		// Completion guard (routeGateAllowsTask): previous code refused with
		// the exact-v1-route-receipt block for the same reason.
		const gate = checkReviewerGate(
			TASK,
			directory,
			false,
			CURRENT_HEAD,
			directory,
		);
		expect(gate.missingGates ?? []).not.toContain('review_route_receipt');
		expect(gate.blocked).toBe(false);
	});

	test('supersession: the superseded old head may not complete the task on its own session-scoped rows', async () => {
		await settleCurrentHeadOverOldTwoReviewerRoute();
		// The old head's own rows are a complete route for ITS receipt, but the
		// current head claimed the route later and settled it: the old head's
		// completion request must fail closed on the route check.
		const gate = checkReviewerGate(TASK, directory, false, OLD_HEAD, directory);
		expect(gate.blocked).toBe(true);
		expect(gate.missingGates).toContain('review_route_receipt');
	});

	test('supersession: a late foreground verdict from the old head is dropped after the current head settled', async () => {
		await ensureSessionDrained(OLD_HEAD, directory);
		const oldSession = swarmState.agentSessions.get(OLD_HEAD)!;
		recordModifiedFilesForTask(oldSession, TASK, ['src/1-1.ts'], directory);
		// The old head dispatches its reviewer (its receipt is claimed now) ...
		const settleOld = await dispatchForegroundReviewer(
			OLD_HEAD,
			'call-late-r1',
		);
		// ... then the continuation head claims the route LATER and settles it
		// (a fixed far-future claim time always postdates the dispatch above).
		await persistReceipt(CURRENT_HEAD, 1, LATER_CLAIM);
		await ensureSessionDrained(CURRENT_HEAD, directory);
		for (const role of ['reviewer', 'test_engineer'] as const) {
			const result = await ingestBackgroundStageBCompletion({
				directory,
				record: record(role, `call-fresh-${role}`, CURRENT_HEAD),
				result: verdict(role),
			});
			expect(result).toEqual({ ok: true, consumed: true });
		}
		expect((await readTaskEvidence(directory, TASK))?.workflow.state).toBe(
			'tests_run',
		);

		await settleOld();
		// Without the fence the old head's session-scoped view holds only its
		// own (empty) history, so the late verdict would be admitted and bound.
		expect(
			(oldSession.pendingAdvisoryMessages ?? []).some((message) =>
				message.includes('ROUTE_RECEIPT_SUPERSEDED'),
			),
		).toBe(true);
		const evidence = await readTaskEvidence(directory, TASK);
		expect(evidence?.workflow.state).toBe('tests_run');
		expect(
			readTaskGateRequirementsReceiptsSync(directory, TASK).some(
				(receipt) => receipt.routeBinding?.callId === 'call-late-r1',
			),
		).toBe(false);
	});

	test('supersession tie: equal route claim times do not supersede the current head verdict', async () => {
		// Both heads claimed the route at the SAME instant: neither is later, so
		// the strict `foreignClaim > ownClaim` comparison must admit the verdict.
		await persistReceipt(OLD_HEAD, 1, CURRENT_CLAIM);
		await settleDurable(binding('reviewer', 1, OLD_HEAD, 'call-old-r1'));
		await settleDurable(binding('test_engineer', 1, OLD_HEAD, 'call-old-te1'));
		await persistReceipt(CURRENT_HEAD, 1, CURRENT_CLAIM);
		resetSwarmState();
		await ensureSessionDrained(CURRENT_HEAD, directory);
		const results = [];
		for (const role of ['reviewer', 'test_engineer'] as const) {
			results.push(
				await ingestBackgroundStageBCompletion({
					directory,
					record: record(role, `call-tie-${role}`, CURRENT_HEAD),
					result: verdict(role),
				}),
			);
		}
		expect(results).toEqual([
			{ ok: true, consumed: true },
			{ ok: true, consumed: true },
		]);
		expect((await readTaskEvidence(directory, TASK))?.workflow.state).toBe(
			'tests_run',
		);
		const bound = readTaskGateRequirementsReceiptsSync(directory, TASK).filter(
			(receipt) => receipt.routeBinding?.callId?.startsWith('call-tie-'),
		);
		expect(bound.map((receipt) => receipt.routeBinding?.sessionId)).toEqual([
			CURRENT_HEAD,
			CURRENT_HEAD,
		]);
	});

	test('recovery: a superseded old-head session is not recovered from delegations, the current head is', async () => {
		// Old head claimed the route earlier; the current head claimed it later.
		// Both route chains are complete for their own receipts, so only the
		// supersession fence separates them.
		await persistReceipt(OLD_HEAD, 1, OLD_CLAIM);
		await settleDurable(binding('reviewer', 1, OLD_HEAD, 'call-old-r1'));
		await settleDurable(binding('test_engineer', 1, OLD_HEAD, 'call-old-te1'));
		await persistReceipt(CURRENT_HEAD, 1, CURRENT_CLAIM);
		await settleDurable(binding('reviewer', 1, CURRENT_HEAD, 'call-cur-r1'));
		await settleDurable(
			binding('test_engineer', 1, CURRENT_HEAD, 'call-cur-te1'),
		);
		resetSwarmState();
		await ensureSessionDrained(OLD_HEAD, directory);
		await ensureSessionDrained(CURRENT_HEAD, directory);
		const oldSession = swarmState.agentSessions.get(OLD_HEAD)!;
		const currentSession = swarmState.agentSessions.get(CURRENT_HEAD)!;
		for (const session of [oldSession, currentSession]) {
			session.currentTaskId = TASK;
			// Live workflow view lags the durable one: recovery must advance it.
			session.taskWorkflowStates?.set(TASK, 'coder_delegated');
		}
		for (const sessionId of [OLD_HEAD, CURRENT_HEAD]) {
			swarmState.delegationChains.set(sessionId, [
				{ from: 'architect', to: 'reviewer', timestamp: 1 },
				{ from: 'architect', to: 'test_engineer', timestamp: 2 },
			]);
		}
		recoverTaskStateFromDelegations(TASK, directory);
		expect(getTaskState(currentSession, TASK)).toBe('tests_run');
		expect(getTaskState(oldSession, TASK)).toBe('coder_delegated');
	});
});
