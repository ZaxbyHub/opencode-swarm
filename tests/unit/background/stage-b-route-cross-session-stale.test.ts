/**
 * Regression (consumer-project task 3.9, 2026-12-04..07): durable task-scoped
 * route rows from a FOREIGN parent session poisoned every later generation's
 * Stage-B admission with ROUTE_RECEIPT_SESSION_MISMATCH.
 *
 * Field shape: the task's requirements chain accumulated stage_b_completed
 * bindings under the OLD architect head (foreign sessionId). When the task
 * continued in a NEW head — whose fresh pre_check persisted a route receipt
 * listing the SAME identities — every Stage-B completion of the new head
 * assembled its admission view from the unfiltered task-scoped chain,
 * collapsed it latest-wins to the foreign rows, and the session-scoped
 * admission failed fast on the first foreign row: four terminal
 * reviewer/test-engineer verdicts were consumed with outcome "rejected"
 * (reason "route receipt blocked ... ROUTE_RECEIPT_SESSION_MISMATCH", made
 * visible by the #4066 observability fix). Sounding-board receipts kept
 * registering because critic_sounding_board is not a routed role; a sibling
 * task escaped only because its router errored (fail-open receipt).
 *
 * The fix: both durable-evidence assembly sites (resolveBackgroundStageBRoute
 * and isStageBRouteCompleteAtSettlement) session-scope the chain rows, with
 * the session filter running BEFORE the latest-wins collapse — a later
 * foreign row for an identity must not mask an earlier row the same identity
 * settled under THIS session. Foreign rows are audit history for their own
 * route, never admission evidence for this session's route.
 *
 * Env isolation: createIsolatedTestEnv redirects the hive/app-data roots the
 * route-receipt MAC secret lives under (never the developer's real app-data).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackgroundDelegationRecord } from '../../../src/background/pending-delegations';
import {
	ingestBackgroundStageBCompletion,
	_test_exports as stageBInternals,
} from '../../../src/background/stage-b-gates';
import { captureWorkspaceSnapshot } from '../../../src/background/workspace-snapshot';
import {
	readTaskGateRequirementsReceiptsSync,
	routeEvidenceFromTaskGateRequirements,
} from '../../../src/evidence/task-gate-requirements';
import {
	readTaskEvidence,
	recordGateEvidence,
	transitionTaskWorkflowEvidence,
} from '../../../src/gate-evidence';
import {
	buildReviewRouteReceipt,
	enforcePersistedReviewRouteReceipt,
	persistReviewRouteReceipt,
	type ReviewRouteEvidence,
} from '../../../src/review/routing-enforcement';
import { isStageBRouteCompleteAtSettlement } from '../../../src/review/stage-b-route-settlement';
import { resetSwarmState, swarmState } from '../../../src/state';
import { createIsolatedTestEnv } from '../../helpers/isolated-test-env.js';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import { ensureSessionDrained } from '../hooks/_session-rehydration-drain';

const TASK = '3.9';
const OLD_HEAD = 'parent-old-head';
const CURRENT_HEAD = 'parent-current-head';
// Route claim times (receipt createdAt): the old head claimed the route on
// Dec 4, the continuation head re-claimed it on Dec 7 (the field timeline).
const CLAIMED_AT: Record<string, string> = {
	[OLD_HEAD]: '2026-12-04T00:00:00.000Z',
	[CURRENT_HEAD]: '2026-12-07T06:44:00.000Z',
};

function git(directory: string, args: string[]): void {
	const result = spawnSync('git', ['-C', directory, ...args], {
		cwd: directory,
		stdio: 'pipe',
		encoding: 'utf8',
		timeout: 30_000,
		maxBuffer: 128 * 1024,
	});
	if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

function routeBinding(
	role: 'reviewer' | 'test_engineer',
	sessionId: string,
	callId: string,
): ReviewRouteEvidence {
	const slot = role === 'reviewer' ? 'reviewer' : 'test_engineer';
	return {
		role,
		identity: `${TASK}:${slot}:1`,
		sessionId,
		taskId: TASK,
		slotId: `${TASK}:${slot}:1`,
		callId,
		childSessionId: `child-${callId}`,
		generation: 1,
	};
}

function stageBRecord(
	role: 'reviewer' | 'test_engineer',
	callID: string,
	workspace: ReturnType<typeof captureWorkspaceSnapshot>,
	parentSessionId = CURRENT_HEAD,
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
		workspace,
		workflowGeneration: 1,
	};
}

const reviewerVerdict = (taskId: string) => ({
	text: `[REVIEWED] | task-${taskId} | APPROVED | change is correct`,
	chars: 45,
	truncated: false,
	digest: 'reviewer',
});

const testEngineerVerdict = (taskId: string) => ({
	text: `[TESTED] | task-${taskId} | PASS | evidence logs verified`,
	chars: 45,
	truncated: false,
	digest: 'test-engineer',
});

let testDirectory = '';
let isolatedEnv: ReturnType<typeof createIsolatedTestEnv> | undefined;

describe('Stage-B route admission across continuation heads (cross-session stale rows)', () => {
	beforeEach(() => {
		isolatedEnv = createIsolatedTestEnv();
		resetSwarmState();
		testDirectory = canonicalMkdtemp('stage-b-cross-session-');
		git(testDirectory, ['init']);
		git(testDirectory, ['config', 'user.email', 'tests@example.com']);
		git(testDirectory, ['config', 'user.name', 'Tests']);
		fs.writeFileSync(path.join(testDirectory, 'AGENTS.md'), '# docs rule\n');
		git(testDirectory, ['add', 'AGENTS.md']);
		git(testDirectory, ['commit', '-m', 'test: seed repository']);
	});

	afterEach(() => {
		resetSwarmState();
		fs.rmSync(testDirectory, { recursive: true, force: true });
		isolatedEnv?.cleanup();
		isolatedEnv = undefined;
	});

	/** Workflow generation 0 -> 1 with Stage A passed (the shared base). */
	async function seedWorkflowBase(): Promise<void> {
		await transitionTaskWorkflowEvidence(testDirectory, TASK, {
			type: 'accepted_mutation',
			agentType: 'coder',
			expectedGeneration: 0,
			transitionId: 'cross-session-coder',
		});
		await transitionTaskWorkflowEvidence(testDirectory, TASK, {
			type: 'stage_a_passed',
			expectedGeneration: 1,
			transitionId: 'cross-session-stage-a',
		});
	}

	/** Persist a route receipt for one head listing the task's :1 identities. */
	async function persistHeadReceipt(sessionId: string): Promise<void> {
		await persistReviewRouteReceipt({
			projectRoot: testDirectory,
			receipt: buildReviewRouteReceipt({
				sessionId,
				taskId: TASK,
				complexity: 'single',
				semanticRisk: 'Standard complexity: 2 files, 0 functions',
				requiredReviewers: [`${TASK}:reviewer:1`],
				requiredTestEngineers: [`${TASK}:test_engineer:1`],
				createdAt: CLAIMED_AT[sessionId],
			}),
		});
	}

	/** Append one durable stage_b_completed row (audit history for a head). */
	async function settleDurable(row: ReviewRouteEvidence): Promise<void> {
		await recordGateEvidence(
			testDirectory,
			TASK,
			row.role,
			row.childSessionId,
			false,
			{
				expectedGeneration: 1,
				transitionId: `settle-${row.callId}`,
				routeBinding: row,
				routeComplete: false,
			},
		);
	}

	test('regression: a fresh current-head Stage-B pair settles despite foreign-session durable rows', async () => {
		await seedWorkflowBase();
		await persistHeadReceipt(OLD_HEAD);
		await settleDurable(
			routeBinding('reviewer', OLD_HEAD, 'call-old-reviewer'),
		);
		await settleDurable(
			routeBinding('test_engineer', OLD_HEAD, 'call-old-test-engineer'),
		);
		// The current head takes over: its fresh pre_check persists a route
		// receipt re-declaring the SAME identities (the 06:44Z field shape).
		await persistHeadReceipt(CURRENT_HEAD);

		// Simulate the restart between heads: only durable state survives.
		resetSwarmState();
		await ensureSessionDrained(CURRENT_HEAD, testDirectory);
		const workspace = captureWorkspaceSnapshot(testDirectory);

		const reviewer = await ingestBackgroundStageBCompletion({
			directory: testDirectory,
			record: stageBRecord('reviewer', 'call-fresh-reviewer', workspace),
			result: reviewerVerdict(TASK),
		});
		// Previous code: terminal rejection — ok:false, consumed:true, reason
		// "route receipt blocked before Stage-B evidence publication:
		// ROUTE_RECEIPT_SESSION_MISMATCH" (all four field verdicts lost this
		// way, one per completion).
		expect(reviewer.ok).toBe(true);
		expect(reviewer.consumed).toBe(true);

		const testEngineer = await ingestBackgroundStageBCompletion({
			directory: testDirectory,
			record: stageBRecord(
				'test_engineer',
				'call-fresh-test-engineer',
				workspace,
			),
			result: testEngineerVerdict(TASK),
		});
		expect(testEngineer.ok).toBe(true);
		expect(testEngineer.consumed).toBe(true);

		const evidence = await readTaskEvidence(testDirectory, TASK);
		expect(evidence?.workflow.state).toBe('tests_run');
		expect(evidence?.gates.reviewer?.sessionId).toBe(
			'child-call-fresh-reviewer',
		);
		expect(evidence?.gates.test_engineer?.sessionId).toBe(
			'child-call-fresh-test-engineer',
		);

		// Audit stays intact for BOTH heads: the chain keeps the old rows and
		// the new ones, and the task-scoped collapse still reconstructs the
		// latest row per identity (the current head's fresh dispatches).
		const receipts = readTaskGateRequirementsReceiptsSync(testDirectory, TASK);
		const bindings = receipts.flatMap((receipt) =>
			receipt.routeBinding ? [receipt.routeBinding] : [],
		);
		expect(bindings.filter((row) => row.sessionId === OLD_HEAD)).toHaveLength(
			2,
		);
		expect(
			bindings.filter((row) => row.sessionId === CURRENT_HEAD),
		).toHaveLength(2);
		const collapsed = routeEvidenceFromTaskGateRequirements(receipts);
		expect(collapsed.every((row) => row.sessionId === CURRENT_HEAD)).toBe(true);
	});

	test("regression: the admission view drops foreign rows and keeps this session's earlier row when a later foreign row masks it", async () => {
		await seedWorkflowBase();
		await persistHeadReceipt(OLD_HEAD);
		// Chain order matters: the current head settled te:1 FIRST, then the
		// old head appended its own te:1 row AFTER it — unfiltered
		// latest-wins collapse would mask the current session's own row.
		await settleDurable(
			routeBinding('test_engineer', CURRENT_HEAD, 'call-early-te'),
		);
		await settleDurable(
			routeBinding('reviewer', OLD_HEAD, 'call-late-reviewer'),
		);
		await settleDurable(
			routeBinding('test_engineer', OLD_HEAD, 'call-late-te'),
		);
		await persistHeadReceipt(CURRENT_HEAD);

		resetSwarmState();
		await ensureSessionDrained(CURRENT_HEAD, testDirectory);
		const session = swarmState.agentSessions.get(CURRENT_HEAD)!;

		const resolved = stageBInternals.resolveBackgroundStageBRoute({
			directory: testDirectory,
			taskId: TASK,
			parentSessionId: CURRENT_HEAD,
			role: 'reviewer',
			callId: 'call-fresh-reviewer',
			childSessionId: 'child-call-fresh-reviewer',
			generation: 1,
			session,
		});

		// No foreign row survives into the admission view.
		for (const row of resolved.prospective) {
			expect(row.sessionId).toBe(CURRENT_HEAD);
		}
		// The earlier CURRENT row for te:1 is NOT masked by the later foreign
		// row for the same identity (session filter precedes the collapse).
		const teRow = resolved.prospective.find(
			(row) => row.role === 'test_engineer',
		);
		expect(teRow?.callId).toBe('call-early-te');
		// The fresh reviewer dispatch binds the free reviewer slot under this
		// session's identity.
		expect(resolved.binding?.identity).toBe(`${TASK}:reviewer:1`);
		expect(resolved.binding?.sessionId).toBe(CURRENT_HEAD);

		const decision = enforcePersistedReviewRouteReceipt({
			projectRoot: testDirectory,
			sessionId: CURRENT_HEAD,
			taskId: TASK,
			receipts: resolved.prospective,
			enforcementEnabled: true,
			legacyUnrouted: resolved.legacyUnrouted,
			requireEvidenceBindings: true,
			requireCompleteEvidence: false,
			expectedDispatch: resolved.binding
				? {
						role: resolved.binding.role,
						identity: resolved.binding.identity,
						callId: resolved.binding.callId!,
						childSessionId: resolved.binding.childSessionId!,
						generation: resolved.binding.generation!,
					}
				: undefined,
		});
		// Previous code: canAdvance:false with reason ROUTE_RECEIPT_SESSION_MISMATCH.
		expect(decision.canAdvance).toBe(true);
	});

	test("regression: settlement completeness counts this session's masked row, not the later foreign one", async () => {
		await seedWorkflowBase();
		await persistHeadReceipt(OLD_HEAD);
		await settleDurable(
			routeBinding('test_engineer', CURRENT_HEAD, 'call-early-te'),
		);
		await settleDurable(
			routeBinding('test_engineer', OLD_HEAD, 'call-late-te'),
		);
		await persistHeadReceipt(CURRENT_HEAD);

		resetSwarmState();
		await ensureSessionDrained(CURRENT_HEAD, testDirectory);
		const session = swarmState.agentSessions.get(CURRENT_HEAD)!;

		const complete = isStageBRouteCompleteAtSettlement({
			directory: testDirectory,
			session,
			sessionId: CURRENT_HEAD,
			taskId: TASK,
			current: routeBinding('reviewer', CURRENT_HEAD, 'call-fresh-reviewer'),
			legacyUnrouted: false,
			testEngineerExempt: false,
		});
		// Previous code: false — the collapsed view carried the FOREIGN te:1
		// row into the session-scoped barrier (ROUTE_RECEIPT_SESSION_MISMATCH).
		// Filtering after the collapse would ALSO fail (te:1 silently missing
		// → ROUTE_RECEIPT_INCOMPLETE): the current session's own earlier row
		// must survive the later foreign row.
		expect(complete).toBe(true);
	});

	test("negative control: foreign-only rows never satisfy this session's route", async () => {
		await seedWorkflowBase();
		await persistHeadReceipt(OLD_HEAD);
		await settleDurable(
			routeBinding('reviewer', OLD_HEAD, 'call-old-reviewer'),
		);
		await settleDurable(
			routeBinding('test_engineer', OLD_HEAD, 'call-old-test-engineer'),
		);
		await persistHeadReceipt(CURRENT_HEAD);

		resetSwarmState();
		await ensureSessionDrained(CURRENT_HEAD, testDirectory);
		const session = swarmState.agentSessions.get(CURRENT_HEAD)!;

		// The current session settled nothing: its reviewer barrier must stay
		// incomplete no matter how complete the OLD head's history looks.
		expect(
			isStageBRouteCompleteAtSettlement({
				directory: testDirectory,
				session,
				sessionId: CURRENT_HEAD,
				taskId: TASK,
				current: routeBinding('reviewer', CURRENT_HEAD, 'call-fresh-reviewer'),
				legacyUnrouted: false,
				testEngineerExempt: false,
			}),
		).toBe(false);

		// Through the real pipeline: the current head's reviewer verdict is
		// ADMITTED (previous code: terminal ROUTE_RECEIPT_SESSION_MISMATCH), but
		// the OLD head's test_engineer row must not complete the current
		// route, so the task stops at reviewer_run instead of tests_run.
		const reviewer = await ingestBackgroundStageBCompletion({
			directory: testDirectory,
			record: stageBRecord(
				'reviewer',
				'call-fresh-reviewer',
				captureWorkspaceSnapshot(testDirectory),
			),
			result: reviewerVerdict(TASK),
		});
		expect(reviewer).toEqual({ ok: true, consumed: true });
		const evidence = await readTaskEvidence(testDirectory, TASK);
		expect(evidence?.workflow.state).toBe('reviewer_run');
		expect(evidence?.gates.test_engineer?.sessionId).toBe(
			'child-call-old-test-engineer',
		);
	});

	for (const oldHeadSettledFirst of [true, false]) {
		test(`supersession: a late OLD-head verdict after the current head settled is rejected (old head rows on chain: ${oldHeadSettledFirst})`, async () => {
			await seedWorkflowBase();
			await persistHeadReceipt(OLD_HEAD);
			if (oldHeadSettledFirst) {
				await settleDurable(
					routeBinding('reviewer', OLD_HEAD, 'call-old-reviewer'),
				);
				await settleDurable(
					routeBinding('test_engineer', OLD_HEAD, 'call-old-test-engineer'),
				);
			}
			await persistHeadReceipt(CURRENT_HEAD);

			// Both heads are live: the old head's in-flight reviewer dispatch is
			// still running when the continuation head takes over.
			resetSwarmState();
			await ensureSessionDrained(CURRENT_HEAD, testDirectory);
			await ensureSessionDrained(OLD_HEAD, testDirectory);
			const workspace = captureWorkspaceSnapshot(testDirectory);
			for (const [role, callID] of [
				['reviewer', 'call-fresh-reviewer'],
				['test_engineer', 'call-fresh-test-engineer'],
			] as const) {
				const settled = await ingestBackgroundStageBCompletion({
					directory: testDirectory,
					record: stageBRecord(role, callID, workspace),
					result:
						role === 'reviewer'
							? reviewerVerdict(TASK)
							: testEngineerVerdict(TASK),
				});
				expect(settled).toEqual({ ok: true, consumed: true });
			}
			expect(
				(await readTaskEvidence(testDirectory, TASK))?.workflow.state,
			).toBe('tests_run');

			const late = await ingestBackgroundStageBCompletion({
				directory: testDirectory,
				record: stageBRecord(
					'reviewer',
					'call-late-old-reviewer',
					workspace,
					OLD_HEAD,
				),
				result: reviewerVerdict(TASK),
			});
			// Without the fence the old head's session-scoped view is
			// self-consistent: the verdict was admitted (ok:true), overwrote
			// gates.reviewer and regressed the workflow to reviewer_run.
			expect(late.ok).toBe(false);
			expect(late.consumed).toBe(true);
			expect(late.reason).toContain('ROUTE_RECEIPT_SUPERSEDED');
			const evidence = await readTaskEvidence(testDirectory, TASK);
			expect(evidence?.workflow.state).toBe('tests_run');
			expect(evidence?.gates.reviewer?.sessionId).toBe(
				'child-call-fresh-reviewer',
			);
			const lateRows = readTaskGateRequirementsReceiptsSync(
				testDirectory,
				TASK,
			).filter(
				(receipt) => receipt.routeBinding?.callId === 'call-late-old-reviewer',
			);
			expect(lateRows).toHaveLength(0);
		});
	}
});
