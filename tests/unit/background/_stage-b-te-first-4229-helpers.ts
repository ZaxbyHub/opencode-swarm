/**
 * Shared fixture for the issue #4229 frozen acceptance checks (TE-first Stage-B
 * settlement with a lost in-memory completion projection). Mirrors the
 * fixture of tests/unit/background/stage-b-route-cross-session-consumers.test.ts:
 * a durable plan, durable coder + Stage A evidence (generation 1,
 * pre_check_passed) and a persisted review-route receipt. Every settlement goes
 * through the real `ingestBackgroundStageBCompletion`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackgroundDelegationRecord } from '../../../src/background/pending-delegations';
import { resolveStageBBarrierRouteEvidence } from '../../../src/background/stage-b-barrier-evidence';
import { ingestBackgroundStageBCompletion } from '../../../src/background/stage-b-gates';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import {
	readTaskEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import {
	buildReviewRouteReceipt,
	enforcePersistedReviewRouteReceipt,
	persistReviewRouteReceipt,
	type ReviewRouteEvidence,
} from '../../../src/review/routing-enforcement';
import { getTaskState, resetSwarmState, swarmState } from '../../../src/state';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

export const TASK = '1.1';
export const HEAD = 'parent-head-4229';
export const CLAIM = '2026-01-01T00:00:00.000Z';

export type StageBRole = 'reviewer' | 'test_engineer';

export interface Fixture4229 {
	directory: string;
	cleanup: () => void;
}

/** Durable plan + coder accepted mutation (gen 1) + Stage A passed. */
export async function setupFixture4229(prefix: string): Promise<Fixture4229> {
	const isolatedEnv = createIsolatedTestEnv();
	let directory = '';
	const cleanup = (): void => {
		resetSwarmState();
		closeAllProjectDbs();
		try {
			if (directory) removeTreeWithRetry(directory);
		} finally {
			isolatedEnv.cleanup();
		}
	};
	try {
		resetSwarmState();
		directory = canonicalMkdtemp(prefix);
		fs.mkdirSync(path.join(directory, '.swarm'), { recursive: true });
		fs.mkdirSync(path.join(directory, '.opencode'), { recursive: true });
		fs.writeFileSync(
			path.join(directory, '.swarm', 'plan.json'),
			JSON.stringify({
				schema_version: '1.0.0',
				title: 'stage-b te-first 4229',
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
								description: 'Exercise the Stage-B barrier',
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
			transitionId: 'fixture-coder-4229',
		});
		await transitionTaskWorkflowEvidence(directory, TASK, {
			type: 'stage_a_passed',
			expectedGeneration: 1,
			transitionId: 'fixture-stage-a-4229',
		});
	} catch (err) {
		cleanup();
		throw err;
	}
	return { directory, cleanup };
}

/** Persist the review-route receipt: 1 reviewer slot + `testEngineers` TE slots. */
export async function persistReceipt4229(
	directory: string,
	testEngineers = 1,
): Promise<void> {
	await persistReviewRouteReceipt({
		projectRoot: directory,
		receipt: buildReviewRouteReceipt({
			sessionId: HEAD,
			taskId: TASK,
			complexity: 'single',
			semanticRisk: 'te-first acceptance check 4229',
			requiredReviewers: [`${TASK}:reviewer:1`],
			requiredTestEngineers: Array.from(
				{ length: testEngineers },
				(_, index) => `${TASK}:test_engineer:${index + 1}`,
			),
			createdAt: CLAIM,
		}),
	});
}

function delegationRecord(
	directory: string,
	role: StageBRole,
	callID: string,
	generation: number,
): BackgroundDelegationRecord {
	return {
		schemaVersion: 1,
		correlationId: `${role}-${TASK}-${callID}`,
		jobId: null,
		subagentSessionId: `child-${callID}`,
		parentSessionId: HEAD,
		callID,
		normalizedAgent: role,
		swarmPrefixedAgent: role,
		planTaskId: TASK,
		evidenceTaskId: TASK,
		status: 'completed',
		createdAt: 1,
		updatedAt: 2,
		workspace: captureWorkspaceSnapshot(directory),
		workflowGeneration: generation,
	};
}

/** Settle one positive background Stage-B verdict through the real ingest. */
export async function settle4229(
	directory: string,
	role: StageBRole,
	callID: string,
	generation = 1,
): Promise<void> {
	const text =
		role === 'reviewer'
			? `[REVIEWED] | task-${TASK} | APPROVED | change is correct`
			: `[TESTED] | task-${TASK} | PASS | evidence logs verified`;
	await ingestBackgroundStageBCompletion({
		directory,
		record: delegationRecord(directory, role, callID, generation),
		result: { text, chars: text.length, truncated: false, digest: role },
	});
}

/** A settled-shape route binding for the given role slot. */
export function routeBinding4229(
	role: StageBRole,
	callID: string,
	generation = 1,
): ReviewRouteEvidence {
	return {
		role,
		identity: `${TASK}:${role}:1`,
		sessionId: HEAD,
		taskId: TASK,
		slotId: `${TASK}:${role}:1`,
		callId: callID,
		childSessionId: `child-${callID}`,
		generation,
	};
}

/** The same complete-route decision the background advancement barrier makes. */
export function completeRouteDecision4229(directory: string): {
	canAdvance: boolean;
	reason?: string;
	boundRoles: string[];
} {
	const session = swarmState.agentSessions.get(HEAD);
	const evidence = resolveStageBBarrierRouteEvidence(
		directory,
		session,
		TASK,
		HEAD,
	);
	const decision = enforcePersistedReviewRouteReceipt({
		projectRoot: directory,
		sessionId: HEAD,
		taskId: TASK,
		receipts: evidence,
		enforcementEnabled: true,
		requireEvidenceBindings: true,
		requireCompleteEvidence: true,
		testEngineerExempt: false,
	});
	return {
		canAdvance: decision.canAdvance,
		reason: decision.reason,
		boundRoles: evidence.map((entry) => entry.role).sort(),
	};
}

export async function durableState4229(
	directory: string,
): Promise<string | undefined> {
	return (await readTaskEvidence(directory, TASK))?.workflow?.state;
}

export async function durableGates4229(directory: string): Promise<string[]> {
	return Object.keys((await readTaskEvidence(directory, TASK))?.gates ?? {});
}

export function liveState4229(): string {
	const session = swarmState.agentSessions.get(HEAD);
	if (!session) return 'no-session';
	return getTaskState(session, TASK);
}
