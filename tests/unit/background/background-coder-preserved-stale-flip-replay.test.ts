/**
 * Issue #3980 — a lost stale flip must not strand admission capacity forever.
 *
 * The shared-root failure path in settleCoder writes the `preserved`
 * settlement FIRST and flips the record `stale` SECOND
 * (src/background/completion-observer.ts). appendDelegationTransition
 * swallows its errors and returns null, so a lock timeout or a crash
 * between the two writes strands a `completed` + `preserved` record:
 * `completed` is not sweepable and a preserved settlement deliberately
 * holds its admission slot (F-001), so at max_concurrent_tasks=1 every
 * later coder dispatch is denied with PARALLEL_SLOTS_EXHAUSTED and nothing
 * frees the slot — the work-stoppage family PR #3979 fixed for the
 * `stale`+`preserved` shape, residual variant.
 *
 * The fix: the settlement-preserved REPLAY arm of settleCoder retries the
 * flip when the settlement outcome is a FAILED shared-root attribution and
 * the record is still `completed` (the flip provably lost). Other preserved
 * outcomes keep the F-001 hold (AC2).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBackgroundCompletionObserver } from '../../../src/background/completion-observer';
import {
	bindBackgroundCoderReservation,
	buildBackgroundCompletionEventId,
	claimCoderSettlement,
	claimTerminalResult,
	findByCorrelationId,
	recordPendingDelegation,
	reserveBackgroundCoderSlot,
	updateCoderSettlement,
} from '../../../src/background/pending-delegations';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import type { Plan } from '../../../src/config/plan-schema';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const CHILD = 'ses_flip_child';
const PARENT = 'ses_flip_parent';
const JOB = 'job-flip-1';
const BODY = 'stranded shared-root coder completion body';

const RESULT_DIGEST = createHash('sha256').update(BODY).digest('hex');
const EVENT_ID = buildBackgroundCompletionEventId({
	correlationId: CHILD,
	jobId: JOB,
	status: 'completed',
	resultDigest: RESULT_DIGEST,
});

function writePlan(directory: string): void {
	const plan: Plan = {
		schema_version: '1.0.0',
		title: 'Stale Flip Replay Plan',
		swarm: 'stale-flip-replay',
		current_phase: 1,
		phases: [
			{
				id: 1,
				name: 'Implementation',
				status: 'pending',
				tasks: [
					{
						id: '1.1',
						phase: 1,
						status: 'pending',
						size: 'small',
						description: 'Do the work',
						depends: [],
						files_touched: ['doc/report.md'],
					},
				],
			},
		],
	} as Plan;
	mkdirSync(join(directory, '.swarm'), { recursive: true });
	writeFileSync(
		join(directory, '.swarm', 'plan.json'),
		JSON.stringify(plan, null, 2),
	);
}

/**
 * Seed the stranded shape directly: a bound coder reservation whose child
 * claimed its terminal, whose settlement was written `preserved` — and whose
 * stale flip was LOST (crash or lock timeout between the two writes; no
 * appendDelegationTransition runs here).
 */
async function seedStrandedCoder(
	directory: string,
	outcome: {
		kind: 'shared-root' | 'standard-worktree';
		result: 'ready' | 'merged' | 'unchanged' | 'partial' | 'failed';
		reason?: string;
	},
): Promise<void> {
	const claim = await reserveBackgroundCoderSlot(directory, {
		parentSessionId: PARENT,
		planTaskId: '1.1',
		callID: 'call-flip-1',
		maxConcurrent: 1,
	});
	if (!claim.ok) throw new Error('test setup failed to reserve');
	const bound = await bindBackgroundCoderReservation(directory, {
		reservationId: claim.reservation.reservationId,
		parentSessionId: PARENT,
		planTaskId: '1.1',
		callID: 'call-flip-1',
		correlationId: CHILD,
	});
	if (!bound) throw new Error('test setup failed to bind');
	await recordPendingDelegation(directory, {
		correlationId: CHILD,
		jobId: JOB,
		subagentSessionId: CHILD,
		parentSessionId: PARENT,
		callID: 'call-flip-1',
		normalizedAgent: 'coder',
		swarmPrefixedAgent: 'coder',
		planTaskId: '1.1',
		evidenceTaskId: '1.1',
		coderReservationId: claim.reservation.reservationId,
		taskChangeContext: {
			declaredFiles: ['doc/report.md'],
			baseline: {
				directory: '/repo',
				gitHead: 'base',
				dirtyHash: 'clean',
				changedFiles: [],
				prHeadSha: null,
				scope: '1.1',
			},
		},
		workspace: captureWorkspaceSnapshot(directory),
	});
	const terminal = await claimTerminalResult(directory, CHILD, {
		eventId: EVENT_ID,
		status: 'completed',
		recordedAt: Date.now(),
		result: {
			text: BODY,
			chars: BODY.length,
			truncated: false,
			digest: RESULT_DIGEST,
		},
	});
	if (!terminal) throw new Error('test setup failed to claim the terminal');
	const settling = await claimCoderSettlement(directory, CHILD, EVENT_ID);
	if (!settling) throw new Error('test setup failed to claim the settlement');
	const preserved = await updateCoderSettlement(directory, CHILD, {
		operationId: EVENT_ID,
		state: 'preserved',
		observedFiles: null,
		outcome,
	});
	if (!preserved) {
		throw new Error('test setup failed to preserve the settlement');
	}
	// THE LOST WRITE: the production path appends the stale flip right after
	// the preserved settlement; this seed deliberately omits it.
}

function completionEvent() {
	return {
		event: {
			type: 'message.part.updated',
			properties: {
				part: {
					type: 'text',
					synthetic: true,
					sessionID: PARENT,
					text: `<task id="${CHILD}" state="completed">\n<task_result>${BODY}</task_result>\n</task>`,
				},
			},
		},
	};
}

// The admission capacity accounting is parent-session-scoped: a second
// dispatch of the SAME parent must see the stranded owner's slot.
async function reserveOtherSlot(directory: string) {
	return reserveBackgroundCoderSlot(directory, {
		parentSessionId: PARENT,
		planTaskId: '2.1',
		callID: 'call-flip-other',
		maxConcurrent: 1,
	});
}

describe('lost stale flip replay — issue #3980', () => {
	let directory: string;
	let cleanup: () => void;

	beforeEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		({ dir: directory, cleanup } = createSafeTestDir('stale-flip-replay-'));
		writePlan(directory);
		// The parent session must exist for in-memory advisories.
		ensureAgentSession(PARENT, 'architect', directory);
	});

	afterEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		cleanup();
	});

	test('AC1: a replayed completion completes a lost shared-root stale flip and frees the admission slot', async () => {
		await seedStrandedCoder(directory, {
			kind: 'shared-root',
			result: 'failed',
			reason: 'shared-root HEAD changed before coder completion',
		});

		// The stranded shape at base: completed + preserved, and the slot is
		// held with nothing to free it.
		const stranded = findByCorrelationId(directory, CHILD);
		expect(stranded?.status).toBe('completed');
		expect(stranded?.coderSettlement?.state).toBe('preserved');
		expect(stranded?.coderSettlement?.outcome?.kind).toBe('shared-root');
		expect(stranded?.coderSettlement?.outcome?.result).toBe('failed');
		const denied = await reserveOtherSlot(directory);
		expect(denied.ok).toBe(false);
		expect(denied.ok ? null : denied.reason).toBe('capacity');

		// The completion event is replayed (duplicate terminal delivery).
		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: false },
		});
		await observer.event(completionEvent());

		// The lost flip is completed on replay: the record is stale, and the
		// #3979 admission predicate no longer counts it.
		const flipped = findByCorrelationId(directory, CHILD);
		expect(flipped?.status).toBe('stale');
		const granted = await reserveOtherSlot(directory);
		expect(granted.ok).toBe(true);
	});

	test('AC2: a preserved settlement that is not a failed shared-root attribution keeps its admission slot (F-001 hold unchanged)', async () => {
		await seedStrandedCoder(directory, {
			kind: 'shared-root',
			result: 'partial',
		});

		const observer = createBackgroundCompletionObserver({
			config: { enabled: true },
			directory,
			contextMap: { enabled: false },
		});
		await observer.event(completionEvent());

		// No retry for this outcome: the record stays completed and the
		// deliberate fail-closed hold is untouched.
		const held = findByCorrelationId(directory, CHILD);
		expect(held?.status).toBe('completed');
		const denied = await reserveOtherSlot(directory);
		expect(denied.ok).toBe(false);
		expect(denied.ok ? null : denied.reason).toBe('capacity');
	});
});
